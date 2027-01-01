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
  getSettingsMap,
  ensureCatalogSeeded,
  buildSettingsObject,
  STU_BASE_URL,
  safeParseJson,
  fetchStuBalances,
  autoRetryPendingApiOrders,
  ensureApiBalanceLogsTable,
  recordApiBalanceSnapshot,
  ensureUserAvatarColumn,
  ensureProductImageColumn,
  ensureNotificationsTable,
  buildShopNotificationContent,
  getHeroSlides,
  getOfferDiscounts,
  getShopProductDiscounts,
  isUserVipActive,
  ensureDeviceLocksTable,
  ensureAdminNotificationsTable,
  pushAdminNotification,
  recordReferralDeposit,
  recordReferralRechargeSuccess,
  ensureTutorialsTable,
  isValidTutorialVideoUrl,
  DEFAULT_REFER_CONFIG,
  getReferConfig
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

  // GET /api/admin/notifications — Real-time Admin Notification Center (Orders, Recharges, Admin Balance, Failed/Pending, Deposits)
  if (method === 'GET' && actionPath === 'notifications') {
    await ensureAdminNotificationsTable(env.DB);
    const urlObj = new URL(request.url);
    const summaryOnly = urlObj.searchParams.get('summary') === '1';

    // One-time backfill of recent existing transactions & pending deposits so bell isn't empty on first open
    const seededFlag = await env.DB.prepare("SELECT value FROM settings WHERE key = 'adm_notif_seeded_v1'").first();
    if (!seededFlag) {
      const cntRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications').first();
      if (Number(cntRow?.cnt || 0) === 0) {
        const recentTx = await env.DB.prepare(
          'SELECT trx_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, created_at FROM transactions ORDER BY id DESC LIMIT 20'
        ).all();
        for (const t of (recentTx.results || []).slice().reverse()) {
          const st = String(t.status || '');
          const isFailed = /fail|reject/i.test(st);
          const isPending = /pending/i.test(st);
          const isShop = t.category === 'shop';
          const isAdj = t.category === 'adjustment';
          const isRech = t.category === 'recharge' || t.category === 'ip-recharge';
          let eventType = isShop ? 'shop_order' : isAdj ? 'admin_balance' : isRech ? 'recharge' : 'order';
          let severity = 'info';
          let title = t.title || t.category || 'লেনদেন';
          if (isFailed) { eventType = 'tx_failed'; severity = 'danger'; title = `❌ ফেইল্ড/বাতিল (${t.category || 'tx'})`; }
          else if (isPending) { eventType = 'tx_pending'; severity = 'warning'; title = `⏳ পেন্ডিং (${isShop ? 'শপ অর্ডার' : (t.category || 'tx')})`; }
          else if (isShop) { title = '🛒 শপ অর্ডার'; severity = 'info'; }
          else if (isAdj) { title = t.tx_type === 'debit' ? '💸 অ্যাডমিন ব্যালেন্স কর্তন' : '💳 অ্যাডমিন ব্যালেন্স রিচার্জ'; severity = t.tx_type === 'debit' ? 'warning' : 'success'; }
          else if (isRech) { title = '📱 মোবাইল রিচার্জ সফল'; severity = 'success'; }
          const targetTab = isShop ? 'shop' : (isAdj ? 'users' : (t.category === 'deposit' ? 'deposits' : 'transactions'));
          await env.DB.prepare(
            `INSERT INTO admin_notifications (event_type, severity, title, message, trx_id, user_name, user_phone, amount, target_tab, is_read, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            eventType,
            severity,
            String(title).slice(0, 120),
            `${t.user_name || 'গ্রাহক'} (${t.user_phone || ''}) • ${t.target_number ? t.target_number + ' • ' : ''}৳${Number(t.amount || 0)} • ${st} • ID: ${t.trx_id}`.slice(0, 320),
            String(t.trx_id || ''),
            String(t.user_name || ''),
            String(t.user_phone || ''),
            Number(t.amount || 0),
            targetTab,
            (isPending || isFailed) ? 0 : 1,
            t.created_at || new Date().toISOString()
          ).run();
        }
      }
      await env.DB.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('adm_notif_seeded_v1', '1', datetime('now'))"
      ).run();
    }

    const [unreadRow, latestRow, pendTxRow, pendShopRow, failTxRow, pendDepRow] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications WHERE is_read = 0').first(),
      env.DB.prepare('SELECT id, title, message, severity, event_type FROM admin_notifications ORDER BY id DESC LIMIT 1').first(),
      env.DB.prepare("SELECT COUNT(*) AS cnt FROM transactions WHERE category != 'shop' AND status = 'Pending'").first(),
      env.DB.prepare("SELECT COUNT(*) AS cnt FROM transactions WHERE category = 'shop' AND status IN ('Pending', 'Order Pending')").first(),
      env.DB.prepare("SELECT COUNT(*) AS cnt FROM transactions WHERE status IN ('Failed', 'Failed (Refunded)', 'Rejected')").first(),
      env.DB.prepare("SELECT COUNT(*) AS cnt FROM deposits WHERE status = 'Pending'").first()
    ]);

    const liveAlerts = {
      pendingOrders: Number(pendTxRow?.cnt || 0),
      pendingShopOrders: Number(pendShopRow?.cnt || 0),
      failedTxCount: Number(failTxRow?.cnt || 0),
      pendingDeposits: Number(pendDepRow?.cnt || 0)
    };

    if (summaryOnly) {
      return json({
        success: true,
        unreadCount: Number(unreadRow?.cnt || 0),
        latestId: Number(latestRow?.id || 0),
        latest: latestRow || null,
        liveAlerts
      });
    }

    const { results } = await env.DB.prepare(
      'SELECT id, event_type, severity, title, message, trx_id, user_name, user_phone, amount, target_tab, is_read, created_at FROM admin_notifications ORDER BY id DESC LIMIT 60'
    ).all();

    return json({
      success: true,
      notifications: results || [],
      unreadCount: Number(unreadRow?.cnt || 0),
      latestId: Number(latestRow?.id || 0),
      liveAlerts
    });
  }

  // POST /api/admin/notifications/read — Mark one or all admin notifications as read
  if (method === 'POST' && actionPath === 'notifications/read') {
    await ensureAdminNotificationsTable(env.DB);
    const body = await request.json().catch(() => ({}));
    if (body.id) {
      await env.DB.prepare('UPDATE admin_notifications SET is_read = 1 WHERE id = ?').bind(Number(body.id)).run();
    } else {
      await env.DB.prepare('UPDATE admin_notifications SET is_read = 1 WHERE is_read = 0').run();
    }
    const unreadRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications WHERE is_read = 0').first();
    return json({ success: true, unreadCount: Number(unreadRow?.cnt || 0) });
  }

  // POST /api/admin/notifications/clear — Delete read or all notifications
  if (method === 'POST' && actionPath === 'notifications/clear') {
    await ensureAdminNotificationsTable(env.DB);
    const body = await request.json().catch(() => ({}));
    if (body.all === true) {
      await env.DB.prepare('DELETE FROM admin_notifications').run();
    } else {
      await env.DB.prepare('DELETE FROM admin_notifications WHERE is_read = 1').run();
    }
    const unreadRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications WHERE is_read = 0').first();
    return json({ success: true, unreadCount: Number(unreadRow?.cnt || 0), message: 'নোটিফিকেশন ক্লিয়ার করা হয়েছে।' });
  }

  // GET /api/admin/stats — 100% real Cloudflare D1 metrics & charts (excludes admin adjustments)
  if (method === 'GET' && actionPath === 'stats') {
    await ensureCatalogSeeded(env.DB);
    const reqUrl = new URL(request.url);
    const rangeParam = String(reqUrl.searchParams.get('range') || 'today').toLowerCase();
    const range = (rangeParam === 'today' || rangeParam === 'all') ? rangeParam : 'month';

    // Current date in Asia/Dhaka (UTC+6)
    const nowUtc = Date.now();
    const dhakaNow = new Date(nowUtc + 6 * 3600 * 1000);
    const todayStr = dhakaNow.toISOString().slice(0, 10);
    const dhakaYest = new Date(nowUtc + 6 * 3600 * 1000 - 24 * 3600 * 1000);
    const yestStr = dhakaYest.toISOString().slice(0, 10);
    const monthStr = todayStr.slice(0, 7);

    // Filter transactions strictly by Asia/Dhaka local day/month
    let dateCond = '';
    if (range === 'today') {
      dateCond = `AND substr(datetime(created_at, '+6 hours'), 1, 10) = '${todayStr}'`;
    } else if (range === 'month') {
      dateCond = `AND substr(datetime(created_at, '+6 hours'), 1, 7) = '${monthStr}'`;
    }

    const realSaleCond = `tx_type = 'debit' AND COALESCE(category, '') != 'adjustment' AND ((COALESCE(category, '') != 'shop' AND status = 'Completed') OR (category = 'shop' AND status = 'Delivered'))`;
    const nonAdjCond = `COALESCE(category, '') != 'adjustment'`;

    const [uRow, aRow, txAgg, todayAgg, yestAgg, txFail, txDone, depRow, bRow, pRow, topOps, dailyTx] = await Promise.all([
      env.DB.prepare(`SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(wallet_balance), 0) AS bal,
        COALESCE(SUM(drive_balance), 0) AS dbal,
        COALESCE(SUM(CASE WHEN substr(datetime(created_at, '+6 hours'), 1, 10) = '${todayStr}' THEN 1 ELSE 0 END), 0) AS today_users
      FROM users`).first(),
      env.DB.prepare(`SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(CASE WHEN substr(datetime(created_at, '+6 hours'), 1, 10) = '${todayStr}' THEN 1 ELSE 0 END), 0) AS today_agents
      FROM users WHERE is_vip = 1 AND (COALESCE(vip_expires_at, '') = '' OR datetime(vip_expires_at) > datetime('now'))`).first(),
      env.DB.prepare(`SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(CASE WHEN ${realSaleCond} THEN amount ELSE 0 END), 0) AS rev,
        COALESCE(SUM(CASE WHEN ${realSaleCond} AND COALESCE(category, '') != 'shop' THEN amount ELSE 0 END), 0) AS rec_rev,
        COALESCE(SUM(CASE WHEN category = 'shop' AND status = 'Delivered' THEN amount ELSE 0 END), 0) AS shop_rev
      FROM transactions WHERE 1=1 ${dateCond}`).first(),
      env.DB.prepare(`SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(CASE WHEN ${realSaleCond} THEN amount ELSE 0 END), 0) AS rev
      FROM transactions WHERE substr(datetime(created_at, '+6 hours'), 1, 10) = '${todayStr}'`).first(),
      env.DB.prepare(`SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(CASE WHEN ${realSaleCond} THEN amount ELSE 0 END), 0) AS rev
      FROM transactions WHERE substr(datetime(created_at, '+6 hours'), 1, 10) = '${yestStr}'`).first(),
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM transactions WHERE status IN ('Failed', 'Rejected') ${dateCond}`).first(),
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM transactions WHERE status IN ('Completed', 'Delivered') AND ${nonAdjCond} ${dateCond}`).first(),
      env.DB.prepare("SELECT COUNT(*) AS cnt FROM deposits WHERE status = 'Pending'").first(),
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM bundles').first(),
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM products').first(),
      env.DB.prepare(`SELECT COALESCE(NULLIF(operator, ''), 'Other') AS op, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
        FROM transactions WHERE ${realSaleCond} ${dateCond} GROUP BY op ORDER BY total DESC LIMIT 5`).all(),
      env.DB.prepare(`SELECT substr(datetime(created_at, '+6 hours'), 1, 10) AS day, COUNT(*) AS cnt,
        COALESCE(SUM(CASE WHEN ${realSaleCond} THEN amount ELSE 0 END), 0) AS rev
        FROM transactions WHERE ${nonAdjCond} GROUP BY day ORDER BY day DESC LIMIT 7`).all()
    ]);

    const completedCount = Number(txDone?.cnt || 0);
    const failedCount = Number(txFail?.cnt || 0);
    const denom = completedCount + failedCount;
    const successRate = denom > 0 ? Number(((completedCount / denom) * 100).toFixed(1)) : 100;

    const topRaw = topOps?.results || [];
    const topSum = topRaw.reduce((s, r) => s + Number(r.total || 0), 0);
    const topServices = topRaw.map(r => ({
      name: r.op,
      count: Number(r.cnt || 0),
      total: Number(r.total || 0),
      pct: topSum > 0 ? Number(((Number(r.total || 0) / topSum) * 100).toFixed(1)) : 0
    }));

    const dailySeries = (dailyTx?.results || []).slice().reverse().map(r => ({
      day: String(r.day || '').slice(5),
      count: Number(r.cnt || 0),
      rev: Number(r.rev || 0)
    }));

    const todayRev = Number(todayAgg?.rev || 0);
    const yestRev = Number(yestAgg?.rev || 0);
    const revDeltaPct = yestRev > 0
      ? Number((((todayRev - yestRev) / yestRev) * 100).toFixed(1))
      : (todayRev > 0 ? 100 : 0);

    const todayTx = Number(todayAgg?.cnt || 0);
    const yestTx = Number(yestAgg?.cnt || 0);
    const txDeltaPct = yestTx > 0
      ? Number((((todayTx - yestTx) / yestTx) * 100).toFixed(1))
      : (todayTx > 0 ? 100 : 0);

    return json({
      success: true,
      stats: {
        range,
        totalUsers: Number(uRow?.cnt || 0),
        todayNewUsers: Number(uRow?.today_users || 0),
        totalAgents: Number(aRow?.cnt || 0),
        todayNewAgents: Number(aRow?.today_agents || 0),
        totalUserBalance: Number(uRow?.bal || 0),
        totalDriveBalance: Number(uRow?.dbal || 0),
        todayRechargeTotal: Number(txAgg?.rev || 0),
        rechargeRevenue: Number(txAgg?.rec_rev || 0),
        shopRevenue: Number(txAgg?.shop_rev || 0),
        todayRevenueOnly: todayRev,
        yesterdayRevenue: yestRev,
        revDeltaPct,
        todayRechargeCount: Number(txAgg?.cnt || 0),
        todayTxCount: todayTx,
        txDeltaPct,
        completedCount,
        failedCount,
        successRate,
        pendingDeposits: Number(depRow?.cnt || 0),
        totalBundles: Number(bRow?.cnt || 0),
        totalProducts: Number(pRow?.cnt || 0),
        topServices,
        dailySeries
      }
    });
  }

  // GET /api/admin/users
  if (method === 'GET' && actionPath === 'users') {
    await ensureUserAvatarColumn(env.DB);
    await ensureDeviceLocksTable(env.DB);
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.user_code, u.name, u.phone, u.email, u.role, u.wallet_balance, u.drive_balance, u.avatar_url,
              u.is_vip, u.vip_expires_at, u.location_lat, u.location_lng, u.location_address, u.location_updated_at,
              u.status, u.created_at,
              (SELECT COUNT(*) FROM device_locks dl WHERE dl.user_id = u.id) AS device_count,
              (SELECT dl.device_info FROM device_locks dl WHERE dl.user_id = u.id ORDER BY dl.updated_at DESC LIMIT 1) AS device_info
       FROM users u
       ORDER BY u.id DESC`
    ).all();
    const users = (results || []).map(u => {
      const vipActive = isUserVipActive(u);
      return {
        id: u.user_code || u.id,
        name: u.name,
        phone: u.phone,
        email: u.email,
        role: vipActive ? 'VIP User' : 'Normal User',
        rechargeBalance: Number(u.wallet_balance || 0),
        driveBalance: Number(u.drive_balance || 0),
        avatarUrl: u.avatar_url || '',
        isVipMember: vipActive,
        vipExpiresAt: u.vip_expires_at || '',
        locationLat: u.location_lat !== null && u.location_lat !== undefined ? Number(u.location_lat) : null,
        locationLng: u.location_lng !== null && u.location_lng !== undefined ? Number(u.location_lng) : null,
        locationAddress: u.location_address || '',
        locationUpdatedAt: u.location_updated_at || '',
        deviceCount: Number(u.device_count || 0),
        deviceInfo: u.device_info || '',
        status: u.status,
        createdAt: u.created_at
      };
    });
    return json({ success: true, users });
  }

  // POST /api/admin/user/vip — Grant or revoke Premium VIP Membership manually
  if (method === 'POST' && actionPath === 'user/vip') {
    await ensureUserAvatarColumn(env.DB);
    const body = await request.json().catch(() => ({}));
    const phone = String(body.phone || '').trim();
    const enable = Boolean(body.enable);
    const s = await getSettingsMap(env.DB);
    const days = Math.max(1, Number(body.days || s.vipDurationDays || 30));
    if (!phone) return json({ success: false, message: 'ফোন/আইডি পাওয়া যায়নি।' }, 400);

    if (enable) {
      const expiresAt = new Date(Date.now() + days * 86400 * 1000).toISOString();
      await env.DB.prepare("UPDATE users SET role = 'VIP User', is_vip = 1, vip_expires_at = ? WHERE phone = ?").bind(expiresAt, phone).run();
      return json({ success: true, role: 'VIP User', isVipMember: true, vipExpiresAt: expiresAt, message: `👑 ইউজারকে VIP User করা হয়েছে (${days} দিন)!` });
    } else {
      await env.DB.prepare("UPDATE users SET role = 'Normal User', is_vip = 0, vip_expires_at = '' WHERE phone = ?").bind(phone).run();
      return json({ success: true, role: 'Normal User', isVipMember: false, message: 'ইউজারকে Normal User করা হয়েছে।' });
    }
  }

  // POST /api/admin/user/balance — Single unified user Main Balance (wallet_balance) with atomic deduct safety
  if (method === 'POST' && actionPath === 'user/balance') {
    const body = await request.json().catch(() => ({}));
    const amount = Math.round(parseFloat(body.amount) * 100) / 100;
    const phone = String(body.phone || '').trim();
    if (!phone || !Number.isFinite(amount) || amount <= 0) {
      return json({ success: false, message: 'সঠিক ফোন নম্বর ও পরিমাণ দিন।' }, 400);
    }
    const user = await env.DB.prepare('SELECT * FROM users WHERE phone = ?').bind(phone).first();
    if (!user) return json({ success: false, message: 'ইউজার পাওয়া যায়নি।' }, 404);

    const curBal = Number(user.wallet_balance || 0);
    const isDeduct = body.action === 'deduct';
    let newVal = curBal;

    if (isDeduct) {
      if (amount > curBal + 0.001) {
        return json({ success: false, message: `ইউজারের মেইন ব্যালেন্স পর্যাপ্ত নয়! বর্তমান ব্যালেন্স: ৳${curBal.toFixed(2)}` }, 400);
      }
      const upd = await env.DB.prepare(
        'UPDATE users SET wallet_balance = ROUND(wallet_balance - ?, 2) WHERE id = ? AND wallet_balance >= ?'
      ).bind(amount, user.id, amount - 0.001).run();
      if (!upd.meta?.changes) {
        return json({ success: false, message: 'ব্যালেন্স কর্তন করা যায়নি, আবার চেষ্টা করুন।' }, 409);
      }
      newVal = Math.max(0, Math.round((curBal - amount) * 100) / 100);
    } else {
      await env.DB.prepare(
        'UPDATE users SET wallet_balance = ROUND(wallet_balance + ?, 2) WHERE id = ?'
      ).bind(amount, user.id).run();
      newVal = Math.round((curBal + amount) * 100) / 100;
    }

    const trxId = `ADM-${Date.now().toString(36).toUpperCase()}`;
    await env.DB.prepare(
      `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status)
       VALUES (?, ?, ?, ?, ?, 'Admin', 'adjustment', ?, ?, ?, 'Completed')`
    ).bind(trxId, user.id, user.name, user.phone, user.phone, `Admin ${isDeduct ? 'Deduct' : 'Add'} (Main)`, isDeduct ? 'debit' : 'credit', amount).run();

    await ensureNotificationsTable(env.DB);
    await env.DB.prepare(
      'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
    ).bind(
      user.id,
      trxId,
      isDeduct ? 'Deducted' : 'Credited',
      isDeduct ? `💸 ৳${amount.toFixed(2)} ব্যালেন্স কর্তন হয়েছে` : `💰 ৳${amount.toFixed(2)} ব্যালেন্স যোগ হয়েছে`,
      `অ্যাডমিন আপনার মেইন ব্যালেন্স ${isDeduct ? 'থেকে কেটে নিয়েছেন' : 'এ যোগ করেছেন'}। বর্তমান ব্যালেন্স: ৳${newVal.toFixed(2)}`
    ).run().catch(() => {});

    await pushAdminNotification(env.DB, {
      eventType: 'admin_balance',
      severity: isDeduct ? 'warning' : 'success',
      title: isDeduct ? '💸 অ্যাডমিন ব্যালেন্স কর্তন' : '💳 অ্যাডমিন ব্যালেন্স যোগ',
      message: `${user.name} (${user.phone}) • ${isDeduct ? '-' : '+'}৳${amount.toFixed(2)} (Main) • বর্তমান ব্যালেন্স: ৳${newVal.toFixed(2)}`,
      trxId,
      userName: user.name,
      userPhone: user.phone,
      amount,
      targetTab: 'users'
    });

    return json({
      success: true,
      newBalance: newVal,
      message: `${user.name} এর মেইন ব্যালেন্স ${isDeduct ? 'কর্তন' : 'যোগ'} হয়েছে! বর্তমান: ৳${newVal.toFixed(2)}`
    });
  }

  // POST /api/admin/user/role — Unified Normal User / VIP User level
  if (method === 'POST' && actionPath === 'user/role') {
    await ensureUserAvatarColumn(env.DB);
    const body = await request.json().catch(() => ({}));
    const phone = String(body.phone || '').trim();
    const rawLevel = String(body.role || '').trim().toLowerCase();
    const isVip = rawLevel === 'vip user' || rawLevel === 'vip' || rawLevel === 'premium';
    const nextRole = isVip ? 'VIP User' : 'Normal User';
    if (!phone) return json({ success: false, message: 'ফোন/আইডি পাওয়া যায়নি।' }, 400);

    if (isVip) {
      const s = await getSettingsMap(env.DB);
      const days = Math.max(1, Number(body.days || s.vipDurationDays || 365));
      const expiresAt = new Date(Date.now() + days * 86400 * 1000).toISOString();
      await env.DB.prepare("UPDATE users SET role = 'VIP User', is_vip = 1, vip_expires_at = ? WHERE phone = ?").bind(expiresAt, phone).run();
      return json({ success: true, role: nextRole, isVipMember: true, vipExpiresAt: expiresAt, message: `👑 ইউজার লেভেল "VIP User" করা হয়েছে (${days} দিন)!` });
    } else {
      await env.DB.prepare("UPDATE users SET role = 'Normal User', is_vip = 0, vip_expires_at = '' WHERE phone = ?").bind(phone).run();
      return json({ success: true, role: nextRole, isVipMember: false, message: 'ইউজার লেভেল "Normal User" করা হয়েছে!' });
    }
  }

  // POST /api/admin/user/status
  if (method === 'POST' && actionPath === 'user/status') {
    const body = await request.json().catch(() => ({}));
    await env.DB.prepare('UPDATE users SET status = ? WHERE phone = ?').bind(body.status || 'active', body.phone).run();
    return json({ success: true, message: `ইউজার স্ট্যাটাস "${body.status === 'blocked' ? 'ব্লকড' : 'সক্রিয়'}" করা হয়েছে!` });
  }

  // POST /api/admin/user/reset-device — Unlock device binding for a user (e.g., switched phones)
  if (method === 'POST' && actionPath === 'user/reset-device') {
    await ensureDeviceLocksTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const phone = String(body.phone || '').trim();
    if (!phone) return json({ success: false, message: 'ফোন/আইডি পাওয়া যায়নি।' }, 400);
    const u = await env.DB.prepare('SELECT id, name FROM users WHERE phone = ?').bind(phone).first();
    if (!u) return json({ success: false, message: 'ইউজার পাওয়া যায়নি।' }, 404);
    await env.DB.prepare('DELETE FROM device_locks WHERE user_id = ?').bind(u.id).run();
    return json({ success: true, message: `${u.name} এর ডিভাইস লক রিসেট করা হয়েছে!` });
  }

  // POST /api/admin/user/delete
  if (method === 'POST' && actionPath === 'user/delete') {
    await ensureDeviceLocksTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const u = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(body.phone).first();
    if (u) {
      await env.DB.prepare('DELETE FROM device_locks WHERE user_id = ?').bind(u.id).run();
    }
    await env.DB.prepare('DELETE FROM users WHERE phone = ?').bind(body.phone).run();
    return json({ success: true, message: `ইউজার (${body.phone}) মুছে ফেলা হয়েছে!` });
  }

  // GET /api/admin/api-balance — Live SuccessTopUp balance + automatic retry of queued Pending orders when topped up!
  if (method === 'GET' && actionPath === 'api-balance') {
    const balRes = await fetchStuBalances(env);
    if (!balRes.ok) {
      return json({
        success: false,
        configured: balRes.configured,
        balance: balRes.balance || 0,
        driveBalance: balRes.driveBalance || 0,
        bankBalance: balRes.bankBalance || 0,
        message: balRes.message
      }, balRes.configured === false ? 503 : (balRes.status || 400));
    }

    // Automatically execute any queued orders waiting for API balance!
    const retryRes = await autoRetryPendingApiOrders(env, balRes);
    const finalBal = retryRes.completed > 0 ? await fetchStuBalances(env) : balRes;
    const snapLog = await recordApiBalanceSnapshot(env.DB, finalBal).catch(() => ({ loggedDeposits: 0, loggedExpenses: 0 }));

    return json({
      success: true,
      result: true,
      configured: true,
      balance: Number(finalBal.balance || 0),
      driveBalance: Number(finalBal.driveBalance || 0),
      bankBalance: Number(finalBal.bankBalance || 0),
      autoRetried: {
        processed: retryRes.processed,
        completed: retryRes.completed,
        failed: retryRes.failed,
        skipped: retryRes.skipped
      },
      snapLog,
      fetchedAt: new Date().toISOString()
    });
  }

  // GET /api/admin/balance-history — Admin API Balance Deposit History & Transaction/Spend History
  if (method === 'GET' && actionPath === 'balance-history') {
    await ensureApiBalanceLogsTable(env.DB);
    const reqUrl = new URL(request.url);
    const doSync = reqUrl.searchParams.get('sync') === '1';

    let current = { main: 0, drive: 0, bank: 0 };
    if (doSync) {
      const balRes = await fetchStuBalances(env);
      if (balRes.ok) {
        await autoRetryPendingApiOrders(env, balRes).catch(() => null);
        await recordApiBalanceSnapshot(env.DB, balRes).catch(() => null);
        current = {
          main: Number(balRes.balance || 0),
          drive: Number(balRes.driveBalance || 0),
          bank: Number(balRes.bankBalance || 0)
        };
      }
    }
    if (!doSync || (current.main === 0 && current.drive === 0 && current.bank === 0)) {
      const snapRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_stu_balance_snapshot'").first();
      const parsedSnap = safeParseJson(snapRow?.value);
      if (parsedSnap) {
        current = {
          main: Number(parsedSnap.Main || 0),
          drive: Number(parsedSnap.Drive || 0),
          bank: Number(parsedSnap.Bank || 0)
        };
      } else if (!doSync) {
        const balRes = await fetchStuBalances(env);
        if (balRes.ok) {
          await recordApiBalanceSnapshot(env.DB, balRes).catch(() => null);
          current = {
            main: Number(balRes.balance || 0),
            drive: Number(balRes.driveBalance || 0),
            bank: Number(balRes.bankBalance || 0)
          };
        }
      }
    }

    const [logsRes, txSpendRes] = await Promise.all([
      env.DB.prepare('SELECT id, bucket, entry_type, amount, prev_balance, new_balance, source, trx_id, note, created_at FROM api_balance_logs ORDER BY id DESC LIMIT 200').all(),
      env.DB.prepare(
        `SELECT trx_id, user_name, user_phone, target_number, operator, category, title, amount, status, created_at
         FROM transactions
         WHERE tx_type = 'debit'
           AND COALESCE(category, '') NOT IN ('adjustment', 'deposit', 'shop')
           AND status IN ('Completed', 'Pending')
         ORDER BY id DESC LIMIT 200`
      ).all()
    ]);

    const allLogs = logsRes?.results || [];
    const deposits = allLogs
      .filter(r => r.entry_type === 'deposit')
      .map(r => ({
        id: r.id,
        bucket: r.bucket || 'Main',
        amount: Number(r.amount || 0),
        prevBalance: Number(r.prev_balance || 0),
        newBalance: Number(r.new_balance || 0),
        source: r.source || 'auto-sync',
        trxId: r.trx_id || '',
        note: r.note || '',
        createdAt: r.created_at || ''
      }));

    const extSpends = allLogs
      .filter(r => r.entry_type === 'expense')
      .map(r => ({
        id: `LOG-${r.id}`,
        logId: r.id,
        bucket: r.bucket || 'Main',
        kind: r.source === 'manual' ? 'manual' : 'external',
        trxId: r.trx_id || `EXT-${r.id}`,
        title: r.note || `API Account সরাসরি খরচ (${r.bucket || 'Main'})`,
        operator: r.source === 'manual' ? 'Manual' : 'API Direct',
        targetNumber: '—',
        userName: 'Super Admin',
        amount: Number(r.amount || 0),
        status: 'Completed',
        createdAt: r.created_at || ''
      }));

    const orderSpends = (txSpendRes?.results || []).map(t => {
      const cat = String(t.category || '').toLowerCase();
      const bucket = cat === 'drive' ? 'Drive' : ((cat === 'bill-pay' || cat === 'mfs') ? 'Bank' : 'Main');
      return {
        id: t.trx_id,
        logId: null,
        bucket,
        kind: 'order',
        trxId: t.trx_id || '',
        title: t.title || `${t.operator || 'Recharge'} (${t.target_number || ''})`,
        operator: t.operator || t.category || 'API',
        targetNumber: t.target_number || '—',
        userName: t.user_name || t.user_phone || 'User',
        amount: Number(t.amount || 0),
        status: t.status || 'Completed',
        createdAt: t.created_at || ''
      };
    });

    const transactions = [...orderSpends, ...extSpends]
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, 200);

    const totalDeposit = Number(deposits.reduce((s, d) => s + Number(d.amount || 0), 0).toFixed(2));
    const totalOrderSpend = Number(orderSpends.reduce((s, t) => s + Number(t.amount || 0), 0).toFixed(2));
    const totalExternalSpend = Number(extSpends.reduce((s, t) => s + Number(t.amount || 0), 0).toFixed(2));

    return json({
      success: true,
      current,
      summary: {
        totalDeposit,
        totalOrderSpend,
        totalExternalSpend,
        totalSpend: Number((totalOrderSpend + totalExternalSpend).toFixed(2)),
        depositCount: deposits.length,
        txCount: transactions.length
      },
      deposits,
      transactions
    });
  }

  // POST /api/admin/balance-history/manual — Record a manual deposit/expense note for Admin API Balance
  if (method === 'POST' && actionPath === 'balance-history/manual') {
    await ensureApiBalanceLogsTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const bucket = ['Main', 'Drive', 'Bank'].includes(body.bucket) ? body.bucket : 'Main';
    const entryType = body.entryType === 'expense' ? 'expense' : 'deposit';
    const amount = Number(body.amount || 0);
    const trxId = String(body.trxId || '').trim().toUpperCase().slice(0, 48);
    const note = String(body.note || '').trim().slice(0, 180);

    if (!amount || amount <= 0) {
      return json({ success: false, message: 'সঠিক টাকার পরিমাণ লিখুন।' }, 400);
    }

    const snapRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_stu_balance_snapshot'").first();
    const parsedSnap = safeParseJson(snapRow?.value) || {};
    const curBal = Number(parsedSnap[bucket] || 0);

    await env.DB.prepare(
      `INSERT INTO api_balance_logs (bucket, entry_type, amount, prev_balance, new_balance, source, trx_id, note)
       VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`
    ).bind(
      bucket,
      entryType,
      amount,
      curBal,
      curBal,
      trxId,
      note || (entryType === 'deposit' ? `${bucket} Balance ডিপোজিট (Manual)` : `${bucket} Balance খরচ (Manual)`)
    ).run();

    return json({
      success: true,
      message: entryType === 'deposit' ? 'ডিপোজিট এন্ট্রি সফলভাবে সংরক্ষণ হয়েছে!' : 'খরচ এন্ট্রি সফলভাবে সংরক্ষণ হয়েছে!'
    });
  }

  // POST /api/admin/balance-history/delete — Remove a manual log entry
  if (method === 'POST' && actionPath === 'balance-history/delete') {
    await ensureApiBalanceLogsTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const id = Number(body.id || 0);
    if (!id) return json({ success: false, message: 'অবৈধ আইডি।' }, 400);
    await env.DB.prepare("DELETE FROM api_balance_logs WHERE id = ? AND source = 'manual'").bind(id).run();
    return json({ success: true, message: 'ম্যানুয়াল এন্ট্রি মুছে ফেলা হয়েছে।' });
  }

  // POST /api/admin/auto-retry — Explicit trigger to retry all queued low-balance orders
  if (method === 'POST' && actionPath === 'auto-retry') {
    const retryRes = await autoRetryPendingApiOrders(env);
    return json({
      success: true,
      ...retryRes,
      message: retryRes.completed > 0
        ? `${retryRes.completed}টি পেন্ডিং অর্ডার স্বয়ংক্রিয়ভাবে API দিয়ে সম্পন্ন হয়েছে!`
        : 'এই মুহূর্তে কোনো অর্ডার অটো-কমপ্লিট হয়নি (API ব্যালেন্স বা পেন্ডিং কিউ চেক করুন)।'
    });
  }

  // GET /api/admin/transactions
  if (method === 'GET' && actionPath === 'transactions') {
    // Opportunistically retry waiting orders when admin opens/refreshes transactions
    await autoRetryPendingApiOrders(env).catch(() => {});

    const { results } = await env.DB.prepare(
      'SELECT trx_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status, api_response, created_at FROM transactions ORDER BY id DESC LIMIT 100'
    ).all();
    const transactions = (results || []).map(t => {
      const meta = safeParseJson(t.api_response);
      const isPending = t.status === 'Pending';
      const isDebit = t.tx_type === 'debit';
      const cat = String(t.category || '');
      const isShop = cat === 'shop';
      const isCodShop = isShop && (t.operator === 'Shop-COD' || meta?.payMethod === 'COD');
      const hasDispatch = Boolean(meta && meta.dispatch && meta.dispatch.apiEndpoint);
      const waitingForApiBalance = Boolean(isPending && isDebit && !isShop && meta?.waitingForApiBalance === true);
      return {
        id: t.trx_id,
        userName: t.user_name || 'গ্রাহক',
        userPhone: t.user_phone || '',
        number: t.target_number || t.user_phone || '-',
        operator: t.operator || 'All',
        category: cat,
        title: t.title || '',
        address: meta?.address ? String(meta.address) : '',
        payMethod: meta?.payMethod ? String(meta.payMethod) : (isCodShop ? 'COD' : isShop ? 'Wallet' : ''),
        isShop,
        isCodShop,
        waitingForApiBalance,
        txType: t.tx_type || 'debit',
        type: t.tx_type === 'credit' ? 'অ্যাড মানি' : isShop ? (isCodShop ? 'শপ (COD)' : 'শপ (ওয়ালেট)') : (cat || 'অর্ডার'),
        amount: Number(t.amount || 0),
        date: t.created_at,
        rawStatus: t.status,
        dispatchable: isPending && isDebit && !isShop && hasDispatch,
        canRefund: isDebit && !isCodShop && (t.status === 'Pending' || t.status === 'Processing' || t.status === 'Failed'),
        canComplete: isDebit && (t.status === 'Pending' || t.status === 'Processing'),
        lastError: meta?.lastError ? String(meta.lastError) : '',
        status: t.status === 'Completed' ? 'সফল' : t.status === 'Processing' ? 'প্রসেসিং...' : t.status === 'Pending' ? 'পেন্ডিং' : t.status === 'Rejected' ? (isCodShop ? 'বাতিল' : 'বাতিল (রিফান্ড)') : t.status
      };
    });
    return json({ success: true, transactions });
  }

  // POST /api/admin/transaction/dispatch — Manually dispatch a Pending order to SuccessTopUp API
  if (method === 'POST' && actionPath === 'transaction/dispatch') {
    const key = env.SUCCESSTOPUP_KEY || '';
    const secret = env.SUCCESSTOPUP_SECRET || '';
    if (!key || !secret || key.length < 8 || secret.length < 8) {
      return json({ success: false, message: 'API Account Key / Secret কনফিগার করা হয়নি।' }, 503);
    }

    const body = await request.json().catch(() => ({}));
    const trxId = String(body.id || '').trim();
    if (!trxId) return json({ success: false, message: 'Trx ID পাওয়া যায়নি।' }, 400);

    const row = await env.DB.prepare('SELECT * FROM transactions WHERE trx_id = ?').bind(trxId).first();
    if (!row) return json({ success: false, message: 'অর্ডার পাওয়া যায়নি।' }, 404);
    if (row.status !== 'Pending') {
      return json({ success: false, message: `এই অর্ডারটি ইতিমধ্যেই "${row.status}" অবস্থায় আছে।` }, 409);
    }
    if (row.tx_type !== 'debit' || row.category === 'shop') {
      return json({ success: false, message: 'এই অর্ডারটি API দিয়ে পাঠানো যাবে না।' }, 400);
    }

    const meta = safeParseJson(row.api_response) || {};
    const d = meta.dispatch;
    if (!d || !d.apiEndpoint) {
      return json({ success: false, message: 'এই অর্ডারের API পেলোড পাওয়া যায়নি।' }, 400);
    }

    const apiEndpoint = d.apiEndpoint === '/bill-pay' ? '/bill-pay' : '/recharge';
    let apiPayload = {
      successtopup_key: key,
      successtopup_secret: secret,
      trxid: row.trx_id
    };

    if (apiEndpoint === '/bill-pay') {
      apiPayload = {
        ...apiPayload,
        billOperator: d.billOperator,
        billNumber: d.billNumber,
        billAmount: Number(d.billAmount || row.amount),
        mobileNumber: d.mobileNumber,
        monthName: d.monthName,
        note: d.note || 'PayXGroup.com Bill Pay'
      };
    } else {
      apiPayload = {
        ...apiPayload,
        number: d.number,
        type: d.type || 'prepaid',
        operator: d.operator,
        amount: Number(d.amount || row.amount),
        ...(d.package_id ? { package_id: String(d.package_id) } : {})
      };
    }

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

    if (!apiOk) {
      const updatedMeta = {
        ...meta,
        lastError: String(apiData.message || 'API অর্ডার ব্যর্থ হয়েছে।').slice(0, 220),
        lastAttemptAt: new Date().toISOString()
      };
      await env.DB.prepare('UPDATE transactions SET api_response = ? WHERE trx_id = ? AND status = \'Pending\'')
        .bind(JSON.stringify(updatedMeta).slice(0, 950), trxId).run();
      await pushAdminNotification(env.DB, {
        eventType: 'tx_failed',
        severity: 'danger',
        title: '❌ ম্যানুয়াল ডিসপ্যাচ ব্যর্থ',
        message: `${row.user_name || 'গ্রাহক'} → ${row.target_number || ''} • ৳${Number(row.amount || 0)} • কারণ: ${String(apiData.message || 'API error').slice(0, 120)} • ID: ${trxId}`,
        trxId,
        userName: row.user_name || '',
        userPhone: row.user_phone || '',
        amount: Number(row.amount || 0),
        targetTab: 'transactions'
      });
      return json({
        success: false,
        message: apiData.message || 'API Account অর্ডারটি গ্রহণ করেনি। ব্যালেন্স চেক করে আবার চেষ্টা করুন অথবা রিফান্ড করুন।'
      }, 400);
    }

    // Atomically mark Completed & award spend/reward coins once
    const claim = await env.DB.prepare(
      "UPDATE transactions SET status = 'Completed', api_response = ? WHERE trx_id = ? AND status = 'Pending'"
    ).bind(JSON.stringify({ ...meta, dispatchedAt: new Date().toISOString(), upstream: apiData }).slice(0, 950), trxId).run();

    if (claim.meta?.changes && claim.meta.changes > 0 && row.user_id) {
      const amount = Number(row.amount || 0);
      const coinAdd = amount >= 312 ? 1 : 0;
      await env.DB.prepare(
        'UPDATE users SET lifetime_spend = lifetime_spend + ?, reward_coins = reward_coins + ? WHERE id = ?'
      ).bind(amount, coinAdd, row.user_id).run();
      await recordReferralRechargeSuccess(env.DB, row.user_id, amount, trxId, row.category);
    }

    await pushAdminNotification(env.DB, {
      eventType: row.category === 'recharge' ? 'recharge' : 'order',
      severity: 'success',
      title: '✅ ম্যানুয়াল ডিসপ্যাচ সফল',
      message: `${row.user_name || 'গ্রাহক'} → ${row.target_number || ''} • ৳${Number(row.amount || 0)} • ID: ${trxId}`,
      trxId,
      userName: row.user_name || '',
      userPhone: row.user_phone || '',
      amount: Number(row.amount || 0),
      targetTab: 'transactions'
    });

    return json({
      success: true,
      message: `API দিয়ে অর্ডার সফলভাবে সম্পন্ন হয়েছে! (${trxId})`
    });
  }

  // POST /api/admin/transaction/status — Manual Complete / Reject (with atomic refund protection!)
  if (method === 'POST' && actionPath === 'transaction/status') {
    const body = await request.json().catch(() => ({}));
    const trxId = String(body.id || '').trim();
    const rawTarget = String(body.status || '').trim();
    const newStatus = rawTarget === 'সফল' ? 'Completed' : rawTarget === 'বাতিল' ? 'Rejected' : rawTarget;
    if (!trxId || !['Completed', 'Rejected', 'Pending'].includes(newStatus)) {
      return json({ success: false, message: 'অবৈধ অর্ডার স্ট্যাটাস।' }, 400);
    }

    const row = await env.DB.prepare('SELECT * FROM transactions WHERE trx_id = ?').bind(trxId).first();
    if (!row) return json({ success: false, message: 'লেনদেন পাওয়া যায়নি।' }, 404);
    if (row.status === newStatus) {
      return json({ success: true, message: `অর্ডারটি আগে থেকেই "${rawTarget}" অবস্থায় আছে।` });
    }

    // Atomic state transition prevents double-refund / double-coin race conditions!
    const meta = safeParseJson(row.api_response) || {};
    const isCodShop = row.category === 'shop' && (row.operator === 'Shop-COD' || meta?.payMethod === 'COD');

    if ((row.status === 'Pending' || row.status === 'Processing' || row.status === 'Failed') && row.tx_type === 'debit' && newStatus === 'Rejected') {
      const claim = await env.DB.prepare(
        "UPDATE transactions SET status = 'Rejected' WHERE trx_id = ? AND status IN ('Pending', 'Processing', 'Failed')"
      ).bind(trxId).run();
      if (!claim.meta?.changes) {
        return json({ success: false, message: 'অর্ডারটি ইতিমধ্যেই অন্য অ্যাকশনে আপডেট হয়েছে।' }, 409);
      }
      if (!isCodShop && row.user_id) {
        const rfAmt = Number(row.amount || 0);
        await env.DB.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?')
          .bind(rfAmt, row.user_id).run();
        await ensureNotificationsTable(env.DB);
        await env.DB.prepare(
          'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
        ).bind(
          row.user_id,
          trxId,
          'Refunded',
          `💰 ৳${rfAmt} রিফান্ড হয়েছে`,
          `আপনার অর্ডার (${trxId}) বাতিল করা হয়েছে এবং ৳${rfAmt} আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে।`
        ).run().catch(() => {});
        await pushAdminNotification(env.DB, {
          eventType: 'tx_failed',
          severity: 'danger',
          title: '❌ অর্ডার বাতিল ও রিফান্ড',
          message: `${row.user_name || 'গ্রাহক'} • ৳${rfAmt} রিফান্ড হয়েছে • ID: ${trxId}`,
          trxId,
          userName: row.user_name || '',
          userPhone: row.user_phone || '',
          amount: rfAmt,
          targetTab: 'transactions'
        });
        return json({ success: true, refunded: true, message: `অর্ডার বাতিল করা হয়েছে এবং ৳${rfAmt} ইউজারের ওয়ালেটে রিফান্ড করা হয়েছে!` });
      }
      await pushAdminNotification(env.DB, {
        eventType: 'tx_failed',
        severity: 'danger',
        title: '❌ COD শপ অর্ডার বাতিল',
        message: `${row.user_name || 'গ্রাহক'} • ৳${Number(row.amount || 0)} • ID: ${trxId}`,
        trxId,
        userName: row.user_name || '',
        userPhone: row.user_phone || '',
        amount: Number(row.amount || 0),
        targetTab: 'shop'
      });
      return json({ success: true, refunded: false, message: `COD শপ অর্ডার (${trxId}) বাতিল করা হয়েছে!` });
    }

    if ((row.status === 'Pending' || row.status === 'Processing') && row.tx_type === 'debit' && newStatus === 'Completed') {
      const claim = await env.DB.prepare(
        "UPDATE transactions SET status = 'Completed' WHERE trx_id = ? AND status IN ('Pending', 'Processing')"
      ).bind(trxId).run();
      if (!claim.meta?.changes) {
        return json({ success: false, message: 'অর্ডারটি ইতিমধ্যেই অন্য অ্যাকশনে আপডেট হয়েছে।' }, 409);
      }
      if (row.user_id) {
        const amount = Number(row.amount || 0);
        const coinAdd = row.category !== 'shop' && amount >= 312 ? 1 : 0;
        await env.DB.prepare(
          'UPDATE users SET lifetime_spend = lifetime_spend + ?, reward_coins = reward_coins + ? WHERE id = ?'
        ).bind(amount, coinAdd, row.user_id).run();
        await recordReferralRechargeSuccess(env.DB, row.user_id, amount, trxId, row.category);
      }
      await pushAdminNotification(env.DB, {
        eventType: row.category === 'shop' ? 'shop_order' : (row.category === 'recharge' ? 'recharge' : 'order'),
        severity: 'success',
        title: '✅ অর্ডার ম্যানুয়ালি সফল করা হয়েছে',
        message: `${row.user_name || 'গ্রাহক'} • ৳${Number(row.amount || 0)} • ID: ${trxId}`,
        trxId,
        userName: row.user_name || '',
        userPhone: row.user_phone || '',
        amount: Number(row.amount || 0),
        targetTab: row.category === 'shop' ? 'shop' : 'transactions'
      });
      return json({ success: true, message: row.category === 'shop' ? `শপ অর্ডার (${trxId}) সফলভাবে সম্পন্ন করা হয়েছে!` : `অর্ডার ম্যানুয়ালি "সফল" হিসেবে সম্পন্ন করা হয়েছে!` });
    }

    await env.DB.prepare('UPDATE transactions SET status = ? WHERE trx_id = ?').bind(newStatus, trxId).run();
    return json({ success: true, message: `লেনদেন স্ট্যাটাস "${rawTarget}" করা হয়েছে!` });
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
      await recordReferralDeposit(env.DB, dep.user_id, dep.amount);
      await env.DB.prepare(
        `INSERT OR IGNORE INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status)
         VALUES (?, ?, ?, ?, ?, ?, 'deposit', ?, 'credit', ?, 'Completed')`
      ).bind(`DEP-${dep.trx_id}`, dep.user_id, dep.user_name, dep.user_phone, dep.sender_number || '', dep.method, `Deposit Approved (${dep.method}) — ${dep.trx_id}`, dep.amount).run();
      await pushAdminNotification(env.DB, {
        eventType: 'admin_balance',
        severity: 'success',
        title: `✅ ডিপোজিট অনুমোদিত (${dep.method})`,
        message: `${dep.user_name || 'গ্রাহক'} (${dep.user_phone || ''}) • ৳${dep.amount} • TrxID: ${dep.trx_id}`,
        trxId: dep.trx_id,
        userName: dep.user_name || '',
        userPhone: dep.user_phone || '',
        amount: Number(dep.amount || 0),
        targetTab: 'deposits'
      });
      return json({ success: true, message: 'ডিপোজিট অনুমোদিত এবং ইউজার ব্যালেন্সে যোগ করা হয়েছে!' });
    } else {
      await env.DB.prepare("UPDATE deposits SET status = 'Rejected', verified_by = 'Admin-Manual', updated_at = datetime('now') WHERE id = ?").bind(dep.id).run();
      await pushAdminNotification(env.DB, {
        eventType: 'tx_failed',
        severity: 'danger',
        title: `❌ ডিপোজিট বাতিল (${dep.method})`,
        message: `${dep.user_name || 'গ্রাহক'} (${dep.user_phone || ''}) • ৳${dep.amount} • TrxID: ${dep.trx_id}`,
        trxId: dep.trx_id,
        userName: dep.user_name || '',
        userPhone: dep.user_phone || '',
        amount: Number(dep.amount || 0),
        targetTab: 'deposits'
      });
      return json({ success: true, message: 'ডিপোজিট বাতিল করা হয়েছে!' });
    }
  }

  // GET /api/admin/settings
  if (method === 'GET' && actionPath === 'settings') {
    const s = await buildSettingsObject(env.DB);
    return json({
      success: true,
      settings: {
        ...s,
        serverName: s.siteName,
        helpline: s.whatsapp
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
    const updated = await buildSettingsObject(env.DB);
    return json({ success: true, message: 'সার্ভার সেটিংস D1 ডাটাবেসে সংরক্ষিত হয়েছে!', settings: updated });
  }

  // POST /api/admin/notice — Real D1 Notice & Marquee Control
  if (method === 'POST' && actionPath === 'notice') {
    const body = await request.json().catch(() => ({}));
    const pairs = [
      ['marqueeText', String(body.title ?? '').trim()],
      ['noticeBannerTitle', String(body.bannerTitle ?? '').trim()],
      ['noticeDetails', String(body.details ?? '').trim()],
      ['whatsapp', String(body.whatsapp ?? '').trim()]
    ];
    for (const [k, v] of pairs) {
      if (!v && k !== 'noticeDetails') continue;
      await env.DB.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
      ).bind(k, v).run();
    }
    return json({ success: true, message: 'নোটিশ সফলভাবে লাইভ ডাটাবেসে আপডেট হয়েছে!' });
  }

  // GET /api/admin/bundles
  if (method === 'GET' && actionPath === 'bundles') {
    await ensureCatalogSeeded(env.DB);
    const { results } = await env.DB.prepare(
      'SELECT id, op, title, price, validity, cashback, created_at FROM bundles ORDER BY created_at DESC'
    ).all();
    return json({
      success: true,
      bundles: (results || []).map(b => ({
        id: b.id,
        op: b.op,
        title: b.title,
        price: Number(b.price || 0),
        validity: b.validity || '৩০ দিন',
        cashback: b.cashback || ''
      }))
    });
  }

  // POST /api/admin/bundle/save
  if (method === 'POST' && actionPath === 'bundle/save') {
    const body = await request.json().catch(() => ({}));
    const title = String(body.title || '').trim();
    const price = parseFloat(body.price);
    if (!title || isNaN(price) || price <= 0) {
      return json({ success: false, message: 'সঠিক বান্ডেল টাইটেল ও মূল্য দিন।' }, 400);
    }
    const id = String(body.id || '').trim() || `b_${Date.now().toString(36)}`;
    const op = String(body.op || 'সকল অপারেটর').trim();
    const validity = String(body.validity || '৩০ দিন').trim();
    const cashback = String(body.cashback || '').trim();

    await env.DB.prepare(
      `INSERT INTO bundles (id, op, title, price, validity, cashback)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET op = excluded.op, title = excluded.title, price = excluded.price, validity = excluded.validity, cashback = excluded.cashback`
    ).bind(id, op, title, price, validity, cashback).run();
    return json({ success: true, message: 'বান্ডেল সফলভাবে লাইভ ডাটাবেসে সংরক্ষিত হয়েছে!', id });
  }

  // POST /api/admin/bundle/delete
  if (method === 'POST' && actionPath === 'bundle/delete') {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || '').trim();
    if (!id) return json({ success: false, message: 'বান্ডেল আইডি পাওয়া যায়নি।' }, 400);
    await env.DB.prepare('DELETE FROM bundles WHERE id = ?').bind(id).run();
    return json({ success: true, message: 'বান্ডেল লাইভ ডাটাবেস থেকে মুছে ফেলা হয়েছে!' });
  }

  // GET /api/admin/live-offers — Live Recharge Offers across Drive, Regular & D1 Bundles with Discounts
  if (method === 'GET' && actionPath === 'live-offers') {
    await ensureCatalogSeeded(env.DB);
    const normOp = (op) => {
      const c = String(op || '').trim().toUpperCase();
      if (c === 'RB' || c === 'ROBI') return 'Robi';
      if (c === 'AT' || c === 'AIRTEL') return 'Airtel';
      if (c === 'TT' || c === 'TELETALK') return 'TT';
      if (c === 'BL' || c === 'BANGLALINK') return 'BL';
      if (c === 'SK' || c === 'SKITTO') return 'Skitto';
      if (c === 'GP' || c === 'GRAMEENPHONE') return 'GP';
      return op ? String(op).trim() : 'All';
    };
    const extractDur = (item) => {
      if (item.duration) return String(item.duration);
      const m = String(item.title || '').match(/(\d+)\s*(Days?|Hours?|Months?|দিন|ঘন্টা)/i);
      if (m) {
        const unit = /hour|ঘন্টা/i.test(m[2]) ? 'ঘণ্টা' : /month/i.test(m[2]) ? 'মাস' : 'দিন';
        return `${m[1]} ${unit}`;
      }
      return '৩০ দিন';
    };
    const fetchStuOffers = async (type) => {
      if (!env.SUCCESSTOPUP_KEY || !env.SUCCESSTOPUP_SECRET) return { ok: false, items: [], error: 'API Account সেট করা হয়নি' };
      const upstream = await fetch(`${STU_BASE_URL}/drives`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          successtopup_key: env.SUCCESSTOPUP_KEY,
          successtopup_secret: env.SUCCESSTOPUP_SECRET,
          operator: 'ALL',
          type
        })
      });
      const data = await upstream.json().catch(() => ({ result: false }));
      if (!upstream.ok || !data || !Array.isArray(data.drives)) {
        return { ok: false, items: [], message: '', error: data?.message || `${type} অফার লোড করা যায়নি` };
      }
      return { ok: true, items: data.drives, message: String(data.message || ''), error: '' };
    };

    const [driveRes, regRes, bundlesRes, discounts] = await Promise.all([
      fetchStuOffers('drive').catch(e => ({ ok: false, items: [], message: '', error: e.message || 'Drive fetch error' })),
      fetchStuOffers('regular').catch(e => ({ ok: false, items: [], message: '', error: e.message || 'Regular fetch error' })),
      env.DB.prepare('SELECT id, op, title, price, validity, cashback FROM bundles ORDER BY created_at DESC').all(),
      getOfferDiscounts(env.DB)
    ]);

    const warnings = [];
    if (!driveRes.ok && driveRes.error) warnings.push(`Drive: ${driveRes.error}`);
    else if (driveRes.ok && driveRes.items.length === 0) {
      const dm = /friday/i.test(driveRes.message)
        ? 'আজ শুক্রবার — ড্রাইভ অফার সাময়িকভাবে বন্ধ আছে (শনি–বৃহস্পতি সকাল ১০টা – রাত ১০টা চালু)।'
        : (driveRes.message || 'এই মুহূর্তে কোনো ড্রাইভ অফার চালু নেই।');
      warnings.push(`Drive: ${dm}`);
    }
    if (!regRes.ok && regRes.error) warnings.push(`Regular: ${regRes.error}`);

    const computeFinal = (basePrice, rule) => {
      if (!rule || !basePrice) return { finalPrice: basePrice, discountAmount: 0, markupAmount: 0, discountLabel: '' };
      const val = Math.max(0, Number(rule.value || 0));
      let finalPrice = basePrice;
      let label = '';
      if (rule.type === 'percent' && val > 0) {
        const pct = Math.min(90, Math.round(val * 100) / 100);
        const dAmt = Math.round(basePrice * (pct / 100) * 100) / 100;
        finalPrice = Math.max(1, Math.round((basePrice - dAmt) * 100) / 100);
        label = `-${pct}%`;
      } else if (rule.type === 'flat' && val > 0) {
        const flat = Math.round(val * 100) / 100;
        finalPrice = Math.max(1, Math.round((basePrice - flat) * 100) / 100);
        label = `-৳${flat}`;
      } else if (rule.type === 'markup_percent' && val > 0) {
        const pct = Math.min(500, Math.round(val * 100) / 100);
        const mAmt = Math.round(basePrice * (pct / 100) * 100) / 100;
        finalPrice = Math.round((basePrice + mAmt) * 100) / 100;
        label = `+${pct}%`;
      } else if (rule.type === 'markup_flat' && val > 0) {
        const flat = Math.min(50000, Math.round(val * 100) / 100);
        finalPrice = Math.round((basePrice + flat) * 100) / 100;
        label = `+৳${flat}`;
      } else if (rule.type === 'custom' && val >= 1) {
        finalPrice = Math.min(500000, Math.round(val * 100) / 100);
        const diff = Math.round((finalPrice - basePrice) * 100) / 100;
        label = diff < 0 ? `-৳${Math.abs(diff)}` : (diff > 0 ? `+৳${diff}` : '');
      }
      return {
        finalPrice,
        discountAmount: finalPrice < basePrice ? Math.max(0, Math.round((basePrice - finalPrice) * 100) / 100) : 0,
        markupAmount: finalPrice > basePrice ? Math.max(0, Math.round((finalPrice - basePrice) * 100) / 100) : 0,
        discountLabel: label
      };
    };

    const offers = [];
    driveRes.items.forEach((d, i) => {
      const id = String(d.package_id || d.driveId || d.id || `d_${i}`).trim();
      const offerKey = `drive:${id}`;
      const regularPrice = Number(d.regularPrice || d.regular_price || d.price || d.amount || 0);
      const commission = Number(d.commission || d.cashback || 0);
      const basePrice = Number(d.offerPrice || d.offer_price || (commission > 0 && regularPrice > commission ? regularPrice - commission : regularPrice));
      const rule = discounts[offerKey] || null;
      const calc = computeFinal(basePrice, rule);
      offers.push({
        offerKey,
        id,
        category: 'drive',
        productType: 'drive',
        operator: normOp(d.operator || d.op),
        title: String(d.title || d.name || 'Drive Offer'),
        validity: extractDur(d),
        regularPrice,
        basePrice,
        cashback: Math.max(0, commission || (regularPrice - basePrice)),
        discount: rule,
        finalPrice: calc.finalPrice,
        discountAmount: calc.discountAmount,
        markupAmount: calc.markupAmount,
        discountLabel: calc.discountLabel
      });
    });

    regRes.items.forEach((p, i) => {
      const id = String(p.driveId || p.id || `r_${i}`).trim();
      const offerKey = `regular:${id}`;
      const basePrice = Number(p.price || p.offerPrice || p.amount || 0);
      const rule = discounts[offerKey] || null;
      const calc = computeFinal(basePrice, rule);
      offers.push({
        offerKey,
        id,
        category: 'regular',
        productType: String(p.product_type || 'regular').toLowerCase(),
        operator: normOp(p.operator || p.op),
        title: String(p.title || p.name || 'Regular Pack'),
        validity: extractDur(p),
        regularPrice: basePrice,
        basePrice,
        cashback: Math.max(0, Number(p.commission || 0)),
        discount: rule,
        finalPrice: calc.finalPrice,
        discountAmount: calc.discountAmount,
        markupAmount: calc.markupAmount,
        discountLabel: calc.discountLabel
      });
    });

    (bundlesRes.results || []).forEach(b => {
      const id = String(b.id).trim();
      const offerKey = `bundle:${id}`;
      const basePrice = Number(b.price || 0);
      const rule = discounts[offerKey] || null;
      const calc = computeFinal(basePrice, rule);
      offers.push({
        offerKey,
        id,
        category: 'bundle',
        productType: 'bundle',
        operator: normOp(b.op),
        title: String(b.title || 'Bundle Offer'),
        validity: String(b.validity || '৩০ দিন'),
        regularPrice: basePrice,
        basePrice,
        cashbackText: String(b.cashback || ''),
        cashback: 0,
        discount: rule,
        finalPrice: calc.finalPrice,
        discountAmount: calc.discountAmount,
        markupAmount: calc.markupAmount,
        discountLabel: calc.discountLabel
      });
    });

    const summary = {
      total: offers.length,
      driveCount: driveRes.items.length,
      regularCount: regRes.items.length,
      bundleCount: (bundlesRes.results || []).length,
      discountedCount: offers.filter(o => o.discountAmount > 0 || o.markupAmount > 0).length
    };

    return json({ success: true, offers, discounts, summary, warnings });
  }

  // POST /api/admin/offer-discounts/save — Single / Multiple / All offer price adjustment (discount, markup, or custom price) in D1 settings
  if (method === 'POST' && actionPath === 'offer-discounts/save') {
    const body = await request.json().catch(() => ({}));
    const rawKeys = Array.isArray(body.keys) ? body.keys : (body.key ? [body.key] : []);
    const keys = [...new Set(rawKeys.map(k => String(k || '').trim()).filter(k => /^(drive|regular|bundle):[A-Za-z0-9_.:-]{1,80}$/.test(k)))].slice(0, 2000);
    const mode = String(body.mode || 'set').toLowerCase();

    if (keys.length === 0) {
      return json({ success: false, message: 'কমপক্ষে ১টি সঠিক অফার সিলেক্ট করুন!' }, 400);
    }

    const current = { ...(await getOfferDiscounts(env.DB)) };

    if (mode === 'clear') {
      let removed = 0;
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(current, k)) {
          delete current[k];
          removed++;
        }
      }
      await env.DB.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('offer_discounts', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
      ).bind(JSON.stringify(current)).run();
      return json({
        success: true,
        discounts: current,
        count: removed,
        message: `${removed}টি অফারের মূল্য পরিবর্তন সফলভাবে রিসেট করা হয়েছে!`
      });
    }

    const allowedTypes = ['percent', 'flat', 'markup_percent', 'markup_flat', 'custom'];
    const type = allowedTypes.includes(String(body.type || '')) ? String(body.type) : 'percent';
    const rawVal = parseFloat(body.value);
    if (isNaN(rawVal) || rawVal <= 0 || (type === 'custom' && rawVal < 1)) {
      return json({ success: false, message: 'সঠিক মূল্য/মান দিন!' }, 400);
    }
    const value = type === 'percent'
      ? Math.min(90, Math.round(rawVal * 100) / 100)
      : (type === 'markup_percent'
        ? Math.min(500, Math.round(rawVal * 100) / 100)
        : (type === 'custom'
          ? Math.min(500000, Math.round(rawVal * 100) / 100)
          : Math.min(50000, Math.round(rawVal * 100) / 100)));
    const updatedAt = new Date().toISOString();

    for (const k of keys) {
      current[k] = { type, value, updatedAt };
    }

    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('offer_discounts', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify(current)).run();

    const lbl = type === 'percent' ? `-${value}% ছাড়`
      : (type === 'flat' ? `-৳${value} ছাড়`
      : (type === 'markup_percent' ? `+${value}% বৃদ্ধি`
      : (type === 'markup_flat' ? `+৳${value} বৃদ্ধি`
      : `কাস্টম ৳${value}`)));
    return json({
      success: true,
      discounts: current,
      count: keys.length,
      message: `${keys.length}টি অফারে (${lbl}) সফলভাবে সেট হয়েছে!`
    });
  }

  // GET /api/admin/slides — Live Hero Auto-Slider slides
  if (method === 'GET' && actionPath === 'slides') {
    const slides = await getHeroSlides(env.DB);
    return json({ success: true, slides });
  }

  // POST /api/admin/slides/save — Save full ordered Hero Auto-Slider slides to D1 settings
  if (method === 'POST' && actionPath === 'slides/save') {
    const body = await request.json().catch(() => ({}));
    const rawList = Array.isArray(body.slides) ? body.slides : [];
    const cleaned = rawList.slice(0, 12).map((s, idx) => ({
      id: String(s.id || `s_${Date.now().toString(36)}_${idx}`).slice(0, 40),
      badge: String(s.badge || '').trim().slice(0, 60),
      title: String(s.title || '').trim().slice(0, 120),
      sub: String(s.sub || '').trim().slice(0, 160),
      cta: String(s.cta || 'বিস্তারিত →').trim().slice(0, 50),
      srv: String(s.srv || 'mobile').trim().slice(0, 30),
      emoji: String(s.emoji || '✨').trim().slice(0, 16),
      imageUrl: /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(String(s.imageUrl || '')) && String(s.imageUrl).length <= 260000
        ? String(s.imageUrl)
        : '',
      active: s.active !== false
    })).filter(s => s.title.length > 0);

    if (cleaned.length === 0) {
      return json({ success: false, message: 'কমপক্ষে ১টি স্লাইড থাকতে হবে!' }, 400);
    }

    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('hero_slides', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify(cleaned)).run();

    return json({ success: true, slides: cleaned, message: 'অটো স্লাইডার সফলভাবে লাইভ ডাটাবেসে সংরক্ষিত হয়েছে!' });
  }

  // GET /api/admin/shop-orders — Dedicated Customer's Orders view for Shop
  if (method === 'GET' && actionPath === 'shop-orders') {
    await ensureUserAvatarColumn(env.DB);
    const { results } = await env.DB.prepare(
      `SELECT t.trx_id, t.user_id, t.user_name, t.user_phone, t.target_number, t.operator, t.title, t.amount, t.status, t.api_response, t.created_at,
              u.avatar_url AS user_avatar, u.is_vip AS user_is_vip, u.vip_expires_at AS user_vip_expires_at
       FROM transactions t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.category = 'shop'
       ORDER BY t.id DESC LIMIT 200`
    ).all();

    const orders = (results || []).map(t => {
      const meta = safeParseJson(t.api_response) || {};
      const isCod = t.operator === 'Shop-COD' || meta.payMethod === 'COD';
      const normStatus = t.status === 'Pending'
        ? 'Order Pending'
        : ((t.status === 'Completed' || t.status === 'Assign For Delivery') ? 'Delivered' : t.status);
      // Recover VIP discount & clean product info from title if legacy row JSON was truncated
      let discAmt = Number(meta.discountAmount || 0);
      if (!discAmt && t.title) {
        const vm = String(t.title).match(/VIP[^\]]*?-\s*৳\s*([0-9]+(?:\.[0-9]+)?)/i);
        if (vm) discAmt = parseFloat(vm[1]) || 0;
      }
      const amtNum = Number(t.amount || 0);
      const origTotal = Number(meta.originalTotal || (discAmt > 0 ? Math.round((amtNum + discAmt) * 100) / 100 : amtNum));
      let itemsList = Array.isArray(meta.items) ? meta.items : [];
      if (!itemsList.length && t.title) {
        const cleanTitle = String(t.title).replace(/^Shop Order\s*\([^)]*\):\s*/i, '').replace(/\s*\[VIP[^\]]*\]/i, '').trim();
        if (cleanTitle) {
          itemsList = cleanTitle.split(',').map(part => {
            const m = part.trim().match(/^(.+?)\s*[×x]\s*(\d+)$/);
            return m ? { name: m[1].trim(), qty: Number(m[2]) || 1 } : { name: part.trim(), qty: 1 };
          }).filter(it => it.name);
        }
      }
      const rawAddr = meta.address ? String(meta.address) : '';
      const addrParts = rawAddr ? rawAddr.split(',').map(s => s.trim()).filter(Boolean) : [];
      const street = meta.street ? String(meta.street) : (addrParts.length >= 3 ? addrParts.slice(0, -2).join(', ') : (addrParts[0] || ''));
      const thana = meta.thana ? String(meta.thana) : (addrParts.length >= 3 ? addrParts[addrParts.length - 2] : (addrParts[1] || ''));
      const city = meta.city ? String(meta.city) : (addrParts.length >= 2 ? addrParts[addrParts.length - 1] : '');
      return {
        id: t.trx_id,
        userId: t.user_id,
        userAvatar: t.user_avatar || '',
        isVipUser: isUserVipActive({ is_vip: t.user_is_vip, vip_expires_at: t.user_vip_expires_at }) || discAmt > 0,
        customerName: t.user_name || 'Customer',
        userPhone: t.user_phone || '',
        deliveryPhone: t.target_number || t.user_phone || '',
        address: rawAddr,
        street,
        thana,
        city,
        payMethod: meta.payMethod ? String(meta.payMethod) : (isCod ? 'COD' : 'Wallet'),
        isCod,
        items: itemsList,
        title: t.title || '',
        amount: amtNum,
        originalTotal: origTotal,
        discountAmount: discAmt,
        status: normStatus,
        lastNote: meta.lastNote ? String(meta.lastNote) : '',
        statusHistory: Array.isArray(meta.statusHistory) ? meta.statusHistory : [],
        createdAt: t.created_at
      };
    });

    const summary = {
      total: orders.length,
      pending: orders.filter(o => o.status === 'Order Pending').length,
      inProcess: orders.filter(o => o.status === 'Order In Process').length,
      inTransit: orders.filter(o => o.status === 'Order In Transit').length,
      delivered: orders.filter(o => o.status === 'Delivered').length,
      rejected: orders.filter(o => o.status === 'Rejected').length
    };
    return json({ success: true, orders, summary });
  }

  // POST /api/admin/shop-order/status — Update shop order status (3 stages + cancel) & push real user notification!
  if (method === 'POST' && actionPath === 'shop-order/status') {
    const body = await request.json().catch(() => ({}));
    const trxId = String(body.id || '').trim();
    const newStatus = String(body.status || '').trim();
    const note = String(body.note || '').trim().slice(0, 180);
    const allowed = ['Order In Process', 'Order In Transit', 'Delivered', 'Rejected'];
    if (!trxId || !allowed.includes(newStatus)) {
      return json({ success: false, message: 'সঠিক অর্ডার আইডি ও স্ট্যাটাস নির্বাচন করুন।' }, 400);
    }

    const row = await env.DB.prepare("SELECT * FROM transactions WHERE trx_id = ? AND category = 'shop'").bind(trxId).first();
    if (!row) return json({ success: false, message: 'শপ অর্ডার পাওয়া যায়নি।' }, 404);
    if (row.status === 'Rejected' && newStatus !== 'Rejected') {
      return json({ success: false, message: 'বাতিল হওয়া অর্ডারের স্ট্যাটাস পরিবর্তন করা যাবে না।' }, 409);
    }

    const meta = safeParseJson(row.api_response) || {};
    const isCod = row.operator === 'Shop-COD' || meta.payMethod === 'COD';
    const history = Array.isArray(meta.statusHistory) ? [...meta.statusHistory] : [];
    const nowIso = new Date().toISOString();
    history.push({ status: newStatus, at: nowIso, note });

    let refunded = false;
    if (newStatus === 'Rejected' && row.status !== 'Rejected' && row.status !== 'Delivered' && row.status !== 'Completed') {
      const claim = await env.DB.prepare(
        "UPDATE transactions SET status = 'Rejected', api_response = ? WHERE trx_id = ? AND category = 'shop' AND status NOT IN ('Rejected', 'Delivered', 'Completed')"
      ).bind(JSON.stringify({ ...meta, lastNote: note, statusHistory: history.slice(-8) }), trxId).run();
      if (!claim.meta?.changes) {
        return json({ success: false, message: 'অর্ডারটি ইতিমধ্যেই আপডেট হয়েছে।' }, 409);
      }
      if (!isCod && row.user_id) {
        await env.DB.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?')
          .bind(Number(row.amount || 0), row.user_id).run();
        refunded = true;
      }
    } else {
      const deliveredCounted = Boolean(meta.deliveredCounted);
      const nextMeta = {
        ...meta,
        lastNote: note,
        statusHistory: history.slice(-8),
        deliveredCounted: deliveredCounted || newStatus === 'Delivered'
      };
      await env.DB.prepare(
        "UPDATE transactions SET status = ?, api_response = ? WHERE trx_id = ? AND category = 'shop'"
      ).bind(newStatus, JSON.stringify(nextMeta), trxId).run();

      if (newStatus === 'Delivered' && !deliveredCounted && row.user_id) {
        await env.DB.prepare('UPDATE users SET lifetime_spend = lifetime_spend + ? WHERE id = ?')
          .bind(Number(row.amount || 0), row.user_id).run();
      }
    }

    // Push real-time notification into user_notifications D1 table!
    let notified = false;
    if (row.user_id) {
      await ensureNotificationsTable(env.DB);
      const notif = buildShopNotificationContent(trxId, newStatus, note + (refunded ? ` (৳${Number(row.amount || 0)} ওয়ালেটে রিফান্ড করা হয়েছে)` : ''));
      await env.DB.prepare(
        'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
      ).bind(row.user_id, trxId, newStatus, notif.title, notif.message).run();
      notified = true;
    }

    await pushAdminNotification(env.DB, {
      eventType: newStatus === 'Rejected' ? 'tx_failed' : 'shop_order',
      severity: newStatus === 'Rejected' ? 'danger' : (newStatus === 'Delivered' ? 'success' : 'info'),
      title: newStatus === 'Rejected' ? '❌ শপ অর্ডার বাতিল' : `📦 শপ অর্ডার: ${newStatus}`,
      message: `${row.user_name || 'Customer'} • ৳${Number(row.amount || 0)}${refunded ? ' (রিফান্ড হয়েছে)' : ''} • ID: ${trxId}`,
      trxId,
      userName: row.user_name || '',
      userPhone: row.user_phone || '',
      amount: Number(row.amount || 0),
      targetTab: 'shop'
    });

    return json({
      success: true,
      status: newStatus,
      notified,
      refunded,
      message: refunded
        ? `অর্ডার বাতিল, ৳${Number(row.amount || 0)} রিফান্ড ও ইউজারকে নোটিফিকেশন পাঠানো হয়েছে!`
        : `স্ট্যাটাস "${newStatus}" আপডেট হয়েছে এবং ইউজারের নোটিফিকেশনে পাঠানো হয়েছে!`
    });
  }

  // GET /api/admin/products
  if (method === 'GET' && actionPath === 'products') {
    await ensureCatalogSeeded(env.DB);
    await ensureProductImageColumn(env.DB);
    const [{ results }, shopDiscounts] = await Promise.all([
      env.DB.prepare(
        'SELECT id, name, category, emoji, image_url, description, price, stock, created_at FROM products ORDER BY created_at DESC'
      ).all(),
      getShopProductDiscounts(env.DB)
    ]);
    const products = (results || []).map(p => ({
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
    return json({ success: true, products, shopProductDiscounts: shopDiscounts, categories: ['Physical Product', 'Digital Product'] });
  }

  // POST /api/admin/product/discounts — Set/clear % discount on single, multiple, or all shop products
  if (method === 'POST' && actionPath === 'product/discounts') {
    const body = await request.json().catch(() => ({}));
    const rawIds = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
    const ids = [...new Set(rawIds.map(x => String(x || '').trim()).filter(Boolean))];
    if (!ids.length) {
      return json({ success: false, message: 'অন্তত ১টি প্রোডাক্ট নির্বাচন করুন।' }, 400);
    }
    const rawPct = Number(body.discountPercent ?? 0);
    if (!Number.isFinite(rawPct) || rawPct < 0 || rawPct > 90) {
      return json({ success: false, message: 'ডিসকাউন্ট ০% থেকে ৯০% এর মধ্যে হতে হবে।' }, 400);
    }
    const pct = Math.round(rawPct * 100) / 100;
    const current = { ...(await getShopProductDiscounts(env.DB)) };
    for (const id of ids) {
      if (pct <= 0) delete current[id];
      else current[id] = pct;
    }
    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('shop_product_discounts', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify(current)).run();

    return json({
      success: true,
      shopProductDiscounts: current,
      updatedCount: ids.length,
      discountPercent: pct,
      message: pct > 0
        ? `${ids.length}টি প্রোডাক্টে ${pct}% ডিসকাউন্ট সফলভাবে সেট হয়েছে!`
        : `${ids.length}টি প্রোডাক্টের ডিসকাউন্ট সরানো হয়েছে!`
    });
  }

  // POST /api/admin/product/save
  if (method === 'POST' && actionPath === 'product/save') {
    await ensureProductImageColumn(env.DB);
    const body = await request.json().catch(() => ({}));
    const name = String(body.name || '').trim();
    const price = parseFloat(body.price);
    if (!name || isNaN(price) || price <= 0) {
      return json({ success: false, message: 'সঠিক প্রোডাক্ট নাম ও মূল্য দিন।' }, 400);
    }
    const id = String(body.id || '').trim() || `p_${Date.now().toString(36)}`;
    const rawCat = String(body.category || 'Physical Product').trim();
    const category = rawCat === 'Digital Product' ? 'Digital Product' : 'Physical Product';
    const emoji = String(body.emoji || '📦').trim().slice(0, 12);
    const stock = Math.max(0, parseInt(body.stock ?? 0, 10) || 0);
    const rawImg = String(body.imageUrl || '').trim();
    const description = String(body.description || '').trim().slice(0, 3000);
    if (rawImg) {
      if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(rawImg)) {
        return json({ success: false, message: 'শুধুমাত্র JPG, PNG বা WEBP ছবি আপলোড করুন!' }, 400);
      }
      if (rawImg.length > 350000) {
        return json({ success: false, message: 'ছবির সাইজ বেশি বড়! ছোট ছবি নির্বাচন করুন।' }, 413);
      }
    }

    await env.DB.prepare(
      `INSERT INTO products (id, name, category, emoji, image_url, description, price, stock)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category, emoji = excluded.emoji, image_url = excluded.image_url, description = excluded.description, price = excluded.price, stock = excluded.stock`
    ).bind(id, name, category, emoji, rawImg, description, price, stock).run();
    return json({ success: true, message: 'প্রোডাক্ট সফলভাবে লাইভ ডাটাবেসে সংরক্ষিত হয়েছে!', id });
  }

  // POST /api/admin/product/delete
  if (method === 'POST' && actionPath === 'product/delete') {
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || '').trim();
    if (!id) return json({ success: false, message: 'প্রোডাক্ট আইডি পাওয়া যায়নি।' }, 400);
    await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
    return json({ success: true, message: 'প্রোডাক্ট লাইভ ডাটাবেস থেকে মুছে ফেলা হয়েছে!' });
  }

  // GET /api/admin/tutorials — List all tutorial videos
  if (method === 'GET' && actionPath === 'tutorials') {
    await ensureTutorialsTable(env.DB);
    const { results } = await env.DB.prepare(
      'SELECT id, category, title, description, video_url, sort_order, active, created_at FROM tutorials ORDER BY sort_order ASC, created_at DESC'
    ).all();
    return json({
      success: true,
      tutorials: (results || []).map(t => ({
        id: t.id,
        category: t.category || 'general',
        title: t.title || '',
        description: t.description || '',
        videoUrl: t.video_url || '',
        sortOrder: Number(t.sort_order || 0),
        active: Number(t.active ?? 1) === 1,
        createdAt: t.created_at
      }))
    });
  }

  // POST /api/admin/tutorial/save — Create or update tutorial video (YouTube/Drive/Vimeo/MP4 URL or small upload)
  if (method === 'POST' && actionPath === 'tutorial/save') {
    await ensureTutorialsTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const title = String(body.title || '').trim().slice(0, 140);
    const videoUrl = String(body.videoUrl || '').trim();
    const description = String(body.description || '').trim().slice(0, 600);
    const allowedCats = ['add_money', 'refer', 'recharge', 'shop', 'general'];
    const category = allowedCats.includes(String(body.category || '')) ? String(body.category) : 'general';
    const sortOrder = Math.max(0, Math.min(999, parseInt(body.sortOrder ?? 0, 10) || 0));
    const active = body.active === false ? 0 : 1;

    if (!title) {
      return json({ success: false, message: 'টিউটোরিয়ালের শিরোনাম লিখুন!' }, 400);
    }
    if (!isValidTutorialVideoUrl(videoUrl)) {
      return json({
        success: false,
        message: 'সঠিক ভিডিও লিংক (YouTube / Google Drive / MP4 URL) দিন অথবা ছোট ভিডিও ফাইল (সর্বোচ্চ ~850KB) আপলোড করুন।'
      }, 400);
    }

    const id = String(body.id || '').trim() || `tut_${Date.now().toString(36)}`;
    await env.DB.prepare(
      `INSERT INTO tutorials (id, category, title, description, video_url, sort_order, active)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET category = excluded.category, title = excluded.title, description = excluded.description, video_url = excluded.video_url, sort_order = excluded.sort_order, active = excluded.active`
    ).bind(id, category, title, description, videoUrl, sortOrder, active).run();

    return json({ success: true, id, message: 'টিউটোরিয়াল ভিডিও সফলভাবে সংরক্ষিত হয়েছে!' });
  }

  // POST /api/admin/tutorial/delete — Delete tutorial video
  if (method === 'POST' && actionPath === 'tutorial/delete') {
    await ensureTutorialsTable(env.DB);
    const body = await request.json().catch(() => ({}));
    const id = String(body.id || '').trim();
    if (!id) return json({ success: false, message: 'টিউটোরিয়াল আইডি পাওয়া যায়নি।' }, 400);
    await env.DB.prepare('DELETE FROM tutorials WHERE id = ?').bind(id).run();
    return json({ success: true, message: 'টিউটোরিয়াল ভিডিও মুছে ফেলা হয়েছে!' });
  }

  // GET /api/admin/refer-config — Load editable Refer Card & All-Services Refer texts/emojis
  if (method === 'GET' && actionPath === 'refer-config') {
    const referConfig = await getReferConfig(env.DB);
    return json({ success: true, referConfig, defaults: DEFAULT_REFER_CONFIG });
  }

  // POST /api/admin/refer-config/save — Save editable Refer UI texts & emojis to D1 settings
  if (method === 'POST' && actionPath === 'refer-config/save') {
    const body = await request.json().catch(() => ({}));
    if (body.reset === true) {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'refer_config'").run();
      return json({
        success: true,
        referConfig: { ...DEFAULT_REFER_CONFIG },
        message: 'রেফার কার্ড ও সকল সেবার রেফার অপশন ডিফল্টে রিসেট হয়েছে!'
      });
    }
    const cleanStr = (k, maxLen = 120) => String(body[k] !== undefined ? body[k] : DEFAULT_REFER_CONFIG[k] || '').trim().slice(0, maxLen);
    const cleaned = {
      tileActive: body.tileActive !== false,
      tileEmoji: cleanStr('tileEmoji', 16),
      tileLabel: cleanStr('tileLabel', 40) || DEFAULT_REFER_CONFIG.tileLabel,
      profileActive: body.profileActive !== false,
      profileEmoji: cleanStr('profileEmoji', 16),
      profileTitle: cleanStr('profileTitle', 60) || DEFAULT_REFER_CONFIG.profileTitle,
      profileBadge: cleanStr('profileBadge', 50),
      profileStep1: cleanStr('profileStep1', 40),
      profileStep2: cleanStr('profileStep2', 40),
      profileStep3: cleanStr('profileStep3', 40),
      profileCta: cleanStr('profileCta', 30) || DEFAULT_REFER_CONFIG.profileCta,
      homeActive: body.homeActive !== false,
      homeEmoji: cleanStr('homeEmoji', 16),
      homeTitle: cleanStr('homeTitle', 60) || DEFAULT_REFER_CONFIG.homeTitle,
      homeDesc: cleanStr('homeDesc', 140),
      sidebarDesc: cleanStr('sidebarDesc', 140),
      homeCta: cleanStr('homeCta', 40) || DEFAULT_REFER_CONFIG.homeCta,
      modalEmoji: cleanStr('modalEmoji', 16),
      modalTitle: cleanStr('modalTitle', 60) || DEFAULT_REFER_CONFIG.modalTitle,
      modalSubtitle: cleanStr('modalSubtitle', 140),
      step1Pct: cleanStr('step1Pct', 16),
      step1Label: cleanStr('step1Label', 40),
      step2Pct: cleanStr('step2Pct', 16),
      step2Label: cleanStr('step2Label', 40),
      step3Pct: cleanStr('step3Pct', 16),
      step3Label: cleanStr('step3Label', 50),
      linkHeading: cleanStr('linkHeading', 60),
      copyBtnText: cleanStr('copyBtnText', 40),
      shareBtnText: cleanStr('shareBtnText', 40)
    };
    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('refer_config', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify(cleaned)).run();
    return json({
      success: true,
      referConfig: cleaned,
      message: 'রেফার কার্ড ও সকল সেবার রেফার অপশন সফলভাবে লাইভ আপডেট হয়েছে!'
    });
  }

  // GET /api/admin/sms-payments — Diagnostic view of recent SMS webhooks received in D1
  if (method === 'GET' && actionPath === 'sms-payments') {
    const [{ results }, lastHitRow] = await Promise.all([
      env.DB.prepare(
        'SELECT id, method, sender_number, trx_id, amount, raw_sms, used, used_by_deposit, received_at FROM sms_payments ORDER BY id DESC LIMIT 20'
      ).all(),
      env.DB.prepare("SELECT value FROM settings WHERE key = 'last_webhook_hit'").first()
    ]);
    return json({
      success: true,
      count: (results || []).length,
      lastWebhookHit: safeParseJson(lastHitRow?.value) || null,
      smsPayments: results || []
    });
  }

  // GET /api/admin/webhook-info
  if (method === 'GET' && actionPath === 'webhook-info') {
    const origin = new URL(request.url).origin || 'https://playxgroup.com';
    return json({
      success: true,
      webhookUrl: `${origin}/api/payment/webhook`,
      configured: Boolean(env.PAYMENT_WEBHOOK_SECRET)
    });
  }

  return json({ success: false, message: 'Admin API route not found' }, 404);
}
