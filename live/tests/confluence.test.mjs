import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const api = '/rest/api/';
const content = api + 'content';
const search = (cql, options) => content + '/search?' + new URLSearchParams({ cql, ...options });
const open = (t, options) => setup(t, { service: 'confluence', ...options });

test('both loopback names preserve generated product links without changing stored text', async t => {
  for (const service of ['jira', 'confluence']) {
    const { call, base } = await setup(t, { service, context: '/team' });
    const local = base.replace('127.0.0.1', 'localhost');
    const path = service === 'jira' ? '/rest/api/2/issue/MOCK-1' : content + '/30001';
    const value = await call(local + path);
    const self = value.self ?? value._links.self;
    assert.ok(self.startsWith(local + '/rest/'));
    if (value._links) assert.equal(value._links.base, new URL(local).origin);
    assert.deepEqual(await call(self), value);
    const original = await call(path);
    assert.ok((original.self ?? original._links.self).startsWith(base + '/rest/'));
    if (service === 'jira') {
      await call(path, update({ fields: { description: base } }, 204));
      assert.equal((await call(local + path)).fields.description, base);
    }
  }
});
const storage = value => ({ storage: { representation: 'storage', value } });
const post = (body, status = 200, headers) => ({ method: 'POST', body, status, headers });
const update = (body, status = 200) => ({ method: 'PUT', body, status });
const remove = (status = 204) => ({ method: 'DELETE', status });
const create = (title, parent) => ({ type: 'page', title, space: { key: 'ATLAS' }, body: storage('<p>Page</p>'),
  ...parent && { ancestors: [{ id: parent }] } });

test('find, read, publish, then reject a stale writer without losing the first edit', async t => {
  const { call } = await open(t);
  const query = search('space = ATLAS AND type = page AND title = "별자리 안내"');
  const found = await call(query);
  assert.equal(found.size, 1);
  const path = found.results[0]._links.self;
  const read = () => call(path + '?expand=body.storage,version,space,history');
  const first = await read();
  const second = await read();
  assert.match(first.body.storage.value, /Star atlas/);
  const draft = (copy, text) => ({ type: 'page', title: copy.title, version: { number: copy.version.number + 1 },
    body: storage('<h2>새 기록</h2><p>' + text + '</p>') });
  const saved = await call(path, update(draft(first, '첫 편집')));
  assert.equal(saved.version.number, 2);
  await call(path, update(draft(second, '겹친 편집'), 409));
  const after = await read();
  assert.equal(after.version.number, 2);
  assert.deepEqual(after.body, saved.body);
  assert.equal((await call(search('text ~ "첫 편집"'))).size, 1);
  assert.equal((await call(search('text ~ "겹친 편집"'))).size, 0);
});

test('page edits accept the current space key but reject changes of space without saving', async t => {
  const { call } = await open(t);
  const page = await call(content, post(create('Original')));
  const edit = { id: page.id, type: 'page', title: 'Edited', body: storage('<p>Changed</p>'),
    version: { number: 2 }, space: { key: 'ATLAS' } };
  for (const space of [{ key: 'MOCK' }, { key: 'ABSENT' }, {}, null]) {
    await call(page._links.self, update({ ...edit, space }, 400));
  }
  const original = await call(page._links.self + '?expand=version,body.storage');
  assert.equal(original.version.number, 1);
  assert.equal(original.title, page.title);
  assert.deepEqual(original.body, page.body);
  const saved = await call(page._links.self, update(edit));
  assert.equal(saved.title, edit.title);
  assert.equal(saved.space.key, 'ATLAS');
  assert.deepEqual(saved.body, edit.body);
});

test('restore accepts a read-back payload but only changes status and version', async t => {
  const { call } = await open(t);
  const page = await call(content, post(create('Keep this', '50001')));
  const path = page._links.self;
  await call(path, remove(200));
  const trashed = await call(path + '?status=trashed&expand=version,space,body.storage,ancestors,history');
  const restore = { ...trashed, status: 'current', title: 'Ignore this', space: { key: 'MOCK' },
    ancestors: [], body: storage('<p>Ignored</p>') };
  await call(path, update(restore, 409));
  restore.version.number++;
  const saved = await call(path, update(restore));
  assert.equal(saved.version.number, 2);
  assert.equal(saved.status, 'current');
  for (const key of ['title', 'space', 'body', 'ancestors', 'history']) assert.deepEqual(saved[key], page[key]);
  assert.equal((await call(search('title = "Ignore this"'))).size, 0);
  assert.equal((await call(search('title = "Keep this"'))).results[0].id, page.id);
});

