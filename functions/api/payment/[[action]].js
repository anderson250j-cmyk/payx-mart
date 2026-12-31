// Free Auto Payment Gateway (bKash / Nagad / Rocket) via SMS Forwarder Webhook + Cloudflare D1
import {
  USER_COOKIE,
  json,
  sha256Hex,
  timingSafeEqual,
  verifyToken,
  getSettingsMap,
  sanitizeUser,
  pushAdminNotification,
  recordReferralDeposit
} from '../../../lib/server.js';

function parsePaymentSms(raw, senderHint = '') {
  const text = String(raw || '');
  const hint = `${text} ${senderHint}`;
  let method = 'bKash';
  if (/nagad|16167|নগদ/i.test(hint)) method = 'Nagad';
  else if (/rocket|dbbl|16216|রকেট/i.test(hint)) method = 'Rocket';

  // Extract amount (e.g., "Tk 500.00", "Tk500", "Amount: Tk 500.00", "Amount: 500.00", "৳500")
  const amtMatch = text.match(/(?:Amount[:\s]*)?(?:Tk|BDT|৳)\.?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i)
    || text.match(/Amount[:\s]+([0-9,]+(?:\.[0-9]{1,2})?)/i);
  const amount = amtMatch ? parseFloat(amtMatch[1].replace(/,/g, '')) : 0;

  // Extract TrxID (bKash: TrxID XXXXXXXX, Nagad: TxnID: XXXXXXXX, Rocket: TxnId XXXXXXXX)
  const trxMatch = text.match(/(?:TrxID|TxnID|TxnId|Trx\s*ID|Txn\s*ID|TRX|TXN)[:\s#-]*([A-Z0-9]{6,20})/i);
  const trxId = trxMatch ? trxMatch[1].toUpperCase() : '';

  // Extract sender number (01XXXXXXXXX)
  const phoneMatch = text.match(/(?:\+?88)?(01[3-9][0-9]{8})/);
  const sender = phoneMatch ? phoneMatch[1] : '';

  return { method, amount, trxId, sender };
}

async function creditUserForDeposit(db, depositRow, verifiedBy) {
  const targetCol = depositRow.target_balance === 'drive' ? 'drive_balance' : 'wallet_balance';
  await db.prepare(
    `UPDATE deposits SET status = 'Approved', verified_by = ?, updated_at = datetime('now') WHERE id = ? AND status = 'Pending'`
  ).bind(verifiedBy, depositRow.id).run();

  await db.prepare(
    `UPDATE users SET ${targetCol} = ${targetCol} + ? WHERE id = ?`
  ).bind(depositRow.amount, depositRow.user_id).run();

  const txId = `DEP-${depositRow.trx_id}`;
  await db.prepare(
    `INSERT OR IGNORE INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status)
     VALUES (?, ?, ?, ?, ?, ?, 'deposit', ?, 'credit', ?, 'Completed')`
  ).bind(
    txId,
    depositRow.user_id,
    depositRow.user_name,
    depositRow.user_phone,
    depositRow.sender_number || '',
    depositRow.method,
    `Auto Add Money (${depositRow.method}) — ${depositRow.trx_id}`,
    depositRow.amount
  ).run();

  await pushAdminNotification(db, {
    eventType: 'deposit',
    severity: 'success',
    title: `✅ অটো পেমেন্ট অনুমোদিত (${depositRow.method})`,
    message: `${depositRow.user_name || 'গ্রাহক'} (${depositRow.user_phone || ''}) • ৳${depositRow.amount} • TrxID: ${depositRow.trx_id} (${verifiedBy})`,
    trxId: depositRow.trx_id,
    userName: depositRow.user_name || '',
    userPhone: depositRow.user_phone || '',
    amount: Number(depositRow.amount || 0),
    targetTab: 'deposits'
  });

  await recordReferralDeposit(db, depositRow.user_id, depositRow.amount);
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const action = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();
  const url = new URL(request.url);

  if (!env.DB || !env.ADMIN_SESSION_SECRET) {
    return json({ success: false, message: 'সার্ভার ডাটাবেস কনফিগার করা হয়নি।' }, 503);
  }

  // GET /api/payment/info — Public receiving numbers & min deposit
  if (method === 'GET' && action === 'info') {
    const s = await getSettingsMap(env.DB);
    return json({
      success: true,
      info: {
        bkashNumber: s.bkashNumber || '01934109081',
        nagadNumber: s.nagadNumber || '01934109081',
        rocketNumber: s.rocketNumber || '01934109081',
        minDeposit: Number(s.minDeposit || 20)
      }
    });
  }

  // POST /api/payment/webhook — SMS Forwarder Webhook (authenticated via PAYMENT_WEBHOOK_SECRET)
  if (method === 'POST' && action === 'webhook') {
    const expected = String(env.PAYMENT_WEBHOOK_SECRET || '');
    if (!expected || expected.length < 16) {
      return json({ success: false, message: 'Webhook secret not configured' }, 503);
    }

    let rawBodyText = '';
    try { rawBodyText = await request.text(); } catch { rawBodyText = ''; }
    let body = {};
    try {
      body = rawBodyText ? JSON.parse(rawBodyText) : {};
    } catch {
      // Fallback for SMS Forwarder apps sending unescaped newlines inside JSON "text"
      const escaped = rawBodyText.replace(/\r?\n/g, '\\n');
      try { body = JSON.parse(escaped); } catch { body = { text: rawBodyText }; }
    }

    const provided =
      request.headers.get('X-Webhook-Secret') ||
      request.headers.get('x-webhook-secret') ||
      url.searchParams.get('secret') ||
      String(body.secret || '');

    if (!timingSafeEqual(provided, expected)) {
      return json({ success: false, message: 'Invalid webhook secret' }, 401);
    }

    const rawSms = String(body.message || body.sms || body.text || rawBodyText || '');
    const fromHint = String(body.sender || body.from || '').trim();
    const parsed = rawSms ? parsePaymentSms(rawSms, fromHint) : {};

    const payMethod = String(body.method || parsed.method || 'bKash').trim();
    const trxId = String(body.trxId || body.trxid || body.trx_id || parsed.trxId || '').trim().toUpperCase();
    const amount = Number(body.amount || parsed.amount || 0);
    const sender = String(body.sender || body.from || parsed.sender || '').trim();

    // Always record the latest authenticated webhook hit in settings for instant live diagnostics
    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('last_webhook_hit', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify({
      at: new Date().toISOString(),
      from: fromHint.slice(0, 60),
      method: payMethod,
      trxId,
      amount,
      preview: rawSms.slice(0, 200)
    })).run().catch(() => null);

    // Return 200 OK for connectivity TEST pings (so SMS Forwarder shows green Success, not generic 'error')
    if (!trxId || amount <= 0) {
      return json({
        success: true,
        ignored: true,
        testOk: true,
        message: 'Webhook connected! Waiting for payment SMS with TrxID & amount.',
        parsed
      }, 200);
    }

    // Store SMS payment (IGNORE duplicate TrxID so it can never be credited twice)
    await env.DB.prepare(
      `INSERT OR IGNORE INTO sms_payments (method, sender_number, trx_id, amount, raw_sms, used)
       VALUES (?, ?, ?, ?, ?, 0)`
    ).bind(payMethod, sender, trxId, amount, rawSms.slice(0, 500)).run();

    // If a user already submitted a Pending deposit with this TrxID & amount, auto-verify immediately!
    const pending = await env.DB.prepare(
      `SELECT * FROM deposits WHERE UPPER(trx_id) = ? AND status = 'Pending'`
    ).bind(trxId).first();

    let autoMatched = false;
    if (pending && Math.abs(Number(pending.amount) - amount) <= 0.5) {
      const claim = await env.DB.prepare(
        `UPDATE sms_payments SET used = 1, used_by_deposit = ? WHERE UPPER(trx_id) = ? AND used = 0`
      ).bind(pending.deposit_code, trxId).run();
      if (claim.meta?.changes > 0) {
        await creditUserForDeposit(env.DB, pending, 'Auto-SMS-Webhook');
        autoMatched = true;
      }
    }

    return json({ success: true, stored: true, trxId, amount, method: payMethod, autoMatched });
  }

  // POST /api/payment/submit — Authenticated user submits bKash/Nagad/Rocket TrxID
  if (method === 'POST' && action === 'submit') {
    const userSecret = await sha256Hex(`USER_TOKEN:${env.ADMIN_SESSION_SECRET}`);
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false, message: 'অ্যাড মানি করতে আগে লগইন করুন!' }, 401);
    }

    const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first();
    if (!userRow || userRow.status === 'blocked') {
      return json({ success: false, message: 'অ্যাকাউন্ট পাওয়া যায়নি বা স্থগিত করা হয়েছে।' }, 403);
    }

    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const s = await getSettingsMap(env.DB);
    const minDeposit = Number(s.minDeposit || 20);
    const payMethod = String(body.method || 'bKash').trim();
    const amount = Number(body.amount || 0);
    const trxId = String(body.trxId || body.trxid || '').trim().toUpperCase();
    const sender = String(body.sender || '').trim();
    const targetBalance = body.targetBalance === 'drive' ? 'drive' : 'main';

    if (!amount || amount < minDeposit) {
      return json({ success: false, message: `সর্বনিম্ন ডিপোজিট পরিমাণ ৳${minDeposit}।` }, 400);
    }
    if (!trxId || trxId.length < 6) {
      return json({ success: false, message: 'সঠিক TrxID দিন (কমপক্ষে ৬ অক্ষর)।' }, 400);
    }

    // Duplicate TrxID protection
    const dup = await env.DB.prepare('SELECT id, status FROM deposits WHERE UPPER(trx_id) = ?').bind(trxId).first();
    if (dup) {
      return json({ success: false, message: `এই TrxID (${trxId}) আগেই ব্যবহার করা হয়েছে! স্ট্যাটাস: ${dup.status}` }, 409);
    }

    const depositCode = `DEP-${Date.now().toString(36).toUpperCase()}`;
    await env.DB.prepare(
      `INSERT INTO deposits (deposit_code, user_id, user_name, user_phone, method, sender_number, trx_id, amount, target_balance, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`
    ).bind(depositCode, userRow.id, userRow.name, userRow.phone, payMethod, sender, trxId, amount, targetBalance).run();

    const depositRow = await env.DB.prepare('SELECT * FROM deposits WHERE deposit_code = ?').bind(depositCode).first();

    // Instant auto-verify if SMS already arrived!
    const smsRow = await env.DB.prepare(
      `SELECT * FROM sms_payments WHERE UPPER(trx_id) = ? AND used = 0`
    ).bind(trxId).first();

    if (smsRow && Math.abs(Number(smsRow.amount) - amount) <= 0.5) {
      const claim = await env.DB.prepare(
        `UPDATE sms_payments SET used = 1, used_by_deposit = ? WHERE id = ? AND used = 0`
      ).bind(depositCode, smsRow.id).run();

      if (claim.meta?.changes > 0) {
        await creditUserForDeposit(env.DB, depositRow, 'Auto-SMS-Verified');
        const updatedUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
        return json({
          success: true,
          autoApproved: true,
          status: 'Approved',
          message: `✅ পেমেন্ট স্বয়ংক্রিয়ভাবে ভেরিফাই হয়েছে! আপনার ওয়ালেটে ৳${amount} যোগ হয়েছে।`,
          user: sanitizeUser(updatedUser)
        });
      }
    }

    await pushAdminNotification(env.DB, {
      eventType: 'deposit',
      severity: 'warning',
      title: `💰 নতুন অ্যাড মানি রিকোয়েস্ট (${payMethod})`,
      message: `${userRow.name} (${userRow.phone}) • ৳${amount} • TrxID: ${trxId} (অনুমোদন পেন্ডিং)`,
      trxId,
      userName: userRow.name,
      userPhone: userRow.phone,
      amount,
      targetTab: 'deposits'
    });

    return json({
      success: true,
      autoApproved: false,
      status: 'Pending',
      message: `আপনার ডিপোজিট রিকোয়েস্ট (${trxId}) জমা হয়েছে। SMS ভেরিফিকেশন বা অ্যাডমিন অনুমোদনের সাথে সাথেই ব্যালেন্স যোগ হবে।`,
      depositCode
    });
  }

  // GET /api/payment/my — Authenticated user's deposit history
  if (method === 'GET' && action === 'my') {
    const userSecret = await sha256Hex(`USER_TOKEN:${env.ADMIN_SESSION_SECRET}`);
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) return json({ success: false, message: 'লগইন করুন।' }, 401);

    const { results } = await env.DB.prepare(
      'SELECT deposit_code, method, trx_id, amount, target_balance, status, verified_by, created_at FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 50'
    ).bind(payload.uid).all();
    return json({ success: true, deposits: results || [] });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
