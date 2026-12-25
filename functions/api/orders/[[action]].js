// Server-Side Order Processing (Admin-First Queue: Atomic D1 Wallet Deduction -> Pending in Admin Panel)
import {
  USER_COOKIE,
  json,
  sha256Hex,
  verifyToken,
  sanitizeUser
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

  // GET /api/orders/my — Real user transaction history from D1
  if (method === 'GET' && action === 'my') {
    const { results } = await env.DB.prepare(
      'SELECT trx_id, target_number, operator, category, title, tx_type, amount, status, created_at FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 50'
    ).bind(payload.uid).all();
    return json({ success: true, transactions: results || [] });
  }

  // POST /api/orders/create — Atomic balance deduction + queue Pending order for Admin Panel approval/API dispatch
  if (method === 'POST' && action === 'create') {
    const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first();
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

    // 1. Atomic conditional balance deduction in D1 (prevents race conditions & double-spend!)
    const deduct = await env.DB.prepare(
      'UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ? AND wallet_balance >= ?'
    ).bind(amount, userRow.id, amount).run();

    if (!deduct.meta?.changes || deduct.meta.changes === 0) {
      return json({
        success: false,
        insufficientBalance: true,
        currentBalance: Number(userRow.wallet_balance || 0),
        message: 'আপনার ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই! bKash, Nagad বা Rocket দিয়ে পেমেন্ট করুন।'
      }, 402);
    }

    const trxId = `PX-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 899)}`;
    let targetNumber = '';
    let operatorCode = '';
    let dispatchSpec = null;

    if (kind === 'bill-pay') {
      targetNumber = String(body.billNumber || '').trim();
      operatorCode = String(body.billOperator || '').trim();
      dispatchSpec = {
        apiEndpoint: '/bill-pay',
        kind,
        billOperator: operatorCode,
        billNumber: targetNumber,
        billAmount: amount,
        mobileNumber: String(body.mobileNumber || userRow.phone).trim(),
        monthName: String(body.monthName || new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' })),
        note: String(body.note || 'PayxMarket Bill Pay')
      };
    } else {
      targetNumber = String(body.number || body.phone || '').trim();
      operatorCode = inferOp(body.operator, targetNumber);
      dispatchSpec = {
        apiEndpoint: '/recharge',
        kind,
        number: targetNumber,
        type: String(body.type || 'prepaid').toLowerCase(),
        operator: operatorCode,
        amount
      };
    }

    // Never store API keys/secrets in D1! Only queue the clean order payload for Admin dispatch.
    const queueMeta = {
      dispatch: dispatchSpec,
      queuedAt: new Date().toISOString()
    };

    try {
      await env.DB.prepare(
        `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, api_response)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'debit', ?, 'Pending', ?)`
      ).bind(
        trxId,
        userRow.id,
        userRow.name,
        userRow.phone,
        targetNumber,
        operatorCode,
        kind,
        `${title} (${targetNumber})`,
        amount,
        JSON.stringify(queueMeta).slice(0, 900)
      ).run();
    } catch (err) {
      // Safe rollback if transaction insert fails
      await env.DB.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?').bind(amount, userRow.id).run();
      return json({ success: false, message: 'অর্ডার জমা দিতে সমস্যা হয়েছে। ব্যালেন্স ফেরত দেওয়া হয়েছে।' }, 500);
    }

    const updatedUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
    return json({
      success: true,
      pending: true,
      trxId,
      message: `অর্ডারটি সফলভাবে অ্যাডমিন প্যানেলে জমা হয়েছে! (ID: ${trxId}) অ্যাডমিন অনুমোদন করলে দ্রুত সম্পন্ন হবে।`,
      user: sanitizeUser(updatedUser)
    });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
