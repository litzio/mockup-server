import { empty, fail, json, required, unsupported } from '../http.mjs';
import { commentRow, people } from './data.mjs';
import { queryKeys, selectKeys } from './odata.mjs';
import { attachmentRoute } from './files.mjs';

const writable = fields => fields.filter(f => !f.ReadOnlyField && !f.Hidden);
const key = f => f.EntityPropertyName + (f.TypeAsString === 'User' ? 'Id' : '');
const etag = row => '"' + row.version + '"';
const person = id => people.find(p => p.Id === id) ?? null;

function schema(list) {
  const visible = list.fields.filter(f => !f.Hidden);
  const expand = Object.fromEntries(visible.filter(f => f.TypeAsString === 'User')
    .map(f => [f.EntityPropertyName, Object.keys(people[0])]));
  return {
    type: 'SP.Data.' + list.meta.Title + 'ListItem',
    dates: visible.filter(f => f.TypeAsString === 'DateTime').map(key),
    fields: ['Id', 'OData__CommentCount', 'Attachments', ...visible.map(key)], expand,
  };
}

function view(row, columns) {
  const data = { ...row.data, OData__CommentCount: row.comments.length,
    Attachments: row.attachments.size > 0, 'odata.etag': etag(row) };
  for (const name of Object.keys(columns.expand)) data[name] = person(data[name + 'Id']);
  return data;
}

function inputFields(bytes, list, create) {
  const fields = writable(list.fields);
  const data = json(bytes, fields.map(key));
  if (!Object.keys(data).length) fail(400, 'No item fields');
  for (const f of fields) {
    const name = key(f);
    if (!Object.hasOwn(data, name)) {
      if (!create) continue;
      data[name] = f.DefaultValue === '0' ? false : null;
    }
    const value = data[name];
    if (f.Required) required(value, name);
    if (value === null) continue;
    const invalid = () => fail(400, 'Invalid field: ' + name);
    switch (f.TypeAsString) {
      case 'User': if (!person(value)) invalid(); break;
      case 'Number': if (!Number.isFinite(value)) invalid(); break;
      case 'Boolean': if (typeof value !== 'boolean') invalid(); break;
      case 'Choice':
        if (typeof value !== 'string' || (!f.FillInChoice && !f.Choices.includes(value))) invalid();
        break;
      case 'DateTime':
        if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) invalid();
        data[name] = new Date(value).toISOString();
        break;
      case 'Text': if (typeof value !== 'string' || value.length > 255) invalid(); break;
      case 'Note': if (typeof value !== 'string') invalid(); break;
      default: invalid();
    }
  }
  return data;
}

export function updateTime(list, now, row) {
  const stamp = new Date(Math.max(now(), Date.parse(list.meta.LastItemModifiedDate) + 1,
    row ? Date.parse(row.data.Modified) + 1 : 0)).toISOString();
  list.meta.LastItemModifiedDate = stamp;
  if (row) {
    row.version++;
    row.data.Modified = stamp;
    row.data.EditorId = people[0].Id;
  }
  return stamp;
}

function comments(ctx, list, row, db) {
  const { method, bytes, authorize } = ctx;
  if (method === 'GET') {
    const options = authorize('comments', ['$expand', '$top', '$skiptoken']);
    return db.odata.collection(row.comments, {
      type: 'SP.Comment', fields: ['id', 'text', 'createdDate', 'author', 'replyCount'],
      key: 'id', expand: { replies: [] },
    }, options, 5);
  }
  if (method !== 'POST') unsupported();
  db.write('comments');
  const text = required(json(bytes, ['text']).text, 'text');
  const entry = commentRow(row.comments.length + 1, text, db.nowISO());
  row.comments.unshift(entry);
  list.meta.LastItemModifiedDate = entry.createdDate;
  return db.odata.result(entry, 201);
}

export function itemRoute(ctx, list, path, db) {
  const match = /^\/items(?:\(([1-9]\d*)\))?(\/.*)?$/i.exec(path);
  if (!match) unsupported();
  const [, id, child] = match;
  const { method, bytes, authorize, headers } = ctx;
  const { odata, write, now } = db;
  const columns = schema(list);
  if (!id) {
    if (child) unsupported();
    if (method === 'GET') {
      const options = authorize('items', queryKeys);
      return odata.collection(list.rows.map(row => view(row, columns)), columns, options);
    }
    if (method !== 'POST') unsupported();
    write('items');
    const values = inputFields(bytes, list, true);
    const Id = list.nextId++;
    const stamp = updateTime(list, now);
    const data = { Id, ID: Id, ...values, Created: stamp, Modified: stamp, AuthorId: 1, EditorId: 1 };
    const row = { data, version: 1, comments: [], attachments: new Map() };
    list.rows.push(row);
    return odata.entity(view(row, columns), columns, {}, 201);
  }
  const row = list.rows.find(item => item.data.Id === Number(id));
  if (!row) fail(404, 'Item not found');
  if (child?.toLowerCase() === '/comments') return comments(ctx, list, row, db);
  if (/^\/AttachmentFiles/i.test(child)) {
    const listPath = list.meta.RootFolder.ServerRelativeUrl;
    return attachmentRoute(ctx, child, row, { ...db, listPath }, () => updateTime(list, now, row));
  }
  if (child) unsupported();
  if (method === 'GET') {
    return odata.entity(view(row, columns), columns, authorize('item', selectKeys));
  }
  if (method !== 'MERGE' && method !== 'DELETE') unsupported();
  write('item');
  const expected = headers['if-match'];
  if (expected !== undefined && expected !== '*' && expected !== etag(row)) fail(412, 'ETag does not match');
  if (method === 'DELETE') {
    if (bytes.length) fail(400, 'Unexpected request body');
    list.rows.splice(list.rows.indexOf(row), 1);
    updateTime(list, now);
    return empty();
  }
  const changes = inputFields(bytes, list, false);
  Object.assign(row.data, changes);
  updateTime(list, now, row);
  return replyWithEtag(row);
}

function replyWithEtag(row) {
  const result = empty();
  result.headers.ETag = etag(row);
  return result;
}
