import test from 'node:test';
import assert from 'node:assert/strict';
import { assertAnonymous, fixture, get, productError, state } from '../../services/confluence/tests/helpers.mjs';

// These checks share a v2 test with rejections of now-supported queries or a wall-clock assertion.
test('Jira v2 projection is unchanged by parameter order and equivalent encodings', async () => {
  const parts = [
    'jql=' + encodeURIComponent('assignee = currentUser() ORDER BY updated DESC'),
    'fields=' + encodeURIComponent('summary,status,priority,updated'), 'startAt=2', 'maxResults=100',
  ];
  const query = async params => {
    const response = await fetch(process.env.JIRA_BASE_URL + '/rest/api/2/search?' + params,
      { headers: { Authorization: 'Bearer mock-jira-token' } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const permutations = items => !items.length ? [[]] : items.flatMap((item, i) =>
    permutations(items.filter((_, j) => i !== j)).map(rest => [item, ...rest]));
  const expected = await query(parts.join('&'));
  for (const order of permutations(parts)) assert.deepEqual(await query(order.join('&')), expected);
  const encoded = parts.join('&').replaceAll('%20', '+').replace('jql=', '%6Aql=').replace('fields=', '%66ields=')
    .replace('startAt=2', '%73tartAt=%32').replace('maxResults=100', 'max%52esults=%31%30%30');
  assert.deepEqual(await query(encoded), expected);
});

test('Confluence v2 space identities, pagination and missing spaces preserve encoding and auth semantics', async () => {
  await state('Started');
  const base = '/rest/api/space/~mock.user-a';
  for (const suffix of ['', '/content/page', '/content/page?limit=1', '/content/page?start=2&limit=2']) {
    const plain = await get(base + suffix);
    for (const tilde of ['%7E', '%7e']) {
      const encoded = await get(base.replace('~', tilde) + suffix);
      assert.equal(encoded.status, 200);
      assert.deepEqual(encoded.body.results ?? encoded.body, plain.body.results ?? plain.body);
    }
  }
  const plain = await get(base + '/content/page?start=1&limit=2');
  const encoded = await get(base + '/content/page?%6Cimit=%32&%73tart=%31');
  assert.equal(encoded.status, 200);
  for (const key of ['results', 'start', 'limit']) assert.deepEqual(encoded.body[key], plain.body[key]);
  for (const key of ['ABSENT', '~mock.absent', '~mock.absent/content/page?limit=1']) {
    const path = '/rest/api/space/' + key;
    assert.deepEqual(await get(path), { status: 404, body: productError(404, 'No content found', 'Not Found') });
    assert.deepEqual(await get(path, null), { status: 401, body: productError(401, 'Authentication required', 'Unauthorized') });
  }
});

test('Confluence v2 protected reads reject invalid identity before injected errors, delay and reset', async t => {
  await state('Started');
  t.after(() => state('Started'));
  const current = '/rest/api/user/current';
  const paths = [current, '/rest/api/space', '/rest/api/space?limit=1', '/rest/api/content/30001?expand=body.storage'];
  for (const { key } of fixture.spaces) paths.push('/rest/api/space/' + key, '/rest/api/space/' + key + '/content/page?limit=1');
  const baseline = new Map();
  for (const path of paths) baseline.set(path, await get(path));
  for (const [selected, status, message, reason] of [
    ['Started'], ['forbidden', 403, 'Forbidden', 'Forbidden'], ['not-found', 404, 'No content found', 'Not Found'],
    ['server-error', 500, 'Internal server error', 'Internal Server Error'], ['delay'], ['Started'],
  ]) {
    await state(selected);
    for (const path of paths) {
      assert.deepEqual(await get(path), status ? { status, body: productError(status, message, reason) } : baseline.get(path));
      for (const token of [null, 'Bearer wrong', 'Bearer mock-jira-token']) {
        const denied = await get(path, token);
        if (path === current) {
          assert.equal(denied.status, 200);
          assertAnonymous(denied.body);
        } else {
          assert.deepEqual(denied, { status: 401, body: productError(401, 'Authentication required', 'Unauthorized') });
        }
      }
    }
  }
});
