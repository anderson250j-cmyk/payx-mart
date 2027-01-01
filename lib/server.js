// Shared server-side helpers for Cloudflare Pages Functions (PayXGroup.com)

export const ADMIN_COOKIE = 'payx_adm_session';
export const USER_COOKIE = 'payx_user_session';
export const DEVICE_COOKIE = 'payx_dev_lock';
export const SESSION_TTL_SEC = 12 * 60 * 60; // 12h admin
export const USER_TTL_SEC = 7 * 24 * 60 * 60; // 7d user
export const DEVICE_COOKIE_TTL_SEC = 400 * 24 * 60 * 60; // 400d browser max

export function json(data, status = 200, extraHeaders = {}, cookies = []) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders
  });
  for (const c of cookies) {
    if (c) headers.append('Set-Cookie', c);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function toHex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

export async function sha256Hex(input) {
  const enc = new TextEncoder().encode(String(input));
  const digest = await crypto.subtle.digest('SHA-256', enc);
  return toHex(digest);
}

export async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(sig);
}

function base64UrlEncode(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return atob(s);
}

export async function signToken(secret, payload) {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = await hmacHex(secret, encoded);
  return `${encoded}.${sig}`;
}

export async function verifyToken(request, cookieName, secret, bindUa = true) {
  if (!secret || secret.length < 32) return null;
  const token = getCookie(request, cookieName);
  if (!token || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expected = await hmacHex(secret, encoded);
  if (!timingSafeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(encoded));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) return null;
    if (bindUa) {
      const uaHash = (await sha256Hex(request.headers.get('User-Agent') || '')).slice(0, 16);
      if (!timingSafeEqual(payload.ua || '', uaHash)) return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function normalizeBdPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('8801') && digits.length === 13) return digits.slice(2);
  if (digits.startsWith('01') && digits.length === 11) return digits;
  return '';
}

export async function getSettingsMap(db) {
  if (!db) return {};
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of results || []) map[row.key] = row.value;
  return map;
}

export function isUserVipActive(u) {
  if (!u || Number(u.is_vip || 0) !== 1) return false;
  if (!u.vip_expires_at) return true;
  const exp = Date.parse(u.vip_expires_at);
  return isNaN(exp) || exp > Date.now();
}

export function calcVipDiscount(amount, isVip, discountPct) {
  const originalAmount = Math.max(0, Number(amount || 0));
  const pct = isVip ? Math.max(0, Math.min(50, Number(discountPct || 0))) : 0;
  if (!isVip || pct <= 0 || originalAmount <= 0) {
    return { originalAmount, discountPercent: 0, discountAmount: 0, payableAmount: originalAmount };
  }
  const rawDisc = Math.round(originalAmount * (pct / 100) * 100) / 100;
  const payableAmount = Math.max(1, Math.round((originalAmount - rawDisc) * 100) / 100);
  const discountAmount = Math.round((originalAmount - payableAmount) * 100) / 100;
  return { originalAmount, discountPercent: pct, discountAmount, payableAmount };
}

export async function getOfferDiscounts(db) {
  if (!db) return {};
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'offer_discounts'").first();
    if (!row || !row.value) return {};
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function getShopProductDiscounts(db) {
  if (!db) return {};
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'shop_product_discounts'").first();
    if (!row || !row.value) return {};
    const parsed = JSON.parse(row.value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function calcShopProductPrice(rawPrice, productId, discounts = {}) {
  const originalPrice = Math.max(0, Number(rawPrice || 0));
  const rawPct = Number(discounts?.[String(productId || '')] || 0);
  const discountPercent = Number.isFinite(rawPct) ? Math.max(0, Math.min(90, Math.round(rawPct * 100) / 100)) : 0;
  if (discountPercent <= 0 || originalPrice <= 0) {
    return { originalPrice, discountPercent: 0, discountAmount: 0, finalPrice: originalPrice };
  }
  const discAmt = Math.round(originalPrice * (discountPercent / 100) * 100) / 100;
  const finalPrice = Math.max(1, Math.round((originalPrice - discAmt) * 100) / 100);
  return {
    originalPrice,
    discountPercent,
    discountAmount: Math.round((originalPrice - finalPrice) * 100) / 100,
    finalPrice
  };
}

export function calcOfferDiscount(amount, offerKey, offerDiscounts = {}, isVip = false, vipDiscountPct = 0) {
  const originalAmount = Math.max(0, Number(amount || 0));
  if (originalAmount <= 0) {
    return {
      originalAmount: 0,
      offerDiscountType: '',
      offerDiscountValue: 0,
      offerDiscountLabel: '',
      offerDiscountAmount: 0,
      offerMarkupAmount: 0,
      afterOfferAmount: 0,
      vipDiscountPercent: 0,
      vipDiscountAmount: 0,
      totalDiscountAmount: 0,
      payableAmount: 0
    };
  }
  const key = String(offerKey || '').trim();
  const rawRule = key && offerDiscounts && typeof offerDiscounts === 'object' ? offerDiscounts[key] : null;
  const allowedTypes = ['percent', 'flat', 'markup_percent', 'markup_flat', 'custom'];
  const rType = rawRule && allowedTypes.includes(String(rawRule.type || '')) ? String(rawRule.type) : '';
  const rVal = rawRule ? Math.max(0, Number(rawRule.value || 0)) : 0;

  let afterOfferAmount = originalAmount;
  let offerDiscountLabel = '';

  if (rType === 'percent' && rVal > 0) {
    const pct = Math.min(90, Math.round(rVal * 100) / 100);
    const dAmt = Math.round(originalAmount * (pct / 100) * 100) / 100;
    afterOfferAmount = Math.max(1, Math.round((originalAmount - dAmt) * 100) / 100);
    offerDiscountLabel = `-${pct}%`;
  } else if (rType === 'flat' && rVal > 0) {
    const flat = Math.round(rVal * 100) / 100;
    afterOfferAmount = Math.max(1, Math.round((originalAmount - flat) * 100) / 100);
    offerDiscountLabel = `-৳${flat}`;
  } else if (rType === 'markup_percent' && rVal > 0) {
    const pct = Math.min(500, Math.round(rVal * 100) / 100);
    const mAmt = Math.round(originalAmount * (pct / 100) * 100) / 100;
    afterOfferAmount = Math.round((originalAmount + mAmt) * 100) / 100;
    offerDiscountLabel = `+${pct}%`;
  } else if (rType === 'markup_flat' && rVal > 0) {
    const flat = Math.min(50000, Math.round(rVal * 100) / 100);
    afterOfferAmount = Math.round((originalAmount + flat) * 100) / 100;
    offerDiscountLabel = `+৳${flat}`;
  } else if (rType === 'custom' && rVal >= 1) {
    const customPrice = Math.min(500000, Math.round(rVal * 100) / 100);
    afterOfferAmount = customPrice;
    const diff = Math.round((customPrice - originalAmount) * 100) / 100;
    offerDiscountLabel = diff < 0 ? `-৳${Math.abs(diff)}` : (diff > 0 ? `+৳${diff}` : '');
  }

  const actualOfferDisc = afterOfferAmount < originalAmount
    ? Math.max(0, Math.round((originalAmount - afterOfferAmount) * 100) / 100)
    : 0;
  const actualOfferMarkup = afterOfferAmount > originalAmount
    ? Math.max(0, Math.round((afterOfferAmount - originalAmount) * 100) / 100)
    : 0;

  const vipRes = calcVipDiscount(afterOfferAmount, isVip, vipDiscountPct);
  const payableAmount = vipRes.payableAmount;
  const totalDiscountAmount = Math.max(0, Math.round((originalAmount - payableAmount) * 100) / 100);

  return {
    originalAmount,
    offerDiscountType: (actualOfferDisc > 0 || actualOfferMarkup > 0) ? rType : '',
    offerDiscountValue: (actualOfferDisc > 0 || actualOfferMarkup > 0) ? rVal : 0,
    offerDiscountLabel: (actualOfferDisc > 0 || actualOfferMarkup > 0) ? offerDiscountLabel : '',
    offerDiscountAmount: actualOfferDisc,
    offerMarkupAmount: actualOfferMarkup,
    afterOfferAmount,
    vipDiscountPercent: vipRes.discountPercent,
    vipDiscountAmount: vipRes.discountAmount,
    totalDiscountAmount,
    payableAmount
  };
}

export function sanitizeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    userCode: u.user_code,
    name: u.name,
    phone: u.phone,
    email: u.email || '',
    role: u.role || 'Retailer',
    walletBalance: Number(u.wallet_balance || 0),
    driveBalance: Number(u.drive_balance || 0),
    rewardCoins: Number(u.reward_coins || 0),
    lifetimeSpend: Number(u.lifetime_spend || 0),
    avatarUrl: u.avatar_url || '',
    isVipMember: isUserVipActive(u),
    vipExpiresAt: u.vip_expires_at || '',
    locationLat: u.location_lat !== null && u.location_lat !== undefined ? Number(u.location_lat) : null,
    locationLng: u.location_lng !== null && u.location_lng !== undefined ? Number(u.location_lng) : null,
    locationAddress: u.location_address || '',
    locationUpdatedAt: u.location_updated_at || '',
    status: u.status || 'active',
    createdAt: u.created_at
  };
}

let __extColsReady = false;
export async function ensureUserExtendedColumns(db) {
  if (!db || __extColsReady) return;
  try {
    const { results } = await db.prepare('PRAGMA table_info(users)').all();
    const existing = new Set((results || []).map(c => c && c.name));
    const needed = [
      ['avatar_url', "TEXT DEFAULT ''"],
      ['is_vip', 'INTEGER NOT NULL DEFAULT 0'],
      ['vip_expires_at', "TEXT DEFAULT ''"],
      ['location_lat', 'REAL'],
      ['location_lng', 'REAL'],
      ['location_address', "TEXT DEFAULT ''"],
      ['location_updated_at', "TEXT DEFAULT ''"]
    ];
    for (const [col, def] of needed) {
      if (!existing.has(col)) {
        try {
          await db.prepare(`ALTER TABLE users ADD COLUMN ${col} ${def}`).run();
        } catch (err) {
          if (!String(err?.message || '').toLowerCase().includes('duplicate column')) {
            throw err;
          }
        }
      }
    }
    __extColsReady = true;
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('duplicate column')) {
      __extColsReady = true;
    }
  }
}

