import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const session = '/rest/auth/1/session';
const tokens = '/rest/pat/latest/tokens';
const me = '/rest/api/2/myself';
const post = (body, headers, status) => ({ method: 'POST', body, headers, status });
const xsrf = { 'X-Atlassian-Token': 'no-check' };

test('form, JSON session, XSRF, logout, idle clock and forced expiry', async t => {
  let clock = Date.UTC(2026, 11, 31);
  const { base, username, password, request, call, admin } = await setup(t, { now: () => clock });
  assert.equal(new URL(base).hostname, '127.0.0.1');
  assert.match(await call('/login.jsp', { headers: {} }), /<form/);
  const form = new URLSearchParams({ username, password }).toString();
  const page = await request('/login.jsp', post(form, { 'Content-Type': 'application/x-www-form-urlencoded' }));
  assert.match(page.headers.get('set-cookie'), /^JSESSIONID=/);
  await call(session, post({ username, password: 'incorrect' }, {}, 401));
  const { data, headers } = await request(session, post({ username, password }, {}));
  const cookie = headers.get('set-cookie');
  assert.ok(cookie.startsWith('JSESSIONID=' + data.session.value + ';'));
  assert.doesNotMatch(cookie, /expires|max-age/i);
  const credentials = { Cookie: cookie.split(';')[0] };
  assert.equal((await call(session, { headers: credentials })).name, username);
  assert.equal((await call(me, { headers: credentials })).name, username);
  await call(me, { headers: { ...credentials, Authorization: 'Bearer wrong' }, status: 401 });
  await call(tokens, post({ name: 'test' }, credentials, 403));
  await call('/rest/api/2/issue/MOCK-1/comment', post({ body: 'test' }, credentials, 403));
  await call(session, { method: 'DELETE', headers: { ...credentials, ...xsrf }, status: 204 });
  await call(me, { headers: credentials, status: 401 });
  const login = async () => ({ Cookie: 'JSESSIONID=' + (await call(session, post({ username, password }, {}))).session.value });
  const first = await login();
  await admin('expire');
  await call(session, { headers: first, status: 401 });
  const second = await login();
  clock += 3600000;
  await call(me, { headers: second, status: 401 });
});

test('PAT issuance, only one disclosure, revocation, limit, expiry and reset', async t => {
  let clock = Date.UTC(2026, 11, 31);
  const { username, password, call, admin } = await setup(t, { now: () => clock });
  const logged = await call(session, post({ username, password }, {}));
  const browser = { Cookie: 'JSESSIONID=' + logged.session.value, ...xsrf };
  const token = await call(tokens, post({ name: 'example', expirationDuration: 1 }, browser, 201));
  const bearer = { Authorization: 'Bearer ' + token.rawToken };
  assert.equal((await call(me, { headers: bearer })).name, username);
  assert.equal((await call(tokens)).length, 2);
  assert.ok((await call(tokens)).every(value => !('rawToken' in value)));
  const other = await call(tokens, post({ name: 'second' }, bearer, 201));
  await call(tokens + '/' + other.id, { method: 'DELETE', headers: browser, status: 204 });
  await call(me, { headers: { Authorization: 'Bearer ' + other.rawToken }, status: 401 });
  await call(tokens + '/' + other.id, { method: 'DELETE', status: 404 });
  clock += 86400000;
  await call(me, { headers: bearer, status: 401 });
  for (const days of [0, 366, 1.5]) await call(tokens, post({ name: 'test', expirationDuration: days }, undefined, 400));
  for (let i = 1; i <= 8; i++) await call(tokens, post({ name: 'test-' + i }, undefined, 201));
  await call(tokens, post({ name: 'limit' }, undefined, 400));
  await call(tokens + '/1', { method: 'DELETE', status: 204 });
  await call(me, { status: 401 });
  await admin('reset');
  assert.equal((await call(tokens)).length, 1);
});

test('one-shot faults, fake delay, service isolation, request log and unsupported requests', async t => {
  const delayed = [];
  const { request, call, admin, pat, password } = await setup(t, { delay: async ms => delayed.push(ms) });
  const other = await setup(t, { examples: false });
  for (const status of [401, 403, 404, 409, 412, 429, 500]) {
    await admin('fault', { status, ...status === 429 && { retryAfter: 7 } });
    await call(me, { headers: {}, status: 401 });
    await other.call(me);
    const res = await request(me, { status });
    assert.equal(res.headers.get('retry-after'), status === 429 ? '7' : null);
    await call(me);
  }
  await admin('fault', { delayMs: 5000 });
  await call(me);
  assert.deepEqual(delayed, [5000]);
  await call('/__admin/scenarios/product-read/state', { method: 'PUT', body: { state: 'delay' } });
  assert.equal((await call('/__admin/scenarios')).scenarios[0].state, 'delay');
  await call(me);
  await call('/__admin/scenarios/reset', { method: 'POST' });
  await call(me);
  assert.deepEqual(delayed, [5000, 1500]);
  await admin('fault', { status: 200 }, 400);
  assert.equal((await call('/unavailable/secret-value', { status: 404 })).mockError, 'UNSUPPORTED_REQUEST');
  await call(me + '?token=' + pat, { status: 404 });
  await call(me, { headers: { Cookie: 'JSESSIONID=secret-value' }, status: 401 });
  await call(session, post({ username: 'unknown', password }, {}, 401));
  const log = await admin('requests');
  assert.ok(log.requests.some(row => row.status === 429 && row.route === 'myself'));
  for (const value of [pat, password, 'secret-value', 'JSESSIONID', 'Authorization']) {
    assert.ok(!JSON.stringify(log).includes(value));
  }
  await admin('reset');
  assert.deepEqual(await admin('requests'), { requests: [] });
});
