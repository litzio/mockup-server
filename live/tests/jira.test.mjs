import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup } from './helpers.mjs';

const root = '/rest/api/2/';
const issue = root + 'issue';
const query = (jql, options) => root + 'search?' + new URLSearchParams({ jql, ...options });
const post = (body, status = 201) => ({ method: 'POST', body, status });
const put = (body, status = 204) => ({ method: 'PUT', body, status });

test('original issues and catalogue data survive extended seed, edits reset exactly', async t => {
  const { call, admin, base } = await setup(t);
  for (let n = 1; n <= 8; n++) {
    const file = new URL('../../services/jira/__files/issues/MOCK-' + n + '.json', import.meta.url);
    const old = JSON.parse(readFileSync(file, 'utf8').replaceAll('{{request.baseUrl}}', base));
    assert.deepEqual(await call(issue + '/MOCK-' + n), old);
  }
  assert.deepEqual((await call(root + 'project')).map(p => p.key), ['MOCK', 'EMPTY', 'DEMO']);
  assert.equal((await call(query('project=EMPTY'))).total, 0);
  assert.equal((await call(query('project=MOCK AND assignee=currentUser()'))).total, 4);
  assert.equal((await call(query('project=MOCK AND reporter=currentUser()'))).total, 4);
  assert.equal((await call(query('project=DEMO'))).total, 320);
  const demo = await call(issue + '/DEMO-1?expand=changelog');
  assert.ok(demo.fields.description.length > 1000);
  assert.equal(demo.fields.issuelinks[0].outwardIssue.key, 'DEMO-2');
  assert.equal((await call(issue + '/DEMO-10')).fields.parent.key, 'DEMO-9');
  assert.equal((await call(issue + '/DEMO-9')).fields.subtasks[0].key, 'DEMO-10');
  assert.equal((await call(issue + '/DEMO-1/comment?startAt=20&maxResults=20')).comments.length, 4);
  await call(issue + '/DEMO-1', put({ fields: { summary: 'Revised' } }));
  await admin('reset');
  assert.deepEqual(await call(issue + '/DEMO-1?expand=changelog'), demo);
  for (const resource of ['status', 'priority', 'issuetype']) assert.ok((await call(root + resource))[0].name);
  assert.equal((await call(root + 'user/picker?query=mock&maxResults=2&showAvatar=false')).users.length, 2);
  assert.equal((await call(root + 'projects/picker?query=별빛&maxResults=15')).projects[0].key, 'DEMO');
  assert.equal((await call(root + 'jql/autocompletedata/suggestions?fieldName=labels&fieldValue=sk')).results[0].value, 'sky');
});

test('only the v2 seed caps personal and projected empty searches at two', async t => {
  for (const examples of [true, false]) {
    const { call } = await setup(t, { examples });
    const personal = await call(query('assignee = currentUser()'));
    assert.equal(personal.maxResults, examples ? 50 : 2);
    assert.equal(personal.issues.length, personal.maxResults);
    for (const jql of ['reporter = currentUser()', 'project = "EMPTY"']) {
      const page = await call(query(jql, { fields: 'summary', maxResults: 100 }));
      assert.equal(page.maxResults, examples ? 100 : 2);
    }
  }
});

test('current user has active, resolved, overdue and upcoming issues at different launch dates', async t => {
  for (const start of [Date.UTC(2026, 11, 31, 22), Date.UTC(2032, 1, 29, 8)]) {
    let clock = start;
    const { call, admin } = await setup(t, { now: () => clock });
    for (const role of ['assignee', 'reporter']) {
      const scope = 'project = DEMO AND ' + role + ' = currentUser()';
      assert.ok((await call(query(scope))).total >= 60);
      for (const where of ['statusCategory = "In Progress"', 'resolution IS NOT EMPTY',
        'resolution IS EMPTY AND duedate < startOfDay()',
        'resolution IS EMPTY AND duedate >= startOfDay() AND duedate <= endOfDay("+7d")']) {
        assert.ok((await call(query(scope + ' AND ' + where))).total >= 5, role + ' ' + where);
      }
    }
    const before = await call(issue + '/DEMO-1');
    assert.equal(Date.parse(before.fields.updated), start - 86400000);
    clock += 10 * 86400000;
    await admin('reset');
    assert.deepEqual(await call(issue + '/DEMO-1'), before);
  }
});