export async function ensureUserAvatarColumn(db) {
  return ensureUserExtendedColumns(db);
}

let __prodImgColReady = false;
export async function ensureProductImageColumn(db) {
  if (!db || __prodImgColReady) return;
  try {
    const { results } = await db.prepare('PRAGMA table_info(products)').all();
    const existing = new Set((results || []).map(c => c && c.name));
    if (!existing.has('image_url')) {
      try {
        await db.prepare("ALTER TABLE products ADD COLUMN image_url TEXT DEFAULT ''").run();
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) throw err;
      }
    }
    if (!existing.has('description')) {
      try {
        await db.prepare("ALTER TABLE products ADD COLUMN description TEXT DEFAULT ''").run();
      } catch (err) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) throw err;
      }
    }
    __prodImgColReady = true;
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('duplicate column')) {
      __prodImgColReady = true;
    }
  }
}

// =========================================================
// Referral Engine (50% Signup -> 70% Add Money -> 100% >=20tk Recharge + 1 Coin/Recharge)
// =========================================================
export const REF_COOKIE = 'payx_ref_code';

let __referralsReady = false;
export async function ensureReferralsTables(db) {
  if (!db || __referralsReady) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS referrals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        referrer_id INTEGER NOT NULL,
        referred_id INTEGER UNIQUE NOT NULL,
        referral_code TEXT NOT NULL,
        has_signed_up INTEGER NOT NULL DEFAULT 1,
        has_deposited INTEGER NOT NULL DEFAULT 0,
        has_recharged INTEGER NOT NULL DEFAULT 0,
        progress INTEGER NOT NULL DEFAULT 50,
        successful_recharges INTEGER NOT NULL DEFAULT 0,
        coins_earned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS referral_rewards_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trx_id TEXT UNIQUE NOT NULL,
        referral_id INTEGER NOT NULL,
        referrer_id INTEGER NOT NULL,
        referred_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        coins INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_ref_referrer ON referrals(referrer_id)').run();
    await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_ref_referred_uniq ON referrals(referred_id)').run();
    __referralsReady = true;
  } catch {
    // Allow retry next request
  }
}

