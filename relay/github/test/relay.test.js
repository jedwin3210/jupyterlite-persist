import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import relay from '../src/index.js';

const ORIGIN = 'http://localhost:8765';
const CALLBACK = `${ORIGIN}/extensions/jupyterlite-persist/static/github-callback.html`;
const env = {
  GITHUB_CLIENT_ID: 'Iv23test',
  GITHUB_CLIENT_SECRET: 'shh',
  ALLOWED_ORIGINS: `${ORIGIN}, https://example.github.io`,
  ALLOWED_REDIRECTS: CALLBACK
};
const VERIFIER = 'a'.repeat(64);
const realFetch = globalThis.fetch;
let calls = [];

function upstream(status, json) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(json === undefined ? null : JSON.stringify(json), { status });
  };
}

const post = (path, body, origin = ORIGIN) =>
  relay.fetch(
    new Request(`https://relay.test${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    }),
    env
  );

afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
});

test('rejects unknown origins before doing anything', async () => {
  upstream(200, {});
  const res = await post('/token', { code: 'x', code_verifier: VERIFIER, redirect_uri: CALLBACK }, 'https://evil.test');
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(calls.length, 0);
});

test('answers the CORS preflight for an allowed origin only', async () => {
  const ok = await relay.fetch(new Request('https://relay.test/token', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(ok.headers.get('Access-Control-Allow-Methods'), 'POST');
});

test('rejects a redirect_uri that is not registered', async () => {
  upstream(200, {});
  const res = await post('/token', { code: 'x', code_verifier: VERIFIER, redirect_uri: 'https://evil.test/cb' });
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test('rejects a missing or malformed PKCE verifier', async () => {
  upstream(200, {});
  assert.equal((await post('/token', { code: 'x', redirect_uri: CALLBACK })).status, 400);
  assert.equal((await post('/token', { code: 'x', code_verifier: 'short', redirect_uri: CALLBACK })).status, 400);
  assert.equal(calls.length, 0);
});

test('rejects oversized and non-JSON bodies, and unknown paths', async () => {
  upstream(200, {});
  assert.equal((await post('/token', 'x'.repeat(5000))).status, 413);
  assert.equal((await post('/token', 'not json')).status, 400);
  assert.equal((await post('/refresh', { refresh_token: 'r' })).status, 404);
  assert.equal(calls.length, 0);
});

test('exchanges a code and returns only the allowed fields', async () => {
  upstream(200, { access_token: 'ghu_1', expires_in: 28800, refresh_token: 'ghr_secret', refresh_token_expires_in: 1, token_type: 'bearer', scope: '' });
  const res = await post('/token', { code: 'abc', code_verifier: VERIFIER, redirect_uri: CALLBACK, repository_id: 42 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const body = await res.json();
  assert.deepEqual(body, { access_token: 'ghu_1', expires_in: 28800, token_type: 'bearer', scope: '' });
  const sent = new URLSearchParams(calls[0].init.body.toString());
  assert.equal(calls[0].url, 'https://github.com/login/oauth/access_token');
  assert.equal(sent.get('client_secret'), 'shh');
  assert.equal(sent.get('code_verifier'), VERIFIER);
  assert.equal(sent.get('repository_id'), '42');
  assert.equal(calls[0].init.headers['User-Agent'], 'jupyterlite-persist-relay');
});

test('passes GitHub errors through without leaking anything else', async () => {
  upstream(200, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.', error_uri: 'x' });
  const body = await (await post('/token', { code: 'abc', code_verifier: VERIFIER, redirect_uri: CALLBACK })).json();
  assert.deepEqual(body, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
});

test('maps a broken upstream answer to upstream_error', async () => {
  globalThis.fetch = async () => new Response('<html>', { status: 500 });
  const res = await post('/token', { code: 'abc', code_verifier: VERIFIER, redirect_uri: CALLBACK });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'upstream_error' });
});

test('revokes a token with the app credentials', async () => {
  upstream(204);
  const res = await post('/revoke', { access_token: 'ghu_1' });
  assert.equal(res.status, 204);
  assert.equal(calls[0].url, 'https://api.github.com/applications/Iv23test/token');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].init.headers.Authorization, `Basic ${btoa('Iv23test:shh')}`);
});
