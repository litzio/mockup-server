import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const api = '/sites/demo/_api/';
const web = api + 'web';
const list = web + "/GetList('/sites/demo/Lists/Issues')";
const items = list + '/items';
const minimal = { Accept: 'application/json;odata=minimalmetadata' };
const post = (headers, body, status = 200) => ({ headers, method: 'POST', body, status });
const open = (t, options) => setup(t, { service: 'sharepoint', ...options });

test('datetime literals compare instants on DateTime columns and reject malformed dates', async t => {
  const { call } = await open(t, { now: () => Date.UTC(2026, 0, 1) });
  const where = filter => items + '?$select=Id&$filter=' + encodeURIComponent(filter);
  const recent = await call(where("Modified ge datetime'2026-01-01T00:00:00Z'"));
  assert.equal(recent.value.length, 9);
  for (const value of ['2026-01-01T00:00:00', '2026-01-01T00:00', '2025-12-31T19:00:00-05:00', '2026-01-01T09:00:00.000+09:00']) {
    assert.deepEqual(await call(where("Modified eq datetime'" + value + "'")), recent);
  }
  assert.deepEqual((await call(where("Modified ge datetime'2026-01-01T00:00:00.0000001Z'"))).value, []);
  assert.equal((await call(where("DueDate lt datetime'2026-01-01T00:00:00' and Id eq 1"))).value[0].Id, 1);
  for (const value of ['2026-02-29T12:00:00Z', '2026-01-01', '2026-01-01T29:00', '2026-01-01T00:00:00+09:99', 'bad']) {
    await call(where("Modified ge datetime'" + value + "'"), { status: 400 });
  }
  await call(where("Title ge datetime'2026-01-01T00:00:00Z'"), { status: 400 });
});

const writer = async (call, auth) => {
  const info = await call(api + 'contextinfo', post(auth));
  assert.equal(info.FormDigestTimeoutSeconds, 1800);
  assert.ok(info.FormDigestValue);
  return { ...auth, 'X-RequestDigest': info.FormDigestValue };
};

test('site, lists, OData projections, ascending and descending continuations, metadata and discovery', async t => {
  const { call, request, auth } = await open(t, { context: '/test' });
  const site = await call(api + 'site');
  assert.equal(site.Url, 'https://contoso.sharepoint.com/sites/demo');
  assert.deepEqual(await call(web + '?$select=Title'), { Title: site.Title });
  assert.deepEqual(await call(web + '/currentuser?$select=Id'), { Id: 1 });
  const lists = await call(web + '/lists?$filter=Hidden eq false and BaseType eq 0&$select=Title,ItemCount,RootFolder/ServerRelativeUrl&$expand=RootFolder&$top=500');
  assert.equal(lists.value.length, 2);
  assert.equal(lists.value[0].RootFolder.ServerRelativeUrl, '/sites/demo/Lists/Issues');
  const info = await call(list);
  assert.equal(info.ItemCount, 540);
  assert.deepEqual(await call(web + "/lists/getbytitle('Issues')"), info);
  for (const prefix of ['guid', '']) assert.deepEqual(await call(web + '/lists(' + prefix + "'" + info.Id + "')"), info);
  const headers = { ...auth, ...minimal };
  const path = items + '?$select=Id,Title,AssignedToId,AssignedTo/Title,AssignedTo/EMail&$expand=AssignedTo&$orderby=Id desc&$top=500';
  const page = await call(path, { headers });
  assert.equal(page.value.length, 500);
  assert.ok(page['odata.metadata']);
  assert.deepEqual(Object.keys(page.value[0].AssignedTo), ['Title', 'EMail']);
  assert.equal(page.value[0].AssignedTo.EMail, 'hana@example.com');
  assert.equal(page.value[0]['odata.etag'], '"1"');
  assert.ok(page['odata.nextLink'].startsWith('/test/sites/demo/'));
  const next = await call(page['odata.nextLink'].slice(5), { headers });
  assert.equal(next['odata.nextLink'], undefined);
  assert.deepEqual([...page.value, ...next.value].map(row => row.Id), Array.from({ length: 540 }, (_, i) => 540 - i));
  const sample = await request(items + '(1)?$select=Id', { headers: { ...auth, Accept: 'application/json;odata=nometadata' } });
  assert.deepEqual(sample.data, { Id: 1 });
  assert.equal(sample.headers.get('etag'), '"1"');
  assert.match(sample.headers.get('content-type'), /odata=nometadata/);
  const filtered = await call(items + '?$filter=AssignedToId eq 1 and (Id le 12 or Id eq 21)&$orderby=Id asc&$select=Id&$top=2');
  assert.deepEqual(filtered.value, [{ Id: 3 }, { Id: 6 }]);
  assert.deepEqual((await call(filtered['odata.nextLink'].slice(5))).value, [{ Id: 9 }, { Id: 12 }]);
  assert.ok((await call(items + "?$filter=startswith(Title,'Atlas') and substringof('update',Title)&$top=1")).value[0].Title.startsWith('Atlas'));
  const search = api + 'search/query?querytext=' + encodeURIComponent("'(contentclass:STS_List_IssueTracking OR contentclass:STS_List_Tasks)'")
    + "&selectproperties='Title,Path,SiteTitle,SPWebUrl,LastModifiedTime'&rowlimit=1&startrow=1&trimduplicates=false";
  const results = (await call(search)).PrimaryQueryResult.RelevantResults;
  assert.equal(results.TotalRows, 2);
  assert.equal(results.Table.Rows[0].Cells[0].Value, 'Tasks');
  assert.equal((await call(api + "search/query?querytext='Issues'")).PrimaryQueryResult.RelevantResults.TotalRows, 1);
});