test('unquoted EMPTY and NULL test missing values while quoted words are literal', async t => {
  const { call } = await setup(t);
  await call(issue + '/MOCK-1', put({ fields: { labels: ['EMPTY', 'NULL'] } }));
  for (const word of ['EMPTY', 'NULL']) {
    for (const op of ['=', '!=', 'IS', 'IS NOT']) {
      const result = await call(query('project = MOCK AND assignee ' + op + ' ' + word));
      const positive = ['=', 'IS'].includes(op);
      assert.deepEqual(result.issues.map(i => i.key), positive ? ['MOCK-7'] :
        ['MOCK-1', 'MOCK-2', 'MOCK-3', 'MOCK-4', 'MOCK-5', 'MOCK-6', 'MOCK-8']);
    }
    assert.deepEqual((await call(query('labels = "' + word + '"'))).issues.map(i => i.key), ['MOCK-1']);
  }
});

test('JQL predicates, projections, grouping, sorting and date functions over HTTP', async t => {
  const { call } = await setup(t, { now: () => Date.parse('2026-01-05T09:00:00Z') });
  const keys = async jql => (await call(query(jql, { fields: 'summary' }))).issues.map(i => i.key);
  assert.deepEqual(await keys('project = MOCK AND NOT (status IN ("Open", Closed) OR priority != High) ORDER BY key DESC'), ['MOCK-8', 'MOCK-4']);
  assert.deepEqual(await keys('key = MOCK-2 OR project=MOCK AND assignee IS EMPTY'), ['MOCK-2', 'MOCK-7']);
  assert.deepEqual(await keys('project=MOCK AND status not in (Done,Closed) AND priority IS NOT EMPTY ORDER BY priority DESC, key DESC'),
    ['MOCK-8', 'MOCK-1', 'MOCK-5', 'MOCK-3']);
  assert.deepEqual(await keys('project=MOCK AND priority != High'), ['MOCK-2', 'MOCK-3', 'MOCK-5', 'MOCK-6']);
  assert.deepEqual(await keys('project = MOCK and statusCategory = "In Progress" AND resolution is empty'), ['MOCK-3', 'MOCK-8']);
  assert.deepEqual(await keys('project=MOCK AND updated >= startOfDay() AND updated <= endOfDay("+1d")'), ['MOCK-3', 'MOCK-4']);
  assert.deepEqual(await keys('project=MOCK AND updated > "-2d" AND updated < "+1d"'), ['MOCK-4', 'MOCK-5']);
  assert.deepEqual(await keys('project=MOCK AND resolutiondate >= "2026-01-05" AND created < "2026/01/01"'), ['MOCK-2', 'MOCK-4']);
  assert.deepEqual(await keys('project=DEMO AND text ~ "가상의" AND labels IN (map,sky) AND issuetype = "Sub-task" ORDER BY key ASC')
    .then(list => list.slice(0, 3)), ['DEMO-10', 'DEMO-20', 'DEMO-30']);
  assert.deepEqual(await keys('project=MOCK AND reporter=currentUser() AND assignee=currentUser()'), ['MOCK-2']);
  const input = { jql: 'ORDER BY key ASC', startAt: 2, maxResults: 3, fields: ['summary', 'duedate'] };
  const result = await call(root + 'search', post(input, 200));
  assert.deepEqual(result, await call(query(input.jql, { fields: input.fields.join(','), startAt: 2, maxResults: 3 })));
  assert.equal(result.total, 328);
  assert.deepEqual(Object.keys(result.issues[0].fields), input.fields);
  assert.equal(result.issues[0].key, 'DEMO-3');
});

test('invalid JQL, fields, methods, shapes and partial edits fail explicitly', async t => {
  const { call } = await setup(t);
  for (const jql of ['invalid = 1', 'assignee =', 'status ~ Open', 'key IN ()', 'project=MOCK OR',
    'updated = "2026-02-30"', 'updated >= yesterday()', 'key is not Other', 'created > startOfDay("oops")',
    'assignee = otherUser()', 'project = "unfinished', '(project=MOCK', 'ORDER BY unknown ASC',
    'project=MOCK ORDER BY key sideways', 'key=MOCK-1 AND (', 'summary = "x" trailing']) {
    const error = await call(query(jql), { status: 400 });
    assert.ok(error.errorMessages[0], jql);
    assert.deepEqual(error.errors, {});
  }
  for (const suffix of ['fields=bogus', 'startAt=00', 'maxResults=-1', 'expand=names']) {
    await call(query('project=MOCK') + '&' + suffix, { status: 400 });
  }
  for (const path of [query('project=MOCK') + '&jql=extra', root + 'project?x=1', issue + '/DEMO-1/unknown']) {
    assert.equal((await call(path, { status: 404 })).mockError, 'UNSUPPORTED_REQUEST');
  }
  await call(root + 'project', post({}, 404));
  await call(issue, post('{', 400));
  await call(issue, post({ fields: {} }, 400));
  const path = issue + '/MOCK-1';
  const prior = await call(path);
  for (const fields of [{ summary: 'ignore', priority: { name: 'Bad' } }, { summary: 'x', unknown: 1 },
    { summary: '' }, { status: { name: 'Closed' } }, { labels: [null] }, { duedate: '2026-02-30' }]) {
    await call(path, put({ fields }, 400));
    assert.deepEqual(await call(path), prior);
  }
});

