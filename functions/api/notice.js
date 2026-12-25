// Public Live Notice Endpoint backed by Cloudflare D1
import { json, buildSettingsObject } from '../../lib/server.js';

export async function onRequest(context) {
  const { env, request } = context;
  if (request.method.toUpperCase() !== 'GET') {
    return json({ success: false, message: 'Method not allowed' }, 405);
  }
  if (!env.DB) {
    return json({ success: false, message: 'Database unavailable' }, 503);
  }

  const s = await buildSettingsObject(env.DB);
  return json({
    success: true,
    notice: {
      title: s.marqueeText,
      bannerTitle: s.noticeBannerTitle,
      details: s.noticeDetails,
      whatsapp: s.whatsapp
    }
  });
}
