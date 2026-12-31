import { readFileSync } from 'node:fs';
import { fail, integer } from '../http.mjs';

export function seedConfluence({ base, started, examples }) {
  const { origin } = new URL(base);
  const context = base.slice(origin.length);
  const links = path => ({ base: origin, context, self: base + '/rest/api/' + path });
  function fixture(file) {
    const url = new URL('../../services/confluence/__files/' + file + '.json', import.meta.url);
    return JSON.parse(readFileSync(url, 'utf8'), (key, value) => {
      if (key === 'base') return origin;
      if (key === 'context') return context;
      if (key === 'self') return value.replace('{{request.baseUrl}}', base);
      return value;
    });
  }
  const me = fixture('users/current'), anonymous = fixture('users/anonymous');
  const spaces = ['~mock.user-a', 'MOCK', 'EMPTY'].map(key => fixture('spaces/' + key));
  const records = ['30001', '30002', '30003', '40001'].map(id => ({
    ...fixture('pages/' + id + '-combined'), labels: [],
  }));
  const spaceOf = key => spaces.find(s => s.key === (key === '~mock-user-a' ? '~mock.user-a' : key));
  const find = id => records.find(item => item.id === id.replace(/^2[02]00([1-3])$/, '3000$1'));
  function parents(item) {
    const list = [];
    let parent = item.parentId && find(item.parentId);
    while (parent) {
      list.unshift(parent);
      parent = parent.parentId && find(parent.parentId);
    }
    return list;
  }
  function make({ id, title, type, space, parentId, value, date, labels = [], author = me }) {
    return {
      id, title, type, status: 'current', _links: links('content/' + id), space, parentId, labels,
      history: { latest: true, createdBy: author, createdDate: date },
      version: { number: 1, by: author, when: date, minorEdit: false },
      ...value !== undefined && { body: { storage: { value, representation: 'storage' } } },
    };
  }
  if (examples) {
    const space = { id: '20003', key: 'ATLAS', name: '별빛 지도', type: 'global', status: 'current', _links: links('space/ATLAS') };
    const other = { type: 'known', username: 'mock.user-b', userKey: 'mock-user-b-key', displayName: 'Synthetic User B' };
    spaces.push(space);
    for (let n = 1; n <= 36; n++) {
      const title = n === 1 ? '별자리 안내' : (n % 2 ? 'Sky notes ' : '관측 기록 ') + n;
      const date = new Date(started - (n - 1) * 86400000).toISOString();
      const parentId = n === 1 ? undefined : n > 12 ? '50002' : '50001';
      records.push(make({ id: String(50000 + n), title, type: 'page', space, date, parentId,
        author: n % 3 === 0 ? other : me,
        value: '<h2>' + title + '</h2><p>하늘 지도와 별자리 ' + n + ' · Star atlas</p>',
        labels: [{ id: '1', prefix: 'global', name: 'sky' }] }));
    }
  }

  function render(expand, summary = false) {
    const supported = ['body.storage', 'history', 'space', 'version', 'ancestors', 'metadata.labels', 'container'];
    const fields = expand === undefined ? (summary ? ['space'] : ['space', 'history', 'version']) : expand.split(',');
    if (fields.some(name => !supported.includes(name))) fail(400, 'Unsupported content expansion');
    return item => {
      const value = identity(item);
      if (item.extensions) value.extensions = item.extensions;
      for (const name of fields) {
        if (name === 'body.storage') value.body = item.body;
        else if (name === 'ancestors') value.ancestors = parents(item).map(identity);
        else if (name === 'metadata.labels') {
          value.metadata = { labels: { results: item.labels, size: item.labels.length } };
        } else if (name === 'container') {
          if (item.parentId) value.container = identity(find(item.parentId));
        } else value[name] = item[name];
      }
      return value;
    };
  }
  return { spaces, me, anonymous, records, make, spaceOf, find, parents, render };
}

function identity({ id, title, type, status, _links }) {
  return { id, type, status, title, _links };
}

export function page(ctx, rows, base) {
  const start = integer(ctx.query.get('start') ?? 0);
  const limit = integer(ctx.query.get('limit') ?? 25, 1, 200);
  const results = rows.slice(start, start + limit);
  const origin = new URL(base).origin;
  const query = ctx.query.toString();
  const self = origin + ctx.pathname + (query ? '?' + query : '');
  const _links = { base: origin, context: base.slice(origin.length), self };
  function offset(position) {
    const next = new URLSearchParams(ctx.query);
    next.set('start', position);
    next.set('limit', limit);
    return ctx.pathname + '?' + next;
  }
  if (results.length && start) _links.prev = offset(Math.max(start - limit, 0));
  if (start + limit < rows.length) _links.next = offset(start + limit);
  return { results, start, limit, size: results.length, _links };
}
