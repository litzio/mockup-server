import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { HttpError, fail, params, reply } from '../http.mjs';
import { sitePath, siteUrl } from './data.mjs';

function parseParts(type, text, changes = false) {
  const match = /^multipart\/mixed;\s*boundary=(?:"([\w.-]+)"|([\w.-]+))$/i.exec(type);
  if (!match) fail(400, 'Expected a multipart/mixed boundary');
  const marker = '--' + (match[1] ?? match[2]);
  const blocks = ('\n' + text.trim()).split('\n' + marker);
  if (blocks.shift() !== '' || blocks.pop() !== '--' || !blocks.length) fail(400, 'Invalid multipart body');
  return blocks.map(block => {
    const split = block.indexOf('\n\n');
    const kind = /^Content-Type:\s*([^\n]+)$/im.exec(block.slice(0, split))?.[1]?.trim();
    if (split < 0 || !kind) fail(400, 'Invalid batch part');
    const content = block.slice(split + 2).trim();
    if (!changes && /^multipart\/mixed/i.test(kind)) return parseParts(kind, content, true);
    if (!/^application\/http$/i.test(kind)) fail(400, 'Expected application/http');
    const [request, ...lines] = content.split('\n');
    const parsed = /^(GET|POST|MERGE|DELETE) (\S+) HTTP\/1\.1$/.exec(request);
    if (!parsed || (parsed[1] === 'GET') === changes) fail(400, 'Writes require a change set');
    const [, method, target] = parsed;
    if (!URL.canParse(target, siteUrl)) fail(400, 'Invalid target');
    const url = new URL(target, siteUrl);
    if (url.origin !== new URL(siteUrl).origin || url.username || url.password || url.hash
      || !url.pathname.startsWith(sitePath + '/_api/web') || /AttachmentFiles|ServerRelativeUrl/i.test(url.pathname)) {
      fail(400, 'Only same-site web JSON requests are supported');
    }
    const headers = Object.create(null);
    while (lines.length) {
      const line = lines.shift();
      if (!line) break;
      const header = /^(accept|content-type|if-match|x-http-method):\s*(.+)$/i.exec(line);
      if (!header || Object.hasOwn(headers, header[1].toLowerCase())) fail(400, 'Unsupported part header');
      headers[header[1].toLowerCase()] = header[2];
    }
    if (method === 'GET' && lines.length) fail(400, 'Unexpected request body');
    return { method, url, headers, bytes: Buffer.from(lines.join('\n')) };
  });
}

export function batch(ctx, dispatch, error) {
  const parts = parseParts(ctx.headers['content-type'], ctx.bytes.toString().replaceAll('\r\n', '\n'));
  if (parts.flat().length > 20) fail(400, 'Too many requests');
  function multipart(rows) {
    const boundary = 'batch_' + randomUUID();
    const result = [];
    for (const part of rows) {
      result.push('--' + boundary);
      if (Array.isArray(part)) {
        const child = multipart(part);
        result.push('Content-Type: ' + child.type, '', child.body);
        continue;
      }
      // Dispatch locally. Inner requests cannot select an identity or contact another server.
      const { method, url, headers, bytes } = part;
      let response;
      try {
        response = dispatch({ method, path: url.pathname, pathname: url.pathname, query: url.searchParams,
          headers: { ...ctx.headers, ...headers }, bytes, auth: ctx.auth,
          authorize: (_route, allowed = []) => params(url.searchParams, allowed) });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        response = error(err.status, err.message);
      }
      result.push('Content-Type: application/http', 'Content-Transfer-Encoding: binary', '',
        'HTTP/1.1 ' + response.status + ' ' + STATUS_CODES[response.status],
        ...Object.entries(response.headers).map(([name, value]) => name + ': ' + value), '',
        JSON.stringify(response.body) ?? '');
    }
    return { type: 'multipart/mixed; boundary=' + boundary, body: [...result, '--' + boundary + '--', ''].join('\r\n') };
  }
  const { body, type } = multipart(parts);
  return reply(body, 200, { 'Content-Type': type });
}
