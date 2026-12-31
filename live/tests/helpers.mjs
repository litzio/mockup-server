import assert from 'node:assert/strict';
import { startLive } from '../server.mjs';

export async function setup(t, options) {
  const live = await startLive(options);
  t.after(live.close);
  const auth = { Authorization: 'Bearer ' + live.pat };
  async function request(path, { method = 'GET', body, headers = auth, status = 200 } = {}) {
    const raw = typeof body === 'string' || body instanceof FormData || Buffer.isBuffer(body);
    const res = await fetch(path.startsWith('http') ? path : live.base + path, {
      method, headers: { ...body && !raw && { 'Content-Type': 'application/json' }, ...headers },
      body: raw ? body : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    const data = type.includes('json') ? await res.json() : await res.text();
    assert.equal(res.status, status, method + ' ' + path + ' ' + JSON.stringify(data).slice(0, 220));
    return { data, headers: res.headers };
  }
  const call = async (path, options) => (await request(path, options)).data;
  const admin = (name, body, status = 200) => call(new URL('/__admin/' + name, live.base).href,
    { method: name === 'requests' ? 'GET' : 'POST', body, status, headers: {} });
  return { ...live, request, call, admin, auth };
}
