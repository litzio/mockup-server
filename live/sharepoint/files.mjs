import { empty, fail, reply, unsupported } from '../http.mjs';
import { sitePath } from './data.mjs';

function nameOf(raw) {
  const name = raw.replaceAll("''", "'");
  if (!name || name === '.' || name === '..' || /[\\/\r\n]/.test(name)) fail(400, 'Invalid file name');
  return name;
}

function download(bytes) {
  return reply(bytes, 200, { 'Content-Disposition': 'attachment' });
}

export function attachmentRoute(ctx, path, row, db, changed) {
  const { method, bytes } = ctx;
  const added = /^\/AttachmentFiles\/add\(FileName='((?:[^']|'')+)'\)$/i.exec(path);
  const found = /^\/AttachmentFiles\('((?:[^']|'')+)'\)(\/\$value)?$/i.exec(path);
  if (/^\/AttachmentFiles$/i.test(path) && method === 'GET') {
    ctx.authorize('attachments');
    return db.odata.result({ value: [...row.attachments.values()].map(a => a.info) });
  }
  if (added && method === 'POST') {
    db.write('attachments');
    const FileName = nameOf(added[1]);
    if (row.attachments.has(FileName)) fail(409, 'Attachment already exists');
    const ServerRelativeUrl = db.listPath + '/Attachments/' + row.data.Id + '/' + FileName;
    const info = { FileName, ServerRelativeUrl };
    row.attachments.set(FileName, { info, bytes });
    changed();
    return db.odata.result(info, 201);
  }
  if (!found) unsupported();
  const name = nameOf(found[1]);
  const file = row.attachments.get(name);
  if (!file) fail(404, 'Attachment not found');
  if (method === 'GET' && found[2]) {
    ctx.authorize('attachments');
    return download(file.bytes);
  }
  if (method === 'DELETE' && !found[2]) {
    db.write('attachments');
    if (bytes.length) fail(400, 'Unexpected request body');
    row.attachments.delete(name);
    changed();
    return empty();
  }
  unsupported();
}

const library = sitePath + '/Shared Documents';
const info = (Name, versions) => ({
  Name, ServerRelativeUrl: library + '/' + Name, Length: String(versions.at(-1).bytes.length),
  MajorVersion: versions.length, MinorVersion: 0, TimeLastModified: versions.at(-1).Created,
});

export function documentRoute(ctx, rest, documents, db) {
  const folder = /^web\/GetFolderByServerRelativeUrl\('([^']+)'\)\/Files(?:\/add\(url='((?:[^']|'')+)',\s*overwrite=(true|false)\))?$/i.exec(rest);
  const file = /^web\/GetFileByServerRelativeUrl\('((?:[^']|'')+)'\)(?:\/(\$value|versions)(?:\((\d+)\)\/\$value)?)?$/i.exec(rest);
  if (folder) {
    if (![library, 'Shared Documents'].includes(folder[1])) fail(404, 'Library not found');
    if (ctx.method === 'GET' && !folder[2]) {
      ctx.authorize('library');
      return db.odata.result({ value: [...documents].map(([name, versions]) => info(name, versions)) });
    }
    if (ctx.method !== 'POST' || !folder[2]) unsupported();
    db.write('library');
    const name = nameOf(folder[2]);
    const versions = documents.get(name) ?? [];
    if (versions.length && folder[3].toLowerCase() !== 'true') fail(409, 'File already exists');
    versions.push({ ID: versions.length + 1, Created: db.nowISO(), VersionLabel: (versions.length + 1) + '.0', bytes: ctx.bytes });
    documents.set(name, versions);
    return db.odata.result(info(name, versions), versions.length === 1 ? 201 : 200);
  }
  if (ctx.method !== 'GET' || !file) unsupported();
  ctx.authorize('library');
  if (!file[1].startsWith(library + '/')) fail(404, 'File not found');
  const name = nameOf(file[1].slice(library.length + 1));
  const versions = documents.get(name);
  if (!versions) fail(404, 'File not found');
  if (!file[2]) return db.odata.result(info(name, versions));
  if (file[2].toLowerCase() === '$value' && !file[3]) return download(versions.at(-1).bytes);
  if (file[2].toLowerCase() !== 'versions') unsupported();
  if (file[3]) {
    const version = versions.find(v => v.ID === Number(file[3]));
    if (!version) fail(404, 'File version not found');
    return download(version.bytes);
  }
  return db.odata.result({ value: versions.map(({ bytes, ...version }) => ({ ...version, Size: bytes.length })) });
}
