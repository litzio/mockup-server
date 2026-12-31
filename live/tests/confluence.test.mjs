import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const api = '/rest/api/';
const content = api + 'content';
const search = (cql, options) => content + '/search?' + new URLSearchParams({ cql, ...options });
const open = (t, options) => setup(t, { service: 'confluence', ...options });

test('CQL across spaces, text, dates, labels and page tree with continuation links', async t => {
  const { call } = await open(t, { now: () => Date.UTC(2027, 0, 8, 9) });
  const cql = 'type=page and space=ATLAS and label=sky and text ~ "하늘 지도" and lastmodified >= "2027-01-06" order by lastmodified desc';
  const first = await call(search(cql, { limit: 2, expand: 'space,version' }));
  assert.deepEqual(first.results.map(page => page.id), ['50001', '50002']);
  assert.deepEqual((await call(first._links.next)).results.map(p => p.id), ['50003']);
  assert.equal((await call(search('parent = 50001'))).size, 11);
  assert.equal((await call(search('ancestor = 50001', { limit: 50 }))).size, 35);
  const results = await call(search('(space IN (ATLAS,MOCK) AND title ~ "관측") AND NOT parent=50002'));
  assert.equal(results.size, 6);
  const all = await call(api + 'search?' + new URLSearchParams({ cql: 'lastmodified >= now("-1d")', expand: 'content.version' }));
  assert.equal(all.totalSize, 2);
  assert.equal(all.results[0].content.version.number, 1);
  for (const invalid of ['unknown=foo', 'space=ATLAS and', 'title ~ "unfinished', 'lastmodified >= "2026-02-30"', 'type ~ page']) {
    await call(search(invalid), { status: 400 });
  }
});