test('create, move, prevent cycles, trash and restore, then permanently delete', async t => {
  const { call } = await open(t);
  const root = await call(content, post(create('Test root')));
  await call(content, post(create('Test root'), 409));
  const child = await call(content, post(create('Child', root.id)));
  const path = root._links.self;
  const children = () => call(path + '/child/page?expand=ancestors,body.storage');
  assert.equal((await children()).results[0].ancestors[0].id, root.id);
  await call(path, update({ version: { number: 2 }, ancestors: [{ id: child.id }] }, 400));
  await call(child._links.self, update({ title: 'Renamed', ancestors: [], version: { number: 2 } }));
  assert.equal((await children()).size, 0);
  await call(child._links.self, update({ ancestors: [{ id: root.id }], version: { number: 3 } }));
  assert.equal((await children()).results[0].title, 'Renamed');
  const query = content + '?spaceKey=ATLAS&status=trashed&type=page&title=Renamed';
  await call(path, remove(200));
  await call(path, { status: 404 });
  await call(child._links.self, { status: 404 });
  assert.equal((await call(query)).size, 1);
  assert.equal((await call(path + '?status=trashed')).status, 'trashed');
  assert.equal((await call(search('title = "Test root"'))).size, 0);
  await call(path, update({ status: 'current', version: { number: 2 } }));
  assert.equal((await children()).size, 1);
  assert.equal((await call(query)).size, 0);
  await call(path, remove(200));
  await call(path + '?status=trashed', remove());
  await call(child._links.self + '?status=any', { status: 404 });
});

test('a separately trashed page survives parent restore and blocks accidental permanent deletion', async t => {
  const { call } = await open(t);
  const root = await call(content, post(create('Outer')));
  const child = await call(content, post(create('Inner', Number(root.id))));
  const parentPath = root._links.self, childPath = child._links.self;
  const restore = { status: 'current', version: { number: 2 } };
  await call(childPath, remove(200));
  await call(parentPath, remove(200));
  await call(childPath, update(restore, 409));
  await call(parentPath + '?status=trashed', remove(409));
  await call(parentPath, update({ ...restore, id: Number(root.id) }));
  assert.equal((await call(childPath + '?status=any')).status, 'trashed');
  await call(childPath, update(restore));
  assert.equal((await call(parentPath + '/child/page')).results[0].id, child.id);
});

test('storage accepts well-formed fragments and rejects malformed updates atomically', async t => {
  const { call } = await open(t);
  const value = '<p title="A &amp; B">안내<br/>다음</p><ul><li>list</li></ul><table><tbody><tr><td>1</td></tr></tbody></table>'
    + '<ac:structured-macro ac:name="code">'
    + '<ac:plain-text-body><![CDATA[1 < 2]]></ac:plain-text-body></ac:structured-macro>';
  const sample = await call(content, post({ ...create('Example'), body: storage(value) }));
  assert.equal(sample.body.storage.value, value);
  for (const bad of ['<p>open', '<p><b>x</p></b>', '<p>A & B</p>', '<p><br></p>', '<br>text</br>',
    '<p a="x" a="y"/>', '<p id=foo/>', '<p>&bad;</p>', '<!DOCTYPE html><p/>', '<p>&#0;</p>',
    '<p><![CDATA[no closing</p>', '<table><p>bad</p></table>', '<p><div/></p>', '<td>cell</td>', '<div><li/></div>',
    '<unknown/>', 'plain text', '']) {
    await call(sample._links.self, update({ title: 'Discarded', body: storage(bad), version: { number: 2 } }, 400));
  }
  const after = await call(sample._links.self + '?expand=body.storage,version');
  assert.equal(after.body.storage.value, value);
  assert.equal(after.version.number, 1);
  assert.equal(after.title, 'Example');
  await call(content, post({ ...create('Bad'), body: { storage: { representation: 'view', value } } }, 400));
  await call(content, post({ ...create('Bad'), body: storage('<p>') }, 400));
  assert.equal((await call(search('title = Bad'))).size, 0);
});

test('XHTML references are preserved in storage and decoded exactly once for text search', async t => {
  const { call } = await open(t);
  const value = '<p>a&nbsp;b &mdash; c</p><p title="&copy;">&ndash;&Alpha;&alpha;&sup2;&frac12;&euro;&rArr;&amp;copy;</p>';
  const page = await call(content, post({ ...create('References'), body: storage(value) }));
  const path = page._links.self;
  assert.equal((await call(path + '?expand=body.storage')).body.storage.value, value);
  for (const text of ['a\u00a0b — c', '–Αα²½€⇒&copy;']) {
    assert.deepEqual((await call(search('text ~ "' + text + '"'))).results.map(row => row.id), [page.id]);
  }
  assert.equal((await call(search('text ~ "&mdash;"'))).size, 0);
  for (const bad of ['&unknown;', '&NBSP;', '&nbsp', '&constructor;', '&NoBreak;']) {
    await call(path, update({ version: { number: 2 }, body: storage('<p>' + bad + '</p>') }, 400));
  }
  assert.equal((await call(path + '?expand=body.storage')).body.storage.value, value);
});