export async function recordReferralSignup(db, referredUserId, rawRefCode, referredName = '') {
  if (!db || !referredUserId) return false;
  const code = String(rawRefCode || '').trim().toUpperCase().slice(0, 32);
  if (!code || !/^PX-[A-Z0-9]{4,16}$/i.test(code)) return false;
  try {
    await ensureReferralsTables(db);
    const referrer = await db.prepare('SELECT id, name, user_code FROM users WHERE UPPER(user_code) = ? LIMIT 1').bind(code).first();
    if (!referrer || Number(referrer.id) === Number(referredUserId)) return false;

    const ins = await db.prepare(
      `INSERT OR IGNORE INTO referrals (referrer_id, referred_id, referral_code, has_signed_up, has_deposited, has_recharged, progress, successful_recharges, coins_earned, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, 0, 50, 0, 0, datetime('now'), datetime('now'))`
    ).bind(referrer.id, referredUserId, referrer.user_code).run();

    if (ins.meta?.changes > 0) {
      await ensureNotificationsTable(db);
      await db.prepare(
        'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
      ).bind(
        referrer.id,
        `REF-${referredUserId}`,
        'Referral',
        '🎉 নতুন রেফার সম্পন্ন (৫০%)',
        `${referredName || 'আপনার একজন বন্ধু'} আপনার লিংক দিয়ে সাইনআপ করেছেন! তিনি টাকা অ্যাড করলে ৭০% ও ২০৳+ রিচার্জ করলে ১০০% সফল হবে এবং প্রতি রিচার্জে +১ কয়েন পাবেন।`
      ).run().catch(() => {});
      await pushAdminNotification(db, {
        eventType: 'order',
        severity: 'info',
        title: '👥 নতুন রেফার সাইনআপ (৫০%)',
        message: `${referrer.name} (${referrer.user_code}) → ${referredName || 'New User'}`,
        userName: referredName || '',
        amount: 0,
        targetTab: 'users'
      });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function recordReferralDeposit(db, referredUserId, amount = 0) {
  if (!db || !referredUserId) return false;
  try {
    await ensureReferralsTables(db);
    const ref = await db.prepare('SELECT * FROM referrals WHERE referred_id = ? LIMIT 1').bind(referredUserId).first();
    if (!ref || Number(ref.has_deposited || 0) === 1) return false;

    const upd = await db.prepare(
      `UPDATE referrals
       SET has_deposited = 1,
           progress = CASE WHEN progress < 70 THEN 70 ELSE progress END,
           updated_at = datetime('now')
       WHERE id = ? AND has_deposited = 0`
    ).bind(ref.id).run();

    if (upd.meta?.changes > 0) {
      await ensureNotificationsTable(db);
      await db.prepare(
        'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
      ).bind(
        ref.referrer_id,
        `REF-DEP-${referredUserId}`,
        'Referral',
        '💰 রেফার অগ্রগতি ৭০%!',
        `আপনার রেফার করা বন্ধু ওয়েবে ৳${Number(amount || 0)} অ্যাড করেছেন। এবার তিনি ২০৳ বা তার বেশি রিচার্জ করলেই ১০০% সফল হয়ে +১ কয়েন পাবেন!`
      ).run().catch(() => {});
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isEligibleReferralRecharge(category, amount) {
  const amt = Number(amount || 0);
  if (amt < 20) return false;
  const cat = String(category || '').toLowerCase();
  return !['shop', 'deposit', 'membership', 'reward', 'adjustment', ''].includes(cat);
}

export async function recordReferralRechargeSuccess(db, referredUserId, amount, trxId, category = 'recharge') {
  if (!db || !referredUserId || !trxId || !isEligibleReferralRecharge(category, amount)) return false;
  try {
    await ensureReferralsTables(db);
    const ref = await db.prepare('SELECT * FROM referrals WHERE referred_id = ? LIMIT 1').bind(referredUserId).first();
    if (!ref) return false;

    // Atomic idempotency guard: each trx_id can only ever grant 1 referral coin!
    const logRes = await db.prepare(
      `INSERT OR IGNORE INTO referral_rewards_log (trx_id, referral_id, referrer_id, referred_id, amount, coins)
       VALUES (?, ?, ?, ?, ?, 1)`
    ).bind(String(trxId), ref.id, ref.referrer_id, referredUserId, Number(amount || 0)).run();

    if (!logRes.meta?.changes) return false;

    const firstComplete = Number(ref.has_recharged || 0) === 0;
    await db.prepare(
      `UPDATE referrals
       SET has_recharged = 1,
           progress = 100,
           successful_recharges = successful_recharges + 1,
           coins_earned = coins_earned + 1,
           updated_at = datetime('now')
       WHERE id = ?`
    ).bind(ref.id).run();

    await db.prepare(
      'UPDATE users SET reward_coins = reward_coins + 1 WHERE id = ?'
    ).bind(ref.referrer_id).run();

    await ensureNotificationsTable(db);
    await db.prepare(
      'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
    ).bind(
      ref.referrer_id,
      String(trxId),
      'Referral',
      firstComplete ? '🏆 রেফার ১০০% সফল! +১ কয়েন!' : '🎁 রেফার রিচার্জ বোনাস +১ কয়েন!',
      firstComplete
        ? `অভিনন্দন! আপনার রেফার করা বন্ধু ৳${Number(amount || 0)} রিচার্জ করেছেন। আপনার রেফার ১০০% সফল হয়েছে এবং +১ রিওয়ার্ড কয়েন যোগ হয়েছে!`
        : `আপনার রেফার করা বন্ধু আবার ৳${Number(amount || 0)} সফল রিচার্জ করেছেন! আপনি আরও +১ রিওয়ার্ড কয়েন পেয়েছেন।`
    ).run().catch(() => {});

    return true;
  } catch {
    return false;
  }
}

let __tutorialsReady = false;
export async function ensureTutorialsTable(db) {
  if (!db || __tutorialsReady) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS tutorials (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL DEFAULT 'general',
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        video_url TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    __tutorialsReady = true;
  } catch {
    // Allow retry next request
  }
}

export function isValidTutorialVideoUrl(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  if (/^https?:\/\/.+/i.test(s) && s.length <= 600) return true;
  if (/^data:video\/(mp4|webm|ogg);base64,[A-Za-z0-9+/=]+$/.test(s) && s.length <= 1200000) return true;
  return false;
}

let __admNotifTableReady = false;
export async function ensureAdminNotificationsTable(db) {
  if (!db || __admNotifTableReady) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS admin_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        trx_id TEXT DEFAULT '',
        user_name TEXT DEFAULT '',
        user_phone TEXT DEFAULT '',
        amount REAL DEFAULT 0,
        target_tab TEXT DEFAULT 'transactions',
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_adm_notif_read ON admin_notifications(is_read, id)'
    ).run();
    __admNotifTableReady = true;
  } catch {
    // Allow retry on next request
  }
}

export async function pushAdminNotification(db, notif = {}) {
  if (!db) return;
  try {
    await ensureAdminNotificationsTable(db);
    await db.prepare(
      `INSERT INTO admin_notifications (event_type, severity, title, message, trx_id, user_name, user_phone, amount, target_tab, is_read)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).bind(
      String(notif.eventType || 'info').slice(0, 40),
      String(notif.severity || 'info').slice(0, 16),
      String(notif.title || 'Notification').slice(0, 120),
      String(notif.message || '').slice(0, 320),
      String(notif.trxId || '').slice(0, 64),
      String(notif.userName || '').slice(0, 80),
      String(notif.userPhone || '').slice(0, 32),
      Number(notif.amount || 0),
      String(notif.targetTab || 'transactions').slice(0, 32)
    ).run();
  } catch {
    // Non-blocking: never interrupt primary order/payment flow
  }
}

let __notifTableReady = false;
export async function ensureNotificationsTable(db) {
  if (!db || __notifTableReady) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS user_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        trx_id TEXT DEFAULT '',
        status_label TEXT DEFAULT '',
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )`
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_user_notif_uid ON user_notifications(user_id, is_read, id)'
    ).run();
    __notifTableReady = true;
  } catch {
    // Allow retry on next request
  }
}

let __deviceTableReady = false;
export async function ensureDeviceLocksTable(db) {
  if (!db || __deviceTableReady) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS device_locks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        device_token_hash TEXT DEFAULT '',
        device_fp_hash TEXT DEFAULT '',
        device_hw_hash TEXT DEFAULT '',
        signup_ip TEXT DEFAULT '',
        device_info TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    await db.prepare(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_dev_lock_token_uniq ON device_locks(device_token_hash) WHERE device_token_hash != ''"
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_dev_lock_fp ON device_locks(device_fp_hash)'
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_dev_lock_hw_ip ON device_locks(device_hw_hash, signup_ip)'
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_dev_lock_user ON device_locks(user_id)'
    ).run();
    __deviceTableReady = true;
  } catch {
    // Allow retry on next request
  }
}

export function isValidDeviceToken(tok) {
  return /^[A-Za-z0-9_-]{16,128}$/.test(String(tok || ''));
}

export function isValidDeviceHash(h) {
  return /^[a-f0-9]{32,128}$/i.test(String(h || ''));
}

export function buildDeviceLockCookie(rawToken) {
  return `${DEVICE_COOKIE}=${encodeURIComponent(rawToken)}; Path=/; Max-Age=${DEVICE_COOKIE_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`;
}

export function extractDeviceSignals(request, body = {}) {
  const cookieRaw = String(getCookie(request, DEVICE_COOKIE) || '').trim();
  const clientRaw = String(body.deviceId || body.device_id || '').trim();
  const fpRaw = String(body.deviceFp || body.device_fp || '').trim().toLowerCase();
  const hwRaw = String(body.deviceHw || body.device_hw || '').trim().toLowerCase();
  const infoRaw = String(body.deviceInfo || body.device_info || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);

  return {
    cookieDid: isValidDeviceToken(cookieRaw) ? cookieRaw : '',
    clientDid: isValidDeviceToken(clientRaw) ? clientRaw : '',
    deviceFp: isValidDeviceHash(fpRaw) ? fpRaw : '',
    deviceHw: isValidDeviceHash(hwRaw) ? hwRaw : '',
    deviceInfo: infoRaw,
    ip: getClientIp(request)
  };
}

export async function hashDeviceSignals(sessionSecret, signals) {
  const devSecret = await sha256Hex(`DEV_LOCK:${sessionSecret}`);
  const cookieTokenHash = signals.cookieDid ? await hmacHex(devSecret, `tok:${signals.cookieDid}`) : '';
  const clientTokenHash = signals.clientDid ? await hmacHex(devSecret, `tok:${signals.clientDid}`) : '';
  const tokenHashes = [...new Set([cookieTokenHash, clientTokenHash].filter(Boolean))];
  const fpHash = signals.deviceFp ? await hmacHex(devSecret, `fp:${signals.deviceFp}`) : '';
  const hwHash = signals.deviceHw ? await hmacHex(devSecret, `hw:${signals.deviceHw}`) : '';
  return { devSecret, cookieTokenHash, clientTokenHash, tokenHashes, fpHash, hwHash };
}

export async function findConflictingDeviceLock(db, hashed, ip, excludeUserId = null) {
  if (!db) return null;
  await ensureDeviceLocksTable(db);
  const excl = excludeUserId !== null && excludeUserId !== undefined ? Number(excludeUserId) : -1;

  // 1) Exact match on persistent device token (HttpOnly cookie / localStorage / IndexedDB)
  if (hashed.tokenHashes.length > 0) {
    const placeholders = hashed.tokenHashes.map(() => '?').join(', ');
    const row = await db.prepare(
      `SELECT dl.*, u.id AS active_user_id
       FROM device_locks dl
       INNER JOIN users u ON u.id = dl.user_id
       WHERE dl.device_token_hash IN (${placeholders}) AND dl.user_id != ?
       LIMIT 1`
    ).bind(...hashed.tokenHashes, excl).first();
    if (row) return { ...row, reason: 'token' };
  }

  // 2) Exact match on high-entropy hardware+canvas+webgl+audio fingerprint (catches Incognito / cleared storage / VPN)
  if (hashed.fpHash) {
    const row = await db.prepare(
      `SELECT dl.*, u.id AS active_user_id
       FROM device_locks dl
       INNER JOIN users u ON u.id = dl.user_id
       WHERE dl.device_fp_hash = ? AND dl.user_id != ?
       LIMIT 1`
    ).bind(hashed.fpHash, excl).first();
    if (row) return { ...row, reason: 'fingerprint' };
  }

  // 3) Cross-browser phone hardware signature + same IP within 30 days
  //    (blocks switching browsers on the same phone while avoiding false positives between strangers on identical phone models)
  if (hashed.hwHash && ip && ip !== 'unknown') {
    const row = await db.prepare(
      `SELECT dl.*, u.id AS active_user_id
       FROM device_locks dl
       INNER JOIN users u ON u.id = dl.user_id
       WHERE dl.device_hw_hash = ? AND dl.signup_ip = ? AND dl.user_id != ?
         AND dl.updated_at >= datetime('now', '-30 days')
       LIMIT 1`
    ).bind(hashed.hwHash, ip, excl).first();
    if (row) return { ...row, reason: 'hardware_ip' };
  }

  return null;
}

export async function bindDeviceToUser(db, userId, signals, hashed) {
  await ensureDeviceLocksTable(db);
  const rawToken = signals.cookieDid || signals.clientDid || randomHex(24);
  const tokenHash = await hmacHex(hashed.devSecret, `tok:${rawToken}`);
  const ip = signals.ip || '';
  const info = signals.deviceInfo || '';

  // Remove stale orphaned lock rows with same token whose user no longer exists
  await db.prepare(
    'DELETE FROM device_locks WHERE device_token_hash = ? AND user_id NOT IN (SELECT id FROM users)'
  ).bind(tokenHash).run();

  const existingSame = await db.prepare(
    'SELECT id FROM device_locks WHERE device_token_hash = ? AND user_id = ? LIMIT 1'
  ).bind(tokenHash, userId).first();

  if (existingSame) {
    await db.prepare(
      `UPDATE device_locks
       SET device_fp_hash = COALESCE(NULLIF(?, ''), device_fp_hash),
           device_hw_hash = COALESCE(NULLIF(?, ''), device_hw_hash),
           signup_ip = COALESCE(NULLIF(?, ''), signup_ip),
           device_info = COALESCE(NULLIF(?, ''), device_info),
           updated_at = datetime('now')
       WHERE id = ?`
    ).bind(hashed.fpHash, hashed.hwHash, ip === 'unknown' ? '' : ip, info, existingSame.id).run();
    return { rawToken, tokenHash };
  }

  // If this user already has a lock with same fpHash (e.g. they cleared storage & logged back in), update it in place
  if (hashed.fpHash) {
    const existingByUserFp = await db.prepare(
      'SELECT id FROM device_locks WHERE user_id = ? AND device_fp_hash = ? LIMIT 1'
    ).bind(userId, hashed.fpHash).first();
    if (existingByUserFp) {
      await db.prepare(
        `UPDATE device_locks
         SET device_token_hash = ?,
             device_hw_hash = COALESCE(NULLIF(?, ''), device_hw_hash),
             signup_ip = COALESCE(NULLIF(?, ''), signup_ip),
             device_info = COALESCE(NULLIF(?, ''), device_info),
             updated_at = datetime('now')
         WHERE id = ?`
      ).bind(tokenHash, hashed.hwHash, ip === 'unknown' ? '' : ip, info, existingByUserFp.id).run();
      return { rawToken, tokenHash };
    }
  }

  // Fresh insert (UNIQUE partial index on device_token_hash guarantees atomicity)
  try {
    await db.prepare(
      `INSERT INTO device_locks (user_id, device_token_hash, device_fp_hash, device_hw_hash, signup_ip, device_info, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
    ).bind(userId, tokenHash, hashed.fpHash, hashed.hwHash, ip === 'unknown' ? '' : ip, info).run();
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('unique')) {
      const owner = await db.prepare(
        'SELECT user_id FROM device_locks WHERE device_token_hash = ? LIMIT 1'
      ).bind(tokenHash).first();
      if (owner && Number(owner.user_id) !== Number(userId)) {
        const conflictErr = new Error('DEVICE_LOCK_CONFLICT');
        conflictErr.code = 'DEVICE_LOCK_CONFLICT';
        throw conflictErr;
      }
    } else {
      throw err;
    }
  }

  return { rawToken, tokenHash };
}

export const SHOP_ORDER_STATUSES = [
  'Order Pending',
  'Order In Process',
  'Order In Transit',
  'Delivered'
];

export function buildShopNotificationContent(trxId, status, customNote = '') {
  const notePart = customNote ? ` নোট: ${customNote}` : '';
  switch (status) {
    case 'Order Pending':
      return {
        title: '🕒 Order Pending',
        message: `আপনার শপ অর্ডার (${trxId}) গ্রহণ করা হয়েছে এবং যাচাইয়ের অপেক্ষায় আছে।${notePart}`
      };
    case 'Order In Process':
      return {
        title: '⚙️ Order In Process',
        message: `আপনার শপ অর্ডার (${trxId}) এখন প্রসেসিংয়ে আছে। শীঘ্রই পাঠানো হবে!${notePart}`
      };
    case 'Order In Transit':
      return {
        title: '🚚 Order In Transit',
        message: `আপনার শপ অর্ডার (${trxId}) কুরিয়ার/ট্রানজিটে পাঠানো হয়েছে!${notePart}`
      };
    case 'Delivered':
      return {
        title: '✅ Delivered',
        message: `🎉 আপনার শপ অর্ডার (${trxId}) সফলভাবে ডেলিভারি সম্পন্ন হয়েছে! PayXGroup.com-এ কেনাকাটার জন্য ধন্যবাদ।${notePart}`
      };
    case 'Rejected':
      return {
        title: '❌ Order Cancelled',
        message: `দুঃখিত! আপনার শপ অর্ডার (${trxId}) বাতিল করা হয়েছে।${notePart}`
      };
    default:
      return {
        title: `📦 ${status}`,
        message: `আপনার শপ অর্ডার (${trxId}) স্ট্যাটাস আপডেট হয়েছে: ${status}${notePart}`
      };
  }
}

export const DEFAULT_HERO_SLIDES = [
  {
    id: 's_drive',
    badge: '⚡ MEGA DRIVE OFFER',
    title: '৫০GB+ ড্রাইভ প্যাকে ধামাকা অফার!',
    sub: 'সাথে থাকুন, পাচ্ছেন ৯.৭% পর্যন্ত ইনস্ট্যান্ট বোনাস',
    cta: 'এখনই রিচার্জ করুন →',
    srv: 'drive',
    emoji: '🚀',
    active: true
  },
  {
    id: 's_robi',
    badge: '🔥 INSTANT CASHBACK',
    title: 'রবি ও এয়ারটেলে স্পেশাল রিচার্জ অফার!',
    sub: 'অটো পেমেন্টে পাচ্ছেন ইনস্ট্যান্ট ক্যাশব্যাক ও রিওয়ার্ড কয়েন',
    cta: 'রিচার্জ করুন →',
    srv: 'mobile',
    emoji: '🎁',
    active: true
  },
  {
    id: 's_regular',
    badge: '📦 340+ LIVE PACKS',
    title: 'সকল সিমে ৩৪০+ রেগুলার ও বান্ডেল প্যাক!',
    sub: 'GP, Robi, Airtel, BL ও Teletalk-এর লাইভ প্যাক এক ক্লিকে',
    cta: 'প্যাক দেখুন →',
    srv: 'regular',
    emoji: '📶',
    active: true
  },
  {
    id: 's_bill',
    badge: '⚡ BILL PAY & MORE',
    title: 'বিদ্যুৎ বিল ও ইউটিলিটি পেমেন্ট মুহূর্তেই!',
    sub: 'নিরাপদ ওয়ালেট ব্যালেন্স থেকে সহজেই সকল বিল পরিশোধ করুন',
    cta: 'বিল পে করুন →',
    srv: 'bill',
    emoji: '⚡',
    active: true
  },
  {
    id: 's_vip',
    badge: '👑 VIP MEMBERSHIP',
    title: 'প্রিমিয়াম মেম্বারশিপে সকল অফারে {discount}% ছাড়!',
    sub: 'ড্রাইভ, রেগুলার, বান্ডেল ও শপে এক্সক্লুসিভ ডিসকাউন্ট — মাত্র ৳{price}',
    cta: 'মেম্বারশিপ নিন →',
    srv: 'vip',
    emoji: '👑',
    active: true
  }
];

export async function getHeroSlides(db) {
  if (!db) return DEFAULT_HERO_SLIDES;
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'hero_slides'").first();
    if (!row || !row.value) return DEFAULT_HERO_SLIDES;
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_HERO_SLIDES;
    return parsed;
  } catch {
    return DEFAULT_HERO_SLIDES;
  }
}

export const DEFAULT_REFER_CONFIG = {
  tileActive: true,
  tileEmoji: '',
  tileLabel: 'রেফার',
  profileActive: true,
  profileEmoji: '🎁',
  profileTitle: 'Refer & Earn',
  profileBadge: '+1 Coin / Recharge',
  profileStep1: '50% সাইনআপ',
  profileStep2: '70% অ্যাড',
  profileStep3: '100% রিচার্জ',
  profileCta: 'Invite →',
  homeActive: true,
  homeEmoji: '🎁',
  homeTitle: 'রেফার ও ইনকাম',
  homeDesc: '50% → 70% → 100% · প্রতি রিচার্জে +১ কয়েন',
  sidebarDesc: 'বন্ধুকে রেফার করে পান আকর্ষণীয় বোনাস!',
  homeCta: 'রেফার করুন →',
  modalEmoji: '🎁',
  modalTitle: 'রেফার ও ইনকাম',
  modalSubtitle: 'প্রতি সফল রিচার্জে +১ রিওয়ার্ড কয়েন!',
  step1Pct: '50%',
  step1Label: 'সাইনআপ করলে',
  step2Pct: '70%',
  step2Label: 'টাকা অ্যাড করলে',
  step3Pct: '100%',
  step3Label: '২০৳+ রিচার্জ (+১ কয়েন)',
  linkHeading: '🔗 আপনার রেফার লিংক',
  copyBtnText: '📋 লিংক কপি করুন',
  shareBtnText: '📤 শেয়ার করুন'
};

export async function getReferConfig(db) {
  if (!db) return { ...DEFAULT_REFER_CONFIG };
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'refer_config'").first();
    if (!row || !row.value) return { ...DEFAULT_REFER_CONFIG };
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_REFER_CONFIG };
    return { ...DEFAULT_REFER_CONFIG, ...parsed };
  } catch {
    return { ...DEFAULT_REFER_CONFIG };
  }
}

export const DEFAULT_TERMS_TEXT = `১. রিচার্জ ও সার্ভিস পলিসি: PayXGroup.com-এ প্রদত্ত সকল মোবাইল রিচার্জ ও ইন্টারনেট প্যাক স্বয়ংক্রিয়ভাবে সিম মডেম ও এপিআই গেটওয়ের মাধ্যমে ৫ থেকে ৬০ সেকেন্ডের মধ্যে সম্পন্ন হয়।

২. রিওয়ার্ড কয়েন ও ক্যাশব্যাক: প্রতিটি সফল লেনদেনে অর্জিত রিওয়ার্ড কয়েন ১ কয়েন = ৳১ মূল্যে সরাসরি মূল ওয়ালেটে রিডিম করা যায়।

৩. ব্যালেন্স ও ওয়ালেট নিরাপত্তা: আপনার পিন ও পাসওয়ার্ড কাউকে প্রদান করবেন না। যেকোনো সমস্যায় হেল্পলাইন ও সাপোর্ট অপশনে সরাসরি যোগাযোগ করুন।

৪. কোম্পানি তথ্য: PayX Telecom Engine v2.4 — A Concern of AR Group Of Companies.`;

export const DEFAULT_MARQUEE = '🎉 আজ রবি ও এয়ারটেল রিচার্জে পাচ্ছেন ১৫% পর্যন্ত ইনস্ট্যান্ট ক্যাশব্যাক এবং বিশেষ বোনাস অফার! • ⚡ ৳৩১২ বা তার বেশি যেকোনো মোবাইল রিচার্জে পাচ্ছেন +১ রিওয়ার্ড কয়েন একদম ফ্রি, যা জমিয়ে ক্যাশ রিডিম করা যায়। • 📦 GP, Robi, Airtel, Banglalink ও Teletalk-এর লাইভ ড্রাইভ, রেগুলার ও বান্ডেল প্যাক এখন এক ক্লিকেই অ্যাক্টিভ হচ্ছে। • 💳 বিকাশ, নগদ ও রকেটের নিরাপদ অটো পেমেন্টের মাধ্যমে ২৪/৭ তাৎক্ষণিক অ্যাড মানি ও রিচার্জ সুবিধা চালু রয়েছে।';

export const SEED_BUNDLES = [
  { id: 'b1', op: 'সকল অপারেটর', title: '৩৫ জিবি ইন্টারনেট + ৫৫০ মিনিট (৩০ দিন)', price: 410, validity: '৩০ দিন', cashback: '৳৩০ ক্যাশব্যাক' },
  { id: 'b2', op: 'GP / Robi / BL', title: '১৫ জিবি হাই-স্পিড ডাটা প্যাক (৩০ দিন)', price: 249, validity: '৩০ দিন', cashback: '৳১৫ ক্যাশব্যাক' },
  { id: 'b3', op: 'সকল অপারেটর', title: '৩২০ মিনিট টকটাইম বান্ডেল (৩০ দিন)', price: 198, validity: '৩০ দিন', cashback: 'ইনস্ট্যান্ট অ্যাক্টিভেশন' },
  { id: 'b4', op: 'সকল অপারেটর', title: '৫০ জিবি মেগা ইন্টারনেট প্যাক (৩০ দিন)', price: 498, validity: '৩০ দিন', cashback: '৳৩০ ক্যাশব্যাক + ২ কয়েন' }
];

export const SEED_PRODUCTS = [
  { id: 'p1', name: 'Aluminum Baseball Bat (32" Pro)', category: 'Gadgets', emoji: '⚾', price: 1350, stock: 20 },
  { id: 'p2', name: 'QCY Buds ANC HT15 Earbuds', category: 'Gadgets', emoji: '🎧', price: 2150, stock: 9 },
  { id: 'p3', name: 'Atomic Habits (Bangla Edition)', category: 'Books', emoji: '📘', price: 340, stock: 28 },
  { id: 'p4', name: 'Startup Bangladesh Blueprint', category: 'Books', emoji: '📕', price: 420, stock: 16 },
  { id: 'p5', name: 'AR Luxury Black Polo T-Shirt', category: 'Clothing', emoji: '👕', price: 690, stock: 22 },
  { id: 'p6', name: 'Premium Cotton Hoodie (Dark)', category: 'Clothing', emoji: '🧥', price: 1150, stock: 11 }
];

export async function ensureCatalogSeeded(db) {
  if (!db) return;
  const flags = await db.prepare("SELECT key FROM settings WHERE key IN ('bundles_seeded', 'products_seeded')").all();
  const flagSet = new Set((flags.results || []).map(r => r.key));

  if (!flagSet.has('bundles_seeded')) {
    const cnt = await db.prepare('SELECT COUNT(*) AS c FROM bundles').first();
    if (Number(cnt?.c || 0) === 0) {
      for (const b of SEED_BUNDLES) {
        await db.prepare(
          'INSERT OR IGNORE INTO bundles (id, op, title, price, validity, cashback) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(b.id, b.op, b.title, b.price, b.validity, b.cashback).run();
      }
    }
    await db.prepare(
      "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('bundles_seeded', '1', datetime('now'))"
    ).run();
  }

  if (!flagSet.has('products_seeded')) {
    const cnt = await db.prepare('SELECT COUNT(*) AS c FROM products').first();
    if (Number(cnt?.c || 0) === 0) {
      for (const p of SEED_PRODUCTS) {
        await db.prepare(
          'INSERT OR IGNORE INTO products (id, name, category, emoji, price, stock) VALUES (?, ?, ?, ?, ?, ?)'
        ).bind(p.id, p.name, p.category, p.emoji, p.price, p.stock).run();
      }
    }
    await db.prepare(
      "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('products_seeded', '1', datetime('now'))"
    ).run();
  }
}

export async function buildSettingsObject(db) {
  const s = await getSettingsMap(db);
  return {
    siteName: s.siteName || 'PayXGroup.com',
    tagline: s.tagline || 'One Platform. Endless Services.',
    marqueeText: s.marqueeText || DEFAULT_MARQUEE,
    noticeBannerTitle: s.noticeBannerTitle || 'PayXGroup.com-এ স্বাগতম!',
    noticeDetails: s.noticeDetails || 'সকল অপারেটরে অটো রিচার্জ ও ড্রাইভ প্যাক চালু আছে। ২৪ ঘন্টা নির্বিঘ্নে সেবা উপভোগ করুন।',
    whatsapp: s.whatsapp || '8801934109081',
    minRecharge: Number(s.minRecharge || 10),
    maxRecharge: Number(s.maxRecharge || 5000),
    minDeposit: Number(s.minDeposit || 20),
    bkashNumber: s.bkashNumber || '01934109081',
    nagadNumber: s.nagadNumber || '01934109081',
    rocketNumber: s.rocketNumber || '01934109081',
    rechargeMode: s.rechargeMode || 'auto',
    vipPrice: Number(s.vipPrice || 161),
    vipDiscountPercent: Number(s.vipDiscountPercent ?? 5),
    vipDurationDays: Number(s.vipDurationDays ?? 30),
    coinValueBdt: Number(s.coinValueBdt || 1),
    lifetimeRedeemThreshold: Number(s.lifetimeRedeemThreshold || 1000),
    termsText: s.termsText || DEFAULT_TERMS_TEXT,
    socialFacebook: s.socialFacebook ?? 'https://facebook.com',
    socialFacebookShow: s.socialFacebookShow !== '0',
    socialYoutube: s.socialYoutube ?? 'https://youtube.com',
    socialYoutubeShow: s.socialYoutubeShow !== '0',
    socialTelegram: s.socialTelegram ?? 'https://t.me',
    socialTelegramShow: s.socialTelegramShow !== '0',
    socialInstagram: s.socialInstagram ?? 'https://instagram.com',
    socialInstagramShow: s.socialInstagramShow !== '0'
  };
}

// =========================================================
// SuccessTopUp Live Balance & Auto-Retry Queue Engine
// =========================================================
export const STU_BASE_URL = 'https://api.successtopup.com/api';

export function safeParseJson(str) {
  if (!str || typeof str !== 'string') return null;
  try { return JSON.parse(str); } catch { return null; }
}

export function getStuBucketForCategory(category) {
  const c = String(category || '').toLowerCase();
  if (c === 'drive') return 'driveBalance';
  if (c === 'bill-pay' || c === 'mfs') return 'bankBalance';
  return 'balance';
}

export function isInsufficientApiBalanceMessage(msg) {
  const m = String(msg || '').toLowerCase();
  return /insufficient|low\s*bal|not\s*enough|balance\s*(low|short|empty|zero|0|not)|no\s*(enough\s*)?balance|fund|credit\s*(low|limit)|ব্যালেন্স.*কম|পর্যাপ্ত.*ব্যালেন্স|টাকা\s*কম/.test(m);
}

export function hasStuCredentials(env) {
  const key = env?.SUCCESSTOPUP_KEY || '';
  const secret = env?.SUCCESSTOPUP_SECRET || '';
  return key.length >= 8 && secret.length >= 8;
}

export async function fetchStuBalances(env) {
  if (!hasStuCredentials(env)) {
    return { ok: false, configured: false, balance: 0, driveBalance: 0, bankBalance: 0, message: 'API Account Key / Secret কনফিগার করা হয়নি।' };
  }
  try {
    const upstream = await fetch(`${STU_BASE_URL}/balance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        successtopup_key: env.SUCCESSTOPUP_KEY,
        successtopup_secret: env.SUCCESSTOPUP_SECRET
      })
    });
    const data = await upstream.json().catch(() => ({ result: false, message: 'Invalid API response' }));
    if (!upstream.ok || data.result === false) {
      return {
        ok: false,
        configured: true,
        status: upstream.ok ? 400 : upstream.status,
        balance: Number(data.balance || 0),
        driveBalance: Number(data.driveBalance || 0),
        bankBalance: Number(data.bankBalance || 0),
        message: data.message || 'API ব্যালেন্স আনতে সমস্যা হয়েছে।'
      };
    }
    return {
      ok: true,
      configured: true,
      balance: Number(data.balance || 0),
      driveBalance: Number(data.driveBalance || 0),
      bankBalance: Number(data.bankBalance || 0)
    };
  } catch (err) {
    return { ok: false, configured: true, status: 502, balance: 0, driveBalance: 0, bankBalance: 0, message: err.message || 'API সংযোগ ব্যর্থ হয়েছে।' };
  }
}

