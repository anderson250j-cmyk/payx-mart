// Real Server-Side User Auth (Cloudflare D1 + HttpOnly Signed Cookie)
import {
  USER_COOKIE,
  USER_TTL_SEC,
  json,
  randomHex,
  sha256Hex,
  timingSafeEqual,
  signToken,
  verifyToken,
  normalizeBdPhone,
  sanitizeUser,
  ensureUserExtendedColumns,
  buildDeviceLockCookie,
  extractDeviceSignals,
  hashDeviceSignals,
  findConflictingDeviceLock,
  bindDeviceToUser,
  getCookie,
  REF_COOKIE,
  recordReferralSignup
} from '../../../lib/server.js';

const MSG_DEVICE_LOCKED_NEW = 'এই ডিভাইস থেকে ইতিমধ্যেই একটি অ্যাকাউন্ট খোলা আছে! নিরাপত্তার জন্য ১টি ডিভাইসে শুধুমাত্র ১টি অ্যাকাউন্ট ব্যবহার করা যাবে। আপনার আগের অ্যাকাউন্টটি দিয়ে লগইন করুন।';
const MSG_DEVICE_LOCKED_LOGIN = 'এই ডিভাইসটি ইতিমধ্যেই অন্য একটি অ্যাকাউন্টের সাথে যুক্ত আছে! ১টি ডিভাইসে শুধুমাত্র ১টি অ্যাকাউন্ট ব্যবহার করা যাবে।';
const MSG_DEVICE_VERIFY_REQUIRED = 'ডিভাইস ভেরিফিকেশন সম্পন্ন হয়নি। অনুগ্রহ করে পেজটি রিলোড করে আবার চেষ্টা করুন।';

