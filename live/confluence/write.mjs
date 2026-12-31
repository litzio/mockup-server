import { empty, fail, json, object, reply, required, unsupported, uploads } from '../http.mjs';
import { storage } from './storage.mjs';

function contentId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  fail(400, 'Invalid content id');
}

export function mutations(db, now, get) {
  let next = 60001, nextLabel = 2;
  const full = db.render('body.storage,space,history,version,ancestors');
  const stamp = () => new Date(now()).toISOString();
  function unique(space, title, id) {
    if (db.records.some(item => item.status === 'current' && item.type === 'page' && item.space.key === space.key
      && item.id !== id && item.title.toLowerCase() === title.toLowerCase())) fail(409, 'Title already exists');
  }
  function parentOf(input, space, self) {
    if (!Array.isArray(input) || input.length > 1) fail(400, 'Expected at most one parent');
    if (!input.length) return;
    const parent = get(contentId(object(input[0], ['id']).id));
    if (parent.type !== 'page' || parent.space.key !== space.key || parent === self || db.parents(parent).includes(self)) {
      fail(400, 'Invalid page parent');
    }
    return parent.id;
  }
  function create(ctx) {
    ctx.authorize('content');
    const data = json(ctx.bytes);
    let space, title, parentId;
    if (data.type === 'page') {
      object(data, ['type', 'title', 'space', 'body', 'ancestors', 'status']);
      space = db.spaceOf(required(object(data.space, ['key']).key, 'space key'));
      if (!space) fail(404, 'No content found');
      title = required(data.title, 'title');
      unique(space, title);
      if (data.ancestors !== undefined) parentId = parentOf(data.ancestors, space);
    } else if (data.type === 'comment') {
      object(data, ['type', 'container', 'body', 'status']);
      const container = object(data.container, ['id', 'type']);
      const page = get(contentId(container.id));
      if (page.type !== 'page' || (container.type !== undefined && container.type !== 'page')) fail(400, 'Expected page');
      parentId = page.id;
      title = 'Comment on ' + page.title;
      space = page.space;
    } else fail(400, 'Expected page or comment');
    if (data.status !== undefined && data.status !== 'current') fail(400, 'Expected current status');
    const value = storage(data.body);
    const item = db.make({ id: String(next++), type: data.type, space, title, parentId, value, date: stamp() });
    db.records.push(item);
    return reply(full(item));
  }

  function update(ctx, id) {
    ctx.authorize('content');
    const item = get(id, 'any');
    const restoring = item.status === 'trashed';
    const fields = ['id', 'type', 'title', 'version', 'status', 'ancestors', 'body', 'space'];
    const versionFields = ['number', 'minorEdit', 'message'];
    if (restoring) {
      // A client may send back its entire read. Restore changes only status and version.
      fields.push('_links', 'history', 'container', 'metadata');
      versionFields.push('by', 'when');
    }
    const data = json(ctx.bytes, fields);
    if ((data.type !== undefined && data.type !== item.type) || (data.id !== undefined && contentId(data.id) !== item.id)
      || item.type === 'attachment') fail(400, 'Content identity mismatch');
    const { number, minorEdit = false, message } = object(data.version, versionFields);
    if (!Number.isSafeInteger(number) || typeof minorEdit !== 'boolean'
      || (message !== undefined && typeof message !== 'string')) fail(400, 'Invalid version');
    if (number !== item.version.number + 1) fail(409, 'Version conflict');
    if (data.status !== undefined && data.status !== 'current') fail(400, 'Expected current status');
    if (restoring) {
      if (data.status !== 'current' || item.trashRoot !== item.id) fail(400, 'Restore the trashed root first');
      if (item.parentId && get(item.parentId, 'any').status !== 'current') fail(409, 'Restore the parent first');
      const family = db.records.filter(row => row.trashRoot === item.id);
      for (const row of family) if (row.type === 'page') unique(row.space, row.title, row.id);
      for (const row of family) {
        row.status = 'current';
        delete row.trashRoot;
      }
    } else {
      if (item.type === 'comment') object(data, ['id', 'type', 'body', 'version', 'status']);
      if (data.space !== undefined) {
        const { key } = object(data.space, ['key', 'id', 'name', 'type', 'status', '_links']);
        if (db.spaceOf(key)?.key !== item.space.key) fail(400, 'Changing space is not supported');
      }
      if (data.title === undefined && data.body === undefined && data.ancestors === undefined) fail(400, 'Missing changes');
      const title = data.title === undefined ? item.title : required(data.title, 'title');
      if (item.type === 'page') unique(item.space, title, item.id);
      const parentId = data.ancestors === undefined ? item.parentId : parentOf(data.ancestors, item.space, item);
      const value = data.body === undefined ? item.body.storage.value : storage(data.body);
      item.title = title;
      item.parentId = parentId;
      item.body.storage.value = value;
    }
    const when = new Date(Math.max(now(), Date.parse(item.version.when) + 1)).toISOString();
    item.version = { number, by: db.me, when, minorEdit: !restoring && minorEdit, ...!restoring && message && { message } };
    return reply(full(item));
  }

  function remove(ctx, id) {
    const { status = 'current' } = ctx.authorize('content', ['status']);
    if (!['current', 'trashed'].includes(status)) fail(400, 'Invalid delete status');
    const item = get(id, status);
    const family = db.records.filter(row => row === item || db.parents(row).includes(item));
    if (item.type === 'page' && status === 'current') {
      for (const row of family) {
        if (row.status !== 'current') continue;
        row.status = 'trashed';
        row.trashRoot = item.id;
      }
      return reply({ id: item.id, status: 'trashed' });
    }
    if (status === 'trashed' && item.trashRoot !== item.id) fail(409, 'Purge the trashed root first');
    if (family.some(row => row.trashRoot !== item.trashRoot)) fail(409, 'Purge separately trashed descendants first');
    for (const row of family) db.records.splice(db.records.indexOf(row), 1);
    return empty();
  }

  function labels(ctx, id, pathName) {
    const { method, authorize } = ctx;
    if (method === 'POST' && !pathName) {
      authorize('labels');
      const item = get(id);
      let data;
      try { data = JSON.parse(ctx.bytes.toString()); } catch { fail(400, 'Invalid JSON'); }
      if (!Array.isArray(data) || !data.length) fail(400, 'Expected label array');
      const names = data.map(entry => {
        const { prefix = 'global', name } = object(entry, ['name', 'prefix']);
        if (prefix !== 'global' || /[\s/]/.test(required(name, 'name'))) fail(400, 'Invalid label');
        return name;
      });
      for (const name of names) {
        if (!item.labels.some(label => label.name === name)) {
          item.labels.push({ id: String(nextLabel++), prefix: 'global', name });
        }
      }
      return reply({ results: item.labels, size: item.labels.length });
    }
    if (method === 'DELETE') {
      const params = authorize('labels', pathName ? [] : ['name']);
      const item = get(id);
      const name = pathName ?? required(params.name, 'name');
      const index = item.labels.findIndex(label => label.name === name);
      if (index < 0) fail(404, 'Label not found');
      item.labels.splice(index, 1);
      return empty();
    }
    unsupported();
  }

  async function attach(ctx, id) {
    ctx.authorize('attachments');
    const files = await uploads(ctx);
    const parent = get(id);
    if (parent.type !== 'page') fail(400, 'Expected a page');
    const names = new Set(db.records.filter(item => item.type === 'attachment' && item.parentId === parent.id)
      .map(item => item.title));
    for (const file of files) {
      if (names.has(file.filename)) fail(409, 'Duplicate attachment');
      names.add(file.filename);
    }
    const results = files.map(file => {
      const item = db.make({ id: String(next++), type: 'attachment', title: file.filename, parentId: parent.id,
        date: stamp(), space: parent.space });
      item.bytes = file.bytes;
      item.extensions = { mediaType: file.mimeType, fileSize: file.bytes.length };
      item._links.download = item._links.context + '/download/attachments/' + parent.id + '/' + encodeURIComponent(item.title);
      db.records.push(item);
      return full(item);
    });
    return reply({ results, size: results.length });
  }
  return { create, update, remove, labels, attach };
}