export async function autoRetryPendingApiOrders(env, preloadedBalances = null) {
  const summary = { processed: 0, completed: 0, failed: 0, skipped: 0, balances: preloadedBalances };
  if (!env?.DB || !hasStuCredentials(env)) return summary;

  // Fast exit if no pending telecom debit orders exist in queue
  const { results: pendingRows } = await env.DB.prepare(
    "SELECT * FROM transactions WHERE status = 'Pending' AND tx_type = 'debit' AND category != 'shop' ORDER BY id ASC LIMIT 10"
  ).all();

  const waiting = (pendingRows || []).filter(r => {
    const meta = safeParseJson(r.api_response);
    return meta && meta.waitingForApiBalance === true && meta.dispatch && meta.dispatch.apiEndpoint;
  });

  if (waiting.length === 0) return summary;

  const balRes = preloadedBalances && preloadedBalances.ok ? preloadedBalances : await fetchStuBalances(env);
  summary.balances = balRes;
  if (!balRes.ok) return summary;

  // Track mutable remaining balances across queued FIFO orders
  const remaining = {
    balance: Number(balRes.balance || 0),
    driveBalance: Number(balRes.driveBalance || 0),
    bankBalance: Number(balRes.bankBalance || 0)
  };

  for (const row of waiting) {
    const amount = Number(row.amount || 0);
    const bucket = getStuBucketForCategory(row.category);
    if (remaining[bucket] < amount) {
      summary.skipped += 1;
      continue;
    }

    const meta = safeParseJson(row.api_response) || {};
    const d = meta.dispatch;
    if (!d || !d.apiEndpoint) continue;

    // Atomic lock prevents duplicate recharge if two requests trigger retry simultaneously
    const lock = await env.DB.prepare(
      "UPDATE transactions SET status = 'Processing' WHERE trx_id = ? AND status = 'Pending'"
    ).bind(row.trx_id).run();
    if (!lock.meta?.changes) continue;

    summary.processed += 1;
    const apiEndpoint = d.apiEndpoint === '/bill-pay' ? '/bill-pay' : '/recharge';
    let apiPayload = {
      successtopup_key: env.SUCCESSTOPUP_KEY,
      successtopup_secret: env.SUCCESSTOPUP_SECRET,
      trxid: row.trx_id
    };
    if (apiEndpoint === '/bill-pay') {
      apiPayload = {
        ...apiPayload,
        billOperator: d.billOperator,
        billNumber: d.billNumber,
        billAmount: Number(d.billAmount || amount),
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
        amount: Number(d.amount || amount),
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

    if (apiOk) {
      remaining[bucket] = Math.max(0, remaining[bucket] - amount);
      await env.DB.prepare(
        "UPDATE transactions SET status = 'Completed', api_response = ? WHERE trx_id = ? AND status = 'Processing'"
      ).bind(
        JSON.stringify({ ...meta, waitingForApiBalance: false, autoCompletedAt: new Date().toISOString(), upstream: apiData }).slice(0, 950),
        row.trx_id
      ).run();
      if (row.user_id) {
        const coinAdd = amount >= 312 ? 1 : 0;
        await env.DB.prepare(
          'UPDATE users SET lifetime_spend = lifetime_spend + ?, reward_coins = reward_coins + ? WHERE id = ?'
        ).bind(amount, coinAdd, row.user_id).run();
        await recordReferralRechargeSuccess(env.DB, row.user_id, amount, row.trx_id, row.category);
      }
      await pushAdminNotification(env.DB, {
        eventType: row.category === 'recharge' ? 'recharge' : 'order',
        severity: 'success',
        title: '✅ অটো-রিট্রাই অর্ডার সফল',
        message: `${row.user_name || 'গ্রাহক'} → ${row.target_number || ''} (${row.operator || ''}) • ৳${amount} • ID: ${row.trx_id}`,
        trxId: row.trx_id,
        userName: row.user_name || '',
        userPhone: row.user_phone || '',
        amount,
        targetTab: 'transactions'
      });
      summary.completed += 1;
    } else {
      const stillBalanceIssue = isInsufficientApiBalanceMessage(apiData.message);
      if (stillBalanceIssue) {
        const nextMeta = {
          ...meta,
          waitingForApiBalance: true,
          lastError: String(apiData.message || 'API ব্যালেন্স কম।').slice(0, 220),
          lastAttemptAt: new Date().toISOString()
        };
        await env.DB.prepare(
          "UPDATE transactions SET status = 'Pending', api_response = ? WHERE trx_id = ? AND status = 'Processing'"
        ).bind(JSON.stringify(nextMeta).slice(0, 950), row.trx_id).run();
        summary.failed += 1;
      } else {
        // Non-balance permanent failure: atomically mark Failed (Refunded) and auto-refund user wallet!
        const nextMeta = {
          ...meta,
          waitingForApiBalance: false,
          autoRefunded: true,
          autoRefundedAt: new Date().toISOString(),
          lastError: String(apiData.message || 'API অর্ডার ব্যর্থ হয়েছে।').slice(0, 220)
        };
        const rfClaim = await env.DB.prepare(
          "UPDATE transactions SET status = 'Failed (Refunded)', api_response = ? WHERE trx_id = ? AND status = 'Processing'"
        ).bind(JSON.stringify(nextMeta).slice(0, 950), row.trx_id).run();
        if (rfClaim.meta?.changes && row.user_id) {
          await env.DB.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?')
            .bind(amount, row.user_id).run();
          await ensureNotificationsTable(env.DB);
          await env.DB.prepare(
            'INSERT INTO user_notifications (user_id, trx_id, status_label, title, message, is_read) VALUES (?, ?, ?, ?, ?, 0)'
          ).bind(
            row.user_id,
            row.trx_id,
            'Refunded',
            `💰 ৳${amount} অটো রিফান্ড হয়েছে`,
            `অর্ডার (${row.trx_id}) সম্পন্ন না হওয়ায় ৳${amount} আপনার ওয়ালেটে ফেরত দেওয়া হয়েছে। কারণ: ${String(apiData.message || 'API Error').slice(0, 100)}`
          ).run().catch(() => {});
        }
        await pushAdminNotification(env.DB, {
          eventType: 'tx_failed',
          severity: 'danger',
          title: '↺ অর্ডার ব্যর্থ — অটো রিফান্ড হয়েছে',
          message: `${row.user_name || 'গ্রাহক'} → ${row.target_number || ''} • ৳${amount} ওয়ালেটে রিফান্ড • কারণ: ${String(apiData.message || 'API Error').slice(0, 90)} • ID: ${row.trx_id}`,
          trxId: row.trx_id,
          userName: row.user_name || '',
          userPhone: row.user_phone || '',
          amount,
          targetTab: 'transactions'
        });
        summary.failed += 1;
      }
    }
  }

  return summary;
}

export async function throttledAutoRetry(env, minIntervalMs = 45000) {
  if (!env?.DB || !hasStuCredentials(env)) return null;
  // Cheap existence check so zero API calls occur when queue is empty
  const anyPending = await env.DB.prepare(
    "SELECT 1 AS ok FROM transactions WHERE status = 'Pending' AND tx_type = 'debit' AND category != 'shop' LIMIT 1"
  ).first();
  if (!anyPending) return null;

  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'last_auto_retry_at'").first();
  const lastAt = Number(row?.value || 0);
  const now = Date.now();
  if (now - lastAt < minIntervalMs) return null;

  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('last_auto_retry_at', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
  ).bind(String(now)).run();

  return await autoRetryPendingApiOrders(env);
}

export async function ensureApiBalanceLogsTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS api_balance_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bucket TEXT NOT NULL,
      entry_type TEXT NOT NULL,
      amount REAL NOT NULL,
      prev_balance REAL NOT NULL DEFAULT 0,
      new_balance REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'auto-sync',
      trx_id TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run();
}

export async function recordApiBalanceSnapshot(db, bal) {
  if (!db || !bal || !bal.ok) return { loggedDeposits: 0, loggedExpenses: 0, baseline: false };
  await ensureApiBalanceLogsTable(db);

  const cur = {
    Main: Number(Number(bal.balance || 0).toFixed(2)),
    Drive: Number(Number(bal.driveBalance || 0).toFixed(2)),
    Bank: Number(Number(bal.bankBalance || 0).toFixed(2))
  };

  const snapRow = await db.prepare("SELECT value FROM settings WHERE key = 'last_stu_balance_snapshot'").first();
  const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);

  if (!snapRow?.value) {
    // First-time baseline snapshot so existing balance isn't falsely double-logged
    await db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('last_stu_balance_snapshot', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify({ ...cur, at: nowIso })).run();
    return { loggedDeposits: 0, loggedExpenses: 0, baseline: true };
  }

  let prev = null;
  try { prev = JSON.parse(snapRow.value); } catch { prev = null; }
  if (!prev || typeof prev.Main !== 'number') {
    await db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('last_stu_balance_snapshot', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
    ).bind(JSON.stringify({ ...cur, at: nowIso })).run();
    return { loggedDeposits: 0, loggedExpenses: 0, baseline: true };
  }

  // Sum site orders placed since previous snapshot per bucket so normal API orders aren't logged twice as external spend
  const prevAt = String(prev.at || '');
  const siteSpend = { Main: 0, Drive: 0, Bank: 0 };
  if (prevAt) {
    const { results: recentOrders } = await db.prepare(
      `SELECT category, COALESCE(SUM(amount), 0) AS total
       FROM transactions
       WHERE tx_type = 'debit'
         AND COALESCE(category, '') NOT IN ('adjustment', 'deposit', 'shop')
         AND status IN ('Completed', 'Pending')
         AND created_at > ?
       GROUP BY category`
    ).bind(prevAt).all();
    for (const r of (recentOrders || [])) {
      const b = getStuBucketForCategory(r.category);
      const label = b === 'driveBalance' ? 'Drive' : (b === 'bankBalance' ? 'Bank' : 'Main');
      siteSpend[label] += Number(r.total || 0);
    }
  }

  let loggedDeposits = 0;
  let loggedExpenses = 0;
  for (const bucket of ['Main', 'Drive', 'Bank']) {
    const prevVal = Number(Number(prev[bucket] || 0).toFixed(2));
    const curVal = cur[bucket];
    const rawDiff = Number((curVal - prevVal).toFixed(2));
    if (Math.abs(rawDiff) < 0.01) continue;

    // Adjusted diff accounts for orders fired through our site in the same window
    const expectedAfterOrders = Number((prevVal - siteSpend[bucket]).toFixed(2));
    const netDelta = Number((curVal - expectedAfterOrders).toFixed(2));

    if (netDelta >= 0.01) {
      await db.prepare(
        `INSERT INTO api_balance_logs (bucket, entry_type, amount, prev_balance, new_balance, source, note)
         VALUES (?, 'deposit', ?, ?, ?, 'auto-sync', ?)`
      ).bind(
        bucket,
        netDelta,
        prevVal,
        curVal,
        `API Account ${bucket} Balance বৃদ্ধি (Auto Detected)`
      ).run();
      loggedDeposits += 1;
    } else if (netDelta <= -0.5) {
      const spentAmt = Math.abs(netDelta);
      await db.prepare(
        `INSERT INTO api_balance_logs (bucket, entry_type, amount, prev_balance, new_balance, source, note)
         VALUES (?, 'expense', ?, ?, ?, 'external-api', ?)`
      ).bind(
        bucket,
        spentAmt,
        prevVal,
        curVal,
        `API Account সরাসরি খরচ / পরিবর্তন (${bucket})`
      ).run();
      loggedExpenses += 1;
    }
  }

  await db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('last_stu_balance_snapshot', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')"
  ).bind(JSON.stringify({ ...cur, at: nowIso })).run();

  return { loggedDeposits, loggedExpenses, baseline: false };
}
