import { STATUS_CODES } from 'node:http';
import { createAuth } from '../auth.mjs';
import { fail, reply, unsupported } from '../http.mjs';
import { page, seedConfluence } from './data.mjs';
import { cqlSearch } from './cql.mjs';

const paging = ['start', 'limit'];
const listOptions = [...paging, 'expand'];

export function createConfluence(options) {
  const { service, base, now } = options;
  const db = seedConfluence(options);
  const auth = createAuth({ service, base, username: db.me.username, now });
  function error(status, message, ctx) {
    if (status === 401 && ctx.route === 'current' && !ctx.auth) return reply(db.anonymous);
    if (status === 404 && message === 'Not found') message = 'No content found';
    return reply({ statusCode: status, message, reason: STATUS_CODES[status] }, status);
  }
  function get(id, status = 'current') {
    if (!['current', 'trashed', 'any'].includes(status)) fail(400, 'Unsupported status');
    const item = db.find(id);
    if (!item || (status !== 'any' && item.status !== status)) fail(404, 'No content found');
    return item;
  }

  function route(ctx) {
    const { method, authorize } = ctx;
    if (!ctx.path.startsWith('/rest/api/')) unsupported();
    const path = ctx.path.slice('/rest/api/'.length).replace(/%7e/ig, '~');
    const collection = rows => reply(page(ctx, rows, base));
    const current = db.records.filter(item => item.status === 'current');
    if (method === 'GET' && path === 'user/current') {
      if (ctx.query.size) unsupported();
      authorize('current');
      return reply(db.me);
    }
    if (method === 'GET' && path === 'space') {
      const { type, spaceKey } = authorize('spaces', [...paging, 'type', 'spaceKey']);
      if (type !== undefined && !['global', 'personal'].includes(type)) fail(400, 'Unknown space type');
      return collection(db.spaces.filter(space => (type === undefined || space.type === type)
        && (spaceKey === undefined || space.key === spaceKey)));
    }
    const spaces = /^space\/([A-Z][A-Z0-9_]*|~[a-z][a-z0-9.-]*)(\/content\/page)?$/.exec(path);
    if (method === 'GET' && spaces) {
      const query = authorize('space', spaces[2] ? listOptions : []);
      const space = db.spaceOf(spaces[1]);
      if (!space) fail(404, 'No content found');
      if (!spaces[2]) return reply(space);
      return collection(current.filter(item => item.space.key === space.key && item.type === 'page')
        .map(db.render(query.expand, true)));
    }
    if (method === 'GET' && path === 'content') {
      const { spaceKey, type = 'page', status = 'current', title, expand } = authorize('content',
        [...listOptions, 'spaceKey', 'title', 'type', 'status']);
      if (!['current', 'trashed', 'any'].includes(status) || !['page', 'comment', 'attachment'].includes(type)) {
        fail(400, 'Unsupported content type or status');
      }
      return collection(db.records.filter(item => item.type === type && (status === 'any' || status === item.status)
        && (spaceKey === undefined || item.space.key === spaceKey) && (title === undefined || item.title === title))
        .map(db.render(expand)));
    }
    if (method === 'GET' && (path === 'content/search' || path === 'search')) {
      const { cql, expand } = authorize('search', [...listOptions, 'cql']);
      const items = cqlSearch(current, cql, db.parents, now());
      if (path === 'content/search') return collection(items.map(db.render(expand)));
      const fields = expand?.split(',').map(name => {
        if (!name.startsWith('content.')) fail(400, 'Expected content expansion');
        return name.slice(8);
      }).join(',');
      const render = db.render(fields);
      const hits = items.map(item => ({ content: render(item), title: item.title, lastModified: item.version.when }));
      return reply({ ...page(ctx, hits, base), totalSize: hits.length });
    }
    const match = /^content\/([1-9]\d*)(?:\/(.*))?$/.exec(path);
    if (!match) unsupported();
    const [, id, action] = match;
    if (method === 'GET' && action === undefined) {
      const { expand, status } = authorize('content', ['expand', 'status']);
      return reply(db.render(expand)(get(id, status)));
    }
    if (method === 'GET' && action === 'child/page') {
      const { expand } = authorize('children', listOptions);
      const item = get(id);
      return collection(current.filter(child => child.type === 'page' && child.parentId === item.id)
        .map(db.render(expand)));
    }
    unsupported();
  }
  return { auth, route, error };
}
