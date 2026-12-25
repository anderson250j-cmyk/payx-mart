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
    siteName: s.siteName || 'PayX.Market',
    tagline: s.tagline || 'One Platform. Endless Services.',
    marqueeText: s.marqueeText || DEFAULT_MARQUEE,
    noticeBannerTitle: s.noticeBannerTitle || 'PayX.Market-এ স্বাগতম!',
    noticeDetails: s.noticeDetails || 'সকল অপারেটরে অটো রিচার্জ ও ড্রাইভ প্যাক চালু আছে। ২৪ ঘন্টা নির্বিঘ্নে সেবা উপভোগ করুন।',
    whatsapp: s.whatsapp || '8801934109081',
    minRecharge: Number(s.minRecharge || 10),
    maxRecharge: Number(s.maxRecharge || 5000),
    minDeposit: Number(s.minDeposit || 20),
    bkashNumber: s.bkashNumber || '01934109081',
    nagadNumber: s.nagadNumber || '01934109081',
    rocketNumber: s.rocketNumber || '01934109081',
    rechargeMode: s.rechargeMode || 'auto',
    vipPrice: Number(s.vipPrice || 499),
    coinValueBdt: Number(s.coinValueBdt || 1),
    lifetimeRedeemThreshold: Number(s.lifetimeRedeemThreshold || 1000)
  };
}
