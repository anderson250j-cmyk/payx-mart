// Cloudflare Pages Function proxy for Success TopUp API
// Keeps SUCCESSTOPUP_KEY and SUCCESSTOPUP_SECRET secure on the server edge.
// Only 'drives' catalog lookup is public; balance/recharge/bill-pay/status require a verified Admin session!
import { ADMIN_COOKIE, verifyToken } from '../../../lib/server.js';

const BASE_URL = 'https://api.successtopup.com/api';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    }
  });
}

export async function onRequest(context) {
  const { request, env, params } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      }
    });
  }

  const key = env.SUCCESSTOPUP_KEY || '';
  const secret = env.SUCCESSTOPUP_SECRET || '';

  if (!key || !secret || key.length < 8 || secret.length < 8) {
    return json({
      result: false,
      configured: false,
      message: 'Success TopUp full API key & secret not configured in Cloudflare Pages environment variables (SUCCESSTOPUP_KEY, SUCCESSTOPUP_SECRET).'
    }, 503);
  }

  const actionPath = Array.isArray(params.action) ? params.action.join('/') : (params.action || '');
  const url = new URL(request.url);

  // Protect sensitive reseller API actions behind authenticated Admin session
  if (actionPath !== 'drives') {
    const adminSession = env.ADMIN_SESSION_SECRET
      ? await verifyToken(request, ADMIN_COOKIE, env.ADMIN_SESSION_SECRET, true)
      : null;
    if (!adminSession) {
      return json({
        result: false,
        authenticated: false,
        message: 'এই API অ্যাকশন শুধুমাত্র অ্যাডমিনের জন্য সংরক্ষিত!'
      }, 401);
    }
  }

  try {
    let endpoint = '';
    let payload = {
      successtopup_key: key,
      successtopup_secret: secret
    };

    if (actionPath === 'drives') {
      endpoint = '/drives';
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
      payload.operator = (body.operator || url.searchParams.get('operator') || 'ALL').toUpperCase();
      payload.type = (body.type || url.searchParams.get('type') || 'drive').toLowerCase();
    } else if (actionPath === 'balance') {
      endpoint = '/balance';
    } else if (actionPath === 'recharge' && request.method === 'POST') {
      endpoint = '/recharge';
      const body = await request.json();
      payload = {
        ...payload,
        number: body.number,
        type: body.type || 'prepaid',
        operator: body.operator,
        amount: Number(body.amount),
        trxid: body.trxid || `PAYX-${Date.now()}`
      };
    } else if (actionPath === 'status' && request.method === 'POST') {
      endpoint = '/status';
      const body = await request.json();
      payload.trxid = body.trxid;
    } else if (actionPath === 'bill-pay' && request.method === 'POST') {
      endpoint = '/bill-pay';
      const body = await request.json();
      payload = {
        ...payload,
        billOperator: body.billOperator,
        billNumber: body.billNumber,
        billAmount: Number(body.billAmount),
        mobileNumber: body.mobileNumber,
        monthName: body.monthName,
        note: body.note || '',
        trxid: body.trxid || `PAYX-BILL-${Date.now()}`
      };
    } else {
      return json({ result: false, message: `Unknown action: ${actionPath}` }, 404);
    }

    const upstream = await fetch(`${BASE_URL}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await upstream.json().catch(() => ({ result: false, message: 'Invalid upstream response' }));
    return json({ ...data, configured: true }, upstream.ok ? 200 : upstream.status);
  } catch (err) {
    return json({ result: false, message: err.message || 'Upstream request failed' }, 502);
  }
}
