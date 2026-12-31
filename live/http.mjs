export class HttpError extends Error {
  constructor(status, message, unsupported = false) {
    super(message);
    this.status = status;
    this.unsupported = unsupported;
  }
}

export function fail(status, message) {
  throw new HttpError(status, message);
}

export function unsupported(message = 'This request is outside the supported mock contract.') {
  throw new HttpError(404, message, true);
}

export function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Expected an object');
  if (allowed) {
    const extra = Object.keys(value).find(key => !allowed.includes(key));
    if (extra !== undefined) fail(400, 'Unsupported property: ' + extra);
  }
  return value;
}

export function params(search, allowed = []) {
  const result = Object.create(null);
  for (const [key, value] of search) {
    if (!allowed.includes(key) || key in result) unsupported('Unknown or repeated parameter: ' + key);
    result[key] = value;
  }
  return result;
}

export function integer(value, min = 0, max = 999999999) {
  if (!(typeof value === 'number' || typeof value === 'string') || !/^(0|[1-9]\d*)$/.test(value)
    || +value < min || +value > max || !Number.isSafeInteger(+value)) {
    fail(400, 'Expected an integer between ' + min + ' and ' + max);
  }
  return Number(value);
}

export function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) fail(400, 'Missing or invalid ' + name);
  return value;
}

export function reply(body, status = 200, headers = {}) {
  return { status, headers, body };
}

export function empty() {
  return reply(undefined, 204);
}

export async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) fail(413, 'Payload too large');
    chunks.push(chunk);
  }
  if (size && ['GET', 'DELETE'].includes(req.method)) fail(400, 'Unexpected request body');
  return Buffer.concat(chunks);
}

export function json(bytes, allowed) {
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail(400, 'Invalid JSON');
  }
  return object(data, allowed);
}

export async function uploads({ headers, bytes }) {
  if (headers['x-atlassian-token'] !== 'no-check') fail(403, 'XSRF check failed');
  let form;
  try {
    form = await new Response(bytes, { headers: { 'Content-Type': headers['content-type'] } }).formData();
  } catch {
    fail(400, 'Expected multipart form data');
  }
  const files = [];
  for (const [name, file] of form.entries()) {
    if (name !== 'file' || !(file instanceof File) || !file.name || /^[.]{1,2}$|[\\/]/.test(file.name)) {
      fail(400, 'Expected a file field with a filename');
    }
    files.push({ filename: file.name, mimeType: file.type, bytes: Buffer.from(await file.arrayBuffer()) });
  }
  if (!files.length) fail(400, 'Missing file');
  return files;
}

export function send(res, { status, body, headers }, replacer) {
  const binary = Buffer.isBuffer(body);
  res.writeHead(status, {
    ...body !== undefined && { 'Content-Type': binary ? 'application/octet-stream' : 'application/json; charset=utf-8' },
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers,
  });
  res.end(binary || typeof body === 'string' ? body : JSON.stringify(body, replacer));
}
