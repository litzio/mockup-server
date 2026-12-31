import { randomUUID } from 'node:crypto';
import { createAuth } from '../auth.mjs';
import { fail, integer, json, object, reply, required, unsupported } from '../http.mjs';
import { fieldFromXml, people, seedSharePoint, sitePath, siteUrl, web } from './data.mjs';
import { itemRoute, updateTime } from './items.mjs';
import { documentRoute } from './files.mjs';
import { batch } from './batch.mjs';
import { odata, queryKeys, selectKeys } from './odata.mjs';

const listSchema = { type: 'SP.List', fields: ['Id', 'Title', 'ItemCount', 'LastItemModifiedDate', 'BaseType', 'Hidden'],
  expand: { RootFolder: ['ServerRelativeUrl'] }, dates: ['LastItemModifiedDate'] };
const userSchema = { type: 'SP.User', fields: Object.keys(people[0]) };
const listMeta = list => ({ ...list.meta, ItemCount: list.rows.length });
const unquote = value => value.replaceAll("''", "'");
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

function listPath(path, lists) {
  const match = /^(?:GetList\('((?:[^']|'')+)'\)|lists\/getbytitle\('((?:[^']|'')+)'\)|lists\((?:guid)?'([0-9a-f-]+)'\))(\/.*)?$/i.exec(path);
  if (!match) unsupported();
  const [, location, title, id, tail = ''] = match;
  const list = lists.find(({ meta }) => location ? same(meta.RootFolder.ServerRelativeUrl, unquote(location))
    : title ? same(meta.Title, unquote(title)) : same(meta.Id, id));
  if (!list) fail(404, 'List not found');
  return { list, tail };
}

function search(lists, params) {
  const { querytext, selectproperties = "'Title,Path,SiteTitle,SPWebUrl,LastModifiedTime'",
    startrow = '0', rowlimit = '50', trimduplicates = 'false' } = params;
  if (trimduplicates !== 'false') fail(400, 'Only trimduplicates=false is supported');
  const text = required(querytext, 'querytext');
  if (!/^'(?:[^']|'')+'$/.test(text) || !/^'[\w,]+'$/.test(selectproperties)) fail(400, 'Expected quoted search parameters');
  const term = unquote(text.slice(1, -1));
  const props = selectproperties.slice(1, -1).split(',');
  const start = integer(startrow), size = integer(rowlimit, 1, 500);
  if (props.some(key => !['Title', 'SiteTitle', 'SPWebUrl', 'LastModifiedTime', 'Path'].includes(key))) {
    fail(400, 'Unsupported search property');
  }
  const predicates = term.startsWith('(') && term.endsWith(')') ? term.slice(1, -1) : term;
  let found;
  if (/^contentclass:/i.test(predicates)) {
    const classes = predicates.split(/\s+OR\s+/i);
    if (!classes.every(c => /^contentclass:STS_List_(GenericList|IssueTracking|Tasks|GanttTasks|Events|Contacts|Announcements|Links)$/i.test(c))) {
      fail(400, 'Unsupported content class');
    }
    found = lists.filter((_, index) => classes.some(c => same(c, index ? 'contentclass:STS_List_Tasks' : 'contentclass:STS_List_IssueTracking')));
  } else {
    if (/[:()]/.test(term)) fail(400, 'Unsupported search syntax');
    found = lists.filter(list => term === '*' || list.meta.Title.toLowerCase().includes(term.toLowerCase()));
  }
  const Rows = found.slice(start, start + size).map(({ meta }) => {
    const row = { Title: meta.Title, Path: new URL(meta.RootFolder.ServerRelativeUrl, siteUrl).href,
      SiteTitle: web.Title, SPWebUrl: siteUrl, LastModifiedTime: meta.LastItemModifiedDate };
    return { Cells: props.map(Key => ({ Key, Value: row[Key] })) };
  });
  return { PrimaryQueryResult: { RelevantResults: { Table: { Rows }, TotalRows: found.length, RowCount: Rows.length } } };
}

function picker(bytes) {
  const { queryParams } = json(bytes, ['queryParams']);
  const { QueryString, MaximumEntitySuggestions = 8, ...options } = object(queryParams);
  const supported = { AllowEmailAddresses: true, AllowMultipleEntities: false, AllUrlZones: false,
    PrincipalSource: 15, PrincipalType: 1 };
  for (const [name, value] of Object.entries(options)) {
    if (!Object.hasOwn(supported, name) || supported[name] !== value) fail(400, 'Unsupported people search option');
  }
  const term = required(QueryString, 'QueryString').toLowerCase();
  const matches = people.filter(user => (user.Title + ' ' + user.Email).toLowerCase().includes(term))
    .slice(0, integer(MaximumEntitySuggestions, 1, 100));
  return { value: JSON.stringify(matches.map(({ LoginName, Title, Email, Department }) =>
    ({ Key: LoginName, DisplayText: Title, EntityData: { Email, Department } }))) };
}

