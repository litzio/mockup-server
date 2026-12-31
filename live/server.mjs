import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { HttpError, fail, integer, json, params, readBody, reply, send, unsupported } from './http.mjs';
import { createJira } from './jira/index.mjs';
import { createSharePoint } from './sharepoint/index.mjs';
import { createConfluence } from './confluence/index.mjs';

const services = {
  jira: { port: 9081, create: createJira },
  confluence: { port: 9082, create: createConfluence },
  sharepoint: { port: 9083, create: createSharePoint },
};
const errors = {
  401: 'Authentication required', 403: 'Forbidden', 404: 'Not found', 409: 'Conflict',
  412: 'Precondition failed', 429: 'Too many requests', 500: 'Internal server error',
};
const scenarios = { Started: 0, forbidden: 403, 'not-found': 404, 'server-error': 500, delay: 0, 'empty-search': 0 };

export async function startLive({ service = 'jira', port = 0, context = '', examples = true,
  now = Date.now, delay = wait } = {}) {
  if (!Object.hasOwn(services, service)) throw new Error('Unknown service: ' + service);
  if (context && !/^\/[a-zA-Z0-9_-]+$/.test(context)) throw new Error('Invalid context');
  let app, fault, base, scenario;
  const started = now();
  const requests = [];

  // Preserve only the known loopback alias on generated links. Never reflect arbitrary Host values.
  function localLinks(key, value) {
    if (typeof value !== 'string' || !['base', 'self', 'content'].includes(key)) return value;
    if (value !== origin && !value.startsWith(origin + '/')) return value;
    return value.replace('127.0.0.1', 'localhost');
  }

  function reset() {
    app = services[service].create({ service, base, examples, now, started });
    requests.length = 0;
    fault = undefined;
    scenario = 'Started';
  }

  function admin({ method, path, bytes, query }) {
    params(query);
    if (path === '/__admin/requests' && method === 'GET') return reply({ requests });
    if (method === 'GET' && path === '/__admin/scenarios') {
      return reply({ scenarios: [{ name: 'product-read', state: scenario }] });
    }
    if (method === 'PUT' && path === '/__admin/scenarios/product-read/state') {
      const { state } = json(bytes, ['state']);
      if (typeof state !== 'string' || !Object.hasOwn(scenarios, state)
        || (state === 'empty-search' && service !== 'jira')) fail(400, 'Unknown scenario');
      scenario = state;
      return reply({ ok: true });
    }
    if (method !== 'POST') unsupported();
    if (path === '/__admin/fault') {
      const { status, retryAfter, delayMs } = json(bytes, ['status', 'retryAfter', 'delayMs']);
      if (status !== undefined && (!Number.isInteger(status) || !Object.hasOwn(errors, status))) fail(400, 'Invalid status');
      if (status === undefined && delayMs === undefined) fail(400, 'Specify status or delayMs');
      if (status !== 429 && retryAfter !== undefined) fail(400, 'Retry-After requires 429');
      fault = { status, retryAfter: integer(retryAfter ?? 1, 0, 3600), delayMs: integer(delayMs ?? 0, 0, 60000) };
    } else {
      if (bytes.length) fail(400, 'Unexpected request body');
      if (path === '/__admin/reset') reset();
      else if (path === '/__admin/expire') app.auth.expire();
      else if (path === '/__admin/scenarios/reset') scenario = 'Started';
      else unsupported();
    }
    return reply({ ok: true });
  }

  async function handle(req, res) {
    const { method, headers } = req;
    const ctx = { method, headers };
    let managed = false, applied, result;
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//')) unsupported();
      const url = new URL(req.url, base);
      ctx.path = ctx.pathname = url.pathname;
      ctx.query = url.searchParams;
      ctx.bytes = await readBody(req);
      managed = ctx.path.startsWith('/__admin/');
      if (managed) return send(res, admin(ctx));
      if (!ctx.path.startsWith(context + '/')) unsupported();
      ctx.path = ctx.path.slice(context.length);
      ctx.authorize = (route, allowed = []) => {
        ctx.route = route;
        const options = params(ctx.query, allowed);
        ctx.auth = app.auth.authenticate(ctx);
        if (fault) {
          applied = fault;
          fault = undefined;
          if (applied.status) fail(applied.status, errors[applied.status]);
        } else if (method === 'GET') {
          const status = scenarios[scenario];
          if (status) fail(status, errors[status]);
          if (scenario === 'delay') applied = { delayMs: 1500 };
          ctx.emptySearch = scenario === 'empty-search';
        }
        return options;
      };
      result = app.auth.route(ctx) ?? await app.route(ctx);
    } catch (error) {
      if (!(error instanceof HttpError)) {
        console.error('Unhandled live server error', error.name, error.stack?.split('\n')[1]);
        error = new HttpError(500, 'Internal server error');
      }
      result = error.unsupported
        ? reply({ mockError: 'UNSUPPORTED_REQUEST', message: error.message }, 404)
        : app.error(error.status, error.message, ctx);
      if (applied?.status === 429) result.headers['Retry-After'] = String(applied.retryAfter);
    }
    if (!managed) {
      // Only static route names are safe. Paths, queries, headers and bodies may all contain secrets.
      requests.push({ method, route: ctx.route ?? 'other', status: result.status });
      if (requests.length > 100) requests.shift();
    }
    if (applied?.delayMs) await delay(applied.delayMs);
    const local = service !== 'sharepoint' && headers.host === 'localhost:' + boundPort;
    send(res, result, local ? localLinks : undefined);
  }

  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    handle(req, res).catch(() => res.destroy());
  });
  server.listen(integer(port, 0, 65535), '127.0.0.1');
  await once(server, 'listening');
  const boundPort = server.address().port;
  const origin = 'http://127.0.0.1:' + boundPort;
  base = origin + context;
  try {
    reset();
  } catch (error) {
    server.close();
    throw error;
  }
  const { username, password, pat } = app.auth;
  return {
    base, username, password, pat,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [service = 'jira', ...args] = process.argv.slice(2);
  const options = { service, port: services[service]?.port };
  for (const arg of args) {
    if (arg.startsWith('--port=')) options.port = arg.slice(7);
    else if (arg.startsWith('--context=')) options.context = arg.slice(10);
    else if (arg === '--v2-data') options.examples = false;
    else throw new Error('Unknown argument: ' + arg);
  }
  const live = await startLive(options);
  console.log(service, live.base);
  console.log('모의 계정', live.username, '/', live.password, 'Bearer', live.pat);
  process.once('SIGINT', live.close);
  process.once('SIGTERM', live.close);
}