test('labels, comments and attachments remain searchable and follow the page', async t => {
  const { call, auth } = await open(t, { context: '/wiki' });
  const parent = await call(content, post(create('Files')));
  const path = parent._links.self;
  const labels = path + '/label';
  const list = [{ prefix: 'global', name: 'notes' }, { name: '하늘' }];
  assert.equal((await call(labels, post(list))).size, 2);
  assert.equal((await call(labels, post(list))).size, 2);
  assert.equal((await call(labels + '?prefix=global')).size, 2);
  assert.equal((await call(search('label = notes'))).results[0].id, parent.id);
  assert.equal((await call(path + '?expand=metadata.labels')).metadata.labels.size, 2);
  await call(labels + '/하늘', remove());
  await call(labels + '?name=notes', remove());
  assert.equal((await call(search('label = notes'))).size, 0);
  const comment = await call(content, post({ type: 'comment', container: { id: Number(parent.id), type: 'page' },
    body: storage('<p>First comment</p>') }));
  const comments = path + '/child/comment?expand=body.storage,container';
  const result = (await call(comments)).results[0];
  assert.equal(result.container.id, parent.id);
  assert.deepEqual(result.body, comment.body);
  await call(comment._links.self, update({ type: 'comment', version: { number: 2 }, body: storage('<p>Next</p>') }));
  assert.equal((await call(comments)).results[0].body.storage.value, '<p>Next</p>');
  await call(comment._links.self, remove());
  assert.equal((await call(comments)).size, 0);
  const files = path + '/child/attachment';
  const form = new FormData();
  form.append('file', new Blob(['file data'], { type: 'text/plain' }), '별 지도.txt');
  await call(files, post(form, 403));
  const headers = { ...auth, 'X-Atlassian-Token': 'nocheck' };
  const added = (await call(files, post(form, 200, headers))).results[0];
  await call(files, post(form, 409, headers));
  assert.equal((await call(files + '?filename=별%20지도.txt&mediaType=text/plain')).results[0].extensions.fileSize, 9);
  const download = new URL(added._links.download, added._links.base).href;
  assert.equal(await call(download), 'file data');
  await call(download, { headers: {}, status: 401 });
  assert.equal((await call(search('type=attachment AND container=' + parent.id))).size, 1);
  await call(path, remove(200));
  await call(download, { status: 404 });
  await call(path, update({ status: 'current', version: { number: 2 } }));
  assert.equal(await call(download), 'file data');
});

test('multipart preserves binary bytes and rejects duplicate names without a partial upload', async t => {
  const { call, auth } = await open(t);
  const path = content + '/50001/child/attachment';
  const bytes = Buffer.from([0, 1, 13, 10, 128, 255]);
  const form = new FormData();
  const file = new Blob([bytes], { type: 'application/octet-stream' });
  form.append('file', file, 'data.bin');
  const headers = { ...auth, 'X-Atlassian-Token': 'no-check' };
  const { _links } = (await call(path, post(form, 200, headers))).results[0];
  const response = await fetch(new URL(_links.download, _links.base), { headers: auth });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const duplicate = new FormData();
  duplicate.append('file', file, 'other.bin');
  duplicate.append('file', file, 'data.bin');
  await call(path, post(duplicate, 409, headers));
  assert.equal((await call(path)).size, 1);
});

