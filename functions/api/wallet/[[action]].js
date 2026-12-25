// Real Cloudflare D1 Wallet Endpoints (Reward Coin Redeem)
import {
  USER_COOKIE,
  json,
  sha256Hex,
  verifyToken,
  getSettingsMap,
  sanitizeUser
} from '../../../lib/server.js';

export async function onRequest(context) {
  const { request, env, params } = context;
  const action = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const method = request.method.toUpperCase();

  if (!env.DB || !env.ADMIN_SESSION_SECRET) {
    return json({ success: false, message: 'সার্ভার ডাটাবেস কনফিগার করা হয়নি।' }, 503);
  }

  if (method === 'POST' && action === 'redeem-coins') {
    const userSecret = await sha256Hex(`USER_TOKEN:${env.ADMIN_SESSION_SECRET}`);
    const payload = await verifyToken(request, USER_COOKIE, userSecret, false);
    if (!payload?.uid) {
      return json({ success: false, authenticated: false, message: 'কয়েন রিডিম করতে আগে লগইন করুন!' }, 401);
    }

    const [userRow, s] = await Promise.all([
      env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.uid).first(),
      getSettingsMap(env.DB)
    ]);

    if (!userRow || userRow.status === 'blocked') {
      return json({ success: false, message: 'অ্যাকাউন্ট পাওয়া যায়নি বা স্থগিত করা হয়েছে।' }, 403);
    }

    const threshold = Number(s.lifetimeRedeemThreshold || 1000);
    const coinVal = Number(s.coinValueBdt || 1);
    const coins = Number(userRow.reward_coins || 0);
    const spend = Number(userRow.lifetime_spend || 0);

    if (spend < threshold) {
      return json({ success: false, message: `কয়েন রিডিম আনলক হতে কমপক্ষে ৳${threshold} ট্রানজ্যাকশন প্রয়োজন।` }, 400);
    }
    if (coins <= 0) {
      return json({ success: false, message: 'আপনার রিডিম করার মতো কোনো কয়েন নেই।' }, 400);
    }

    const creditAmount = coins * coinVal;
    const claim = await env.DB.prepare(
      'UPDATE users SET reward_coins = 0, wallet_balance = wallet_balance + ? WHERE id = ? AND reward_coins = ?'
    ).bind(creditAmount, userRow.id, coins).run();

    if (!claim.meta?.changes) {
      return json({ success: false, message: 'রিডিম ব্যর্থ হয়েছে, আবার চেষ্টা করুন।' }, 409);
    }

    const trxId = `RWD-${Date.now().toString(36).toUpperCase()}`;
    await env.DB.prepare(
      `INSERT INTO transactions (trx_id, user_id, user_name, user_phone, target_number, operator, category, title, tx_type, amount, status)
       VALUES (?, ?, ?, ?, ?, 'Reward', 'reward', ?, 'credit', ?, 'Completed')`
    ).bind(trxId, userRow.id, userRow.name, userRow.phone, userRow.phone, `Reward Coins Redeemed (${coins} coins)`, creditAmount).run();

    const updatedUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userRow.id).first();
    return json({
      success: true,
      trxId,
      credited: creditAmount,
      message: `🎉 ${coins} কয়েন রিডিম করে ওয়ালেটে ৳${creditAmount} যোগ করা হয়েছে!`,
      user: sanitizeUser(updatedUser)
    });
  }

  return json({ success: false, message: 'Not found' }, 404);
}
