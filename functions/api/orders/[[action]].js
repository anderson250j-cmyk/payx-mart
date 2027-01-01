// Server-Side Order Processing (Direct Live SuccessTopUp API + Auto-Queue on Low API Balance + Auto-Refund on Non-Balance Failure)
import {
  USER_COOKIE,
  STU_BASE_URL,
  json,
  sha256Hex,
  verifyToken,
  sanitizeUser,
  getStuBucketForCategory,
  isInsufficientApiBalanceMessage,
  fetchStuBalances,
  throttledAutoRetry,
  getSettingsMap,
  isUserVipActive,
  calcOfferDiscount,
  getOfferDiscounts,
  safeParseJson,
  ensureNotificationsTable,
  ensureUserExtendedColumns,
  pushAdminNotification,
  recordReferralRechargeSuccess
} from '../../../lib/server.js';

function inferOp(raw, phone = '') {
  const code = String(raw || '').trim().toUpperCase();
  if (['GP', 'RB', 'AT', 'BL', 'TT', 'SK', 'BT', 'RY'].includes(code)) return code;
  if (code === 'GRAMEENPHONE') return 'GP';
  if (code === 'ROBI') return 'RB';
  if (code === 'AIRTEL') return 'AT';
  if (code === 'BANGLALINK') return 'BL';
  if (code === 'TELETALK') return 'TT';
  if (code === 'SKITTO') return 'SK';
  if (code === 'BRILLIANT' || code === 'ALAP') return 'BT';
  const digits = String(phone || '').replace(/\D/g, '');
  const local = digits.startsWith('880') ? digits.slice(2) : digits;
  if (local.startsWith('017') || local.startsWith('013')) return 'GP';
  if (local.startsWith('018')) return 'RB';
  if (local.startsWith('016')) return 'AT';
  if (local.startsWith('019') || local.startsWith('014')) return 'BL';
  if (local.startsWith('015')) return 'TT';
  return 'GP';
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const action = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();

  if (!env.DB || !env.ADMIN_SESSION_SECRET) {
    return json({ success: false, message: 'সার্ভার ডাটাবেস কনফিগার করা হয়নি।' }, 503);
  }

  const userSecret = await sha256Hex(`USER_TOKEN:${env.ADMIN_SESSION_SECRET}`);
  const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
  if (!payload?.uid) {
    return json({ success: false, authenticated: false, message: 'অর্ডার করতে আগে অ্যাকাউন্টে লগইন করুন!' }, 401);
  }

  // GET /api/orders/my — Real user transaction history from D1 (also opportunistically retries queued orders)
  if (method === 'GET' && action === 'my') {
    if (context.waitUntil) {
      context.waitUntil(throttledAutoRetry(env, 30000).catch(() => {}));
    }
    await ensureNotificationsTable(env.DB);
    const [txRes, unreadRow] = await Promise.all([
      env.DB.prepare(
        'SELECT trx_id, target_number, operator, category, title, tx_type, amount, status, api_response, created_at FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 50'
      ).bind(payload.uid).all(),
      env.DB.prepare(
        'SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND is_read = 0'
      ).bind(payload.uid).first()
    ]);
    const transactions = (txRes.results || []).map(t => {
      const meta = t.category === 'shop' ? safeParseJson(t.api_response) : null;
      const normStatus = t.category === 'shop' && t.status === 'Pending' ? 'Order Pending' : t.status;
      return {
        trx_id: t.trx_id,
        target_number: t.target_number,
        operator: t.operator,
        category: t.category,
        title: t.title,
        tx_type: t.tx_type,
        amount: t.amount,
        status: normStatus,
        created_at: t.created_at,
        ...(t.category === 'shop' ? {
          isShop: true,
          address: meta?.address || '',
          payMethod: meta?.payMethod || '',
          items: Array.isArray(meta?.items) ? meta.items : [],
          statusHistory: Array.isArray(meta?.statusHistory) ? meta.statusHistory : []
        } : {})
      };
    });
    return json({
      success: true,
      transactions,
      unreadNotifications: Number(unreadRow?.cnt || 0)
    });
  }

  // GET /api/orders/notifications — Real user order-status notifications from D1
  if (method === 'GET' && action === 'notifications') {
    await ensureNotificationsTable(env.DB);
    const [listRes, unreadRow] = await Promise.all([
      env.DB.prepare(
        'SELECT id, trx_id, status_label, title, message, is_read, created_at FROM user_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 40'
      ).bind(payload.uid).all(),
      env.DB.prepare(
        'SELECT COUNT(*) AS cnt FROM user_notifications WHERE user_id = ? AND is_read = 0'
      ).bind(payload.uid).first()
    ]);
    return json({
      success: true,
      notifications: listRes.results || [],
      unreadCount: Number(unreadRow?.cnt || 0)
    });
  }

  // POST /api/orders/notifications/read — Mark user notifications as read
  if (method === 'POST' && action === 'notifications/read') {
    await ensureNotificationsTable(env.DB);
    let body = {};
    try { body = await request.json(); } catch {}
    if (body.id) {
      await env.DB.prepare('UPDATE user_notifications SET is_read = 1 WHERE id = ? AND user_id = ?')
        .bind(Number(body.id), payload.uid).run();
    } else {
      await env.DB.prepare('UPDATE user_notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0')
        .bind(payload.uid).run();
    }
    return json({ success: true, unreadCount: 0 });
  }

  // POST /api/orders/create — Atomic balance deduction + DIRECT live Success TopUp API call + auto-refund on failure
  if (method === 'POST' && action === 'create') {
    if (!env.SUCCESSTOPUP_KEY || !env.SUCCESSTOPUP_SECRET) {
      return json({ success: false, message: 'রিচার্জ API সার্ভার কনফিগার করা হয়নি।' }, 503);
    }

    await ensureUserExtendedColumns(env.DB);
    const [userRow, sMap, offerDiscounts] = await Promise.all([
      env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first(),
      getSettingsMap(env.DB),
      getOfferDiscounts(env.DB)
    ]);
    if (!userRow || userRow.status === 'blocked') {
      return json({ success: false, message: 'অ্যাকাউন্ট স্থগিত করা হয়েছে।' }, 403);
    }

    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const kind = String(body.kind || 'recharge').toLowerCase(); // recharge | bundle | drive | regular | bill-pay | international | mfs | ip-recharge
    const amount = Number(body.amount || body.billAmount || 0);
    const title = String(body.title || kind).slice(0, 140);

    if (!amount || amount < 10) {
      return json({ success: false, message: 'সর্বনিম্ন অর্ডার পরিমাণ ৳10।' }, 400);
    }

    // Apply live Admin Offer Discount + Premium VIP percentage discount server-side (API receives full original amount!)
    const offerKey = String(body.offerKey || (kind === 'bundle' && body.bundleId ? `bundle:${body.bundleId}` : '')).trim();
    const isVip = isUserVipActive(userRow);
    const pricing = calcOfferDiscount(amount, offerKey, offerDiscounts, isVip, sMap.vipDiscountPercent ?? 5);
    const payableAmount = pricing.payableAmount;
    const discountTags = [];
    if (pricing.offerDiscountAmount > 0) discountTags.push(`Offer ${pricing.offerDiscountLabel}: -৳${pricing.offerDiscountAmount}`);
    if (pricing.offerMarkupAmount > 0) discountTags.push(`Admin Price ${pricing.offerDiscountLabel}: +৳${pricing.offerMarkupAmount}`);
    if (pricing.vipDiscountAmount > 0) discountTags.push(`VIP -${pricing.vipDiscountPercent}%: -৳${pricing.vipDiscountAmount}`);
    const discountNote = discountTags.length ? ` [${discountTags.join(', ')}]` : '';

    // 1. Atomic conditional balance deduction in D1 (prevents race conditions & double-spend!)
    const deduct = await env.DB.prepare(
      'UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ? AND wallet_balance >= ?'
    ).bind(payableAmount, userRow.id, payableAmount).run();

    if (!deduct.meta?.changes || deduct.meta.changes === 0) {
      return json({
        success: false,
        insufficientBalance: true,
        currentBalance: Number(userRow.wallet_balance || 0),
        message: 'আপনার ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই! bKash, Nagad বা Rocket দিয়ে পেমেন্ট করুন।'
      }, 402);
    }

    const trxId = `PX-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 899)}`;
    let apiEndpoint = '/recharge';
    let apiPayload = {
      successtopup_key: env.SUCCESSTOPUP_KEY,
      successtopup_secret: env.SUCCESSTOPUP_SECRET,
      trxid: trxId
    };
    let targetNumber = '';
    let operatorCode = '';

    if (kind === 'bill-pay') {
      apiEndpoint = '/bill-pay';
      targetNumber = String(body.billNumber || '').trim();
      operatorCode = String(body.billOperator || '').trim();
      apiPayload = {
        ...apiPayload,
        billOperator: operatorCode,
        billNumber: targetNumber,
        billAmount: amount,
        mobileNumber: String(body.mobileNumber || userRow.phone).trim(),
        monthName: String(body.monthName || new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' })),
        note: String(body.note || 'PayXGroup.com Bill Pay')
      };
    } else {
      targetNumber = String(body.number || body.phone || '').trim();
      const cleanedDigits = targetNumber.replace(/\D/g, '');
      if (!/^01[3-9]\d{8}$/.test(cleanedDigits) && !/^09\d{8,10}$/.test(cleanedDigits)) {
        // Refund immediately before failing so user never loses money on invalid number
        await env.DB.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?').bind(payableAmount, userRow.id).run();
        return json({ success: false, message: 'সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন (যেমন: 017XXXXXXXX)।' }, 400);
      }
      targetNumber = cleanedDigits;
      operatorCode = inferOp(body.operator, targetNumber);
      const pkgId = String(body.package_id || body.packageId || '').trim();
      apiPayload = {
        ...apiPayload,
        number: targetNumber,
        type: String(body.type || 'prepaid').toLowerCase(),
        operator: operatorCode,
        amount
      };
      if (pkgId && !pkgId.startsWith('stu_') && !/^dp\d+$/.test(pkgId) && !/^rp\d+$/.test(pkgId)) {
        apiPayload.package_id = pkgId;
      }
    }

    // 2. Call live Success TopUp API directly
    let apiOk = false;
    let apiData = {};
    try {
      const upstream = await fetch(`${STU_BASE_URL}${apiEndpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(apiPayload)
      });
      apiData = await upstream.json().catch(() => ({ result: false, message: 'Invalid upstream response' }));
      apiOk = upstream.ok && apiData && apiData.result === true;
    } catch (err) {
      apiData = { result: false, message: err.message || 'Upstream network error' };
    }

    // 3. If API failed, check whether it's due to INSUFFICIENT API BALANCE
    if (!apiOk) {
      const bucket = getStuBucketForCategory(kind);
      let lowApiBalance = isInsufficientApiBalanceMessage(apiData.message);
      if (!lowApiBalance) {
        // Double-check actual live SuccessTopUp bucket balance (catches ambiguous/Bangla error messages!)
        const balCheck = await fetchStuBalances(env);
        if (balCheck.ok && Number(balCheck[bucket] || 0) < amount) {
          lowApiBalance = true;
        }
      }

      if (lowApiBalance) {
        // Keep user's wallet balance deducted & queue order as Pending for auto-retry when Admin tops up API!
        const dispatchSpec = apiEndpoint === '/bill-pay'
          ? {
              apiEndpoint: '/bill-pay',
              kind,
              billOperator: apiPayload.billOperator,
              billNumber: apiPayload.billNumber,
              billAmount: amount,
              mobileNumber: apiPayload.mobileNumber,
              monthName: apiPayload.monthName,
              note: apiPayload.note
            }
          : {
              apiEndpoint: '/recharge',
              kind,
              number: apiPayload.number,
              type: apiPayload.type,
              operator: apiPayload.operator,
              amount,
              ...(apiPayload.package_id ? { package_id: apiPayload.package_id } : {})
            };

        const queueMeta = {
          dispatch: dispatchSpec,
          waitingForApiBalance: true,
          lastError: String(apiData.message || 'API ব্যালেন্স পর্যাপ্ত না থাকায় অটো-রিট্রাই কিউতে রাখা হয়েছে।').slice(0, 220),
          queuedAt: new Date().toISOString()
        };

        await env.DB.prepare(
          `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, api_response)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'debit', ?, 'Pending', ?)`
        ).bind(trxId, userRow.id, userRow.name, userRow.phone, targetNumber, operatorCode, kind, `${title} (${targetNumber})${discountNote}`, payableAmount, JSON.stringify(queueMeta).slice(0, 950)).run();

        await pushAdminNotification(env.DB, {
          eventType: 'tx_pending',
          severity: 'warning',
          title: `⏳ ${kind === 'recharge' ? 'মোবাইল রিচার্জ' : 'অর্ডার'} পেন্ডিং`,
          message: `${userRow.name} (${userRow.phone}) → ${targetNumber} (${operatorCode}) • ৳${payableAmount} • API ব্যালেন্স কম/কিউতে রাখা হয়েছে • ID: ${trxId}`,
          trxId,
          userName: userRow.name,
          userPhone: userRow.phone,
          amount: payableAmount,
          targetTab: 'transactions'
        });

        const updatedUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
        return json({
          success: true,
          pending: true,
          waitingForApiBalance: true,
          trxId,
          originalAmount: amount,
          offerDiscountAmount: pricing.offerDiscountAmount,
          vipDiscountAmount: pricing.vipDiscountAmount,
          discountAmount: pricing.totalDiscountAmount,
          payableAmount,
          user: sanitizeUser(updatedUser),
          message: `আপনার অর্ডারটি গ্রহণ করা হয়েছে! (ID: ${trxId}${discountNote}) আমাদের সার্ভার থেকে স্বয়ংক্রিয়ভাবে দ্রুত সম্পন্ন হয়ে যাবে।`
        });
      }

      // Non-balance API error (invalid number, operator issue, etc.) -> Auto-refund exact payableAmount atomically
      await env.DB.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?').bind(payableAmount, userRow.id).run();
      await env.DB.prepare(
        `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, api_response)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'debit', ?, 'Failed (Refunded)', ?)`
      ).bind(trxId, userRow.id, userRow.name, userRow.phone, targetNumber, operatorCode, kind, `${title} (${targetNumber})${discountNote}`, payableAmount, JSON.stringify(apiData).slice(0, 400)).run();

      await pushAdminNotification(env.DB, {
        eventType: 'tx_failed',
        severity: 'danger',
        title: `❌ ট্রানজ্যাকশন ফেইল্ড (${kind})`,
        message: `${userRow.name} (${userRow.phone}) → ${targetNumber} (${operatorCode}) • ৳${payableAmount} • কারণ: ${String(apiData.message || 'API error').slice(0, 120)} (রিফান্ড হয়েছে) • ID: ${trxId}`,
        trxId,
        userName: userRow.name,
        userPhone: userRow.phone,
        amount: payableAmount,
        targetTab: 'transactions'
      });

      const freshUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
      return json({
        success: false,
        refunded: true,
        trxId,
        user: sanitizeUser(freshUser),
        message: `${apiData.message || 'API অর্ডার সম্পন্ন হয়নি।'} (আপনার ব্যালেন্স রিফান্ড করা হয়েছে)`
      }, 400);
    }

    // 4. Success — record transaction + reward coin (>= 312)
    const coinAdd = amount >= 312 ? 1 : 0;
    await env.DB.prepare(
      'UPDATE users SET lifetime_spend = lifetime_spend + ?, reward_coins = reward_coins + ? WHERE id = ?'
    ).bind(payableAmount, coinAdd, userRow.id).run();

    // Referral progress 100% + 1 coin to referrer for every successful >= 20 tk recharge!
    await recordReferralRechargeSuccess(env.DB, userRow.id, payableAmount, trxId, kind);

    await env.DB.prepare(
      `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, api_response)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'debit', ?, 'Completed', ?)`
    ).bind(trxId, userRow.id, userRow.name, userRow.phone, targetNumber, operatorCode, kind, `${title} (${targetNumber})${discountNote}`, payableAmount, JSON.stringify(apiData).slice(0, 400)).run();

    const isRechargeKind = kind === 'recharge' || kind === 'ip-recharge';
    await pushAdminNotification(env.DB, {
      eventType: isRechargeKind ? 'recharge' : 'order',
      severity: 'success',
      title: isRechargeKind ? '📱 নতুন মোবাইল রিচার্জ সফল' : `📦 নতুন অর্ডার সফল (${kind})`,
      message: `${userRow.name} (${userRow.phone}) → ${targetNumber} (${operatorCode}) • ৳${payableAmount} • ID: ${trxId}`,
      trxId,
      userName: userRow.name,
      userPhone: userRow.phone,
      amount: payableAmount,
      targetTab: 'transactions'
    });

    const updatedUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
    return json({
      success: true,
      trxId,
      originalAmount: amount,
      offerDiscountAmount: pricing.offerDiscountAmount,
      vipDiscountAmount: pricing.vipDiscountAmount,
      discountAmount: pricing.totalDiscountAmount,
      payableAmount,
      message: (apiData.message || 'অর্ডার সফলভাবে API দিয়ে সম্পন্ন হয়েছে!') + (pricing.offerDiscountAmount > 0 ? ` (🏷️ অফার ছাড়: ৳${pricing.offerDiscountAmount})` : '') + (pricing.vipDiscountAmount > 0 ? ` (👑 VIP ছাড়: ৳${pricing.vipDiscountAmount})` : ''),
      user: sanitizeUser(updatedUser)
    });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
