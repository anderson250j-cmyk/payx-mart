// Server-side Admin Auth & Full Cloudflare D1 CRUD API
import {
  ADMIN_COOKIE,
  SESSION_TTL_SEC,
  json,
  getClientIp,
  timingSafeEqual,
  sha256Hex,
  signToken,
  verifyToken,
  getSettingsMap
} from '../../../lib/server.js';

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const loginAttempts = new Map();

export async function onRequest(context) {
  const { request, env, params } = context;
  const actionPath = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();

  if (!env.ADMIN_SESSION_SECRET || !env.ADMIN_PASSWORD_HASH || !env.ADMIN_PASSWORD_SALT) {
    return json({ success: false, authenticated: false, message: 'অ্যাডমিন সার্ভার সিকিউরিটি কনফিগার করা হয়নি!' }, 503);
  }

  // POST /api/admin/login
  if (method === 'POST' && actionPath === 'login') {
    const ip = getClientIp(request);
    const now = Date.now();
    const record = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };

    if (record.lockedUntil > now) {
      const minsLeft = Math.ceil((record.lockedUntil - now) / 60000);
      return json({ success: false, message: `অতিরিক্ত ভুল চেষ্টার কারণে অ্যাকাউন্ট লক করা হয়েছে। ${minsLeft} মিনিট পর আবার চেষ্টা করুন।` }, 429);
    }

    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট ফরম্যাট।' }, 400); }

    const expectedUser = String(env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
    const submittedUser = String(body.username || '').trim().toLowerCase();
    const submittedPass = String(body.password || '');
    const effectiveUser = body.pinOnly === true ? expectedUser : submittedUser;
    const candidateHash = await sha256Hex(`${env.ADMIN_PASSWORD_SALT}:${submittedPass}`);

    const userOk = timingSafeEqual(effectiveUser, expectedUser);
    const passOk = timingSafeEqual(candidateHash, String(env.ADMIN_PASSWORD_HASH).toLowerCase());

    if (!userOk || !passOk) {
      record.count += 1;
      if (record.count >= MAX_ATTEMPTS) {
        record.lockedUntil = now + LOCKOUT_MS;
        record.count = 0;
      }
      loginAttempts.set(ip, record);
      const remaining = Math.max(0, MAX_ATTEMPTS - record.count);
      return json({
        success: false,
        message: record.lockedUntil > now
          ? '৫ বার ভুল পাসওয়ার্ড দেওয়া হয়েছে! ১৫ মিনিটের জন্য লগইন ব্লক করা হলো।'
          : `ভুল ইউজারনেম বা পাসওয়ার্ড! বাকি চেষ্টা: ${remaining} বার`
      }, 401);
    }

    loginAttempts.delete(ip);
    const uaHash = (await sha256Hex(request.headers.get('User-Agent') || '')).slice(0, 16);
    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signToken(env.ADMIN_SESSION_SECRET, {
      sub: expectedUser,
      role: 'Super-Admin',
      ua: uaHash,
      iat: nowSec,
      exp: nowSec + SESSION_TTL_SEC
    });

    const cookie = `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_TTL_SEC}; HttpOnly; Secure; SameSite=Strict`;
    return json({
      success: true,
      authenticated: true,
      message: 'সফলভাবে সুরক্ষিত অ্যাডমিন প্যানেলে লগইন হয়েছে!',
      admin: { name: 'Super Admin', role: 'Super-Admin' }
    }, 200, { 'Set-Cookie': cookie });
  }

  // GET /api/admin/session
  if (method === 'GET' && actionPath === 'session') {
    const session = await verifyToken(request, ADMIN_COOKIE, env.ADMIN_SESSION_SECRET, true);
    if (!session) return json({ success: false, authenticated: false }, 401);
    return json({ success: true, authenticated: true, admin: { name: 'Super Admin', role: session.role || 'Super-Admin' } });
  }

  // POST /api/admin/logout
  if (method === 'POST' && actionPath === 'logout') {
    const clearCookie = `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
    return json({ success: true, authenticated: false, message: 'লগআউট সম্পন্ন হয়েছে।' }, 200, { 'Set-Cookie': clearCookie });
  }

  // All remaining routes require a verified admin session
  const session = await verifyToken(request, ADMIN_COOKIE, env.ADMIN_SESSION_SECRET, true);
  if (!session) {
    return json({ success: false, authenticated: false, message: 'অননুমোদিত প্রবেশ! দয়া করে লগইন করুন।' }, 401);
  }

  // If D1 isn't bound yet, fall back cleanly
  if (!env.DB) {
    return json({ success: false, authorized: true, staticMode: true, message: 'D1 not bound' }, 200);
  }

  // GET /api/admin/stats
  if (method === 'GET' && actionPath === 'stats') {
    const uRow = await env.DB.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(wallet_balance), 0) AS bal FROM users').first();
    const txRow = await env.DB.prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total FROM transactions WHERE tx_type = 'debit' AND status = 'Completed'").first();
    const depRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM deposits WHERE status = 'Pending'").first();
    return json({
      success: true,
      stats: {
        totalUsers: Number(uRow?.cnt || 0),
        totalUserBalance: Number(uRow?.bal || 0),
        todayRechargeTotal: Number(txRow?.total || 0),
        todayRechargeCount: Number(txRow?.cnt || 0),
        pendingDeposits: Number(depRow?.cnt || 0)
      }
    });
  }

  // GET /api/admin/users
  if (method === 'GET' && actionPath === 'users') {
    const { results } = await env.DB.prepare(
      'SELECT id, user_code, name, phone, email, role, wallet_balance, drive_balance, status, created_at FROM users ORDER BY id DESC'
    ).all();
    const users = (results || []).map(u => ({
      id: u.user_code || u.id,
      name: u.name,
      phone: u.phone,
      email: u.email,
      role: u.role,
      rechargeBalance: Number(u.wallet_balance || 0),
      driveBalance: Number(u.drive_balance || 0),
      status: u.status,
      createdAt: u.created_at
    }));
    return json({ success: true, users });
  }

  // POST /api/admin/user/balance
  if (method === 'POST' && actionPath === 'user/balance') {
    const body = await request.json().catch(() => ({}));
    const amount = parseFloat(body.amount);
    const phone = String(body.phone || '').trim();
    if (!phone || isNaN(amount) || amount <= 0) {
      return json({ success: false, message: 'সঠিক ফোন নম্বর ও পরিমাণ দিন।' }, 400);
    }
    const user = await env.DB.prepare('SELECT * FROM users WHERE phone = ?').bind(phone).first();
    if (!user) return json({ success: false, message: 'ইউজার পাওয়া যায়নি।' }, 404);

    const col = body.type === 'drive' ? 'drive_balance' : 'wallet_balance';
    const isDeduct = body.action === 'deduct';
    const newVal = isDeduct ? Math.max(0, Number(user[col] || 0) - amount) : Number(user[col] || 0) + amount;
    await env.DB.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).bind(newVal, user.id).run();

    const trxId = `ADM-${Date.now().toString(36).toUpperCase()}`;
    await env.DB.prepare(
      `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status)
       VALUES (?, ?, ?, ?, ?, 'Admin', 'adjustment', ?, ?, ?, 'Completed')`
    ).bind(trxId, user.id, user.name, user.phone, user.phone, `Admin ${isDeduct ? 'Deduct' : 'Add'} (${body.type || 'main'})`, isDeduct ? 'debit' : 'credit', amount).run();

    return json({ success: true, message: `${user.name} এর ব্যালেন্স আপডেট হয়েছে! বর্তমান: ৳${newVal.toFixed(2)}` });
  }

  // POST /api/admin/user/role
  if (method === 'POST' && actionPath === 'user/role') {
    const body = await request.json().catch(() => ({}));
    await env.DB.prepare('UPDATE users SET role = ? WHERE phone = ?').bind(body.role || 'Retailer', body.phone).run();
    return json({ success: true, message: `ইউজার রোল "${body.role}" করা হয়েছে!` });
  }

  // POST /api/admin/user/status
  if (method === 'POST' && actionPath === 'user/status') {
    const body = await request.json().catch(() => ({}));
    await env.DB.prepare('UPDATE users SET status = ? WHERE phone = ?').bind(body.status || 'active', body.phone).run();
    return json({ success: true, message: `ইউজার স্ট্যাটাস "${body.status === 'blocked' ? 'ব্লকড' : 'সক্রিয়'}" করা হয়েছে!` });
  }

  // POST /api/admin/user/delete
  if (method === 'POST' && actionPath === 'user/delete') {
    const body = await request.json().catch(() => ({}));
    await env.DB.prepare('DELETE FROM users WHERE phone = ?').bind(body.phone).run();
    return json({ success: true, message: `ইউজার (${body.phone}) মুছে ফেলা হয়েছে!` });
  }

  // GET /api/admin/transactions
  if (method === 'GET' && actionPath === 'transactions') {
    const { results } = await env.DB.prepare(
      'SELECT trx_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, created_at FROM transactions ORDER BY id DESC LIMIT 100'
    ).all();
    const transactions = (results || []).map(t => ({
      id: t.trx_id,
      userName: t.user_name || 'গ্রাহক',
      userPhone: t.user_phone || '',
      number: t.target_number || t.user_phone || '-',
      operator: t.operator || 'All',
      type: t.tx_type === 'credit' ? 'অ্যাড মানি' : (t.category || 'অর্ডার'),
      amount: Number(t.amount || 0),
      date: t.created_at,
      status: t.status === 'Completed' ? 'সফল' : t.status === 'Pending' ? 'পেন্ডিং' : t.status
    }));
    return json({ success: true, transactions });
  }

  // POST /api/admin/transaction/status
  if (method === 'POST' && actionPath === 'transaction/status') {
    const body = await request.json().catch(() => ({}));
    const newStatus = body.status === 'সফল' ? 'Completed' : body.status === 'বাতিল' ? 'Rejected' : body.status;
    await env.DB.prepare('UPDATE transactions SET status = ? WHERE trx_id = ?').bind(newStatus, body.id).run();
    return json({ success: true, message: `লেনদেন স্ট্যাটাস "${body.status}" করা হয়েছে!` });
  }

  // GET /api/admin/deposits
  if (method === 'GET' && actionPath === 'deposits') {
    const { results } = await env.DB.prepare(
      'SELECT deposit_code, user_name, user_phone, method, sender_number, trx_id, amount, target_balance, status, verified_by, created_at FROM deposits ORDER BY id DESC LIMIT 100'
    ).all();
    const deposits = (results || []).map(d => ({
      id: d.deposit_code,
      userName: d.user_name,
      userPhone: d.user_phone,
      method: d.method,
      amount: Number(d.amount || 0),
      trxId: d.trx_id,
      targetBalance: d.target_balance === 'drive' ? 'ড্রাইভ ব্যালেন্স' : 'মূল ব্যালেন্স',
      status: d.status === 'Approved' ? 'অনুমোদিত' : d.status === 'Pending' ? 'পেন্ডিং' : 'বাতিল',
      verifiedBy: d.verified_by,
      createdAt: d.created_at
    }));
    return json({ success: true, deposits });
  }

  // POST /api/admin/deposit/action
  if (method === 'POST' && actionPath === 'deposit/action') {
    const body = await request.json().catch(() => ({}));
    const dep = await env.DB.prepare('SELECT * FROM deposits WHERE deposit_code = ?').bind(body.id).first();
    if (!dep) return json({ success: false, message: 'ডিপোজিট পাওয়া যায়নি।' }, 404);
    if (dep.status !== 'Pending') return json({ success: false, message: 'এই ডিপোজিটটি আগেই নিষ্পত্তি হয়েছে।' }, 409);

    if (body.action === 'approve') {
      const col = dep.target_balance === 'drive' ? 'drive_balance' : 'wallet_balance';
      await env.DB.prepare("UPDATE deposits SET status = 'Approved', verified_by = 'Admin-Manual', updated_at = datetime('now') WHERE id = ? AND status = 'Pending'").bind(dep.id).run();
      await env.DB.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ?`).bind(dep.amount, dep.user_id).run();
      await env.DB.prepare(
        `INSERT OR IGNORE INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status)
         VALUES (?, ?, ?, ?, ?, ?, 'deposit', ?, 'credit', ?, 'Completed')`
      ).bind(`DEP-${dep.trx_id}`, dep.user_id, dep.user_name, dep.user_phone, dep.sender_number || '', dep.method, `Deposit Approved (${dep.method}) — ${dep.trx_id}`, dep.amount).run();
      return json({ success: true, message: 'ডিপোজিট অনুমোদিত এবং ইউজার ব্যালেন্সে যোগ করা হয়েছে!' });
    } else {
      await env.DB.prepare("UPDATE deposits SET status = 'Rejected', verified_by = 'Admin-Manual', updated_at = datetime('now') WHERE id = ?").bind(dep.id).run();
      return json({ success: true, message: 'ডিপোজিট বাতিল করা হয়েছে!' });
    }
  }

  // GET /api/admin/settings
  if (method === 'GET' && actionPath === 'settings') {
    const s = await getSettingsMap(env.DB);
    return json({
      success: true,
      settings: {
        ...s,
        serverName: s.siteName || 'PayxMarket',
        helpline: s.whatsapp || '01934109081',
        minRecharge: Number(s.minRecharge || 10),
        maxRecharge: Number(s.maxRecharge || 5000),
        minDeposit: Number(s.minDeposit || 20),
        rechargeMode: s.rechargeMode || 'auto',
        bkashNumber: s.bkashNumber || '01934109081',
        nagadNumber: s.nagadNumber || '01934109081',
        rocketNumber: s.rocketNumber || '01934109081'
      }
    });
  }

  // POST /api/admin/settings
  if (method === 'POST' && actionPath === 'settings') {
    const body = await request.json().catch(() => ({}));
    const entries = Object.entries(body).filter(([, v]) => v !== undefined && v !== null);
    for (const [k, v] of entries) {
      const dbKey = k === 'serverName' ? 'siteName' : k === 'helpline' ? 'whatsapp' : k;
      await env.DB.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
      ).bind(dbKey, String(v)).run();
    }
    return json({ success: true, message: 'সার্ভার সেটিংস D1 ডাটাবেসে সংরক্ষিত হয়েছে!' });
  }

  // GET /api/admin/webhook-info
  if (method === 'GET' && actionPath === 'webhook-info') {
    return json({
      success: true,
      webhookUrl: 'https://payxmarket.cyou/api/payment/webhook',
      configured: Boolean(env.PAYMENT_WEBHOOK_SECRET)
    });
  }

  // Remaining catalog tabs fall back gracefully
  return json({ success: false, authorized: true, staticMode: true, message: 'Static cloud mode' }, 200);
}
