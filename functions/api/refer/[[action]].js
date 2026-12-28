// Real Cloudflare D1 Referral Dashboard Endpoint
import {
  USER_COOKIE,
  json,
  sha256Hex,
  verifyToken,
  ensureReferralsTables
} from '../../../lib/server.js';

function maskName(name) {
  const s = String(name || 'User').trim();
  if (s.length <= 2) return s;
  const parts = s.split(/\s+/);
  return parts.map((p, i) => (i === 0 ? p : p[0] + '***')).join(' ').slice(0, 32);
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
    return json({ success: false, authenticated: false, message: 'রেফার লিংক দেখতে আগে লগইন করুন!' }, 401);
  }

  if (method === 'GET' && (action === 'stats' || action === '')) {
    await ensureReferralsTables(env.DB);
    const me = await env.DB.prepare('SELECT id, user_code, reward_coins FROM users WHERE id = ?').bind(payload.uid).first();
    if (!me) return json({ success: false, message: 'ইউজার পাওয়া যায়নি।' }, 404);

    const origin = new URL(request.url).origin || 'https://payxmarket.cyou';
    const refCode = me.user_code;
    const referralLink = `${origin}/?ref=${encodeURIComponent(refCode)}`;

    const { results } = await env.DB.prepare(
      `SELECT r.id, r.has_signed_up, r.has_deposited, r.has_recharged, r.progress, r.successful_recharges, r.coins_earned, r.created_at,
              u.name AS friend_name
       FROM referrals r
       LEFT JOIN users u ON u.id = r.referred_id
       WHERE r.referrer_id = ?
       ORDER BY r.id DESC LIMIT 100`
    ).bind(payload.uid).all();

    const list = (results || []).map(r => ({
      id: r.id,
      friendName: maskName(r.friend_name || 'Friend'),
      hasSignedUp: Number(r.has_signed_up || 0) === 1,
      hasDeposited: Number(r.has_deposited || 0) === 1,
      hasRecharged: Number(r.has_recharged || 0) === 1,
      progress: Number(r.progress || 50),
      successfulRecharges: Number(r.successful_recharges || 0),
      coinsEarned: Number(r.coins_earned || 0),
      createdAt: r.created_at
    }));

    const summary = {
      total: list.length,
      signedUp50: list.filter(i => i.progress >= 50).length,
      deposited70: list.filter(i => i.progress >= 70).length,
      completed100: list.filter(i => i.progress >= 100).length,
      totalRecharges: list.reduce((s, i) => s + i.successfulRecharges, 0),
      totalCoinsEarned: list.reduce((s, i) => s + i.coinsEarned, 0),
      userRewardCoins: Number(me.reward_coins || 0)
    };

    return json({
      success: true,
      referralCode: refCode,
      referralLink,
      summary,
      referrals: list
    });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
