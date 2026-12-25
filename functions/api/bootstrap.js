// Public Live Bootstrap Endpoint backed by Cloudflare D1 (Zero fake users/ledger)
import { json, ensureCatalogSeeded, buildSettingsObject, throttledAutoRetry } from '../../lib/server.js';

export async function onRequest(context) {
  const { env, request } = context;
  if (request.method.toUpperCase() !== 'GET') {
    return json({ success: false, message: 'Method not allowed' }, 405);
  }
  if (!env.DB) {
    return json({ success: false, message: 'Database unavailable' }, 503);
  }

  // Background check (throttled to 45s & skipped immediately if no Pending telecom orders exist)
  if (context.waitUntil) {
    context.waitUntil(throttledAutoRetry(env, 45000).catch(() => {}));
  }

  await ensureCatalogSeeded(env.DB);
  const [settings, bundlesRes, productsRes] = await Promise.all([
    buildSettingsObject(env.DB),
    env.DB.prepare('SELECT id, op, title, price, validity, cashback FROM bundles ORDER BY created_at DESC').all(),
    env.DB.prepare('SELECT id, name, category, emoji, price, stock FROM products ORDER BY created_at DESC').all()
  ]);

  const bundles = (bundlesRes.results || []).map(b => ({
    id: b.id,
    op: b.op,
    title: b.title,
    price: Number(b.price || 0),
    validity: b.validity || '৩০ দিন',
    cashback: b.cashback || ''
  }));

  const products = (productsRes.results || []).map(p => ({
    id: p.id,
    name: p.name,
    category: p.category || 'Gadgets',
    emoji: p.emoji || '📦',
    price: Number(p.price || 0),
    stock: Number(p.stock || 0)
  }));

  const shopCategories = ['All', ...new Set(products.map(p => p.category).filter(Boolean))];

  return json({
    success: true,
    source: 'd1',
    settings,
    notice: {
      title: settings.marqueeText,
      bannerTitle: settings.noticeBannerTitle,
      details: settings.noticeDetails,
      whatsapp: settings.whatsapp
    },
    bundles,
    products,
    shopCategories
  });
}
