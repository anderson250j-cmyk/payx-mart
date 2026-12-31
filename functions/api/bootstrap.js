// Public Live Bootstrap Endpoint backed by Cloudflare D1 (Zero fake users/ledger)
import {
  json,
  ensureCatalogSeeded,
  ensureProductImageColumn,
  buildSettingsObject,
  getHeroSlides,
  getOfferDiscounts,
  getShopProductDiscounts,
  throttledAutoRetry,
  ensureTutorialsTable,
  getReferConfig
} from '../../lib/server.js';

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
  await ensureProductImageColumn(env.DB);
  await ensureTutorialsTable(env.DB);
  const [settings, bundlesRes, productsRes, tutorialsRes, heroSlides, offerDiscounts, shopProductDiscounts, referConfig] = await Promise.all([
    buildSettingsObject(env.DB),
    env.DB.prepare('SELECT id, op, title, price, validity, cashback FROM bundles ORDER BY created_at DESC').all(),
    env.DB.prepare('SELECT id, name, category, emoji, image_url, description, price, stock FROM products ORDER BY created_at DESC').all(),
    env.DB.prepare('SELECT id, category, title, description, video_url, sort_order FROM tutorials WHERE active = 1 ORDER BY sort_order ASC, created_at DESC').all(),
    getHeroSlides(env.DB),
    getOfferDiscounts(env.DB),
    getShopProductDiscounts(env.DB),
    getReferConfig(env.DB)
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
    category: p.category || 'Physical Product',
    emoji: p.emoji || '📦',
    imageUrl: p.image_url || '',
    description: p.description || '',
    price: Number(p.price || 0),
    discountPercent: Math.max(0, Math.min(90, Number(shopProductDiscounts?.[p.id] || 0))),
    stock: Number(p.stock || 0)
  }));

  const tutorials = (tutorialsRes.results || []).map(t => ({
    id: t.id,
    category: t.category || 'general',
    title: t.title || '',
    description: t.description || '',
    videoUrl: t.video_url || '',
    sortOrder: Number(t.sort_order || 0)
  }));

  const shopCategories = ['All', 'Physical Product', 'Digital Product'];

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
    tutorials,
    referConfig,
    shopCategories,
    heroSlides: heroSlides.filter(s => s && s.active !== false),
    offerDiscounts,
    shopProductDiscounts
  });
}
