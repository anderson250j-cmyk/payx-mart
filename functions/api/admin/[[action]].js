// Server-side Admin Authentication & Protection (Cloudflare Pages Function)
// Uses HMAC-SHA256 signed HttpOnly cookies, salted SHA-256 password verification,
// constant-time comparison, User-Agent binding, and per-IP brute-force lockout.
// Source code is intentionally clean and unencrypted for easy future updates.

const SESSION_COOKIE = 'payx_adm_session';
const SESSION_TTL_SEC = 12 * 60 * 60; // 12 hours
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

// Per-isolate brute-force tracker (IP -> { count, lockedUntil })
const loginAttempts = new Map();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders
    }
  });
}

function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input) {
  const enc = new TextEncoder().encode(String(input));
  const digest = await crypto.subtle.digest('SHA-256', enc);
  return toHex(digest);
}

async function hmacHex(secret, message) {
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

async function signSession(secret, payload) {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = await hmacHex(secret, encoded);
  return `${encoded}.${sig}`;
}

async function verifySession(request, env) {
  const secret = env.ADMIN_SESSION_SECRET || '';
  if (!secret || secret.length < 32) return null;

  const token = getCookie(request, SESSION_COOKIE);
  if (!token || !token.includes('.')) return null;

  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;

  const expected = await hmacHex(secret, encoded);
  if (!timingSafeEqual(sig, expected)) return null;

  try {
    const payload = JSON.parse(base64UrlDecode(encoded));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) return null;

    // Bind session to User-Agent fingerprint to stop stolen cookie replay
    const uaHash = (await sha256Hex(request.headers.get('User-Agent') || '')).slice(0, 16);
    if (!timingSafeEqual(payload.ua || '', uaHash)) return null;

    return payload;
  } catch {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const actionPath = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();

  // Fail closed if server secrets are not configured
  if (!env.ADMIN_SESSION_SECRET || !env.ADMIN_PASSWORD_HASH || !env.ADMIN_PASSWORD_SALT) {
    return json({
      success: false,
      authenticated: false,
      message: 'অ্যাডমিন সার্ভার সিকিউরিটি কনফিগার করা হয়নি!'
    }, 503);
  }

  // POST /api/admin/login — Real server-side login with brute-force protection
  if (method === 'POST' && actionPath === 'login') {
    const ip = getClientIp(request);
    const now = Date.now();
    const record = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };

    if (record.lockedUntil > now) {
      const minsLeft = Math.ceil((record.lockedUntil - now) / 60000);
      return json({
        success: false,
        message: `অতিরিক্ত ভুল চেষ্টার কারণে অ্যাকাউন্ট লক করা হয়েছে। ${minsLeft} মিনিট পর আবার চেষ্টা করুন।`
      }, 429);
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: 'অবৈধ রিকোয়েস্ট ফরম্যাট।' }, 400);
    }

    const expectedUser = String(env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
    const submittedUser = String(body.username || '').trim().toLowerCase();
    const submittedPass = String(body.password || '');

    // Allow empty username only when coming from PIN-only owner modal on main site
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

    // Success — clear rate limit and issue HttpOnly signed cookie
    loginAttempts.delete(ip);
    const uaHash = (await sha256Hex(request.headers.get('User-Agent') || '')).slice(0, 16);
    const nowSec = Math.floor(Date.now() / 1000);
    const token = await signSession(env.ADMIN_SESSION_SECRET, {
      sub: expectedUser,
      role: 'Super-Admin',
      ua: uaHash,
      iat: nowSec,
      exp: nowSec + SESSION_TTL_SEC
    });

    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_TTL_SEC}; HttpOnly; Secure; SameSite=Strict`;
    return json({
      success: true,
      authenticated: true,
      message: 'সফলভাবে সুরক্ষিত অ্যাডমিন প্যানেলে লগইন হয়েছে!',
      admin: { name: 'Super Admin', role: 'Super-Admin' }
    }, 200, { 'Set-Cookie': cookie });
  }

  // GET /api/admin/session — Server-side session verification
  if (method === 'GET' && actionPath === 'session') {
    const session = await verifySession(request, env);
    if (!session) {
      return json({ success: false, authenticated: false }, 401);
    }
    return json({
      success: true,
      authenticated: true,
      admin: { name: 'Super Admin', role: session.role || 'Super-Admin' }
    });
  }

  // POST /api/admin/logout — Clear HttpOnly session cookie
  if (method === 'POST' && actionPath === 'logout') {
    const clearCookie = `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
    return json({ success: true, authenticated: false, message: 'লগআউট সম্পন্ন হয়েছে।' }, 200, { 'Set-Cookie': clearCookie });
  }

  // Every other /api/admin/* call requires a valid server-verified session
  const session = await verifySession(request, env);
  if (!session) {
    return json({ success: false, authenticated: false, message: 'অননুমোদিত প্রবেশ! দয়া করে লগইন করুন।' }, 401);
  }

  // Authenticated static-mode acknowledgement for CRUD endpoints
  return json({ success: false, authorized: true, staticMode: true, message: 'Static cloud mode' }, 200);
}