test('existing aliases, anonymous response, login and PAT, permission errors and unsupported options', async t => {
  const { call, request, admin, username, password } = await open(t);
  const current = api + 'user/current';
  const spaces = api + 'space';
  assert.equal((await call(spaces)).size, 4);
  assert.equal((await call(spaces + '?type=personal')).results[0].key, '~mock.user-a');
  assert.equal((await call(spaces + '?spaceKey=MOCK')).size, 1);
  assert.equal((await call(spaces + '/ATLAS/content/page?expand=body.storage&limit=3')).results.length, 3);
  assert.equal((await call(current, { headers: {} })).type, 'anonymous');
  await call(spaces + '/ABSENT', { headers: {}, status: 401 });
  await call(spaces + '/ABSENT', { status: 404 });
  assert.match(await call('/login.action', { headers: {} }), /<form/);
  const form = new URLSearchParams({ username, password }).toString();
  const page = await request('/login.action', post(form, 200, { 'Content-Type': 'application/x-www-form-urlencoded' }));
  const cookie = page.headers.get('set-cookie').split(';')[0];
  assert.equal((await call(current, { headers: { Cookie: cookie } })).username, username);
  const login = await call('/rest/auth/1/session', post({ username, password }, 200, {}));
  const browser = { Cookie: 'JSESSIONID=' + login.session.value };
  assert.equal((await call(current, { headers: browser })).username, username);
  await call(content, post(create('XSRF'), 403, browser));
  const token = await call('/rest/pat/latest/tokens', post({ name: 'read' }, 201, { ...browser, 'X-Atlassian-Token': 'no-check' }));
  const headers = { Authorization: 'Bearer ' + token.rawToken };
  assert.equal((await call(spaces, { headers })).size, 4);
  await call('/rest/pat/latest/tokens/' + token.id, remove());
  await call(spaces, { headers, status: 401 });
  await admin('expire');
  await call(spaces, { headers: browser, status: 401 });
  for (const status of [403, 404, 500]) {
    await admin('fault', { status });
    assert.equal((await call(spaces, { status })).statusCode, status);
  }
  for (const url of [content + '/50001?unknown=x', api + 'bad', spaces + '?limit=2&limit=1']) {
    assert.equal((await call(url, { status: 404 })).mockError, 'UNSUPPORTED_REQUEST');
  }
  await call(content + '/50001?expand=unknown', { status: 400 });
  await call(spaces + '?limit=0', { status: 400 });
});

test('creator and created use original authorship, including after another user edits the page', async t => {
  let now = Date.UTC(2027, 0, 8, 9);
  const { call, username } = await open(t, { now: () => now });
  const pages = async cql => (await call(search('space=ATLAS AND ' + cql,
    { limit: 50, expand: 'history,version' }))).results;
  const mine = await pages('creator = currentUser()');
  const others = await pages('creator != currentUser()');
  assert.equal(mine.length, 24);
  assert.equal(others.length, 12);
  assert.ok(mine.every(row => row.history.createdBy.username === username));
  assert.deepEqual(await pages('creator = "' + username + '"'), mine);
  assert.deepEqual(await pages('creator NOT IN (currentUser())'), others);
  assert.equal((await pages('creator IN (currentUser(), "mock.user-b")')).length, 36);
  assert.equal((await pages('creator = "currentUser()"')).length, 0);
  assert.deepEqual((await pages('created >= 2027/01/06 ORDER BY created ASC')).map(p => p.id),
    ['50003', '50002', '50001']);
  assert.equal((await pages('creator = currentUser() AND created >= now("-2d")')).length, 2);
  const [other] = await pages('creator = mock.user-b AND created = "2027/01/06 09:00"');
  assert.equal(other.id, '50003');
  now += 86400000;
  const edit = await call(other._links.self, update({ title: 'Edited later', version: { number: 2 } }));
  assert.equal(edit.version.by.username, username);
  assert.deepEqual(edit.history, other.history);
  const revised = await pages('creator != currentUser() AND created < startOfDay() AND lastmodified >= startOfDay()');
  assert.deepEqual(revised.map(p => p.id), [other.id]);
  const created = await call(content, post(create('Today')));
  assert.deepEqual((await pages('creator = currentUser() AND created >= startOfDay()')).map(p => p.id), [created.id]);
  for (const invalid of ['creator = currentUser(foo)', 'creator = otherUser()', 'creator ~ "mock"',
    'created > "2027-02-29"', 'created = currentUser()', 'created IN ("2027-01-08")']) {
    await call(search(invalid), { status: 400 });
  }
  const v2 = await open(t, { examples: false });
  const legacy = await v2.call(search('creator = currentUser()', { expand: 'history' }));
  assert.deepEqual(legacy.results.map(row => row.id), ['30001', '30002', '30003', '40001']);
  assert.ok(legacy.results.every(row => row.history.createdBy.username === username));
});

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
  const today = 'lastmodified >= startOfDay() AND lastmodified <= endOfDay()';
  assert.deepEqual((await call(search(today))).results.map(page => page.id), ['50001']);
  const filtered = 'space != MOCK AND id NOT IN (50003, 50004) AND type = page AND title !~ "Sky" AND space = ATLAS';
  assert.equal((await call(search(filtered + ' ORDER BY title ASC, id DESC'))).size, 18);
  assert.equal((await call(search('id = 50001 OR id = 50002 AND parent = 50001'))).size, 1);
  assert.equal((await call(search('id = 50001 OR (id = 50002 AND parent = 50001)'))).size, 2);
  for (const invalid of ['unknown=foo', 'space=ATLAS and', 'title ~ "unfinished', 'lastmodified >= "2026-02-30"', 'type ~ page']) {
    await call(search(invalid), { status: 400 });
  }
});
