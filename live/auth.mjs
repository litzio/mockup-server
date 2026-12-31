import { randomUUID } from 'node:crypto';
import { empty, fail, integer, json, params, reply, required, unsupported } from './http.mjs';

export function createAuth({ service, username, base, now }) {
  const pat = 'mock-' + service + '-token';
  const password = 'mock-password';
  const sharePoint = service === 'sharepoint';
  const cookie = sharePoint ? 'FedAuth' : 'JSESSIONID';
  const loginPage = { jira: '/login.jsp', confluence: '/login.action', sharepoint: '/login.aspx' }[service];
  const sessions = new Map();
  const tokens = new Map([['1', { id: '1', name: 'Sample', rawToken: pat, expiringAt: null }]]);
  let next = 2;
  const sessionId = headers => headers.cookie?.split(/;\s*/).find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);

  function authenticate({ headers, method }) {
    if (headers.authorization !== undefined) {
      for (const token of tokens.values()) {
        if (headers.authorization === 'Bearer ' + token.rawToken
          && (!token.expiringAt || Date.parse(token.expiringAt) > now())) return 'bearer';
      }
    } else if (sessions.get(sessionId(headers)) > now()) {
      if (sharePoint) return sessionId(headers);
      if (method !== 'GET' && headers['x-atlassian-token'] !== 'no-check') fail(403, 'XSRF check failed');
      return 'cookie';
    } else if (sharePoint && sessionId(headers)) fail(403, 'Session expired');
    fail(401, 'Authentication required');
  }

  function login(credentials) {
    if (credentials.username !== username || credentials.password !== password) fail(401, 'Authentication required');
    const value = randomUUID();
    sessions.set(value, now() + 60 * 60 * 1000);
    const result = sharePoint ? { username } : { session: { name: cookie, value }, loginInfo: { loginCount: 1 } };
    return reply(result, 200, { 'Set-Cookie': cookie + '=' + value + '; Path=/; HttpOnly; SameSite=Lax' });
  }

  function route(ctx) {
    const { path, method, query, bytes, headers } = ctx;
    if (path === loginPage) {
      ctx.route = 'login';
      params(query);
      if (method === 'GET') {
        const form = '<!doctype html><html lang="ko"><meta charset="utf-8"><title>모의 로그인</title>'
          + '<h1>모의 로그인</h1><p>예시 계정만 사용하세요.</p><form method="post" autocomplete="off">'
          + '<label>사용자 <input name="username" required></label>'
          + '<label>비밀번호 <input type="password" name="password" required></label>'
          + '<button>로그인</button></form></html>';
        return reply(form, 200, { 'Content-Type': 'text/html; charset=utf-8' });
      }
      if (method === 'POST') return login(params(new URLSearchParams(bytes.toString()), ['username', 'password']));
      unsupported();
    }
    if (sharePoint) return;
    if (path === '/rest/auth/1/session') {
      ctx.route = 'session';
      params(query);
      if (method === 'POST') return login(json(bytes, ['username', 'password']));
      const kind = authenticate(ctx);
      if (method === 'GET') return reply({ name: username, self: base + path, loginInfo: { loginCount: 1 } });
      if (method === 'DELETE') {
        if (kind !== 'cookie') fail(401, 'Session required');
        sessions.delete(sessionId(headers));
        return empty();
      }
      unsupported();
    }
    const match = /^\/rest\/pat\/latest\/tokens(?:\/([1-9]\d*))?$/.exec(path);
    if (!match) return;
    ctx.route = 'tokens';
    params(query);
    authenticate(ctx);
    if (match[1]) {
      if (method !== 'DELETE') unsupported();
      if (!tokens.delete(match[1])) fail(404, 'Token not found');
      return empty();
    }
    if (method === 'GET') return reply([...tokens.values()].map(({ rawToken, ...info }) => info));
    if (method !== 'POST') unsupported();
    const input = json(bytes, ['name', 'expirationDuration']);
    const name = required(input.name, 'name');
    const days = input.expirationDuration === undefined ? null : integer(input.expirationDuration, 1, 365);
    if (tokens.size >= 10) fail(400, 'Token limit reached');
    const token = {
      id: String(next++), name, rawToken: 'mock-' + randomUUID(),
      expiringAt: days && new Date(now() + days * 86400000).toISOString(),
    };
    tokens.set(token.id, token);
    return reply(token, 201);
  }

  function expire() {
    sessions.clear();
    if (sharePoint) tokens.clear();
  }
  return { username, password, pat, authenticate, route, expire };
}