test('session, Bearer, digest binding and expiration, reset', async t => {
  let time = Date.UTC(2026, 11, 31);
  const { call, request, admin, auth, username, password } = await open(t, { now: () => time });
  await call(web, { status: 401, headers: {} });
  await call(web, { status: 401, headers: { Authorization: 'Bearer mock-jira-token' } });
  assert.match(await call('/login.aspx', { headers: {} }), /<form/);
  const login = await request('/login.aspx', post({}, new URLSearchParams({ username, password }).toString()));
  const cookie = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.match(cookie.Cookie, /^FedAuth=/);
  const session = await writer(call, cookie);
  const bearer = await writer(call, auth);
  await call(items, post(cookie, { Title: 'No digest' }, 403));
  await call(items, post({ ...session, ...auth }, { Title: 'Wrong identity' }, 403));
  await call(items, post(session, { Title: 'Cookie entry' }, 201));
  time += 1800000;
  await call(items, post(session, { Title: 'Expired' }, 403));
  await call(items, post(bearer, { Title: 'Expired' }, 403));
  const renewed = await writer(call, cookie);
  await call(items, post(renewed, { Title: 'Renewed' }, 201));
  await admin('expire');
  await call(web, { headers: cookie, status: 403 });
  await call(web, { status: 401 });
  const log = JSON.stringify(await admin('requests'));
  assert.ok(!log.includes(cookie.Cookie) && !log.includes(bearer['X-RequestDigest']));
  await admin('reset');
  assert.equal((await call(list)).ItemCount, 540);
  await call(items, post(renewed, { Title: 'Old session' }, 403));
});