function fieldRoute(ctx, list, tail, db) {
  if (ctx.method === 'GET' && same(tail, '/fields')) {
    const options = ctx.authorize('fields', ['$select', '$filter']);
    const fields = [...new Set(list.fields.flatMap(f => Object.keys(f)))];
    return db.odata.collection(list.fields, { type: 'SP.Field', fields }, options);
  }
  if (ctx.method !== 'POST' || !same(tail, '/fields/CreateFieldAsXml')) unsupported();
  db.write('fields');
  const field = fieldFromXml(json(ctx.bytes, ['parameters']).parameters);
  const reserved = ['Id', 'OData__CommentCount', 'Attachments', ...list.fields.flatMap(f =>
    [f.InternalName, ...f.TypeAsString === 'User' ? [f.InternalName + 'Id'] : []])];
  if (reserved.some(key => same(key, field.InternalName))) fail(409, 'Field already exists');
  list.fields.push(field);
  updateTime(list, db.now);
  return db.odata.result(field, 201);
}

export function createSharePoint({ service, base, started, now }) {
  const auth = createAuth({ service, base, username: people[0].Email, now });
  const lists = seedSharePoint(started);
  const documents = new Map();
  const digests = new Map();
  const api = sitePath + '/_api/';

  function route(ctx) {
    let path;
    try { path = decodeURIComponent(ctx.path); } catch { fail(400, 'Invalid path'); }
    if (!path.toLowerCase().startsWith(api)) unsupported();
    auth.authenticate(ctx);
    const override = ctx.headers['x-http-method'];
    if (override !== undefined) {
      if (ctx.method !== 'POST' || !['MERGE', 'DELETE'].includes(override)) unsupported('Unsupported X-HTTP-Method');
      ctx.method = override;
    }
    const { method, authorize, headers, bytes } = ctx;
    const rest = path.slice(api.length);
    const output = odata(ctx, siteUrl);
    function write(name) {
      authorize(name);
      const digest = digests.get(headers['x-requestdigest']);
      if (!digest || digest.auth !== ctx.auth || digest.until <= now()) fail(403, 'Invalid or expired request digest');
    }
    const db = { odata: output, write, now, nowISO: () => new Date(now()).toISOString() };
    if (method === 'POST' && same(rest, '$batch')) {
      write('batch');
      return batch(ctx, route, error);
    }
    if (method === 'POST' && same(rest, 'contextinfo')) {
      authorize('contextinfo');
      if (bytes.length) fail(400, 'Expected an empty request');
      const FormDigestValue = randomUUID();
      for (const [token, digest] of digests) if (digest.until <= now()) digests.delete(token);
      digests.set(FormDigestValue, { auth: ctx.auth, until: now() + 1800000 });
      return output.result({ FormDigestValue, FormDigestTimeoutSeconds: 1800, WebFullUrl: siteUrl, SiteFullUrl: siteUrl });
    }
    if (method === 'GET') {
      if (same(rest, 'web') || same(rest, 'site')) {
        return output.entity(web, { type: 'SP.Web', fields: Object.keys(web) }, authorize('web', ['$select']));
      }
      if (same(rest, 'web/currentuser')) return output.entity(people[0], userSchema, authorize('currentuser', ['$select']));
      if (same(rest, 'web/lists')) return output.collection(lists.map(listMeta), listSchema, authorize('lists', queryKeys));
      if (same(rest, 'search/query')) {
        return output.result(search(lists, authorize('search', ['querytext', 'selectproperties', 'rowlimit', 'startrow', 'trimduplicates'])));
      }
    }
    if (method === 'POST' && same(rest, 'web/ensureuser')) {
      write('ensureuser');
      const name = required(json(bytes, ['logonName']).logonName, 'logonName');
      const user = people.find(p => same(p.Email, name) || same(p.LoginName, name));
      if (!user) fail(404, 'Unknown user');
      return output.result(user);
    }
    if (method === 'POST' && same(rest, 'SP.UI.ApplicationPages.ClientPeoplePickerWebServiceInterface.clientPeoplePickerSearchUser')) {
      write('people');
      return output.result(picker(bytes));
    }
    if (!/^web\//i.test(rest)) unsupported();
    if (/^web\/Get(Folder|File)ByServerRelativeUrl/i.test(rest)) return documentRoute(ctx, rest, documents, db);
    const { list, tail } = listPath(rest.slice(4), lists);
    if (method === 'GET' && !tail) return output.entity(listMeta(list), listSchema, authorize('list', selectKeys));
    if (/^\/fields/i.test(tail)) return fieldRoute(ctx, list, tail, db);
    return itemRoute(ctx, list, tail, db);
  }

  function error(status, message) {
    return reply({ error: { code: String(status), message: { lang: 'en-US', value: message } } }, status);
  }
  return { auth, route, error };
}