export async function onRequest(context) {
  const { request, env, params } = context;
  const action = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();

  if (!env.DB || !env.ADMIN_SESSION_SECRET) {
    return json({ success: false, message: 'সার্ভার ডাটাবেস কনফিগার করা হয়নি।' }, 503);
  }

  // Use a separate derived secret for user tokens so user & admin cookies can never collide
  const userSecret = await sha256Hex(`USER_TOKEN:${env.ADMIN_SESSION_SECRET}`);

const DEFAULT_GOOGLE_CLIENT_ID = '1034528179190-f7e3ar6fokgjibtfhum8btam3tgvf6of.apps.googleusercontent.com';

  // GET /api/auth/config — Public Google Sign-In config (Web Client ID is public by design)
  if (method === 'GET' && action === 'config') {
    const clientId = String(env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID).trim();
    return json({
      success: true,
      googleEnabled: Boolean(clientId && clientId.length > 10),
      googleClientId: clientId
    });
  }

  // POST /api/auth/google — Verify real Google ID token server-side & sign in / auto-create D1 user
  if (method === 'POST' && action === 'google') {
    const clientId = String(env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID).trim();
    if (!clientId || clientId.length < 10) {
      return json({
        success: false,
        googleNotConfigured: true,
        message: 'Google Sign-In এখনো কনফিগার করা হয়নি। Cloudflare Pages-এ GOOGLE_CLIENT_ID এনভায়রনমেন্ট ভ্যারিয়েবল যোগ করুন।'
      }, 503);
    }

    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const credential = String(body.credential || '').trim();
    if (!credential || credential.split('.').length !== 3) {
      return json({ success: false, message: 'অবৈধ Google টোকেন।' }, 400);
    }

    let info = null;
    try {
      const verifyRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
      );
      if (!verifyRes.ok) {
        return json({ success: false, message: 'Google টোকেন যাচাই ব্যর্থ হয়েছে। আবার চেষ্টা করুন।' }, 401);
      }
      info = await verifyRes.json();
    } catch {
      return json({ success: false, message: 'Google সার্ভারে সংযোগ করা যায়নি।' }, 502);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const audOk = String(info.aud || '') === clientId;
    const issOk = info.iss === 'https://accounts.google.com' || info.iss === 'accounts.google.com';
    const expOk = Number(info.exp || 0) > nowSec;
    const emailVerified = info.email_verified === true || info.email_verified === 'true';
    const email = String(info.email || '').trim().toLowerCase().slice(0, 120);
    const sub = String(info.sub || '').trim();
    const gName = String(info.name || email.split('@')[0] || 'PayXGroup.com User').trim().slice(0, 80);

    if (!audOk || !issOk || !expOk || !emailVerified || !email || !sub) {
      return json({ success: false, message: 'Google অ্যাকাউন্ট ভেরিফিকেশন অসম্পূর্ণ বা অবৈধ।' }, 401);
    }

    await ensureUserExtendedColumns(env.DB);
    const signals = extractDeviceSignals(request, body);
    const hashed = await hashDeviceSignals(env.ADMIN_SESSION_SECRET, signals);
    const hasSignal = Boolean(signals.cookieDid || signals.clientDid || signals.deviceFp);

    let userRow = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ? LIMIT 1').bind(email).first();

    if (!userRow) {
      if (!hasSignal) {
        return json({ success: false, deviceVerifyRequired: true, message: MSG_DEVICE_VERIFY_REQUIRED }, 400);
      }
      const conflict = await findConflictingDeviceLock(env.DB, hashed, signals.ip, null);
      if (conflict) {
        return json({
          success: false,
          deviceLocked: true,
          reason: conflict.reason,
          message: MSG_DEVICE_LOCKED_NEW
        }, 403);
      }

      const placeholderPhone = `G-${sub.slice(-14)}`;
      // Ensure placeholder uniqueness even in extreme edge cases
      const phoneTaken = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(placeholderPhone).first();
      const finalPhone = phoneTaken ? `G-${randomHex(6)}` : placeholderPhone;
      const salt = randomHex(16);
      const hash = await sha256Hex(`GOOGLE_OAUTH:${randomHex(32)}`);
      const userCode = `PX-${Math.floor(100000 + Math.random() * 900000)}`;

      const insert = await env.DB.prepare(
        'INSERT INTO users (user_code, name, phone, email, password_salt, password_hash, role, wallet_balance, drive_balance, status) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)'
      ).bind(userCode, gName, finalPhone, email, salt, hash, 'Retailer', 'active').run();

      const newId = insert.meta?.last_row_id;
      try {
        const bindRes = await bindDeviceToUser(env.DB, newId, signals, hashed);
        const refCode = String(body.referralCode || getCookie(request, REF_COOKIE) || '').trim();
        if (refCode) {
          await recordReferralSignup(env.DB, newId, refCode, gName);
        }
        userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(newId).first();
        const token = await signToken(userSecret, {
          uid: userRow.id,
          phone: userRow.phone,
          email: userRow.email || email,
          iat: nowSec,
          exp: nowSec + USER_TTL_SEC
        });
        const userCookie = `${USER_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${USER_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`;
        const devCookie = buildDeviceLockCookie(bindRes.rawToken);
        return json({
          success: true,
          authenticated: true,
          deviceId: bindRes.rawToken,
          message: 'Google অ্যাকাউন্ট দিয়ে সফলভাবে লগইন হয়েছে!',
          user: sanitizeUser(userRow)
        }, 200, {}, [userCookie, devCookie]);
      } catch (err) {
        if (err && err.code === 'DEVICE_LOCK_CONFLICT') {
          await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(newId).run();
          return json({ success: false, deviceLocked: true, message: MSG_DEVICE_LOCKED_NEW }, 403);
        }
        throw err;
      }
    } else if (userRow.status === 'blocked') {
      return json({ success: false, message: 'আপনার অ্যাকাউন্টটি স্থগিত করা হয়েছে। সাপোর্টে যোগাযোগ করুন।' }, 403);
    }

    // Existing Google user — prevent logging into a 2nd account on a device locked to someone else
    const existingConflict = await findConflictingDeviceLock(env.DB, hashed, signals.ip, userRow.id);
    if (existingConflict) {
      return json({
        success: false,
        deviceLocked: true,
        reason: existingConflict.reason,
        message: MSG_DEVICE_LOCKED_LOGIN
      }, 403);
    }

    let bindRes = null;
    try {
      bindRes = await bindDeviceToUser(env.DB, userRow.id, signals, hashed);
    } catch (err) {
      if (err && err.code === 'DEVICE_LOCK_CONFLICT') {
        return json({ success: false, deviceLocked: true, message: MSG_DEVICE_LOCKED_LOGIN }, 403);
      }
      throw err;
    }

    const token = await signToken(userSecret, {
      uid: userRow.id,
      phone: userRow.phone,
      email: userRow.email || email,
      iat: nowSec,
      exp: nowSec + USER_TTL_SEC
    });

    const userCookie = `${USER_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${USER_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`;
    const devCookie = buildDeviceLockCookie(bindRes.rawToken);
    return json({
      success: true,
      authenticated: true,
      deviceId: bindRes.rawToken,
      message: 'Google অ্যাকাউন্ট দিয়ে সফলভাবে লগইন হয়েছে!',
      user: sanitizeUser(userRow)
    }, 200, {}, [userCookie, devCookie]);
  }

  // POST /api/auth/register
  if (method === 'POST' && action === 'register') {
    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const name = String(body.name || '').trim().slice(0, 80);
    const phone = normalizeBdPhone(body.phone);
    const email = String(body.email || '').trim().slice(0, 120);
    const password = String(body.password || '');

    if (!name || name.length < 2) {
      return json({ success: false, message: 'সঠিক নাম লিখুন।' }, 400);
    }
    if (!phone) {
      return json({ success: false, message: 'সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন (01XXXXXXXXX)।' }, 400);
    }
    if (password.length < 6) {
      return json({ success: false, message: 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।' }, 400);
    }

    const signals = extractDeviceSignals(request, body);
    const hashed = await hashDeviceSignals(env.ADMIN_SESSION_SECRET, signals);
    const hasSignal = Boolean(signals.cookieDid || signals.clientDid || signals.deviceFp);
    if (!hasSignal) {
      return json({ success: false, deviceVerifyRequired: true, message: MSG_DEVICE_VERIFY_REQUIRED }, 400);
    }

    const conflict = await findConflictingDeviceLock(env.DB, hashed, signals.ip, null);
    if (conflict) {
      return json({
        success: false,
        deviceLocked: true,
        reason: conflict.reason,
        message: MSG_DEVICE_LOCKED_NEW
      }, 403);
    }

    const existing = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(phone).first();
    if (existing) {
      return json({ success: false, message: 'এই মোবাইল নম্বর দিয়ে আগেই অ্যাকাউন্ট খোলা আছে! লগইন করুন।' }, 409);
    }

    const salt = randomHex(16);
    const hash = await sha256Hex(`${salt}:${password}`);
    const userCode = `PX-${Math.floor(100000 + Math.random() * 900000)}`;

    const insert = await env.DB.prepare(
      'INSERT INTO users (user_code, name, phone, email, password_salt, password_hash, role, wallet_balance, drive_balance, status) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)'
    ).bind(userCode, name, phone, email, salt, hash, 'Retailer', 'active').run();

    const userId = insert.meta?.last_row_id;
    let bindRes = null;
    try {
      bindRes = await bindDeviceToUser(env.DB, userId, signals, hashed);
    } catch (err) {
      if (err && err.code === 'DEVICE_LOCK_CONFLICT') {
        await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
        return json({ success: false, deviceLocked: true, message: MSG_DEVICE_LOCKED_NEW }, 403);
      }
      throw err;
    }

    const refCode = String(body.referralCode || getCookie(request, REF_COOKIE) || '').trim();
    if (refCode) {
      await recordReferralSignup(env.DB, userId, refCode, name);
    }

    const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signToken(userSecret, {
      uid: userId,
      phone,
      iat: nowSec,
      exp: nowSec + USER_TTL_SEC
    });

    const userCookie = `${USER_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${USER_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`;
    const devCookie = buildDeviceLockCookie(bindRes.rawToken);
    return json({
      success: true,
      authenticated: true,
      deviceId: bindRes.rawToken,
      message: 'অ্যাকাউন্ট সফলভাবে তৈরি হয়েছে!',
      user: sanitizeUser(userRow)
    }, 201, {}, [userCookie, devCookie]);
  }

  // POST /api/auth/login
  if (method === 'POST' && action === 'login') {
    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const phone = normalizeBdPhone(body.phone);
    const password = String(body.password || '');
    if (!phone || !password) {
      return json({ success: false, message: 'মোবাইল নম্বর এবং পাসওয়ার্ড দিন।' }, 400);
    }

    const userRow = await env.DB.prepare('SELECT * FROM users WHERE phone = ?').bind(phone).first();
    if (!userRow) {
      return json({ success: false, message: 'ভুল মোবাইল নম্বর বা পাসওয়ার্ড!' }, 401);
    }
    if (userRow.status === 'blocked') {
      return json({ success: false, message: 'আপনার অ্যাকাউন্টটি স্থগিত করা হয়েছে। সাপোর্টে যোগাযোগ করুন।' }, 403);
    }

    const candidateHash = await sha256Hex(`${userRow.password_salt}:${password}`);
    if (!timingSafeEqual(candidateHash, String(userRow.password_hash).toLowerCase())) {
      return json({ success: false, message: 'ভুল মোবাইল নম্বর বা পাসওয়ার্ড!' }, 401);
    }

    const signals = extractDeviceSignals(request, body);
    const hashed = await hashDeviceSignals(env.ADMIN_SESSION_SECRET, signals);
    const loginConflict = await findConflictingDeviceLock(env.DB, hashed, signals.ip, userRow.id);
    if (loginConflict) {
      return json({
        success: false,
        deviceLocked: true,
        reason: loginConflict.reason,
        message: MSG_DEVICE_LOCKED_LOGIN
      }, 403);
    }

    let bindRes = null;
    try {
      bindRes = await bindDeviceToUser(env.DB, userRow.id, signals, hashed);
    } catch (err) {
      if (err && err.code === 'DEVICE_LOCK_CONFLICT') {
        return json({ success: false, deviceLocked: true, message: MSG_DEVICE_LOCKED_LOGIN }, 403);
      }
      throw err;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signToken(userSecret, {
      uid: userRow.id,
      phone: userRow.phone,
      iat: nowSec,
      exp: nowSec + USER_TTL_SEC
    });

    const userCookie = `${USER_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${USER_TTL_SEC}; HttpOnly; Secure; SameSite=Lax`;
    const devCookie = buildDeviceLockCookie(bindRes.rawToken);
    return json({
      success: true,
      authenticated: true,
      deviceId: bindRes.rawToken,
      message: 'সফলভাবে লগইন হয়েছে!',
      user: sanitizeUser(userRow)
    }, 200, {}, [userCookie, devCookie]);
  }

  // POST /api/auth/bind-device — Retroactively lock already-logged-in sessions to their device
  if (method === 'POST' && action === 'bind-device') {
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false }, 401);
    }
    const userRow = await env.DB.prepare('SELECT id, status FROM users WHERE id = ?').bind(payload.uid).first();
    if (!userRow || userRow.status === 'blocked') {
      return json({ success: false, authenticated: false }, 401);
    }
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const signals = extractDeviceSignals(request, body);
    const hashed = await hashDeviceSignals(env.ADMIN_SESSION_SECRET, signals);
    const conflict = await findConflictingDeviceLock(env.DB, hashed, signals.ip, userRow.id);
    if (conflict) {
      return json({
        success: false,
        deviceLocked: true,
        reason: conflict.reason,
        message: MSG_DEVICE_LOCKED_LOGIN
      }, 403);
    }
    try {
      const bindRes = await bindDeviceToUser(env.DB, userRow.id, signals, hashed);
      return json({ success: true, deviceId: bindRes.rawToken }, 200, {}, [buildDeviceLockCookie(bindRes.rawToken)]);
    } catch (err) {
      if (err && err.code === 'DEVICE_LOCK_CONFLICT') {
        return json({ success: false, deviceLocked: true, message: MSG_DEVICE_LOCKED_LOGIN }, 403);
      }
      throw err;
    }
  }

  // POST /api/auth/location — Save verified user's GPS location + reverse-geocoded exact address for Admin Panel
  if (method === 'POST' && action === 'location') {
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false, message: 'লগইন করুন।' }, 401);
    }
    await ensureUserExtendedColumns(env.DB);
    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const isFallback = body.fallback === true;
    let lat = Number(body.lat);
    let lng = Number(body.lng);
    let address = '';

    if (isFallback || !isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      if (!isFallback) {
        return json({ success: false, message: 'অবৈধ লোকেশন কো-অর্ডিনেট।' }, 400);
      }
      // Smart server-side Cloudflare Edge IP location fallback (zero permission block!)
      const cf = request.cf || {};
      const cfLat = Number(cf.latitude);
      const cfLng = Number(cf.longitude);
      if (isFinite(cfLat) && isFinite(cfLng) && (cfLat !== 0 || cfLng !== 0)) {
        lat = cfLat;
        lng = cfLng;
      } else {
        lat = 23.8103;
        lng = 90.4125;
      }
      const parts = [cf.city, cf.region, cf.postalCode, cf.country].filter(Boolean);
      const label = parts.length ? parts.join(', ') : `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      address = `${label} (Approx IP)`.slice(0, 260);
    } else {
      // Exact GPS — server-side reverse geocoding via OpenStreetMap Nominatim
      address = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
      try {
        const geoRes = await fetch(
          `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18&addressdetails=1`,
          { headers: { 'User-Agent': 'PayXGroup.com/1.0 (https://playxgroup.com)', 'Accept-Language': 'en' } }
        );
        if (geoRes.ok) {
          const geo = await geoRes.json().catch(() => null);
          if (geo && geo.display_name) {
            address = String(geo.display_name).slice(0, 260);
          }
        }
      } catch {
        // Fallback stays exact GPS coordinates
      }
    }

    await env.DB.prepare(
      "UPDATE users SET location_lat = ?, location_lng = ?, location_address = ?, location_updated_at = datetime('now') WHERE id = ?"
    ).bind(lat, lng, address, payload.uid).run();

    const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first();
    return json({
      success: true,
      approximate: isFallback,
      locationAddress: address,
      locationLat: lat,
      locationLng: lng,
      user: sanitizeUser(userRow)
    });
  }

  // POST /api/auth/avatar — Save or remove user's uploaded profile photo (strictly validated base64 image)
  if (method === 'POST' && action === 'avatar') {
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false, message: 'ছবি আপলোড করতে আগে লগইন করুন!' }, 401);
    }
    await ensureUserExtendedColumns(env.DB);
    let body = {};
    try { body = await request.json(); } catch { return json({ success: false, message: 'অবৈধ রিকোয়েস্ট।' }, 400); }

    const raw = String(body.avatar || '').trim();
    if (raw) {
      if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw)) {
        return json({ success: false, message: 'শুধুমাত্র JPG, PNG অথবা WEBP ছবি আপলোড করা যাবে!' }, 400);
      }
      if (raw.length > 220000) {
        return json({ success: false, message: 'ছবির সাইজ বেশি বড়! অনুগ্রহ করে ছোট ছবি নির্বাচন করুন।' }, 413);
      }
    }

    await env.DB.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').bind(raw, payload.uid).run();
    const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first();
    return json({
      success: true,
      avatarUrl: userRow?.avatar_url || '',
      message: raw ? 'প্রোফাইল ছবি সফলভাবে আপডেট হয়েছে!' : 'প্রোফাইল ছবি মুছে ফেলা হয়েছে।',
      user: sanitizeUser(userRow)
    });
  }

  // GET /api/auth/me
  if (method === 'GET' && action === 'me') {
    await ensureUserExtendedColumns(env.DB);
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false }, 401);
    }
    const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first();
    if (!userRow || userRow.status === 'blocked') {
      return json({ success: false, authenticated: false }, 401);
    }
    return json({ success: true, authenticated: true, user: sanitizeUser(userRow) });
  }

  // POST /api/auth/logout
  if (method === 'POST' && action === 'logout') {
    const clear = `${USER_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
    return json({ success: true, authenticated: false, message: 'লগআউট সম্পন্ন হয়েছে।' }, 200, { 'Set-Cookie': clear });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
