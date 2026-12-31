// Real Cloudflare D1 Shop Checkout API (Wallet + COD, Server-Verified Prices & Stock)
import {
  USER_COOKIE,
  json,
  sha256Hex,
  verifyToken,
  sanitizeUser,
  getSettingsMap,
  getShopProductDiscounts,
  calcShopProductPrice,
  isUserVipActive,
  calcVipDiscount,
  ensureUserExtendedColumns,
  ensureNotificationsTable,
  buildShopNotificationContent,
  pushAdminNotification
} from '../../../lib/server.js';

export async function onRequest(context) {
  const { request, env, params } = context;
  const action = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();

  if (!env.DB || !env.ADMIN_SESSION_SECRET) {
    return json({ success: false, message: 'সার্ভার ডাটাবেস কনফিগার করা হয়নি।' }, 503);
  }

  if (method === 'POST' && action === 'checkout') {
    const userSecret = await sha256Hex(`USER_TOKEN:${env.ADMIN_SESSION_SECRET}`);
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false, message: 'অর্ডার করতে আগে Google দিয়ে লগইন করুন!' }, 401);
    }

    await ensureUserExtendedColumns(env.DB);
    const [userRow, sMap] = await Promise.all([
      env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first(),
      getSettingsMap(env.DB)
    ]);
    if (!userRow || userRow.status === 'blocked') {
      return json({ success: false, message: 'আপনার অ্যাকাউন্টটি পাওয়া যায়নি বা স্থগিত করা হয়েছে।' }, 403);
    }

    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const cart = Array.isArray(body.cart) ? body.cart : [];
    const customer = body.customer || {};
    const payMethod = customer.paymentMethod === 'COD' ? 'COD' : 'Wallet';
    const custName = String(customer.name || userRow.name || '').trim().slice(0, 80);
    const city = String(customer.city || '').trim().slice(0, 60);
    const thana = String(customer.thana || '').trim().slice(0, 60);
    const addr = String(customer.address || '').trim().slice(0, 200);
    const altPhone = String(customer.altPhone || userRow.phone || '').trim().slice(0, 20);

    if (!cart.length) {
      return json({ success: false, message: 'আপনার কার্ট খালি! প্রোডাক্ট সিলেক্ট করুন।' }, 400);
    }
    if (!custName || !city || !thana || !addr || !altPhone) {
      return json({ success: false, message: 'ডেলিভারির জন্য নাম, ঠিকানা এবং মোবাইল নম্বর পূরণ করুন।' }, 400);
    }

    // Re-verify every product price, manual shop discount & stock directly from D1 (never trust client price)
    const shopDiscounts = await getShopProductDiscounts(env.DB);
    let rawSubtotal = 0;
    let total = 0;
    let shopDiscountTotal = 0;
    const verifiedItems = [];
    for (const item of cart) {
      const pid = String(item.id || '').trim();
      const qty = Math.max(1, parseInt(item.qty || 1, 10) || 1);
      if (!pid || qty > 50) {
        return json({ success: false, message: 'অবৈধ কার্ট আইটেম!' }, 400);
      }
      const pRow = await env.DB.prepare('SELECT id, name, price, stock FROM products WHERE id = ?').bind(pid).first();
      if (!pRow) {
        return json({ success: false, message: 'একটি প্রোডাক্ট আর পাওয়া যাচ্ছে না।' }, 404);
      }
      if (Number(pRow.stock || 0) < qty) {
        return json({ success: false, message: `"${pRow.name}" এর পর্যাপ্ত স্টক নেই (মজুত: ${pRow.stock})।` }, 409);
      }
      const sp = calcShopProductPrice(pRow.price, pRow.id, shopDiscounts);
      rawSubtotal += sp.originalPrice * qty;
      total += sp.finalPrice * qty;
      shopDiscountTotal += sp.discountAmount * qty;
      verifiedItems.push({
        id: pRow.id,
        name: pRow.name,
        originalPrice: sp.originalPrice,
        discountPercent: sp.discountPercent,
        price: sp.finalPrice,
        qty
      });
    }
    rawSubtotal = Math.round(rawSubtotal * 100) / 100;
    total = Math.round(total * 100) / 100;
    shopDiscountTotal = Math.round(shopDiscountTotal * 100) / 100;

    // Server-verified VIP discount % on discounted shop cart subtotal
    const vipDisc = calcVipDiscount(total, isUserVipActive(userRow), sMap.vipDiscountPercent ?? 5);
    const payableTotal = vipDisc.payableAmount;
    const shopDiscNote = shopDiscountTotal > 0 ? ` [Offer: -৳${shopDiscountTotal}]` : '';
    const vipDiscNote = vipDisc.discountAmount > 0 ? ` [VIP -${vipDisc.discountPercent}%: -৳${vipDisc.discountAmount}]` : '';
    const discNote = `${shopDiscNote}${vipDiscNote}`;

    if (payMethod === 'Wallet') {
      const deduct = await env.DB.prepare(
        'UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ? AND wallet_balance >= ?'
      ).bind(payableTotal, userRow.id, payableTotal).run();
      if (!deduct.meta?.changes) {
        return json({
          success: false,
          insufficientBalance: true,
          message: `ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই! প্রয়োজন: ৳${payableTotal}। অ্যাড মানি করুন অথবা COD বেছে নিন।`
        }, 402);
      }
    }

    // Decrement real D1 product stock
    for (const vi of verifiedItems) {
      await env.DB.prepare(
        'UPDATE products SET stock = CASE WHEN stock >= ? THEN stock - ? ELSE 0 END WHERE id = ?'
      ).bind(vi.qty, vi.qty, vi.id).run();
    }

    const trxId = `SHP-${Date.now().toString(36).toUpperCase()}`;
    const itemSummary = verifiedItems.map(i => `${i.name} ×${i.qty}`).join(', ').slice(0, 140);
    const title = `Shop Order (${payMethod}): ${itemSummary}${discNote}`;
    // All shop orders (both Wallet and COD) start as "Order Pending" and go straight to Admin Panel!
    const txStatus = 'Order Pending';
    const operator = payMethod === 'Wallet' ? 'Shop-Wallet' : 'Shop-COD';
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, api_response)
       VALUES (?, ?, ?, ?, ?, ?, 'shop', ?, 'debit', ?, ?, ?)`
    ).bind(
      trxId,
      userRow.id,
      custName,
      userRow.phone,
      altPhone,
      operator,
      title,
      payableTotal,
      txStatus,
      JSON.stringify({
        address: `${addr}, ${thana}, ${city}`,
        street: addr,
        thana,
        city,
        items: verifiedItems,
        payMethod,
        originalTotal: rawSubtotal,
        shopDiscountAmount: shopDiscountTotal,
        discountAmount: vipDisc.discountAmount,
        statusHistory: [{ status: 'Order Pending', at: nowIso, note: 'অর্ডার গ্রহণ করা হয়েছে' }]
      })
    ).run();

    // Send instant "Order Pending" notification to user's notification bell
    await ensureNotificationsTable(env.DB);
    const initNotif = buildShopNotificationContent(trxId, 'Order Pending');
    await env.DB.prepare(
      'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
    ).bind(userRow.id, trxId, 'Order Pending', initNotif.title, initNotif.message).run().catch(() => {});

    // Notify Admin Panel bell!
    await pushAdminNotification(env.DB, {
      eventType: 'shop_order',
      severity: 'info',
      title: `🛒 নতুন শপ অর্ডার (${payMethod})`,
      message: `${custName} (${altPhone}) • ${itemSummary} • ৳${payableTotal}${discNote} • ID: ${trxId}`,
      trxId,
      userName: custName,
      userPhone: altPhone,
      amount: payableTotal,
      targetTab: 'shop'
    });

    const [updatedUser, productsRes] = await Promise.all([
      env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first(),
      env.DB.prepare('SELECT id, name, category, emoji, image_url, description, price, stock FROM products ORDER BY created_at DESC').all()
    ]);

    const products = (productsRes.results || []).map(p => ({
      id: p.id,
      name: p.name,
      category: p.category || 'Physical Product',
      emoji: p.emoji || '📦',
      imageUrl: p.image_url || '',
      description: p.description || '',
      price: Number(p.price || 0),
      discountPercent: Math.max(0, Math.min(90, Number(shopDiscounts?.[p.id] || 0))),
      stock: Number(p.stock || 0)
    }));

    return json({
      success: true,
      pending: true,
      status: 'Order Pending',
      trxId,
      total: payableTotal,
      originalTotal: total,
      discountAmount: vipDisc.discountAmount,
      message: payMethod === 'Wallet'
        ? `✅ অর্ডার পেন্ডিং (Order Pending)! ID: ${trxId} (৳${payableTotal}${discNote} — ওয়ালেট পেইড)`
        : `✅ অর্ডার পেন্ডিং (Order Pending)! ID: ${trxId} (৳${payableTotal}${discNote} — Cash on Delivery)`,
      user: sanitizeUser(updatedUser),
      products
    });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