test('create, edit, assign, transition, comments, conflict and history are consistent', async t => {
  const { call } = await setup(t, { now: () => Date.UTC(2026, 10, 1) });
  const fields = { project: { key: 'DEMO' }, issuetype: { name: 'Task' }, summary: 'New item' };
  const { key, self } = await call(issue, post({ fields }));
  const path = issue + '/' + key;
  assert.equal((await call(self)).key, key);
  const created = await call(path);
  const changed = { summary: '검토 "완료"', priority: { id: '2' }, labels: ['ready'], duedate: '2026-11-05' };
  await call(path, put({ fields: changed }));
  await call(path + '/assignee', put({ name: 'mock-user-a' }));
  const found = await call(query('project=DEMO AND assignee=currentUser() AND labels=ready AND text ~ '
    + JSON.stringify(changed.summary) + ' AND duedate <= endOfDay("+7d")'));
  assert.equal(found.total, 1);
  assert.equal(found.issues[0].key, key);
  assert.ok(Date.parse(found.issues[0].fields.updated) > Date.parse(created.fields.updated));
  const transitions = path + '/transitions';
  const id = (await call(transitions)).transitions.find(row => row.to.name === 'Done').id;
  await call(transitions, post({ transition: { id } }, 204));
  await call(transitions, post({ transition: { id } }, 409));
  assert.equal((await call(query('key=' + key + ' AND resolution IS NOT EMPTY'))).total, 1);
  const comments = path + '/comment';
  const entry = await call(comments, post({ body: 'First' }));
  assert.equal((await call(entry.self)).body, 'First');
  await call(entry.self, put({ body: 'Second' }, 200));
  assert.equal((await call(comments)).comments[0].body, 'Second');
  assert.equal((await call(query('text ~ Second AND key=' + key))).total, 1);
  await call(entry.self, { method: 'DELETE', status: 204 });
  await call(entry.self, { status: 404 });
  assert.equal((await call(comments)).total, 0);
  await call(path + '/assignee', put({ name: null }));
  const { changelog, fields: projected } = await call(path + '?fields=summary&expand=changelog');
  assert.deepEqual(projected, { summary: changed.summary });
  assert.equal(changelog.total, 7);
  assert.deepEqual(changelog.histories.map(h => h.items[0].field),
    ['summary', 'assignee', 'status', 'comment', 'comment', 'comment', 'assignee']);
  assert.equal(changelog.histories[2].items[0].toString, 'Done');
  assert.equal((await call(path)).fields.updated, changelog.histories.at(-1).created);
});

test('worklog, files, deleting subtasks first and removing references', async t => {
  const { call, auth } = await setup(t, { context: '/custom' });
  const path = issue + '/DEMO-1';
  const original = (await call(path)).fields.attachment[0];
  assert.equal(await call(original.content), 'Sky map 1');
  const log = path + '/worklog';
  await call(log, post({ timeSpentSeconds: 0 }, 400));
  const row = await call(log, post({ timeSpentSeconds: 65, started: '2026-11-10T10:00:00Z', comment: 'test' }));
  assert.deepEqual(await call(row.self), row);
  await call(row.self, put({ timeSpentSeconds: 70 }, 200));
  assert.equal((await call(log + '?startAt=0&maxResults=1')).worklogs[0].timeSpentSeconds, 70);
  await call(row.self, { method: 'DELETE', status: 204 });
  assert.equal((await call(log)).total, 0);
  const form = new FormData();
  form.append('file', new Blob(['star data']), '별 지도.txt');
  await call(path + '/attachments', post(form, 403));
  const headers = { ...auth, 'X-Atlassian-Token': 'no-check' };
  const [file] = await call(path + '/attachments', { ...post(form, 200), headers });
  assert.equal(file.size, 9);
  assert.equal(await call(file.content), 'star data');
  assert.equal((await call(path)).fields.attachment.length, 2);
  await call(path, { method: 'DELETE', status: 204 });
  await call(file.content, { status: 404 });
  await call(path, { status: 404 });
  assert.equal((await call(query('key=DEMO-1'))).total, 0);
  assert.deepEqual((await call(issue + '/DEMO-2')).fields.issuelinks, []);
  const fields = { project: { id: '12000' }, issuetype: { name: 'Sub-task' }, parent: { key: 'DEMO-2' }, summary: 'Task' };
  const child = await call(issue, post({ fields }));
  await call(issue + '/DEMO-2', { method: 'DELETE', status: 409 });
  await call(child.self, { method: 'DELETE', status: 204 });
  await call(issue + '/DEMO-2', { method: 'DELETE', status: 204 });
});