test('field creation, people search, ensureuser, create, stale and successful MERGE, delete', async t => {
  const { call, request, auth } = await open(t);
  const write = await writer(call, auth);
  const fields = list + '/fields';
  const visible = (await call(fields + '?$filter=Hidden eq false')).value;
  assert.equal(visible.some(f => f.Hidden), false);
  assert.equal(visible.find(f => f.InternalName === 'AssignedTo').TypeAsString, 'User');
  const create = fields + '/CreateFieldAsXml';
  const data = { parameters: { Options: 24, SchemaXml: '<Field Name="Grade" Type="Choice" DisplayName="Grade &amp; type" FillInChoice="FALSE"><CHOICES><CHOICE>Gold</CHOICE></CHOICES></Field>' } };
  const field = await call(create, post(write, data, 201));
  assert.deepEqual(field.Choices, ['Gold']);
  assert.equal(field.Title, 'Grade & type');
  await call(create, post(write, data, 409));
  for (const SchemaXml of ['<Field>', '<Field Type="Bad" Name="A"/>', '<!DOCTYPE field><Field/>', '<Field Name="A" Name="B"/>',
    '<Field Name="A" Type="Text" DisplayName="A&nbsp;B"/>', '<Field Name="B" Type="Text" DisplayName="&mdash;"/>']) {
    await call(create, post(write, { parameters: { SchemaXml } }, 400));
  }
  assert.deepEqual((await call(fields + '?$select=InternalName')).value.at(-1), { InternalName: 'Grade' });
  const picker = api + 'SP.UI.ApplicationPages.ClientPeoplePickerWebServiceInterface.clientPeoplePickerSearchUser';
  const search = await call(picker, post(write, { queryParams: { QueryString: 'leo', MaximumEntitySuggestions: 8, PrincipalType: 1 } }));
  const [leo] = JSON.parse(search.value);
  assert.equal(leo.EntityData.Email, 'leo@example.com');
  const ensured = await call(web + '/ensureuser', post(write, { logonName: leo.Key }));
  await call(web + '/ensureuser', post(write, { logonName: 'missing@example.com' }, 404));
  const body = { Title: 'New item', Grade: 'Gold', AssignedToId: ensured.Id, Estimate: 5, DueDate: '2026-12-31', Flagged: true };
  const created = await request(items, post({ ...write, ...minimal }, body, 201));
  assert.equal(created.data.Grade, 'Gold');
  assert.equal(created.headers.get('etag'), created.data['odata.etag']);
  const path = items + '(' + created.data.Id + ')';
  const merge = { ...write, 'X-HTTP-Method': 'MERGE', 'IF-MATCH': created.headers.get('etag') };
  const change = await request(path, post(merge, { Title: 'Changed' }, 204));
  assert.equal(change.headers.get('etag'), '"2"');
  await call(path, post(merge, { Title: 'Lost' }, 412));
  await call(path, post({ ...merge, 'X-HTTP-Method': 'DELETE' }, undefined, 412));
  const saved = await call(path + '?$expand=AssignedTo&$select=Title,AssignedTo/Name,Grade');
  assert.deepEqual(saved, { Title: 'Changed', AssignedTo: { Name: leo.Key }, Grade: 'Gold' });
  await call(path, { method: 'MERGE', headers: { ...write, 'IF-MATCH': '*' }, status: 204, body: { AssignedToId: null } });
  assert.equal((await call(path)).AssignedToId, null);
  await call(path, { method: 'DELETE', headers: { ...write, 'IF-MATCH': '"3"' }, status: 204 });
  await call(path, { status: 404 });
  assert.equal((await call(list)).ItemCount, 540);
});

test('attachment lifetime and document library contents, overwrite and versions', async t => {
  const { call, auth, admin } = await open(t);
  const write = await writer(call, auth);
  const attachments = items + '(3)/AttachmentFiles';
  const add = attachments + "/add(FileName='별.txt')";
  const target = attachments + "('별.txt')";
  const saved = await call(add, post(write, Buffer.from('hello'), 201));
  assert.equal(saved.FileName, '별.txt');
  await call(add, post(write, 'again', 409));
  assert.equal((await call(attachments)).value[0].FileName, saved.FileName);
  assert.equal(await call(target + '/$value'), 'hello');
  assert.equal((await call(items + '(3)')).Attachments, true);
  await call(target, { method: 'DELETE', headers: write, status: 204 });
  await call(target + '/$value', { status: 404 });
  const folder = web + "/GetFolderByServerRelativeUrl('/sites/demo/Shared Documents')/Files";
  const upload = folder + "/add(url='sky.txt',overwrite=true)";
  const file = web + "/GetFileByServerRelativeUrl('/sites/demo/Shared Documents/sky.txt')";
  await call(upload, post(write, 'v1', 201));
  await call(upload.replace('true', 'false'), post(write, 'duplicate', 409));
  await call(upload, post(write, 'v2'));
  assert.deepEqual((await call(folder)).value[0], await call(file));
  assert.equal(await call(file + '/$value'), 'v2');
  assert.deepEqual((await call(file + '/versions')).value.map(v => v.VersionLabel), ['1.0', '2.0']);
  assert.equal(await call(file + '/versions(1)/$value'), 'v1');
  await admin('reset');
  await call(file, { status: 404 });
});

