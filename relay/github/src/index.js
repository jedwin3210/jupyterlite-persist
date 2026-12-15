const GH_TOKEN = 'https://github.com/login/oauth/access_token';
const GH_API = 'https://api.github.com';
const USER_AGENT = 'jupyterlite-persist-relay';
const KEEP = ['access_token', 'expires_in', 'token_type', 'scope', 'error', 'error_description'];
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const MAX_BODY = 4096;

const list = value =>
  String(value ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);

const empty = (status, headers) => new Response(null, { status, headers });

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    if (!origin || !list(env.ALLOWED_ORIGINS).includes(origin)) {
      return empty(403);
    }
    const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
    if (request.method === 'OPTIONS') {
      return empty(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600'
      });
    }
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST' || (path !== '/token' && path !== '/revoke')) {
      return empty(404, cors);
    }
    const raw = await request.text();
    if (raw.length > MAX_BODY) {
      return empty(413, cors);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return empty(400, cors);
    }
    if (!body || typeof body !== 'object') {
      return empty(400, cors);
    }
    const noStore = { ...cors, 'Cache-Control': 'no-store' };

    if (path === '/revoke') {
      if (typeof body.access_token !== 'string') {
        return empty(400, cors);
      }
      const res = await fetch(`${GH_API}/applications/${env.GITHUB_CLIENT_ID}/token`, {
        method: 'DELETE',
        headers: {
          Authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT
        },
        body: JSON.stringify({ access_token: body.access_token })
      });
      return empty(res.ok || res.status === 404 ? 204 : 502, noStore);
    }

    if (
      typeof body.code !== 'string' ||
      !VERIFIER.test(body.code_verifier ?? '') ||
      !list(env.ALLOWED_REDIRECTS).includes(body.redirect_uri)
    ) {
      return empty(400, cors);
    }
    const params = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code: body.code,
      code_verifier: body.code_verifier,
      redirect_uri: body.redirect_uri
    });
    if (/^\d+$/.test(String(body.repository_id ?? ''))) {
      params.set('repository_id', String(body.repository_id));
    }
    const res = await fetch(GH_TOKEN, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT
      },
      body: params
    });
    const json = await res.json().catch(() => null);
    const source = json && typeof json === 'object' ? json : { error: 'upstream_error' };
    const out = Object.fromEntries(KEEP.filter(key => key in source).map(key => [key, source[key]]));
    return new Response(JSON.stringify(out), {
      status: res.ok ? 200 : 502,
      headers: { ...noStore, 'Content-Type': 'application/json' }
    });
  }
};
