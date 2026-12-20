// Shared server-side helpers for Cloudflare Pages Functions (PayxMarket)

export const ADMIN_COOKIE = 'payx_adm_session';
export const USER_COOKIE = 'payx_user_session';
export const SESSION_TTL_SEC = 12 * 60 * 60; // 12h admin
export const USER_TTL_SEC = 7 * 24 * 60 * 60; // 7d user

export function json(data, status = 200, extraHeaders = {}) {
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
    status: u.status || 'active',
    createdAt: u.created_at
  };
}