test('multipart reads and independent item changes return per-request status', async t => {
  const { call, auth, request } = await open(t);
  const headers = { ...await writer(call, auth), 'Content-Type': 'multipart/mixed; boundary=sample' };
  const part = 'Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\n';
  const url = 'https://contoso.sharepoint.com' + items;
  const merge = tag => '--edits\r\n' + part + 'POST ' + url + '(1) HTTP/1.1\r\n'
    + 'X-HTTP-Method: MERGE\r\nIf-Match: "' + tag + '"\r\nContent-Type: application/json\r\n\r\n'
    + JSON.stringify({ Title: 'Change ' + tag }) + '\r\n';
  const body = '--sample\r\nContent-Type: multipart/mixed; boundary=edits\r\n\r\n'
    + merge(1) + merge(9) + '--edits--\r\n--sample\r\n' + part + 'GET ' + url
    + '(1)?$select=Title HTTP/1.1\r\n\r\n--sample\r\n' + part + 'GET ' + web + ' HTTP/1.1\r\n\r\n--sample--\r\n';
  const result = await request(api + '$batch', post(headers, body));
  assert.match(result.headers.get('content-type'), /multipart\/mixed/);
  assert.deepEqual([...result.data.matchAll(/HTTP\/1\.1 (\d+)/g)].map(m => m[1]), ['204', '412', '200', '200']);
  assert.match(result.data, /"Title":"Change 1"/);
  const outside = body.replace('contoso.sharepoint.com', 'example.com');
  await call(api + '$batch', post(headers, outside, 400));
  await call(api + '$batch', post(headers, 'not a batch', 400));
});

test('comments, replies, counts and invalid requests', async t => {
  const { call, auth } = await open(t);
  const write = await writer(call, auth);
  const path = items + '(1)/Comments';
  const first = await call(path + '?$expand=replies');
  assert.equal(first.value[0].replies[0].text, '확인했습니다.');
  assert.equal((await call(first['odata.nextLink'])).value.length, 2);
  const comment = await call(path, post(write, { text: '좋아요' }, 201));
  assert.equal((await call(path)).value[0].text, comment.text);
  const counts = await call(items + '?$select=Id,OData__CommentCount&$filter=Id eq 1 or Id eq 2');
  assert.equal(counts.value[0].OData__CommentCount, 8);
  await call(path, post(write, { text: '' }, 400));
  for (const q of ['$select=Missing', '$expand=Bad', '$filter=Bad eq 1', '$filter=Id ge', '$filter=Id xyz 1',
    '$top=-1', '$skiptoken=123', '$orderby=Id sideways', '$select=Author/Title']) {
    await call(items + '?' + q, { status: 400 });
  }
  for (const body of [{}, { Title: '' }, { Title: 'X', Fake: 1 }, { Title: 'X', Status: 'Unknown' }, { Title: 'X', AssignedToId: 100 }]) {
    await call(items, post(write, body, 400));
  }
  await call(web + "/lists/getbytitle('Missing')", { status: 404 });
  await call(items, { headers: { ...auth, Accept: 'application/json;odata=verbose' }, status: 406 });
  for (const path of [items + '?$skip=1', items + '?$top=1&$top=2', web + '/unsupported']) {
    assert.equal((await call(path, { status: 404 })).mockError, 'UNSUPPORTED_REQUEST');
  }
  assert.equal((await call(list)).ItemCount, 540);
});
