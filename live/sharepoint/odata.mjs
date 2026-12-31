import { fail, integer, reply } from '../http.mjs';

export const selectKeys = ['$select', '$expand'];
export const queryKeys = [...selectKeys, '$filter', '$orderby', '$top', '$skiptoken'];

function invalid(reason) {
  fail(400, 'Invalid OData query: ' + reason);
}

function nameOf(columns, name) {
  if (!columns.includes(name)) invalid('unknown field ' + name);
  return name;
}

function literal(text) {
  if (/^'(?:[^']|'')*'$/.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^(true|false|null)$/.test(text)) return JSON.parse(text);
  invalid('expected a literal');
}

function dateTicks(value) {
  const match = /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,7}))?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value);
  if (!match) invalid('invalid datetime');
  const [, date, hour, minute, second = '00', fraction = '', zone = 'Z'] = match;
  const stamp = Date.parse(date + 'T' + hour + ':' + minute + ':' + second + zone);
  if (!Number.isFinite(stamp) || new Date(date).toISOString().slice(0, 10) !== date) invalid('invalid datetime');
  // Edm.DateTime can carry seven fractional digits. Keep the sub-millisecond part for comparisons.
  return BigInt(stamp) * 10000n + BigInt(fraction.padEnd(7, '0'));
}

function filterOf(columns, source, dates = []) {
  if (source === undefined) return () => true;
  if (!source || source.length > 8192) invalid('empty or too long filter');
  const tokens = [];
  const pattern = /\s+|datetime'[^']*'|'(?:[^']|'')*'|[A-Za-z_]\w*|-?\d+(?:\.\d+)?|[(),]/y;
  while (pattern.lastIndex < source.length) {
    const token = pattern.exec(source)?.[0];
    if (!token) invalid('unexpected filter token');
    if (token.trim()) tokens.push(token);
  }
  let at = 0;
  function eat(word) {
    if (tokens[at]?.toLowerCase() !== word) return false;
    at++;
    return true;
  }
  function expect(word) {
    if (!eat(word)) invalid('expected ' + word);
  }
  function test(depth) {
    if (depth > 40) invalid('filter nesting too deep');
    if (eat('(')) {
      const inside = expression(depth + 1);
      expect(')');
      return inside;
    }
    const fn = tokens[at]?.toLowerCase();
    if (eat('substringof') || eat('startswith')) {
      expect('(');
      const first = tokens[at++];
      expect(',');
      const second = tokens[at++];
      expect(')');
      const field = nameOf(columns, fn === 'substringof' ? second : first);
      const term = literal(fn === 'substringof' ? first : second);
      if (typeof term !== 'string') invalid('string expected');
      return row => typeof row[field] === 'string' && (fn === 'substringof'
        ? row[field].includes(term) : row[field].startsWith(term));
    }
    const key = nameOf(columns, tokens[at++]);
    const op = tokens[at++]?.toLowerCase();
    if (!['eq', 'ne', 'gt', 'ge', 'lt', 'le'].includes(op)) invalid('unsupported comparison');
    const term = tokens[at++];
    const date = term?.startsWith("datetime'");
    if (date && !dates.includes(key)) invalid('datetime requires a DateTime column');
    const value = date ? dateTicks(term.slice(9, -1)) : literal(term);
    return row => {
      const item = date && row[key] != null ? dateTicks(row[key]) : row[key] ?? null;
      if (op === 'eq') return item === value;
      if (op === 'ne') return item !== value;
      if (item == null || value == null) return false;
      return { gt: item > value, ge: item >= value, lt: item < value, le: item <= value }[op];
    };
  }
  function and(depth) {
    const parts = [test(depth)];
    while (eat('and')) parts.push(test(depth));
    return row => parts.every(p => p(row));
  }
  function expression(depth) {
    const parts = [and(depth)];
    while (eat('or')) parts.push(and(depth));
    return row => parts.some(p => p(row));
  }
  const filter = expression(0);
  if (at !== tokens.length) invalid('unexpected filter term');
  return filter;
}

function orderOf(fields, source) {
  if (source === undefined) return;
  const rules = source.split(',').map(token => {
    const match = /^(\w+)(?:\s+(asc|desc))?$/i.exec(token.trim());
    if (!match) invalid('invalid order');
    return [nameOf(fields, match[1]), match[2]?.toLowerCase() === 'desc' ? -1 : 1];
  });
  return (a, b) => {
    for (const [field, direction] of rules) {
      const left = a[field], right = b[field];
      if (left === right) continue;
      if (left == null || right == null) return left == null ? 1 : -1;
      return (left > right ? 1 : -1) * direction;
    }
    return 0;
  };
}

function projector(schema, options) {
  const { fields, expand = {} } = schema;
  const expanded = options.$expand?.split(',').map(s => nameOf(Object.keys(expand), s.trim())) ?? [];
  const names = options.$select && options.$select !== '*' ? options.$select.split(',').map(s => s.trim()) : fields;
  if (options.$select === '') invalid('empty select');
  const plain = [], nested = new Map(expanded.map(key => [key, []]));
  for (const name of names) {
    if (nested.has(name)) continue;
    if (!name.includes('/')) plain.push(nameOf(fields, name));
    else {
      const [parent, ...path] = name.split('/');
      if (!nested.has(parent) || path.length !== 1) invalid('missing expansion for ' + name);
      nested.get(parent).push(nameOf(expand[parent], path[0]));
    }
  }
  const pick = (row, keys) => Object.fromEntries(keys.map(key => [key, row[key] ?? null]));
  return row => {
    const result = pick(row, plain);
    for (const [key, keys] of nested) {
      const value = row[key];
      result[key] = keys.length && value ? pick(value, keys) : value ?? null;
    }
    return result;
  };
}

export function odata(ctx, site) {
  const mode = /(?:^|;)\s*odata\s*=\s*([^;,\s]+)/i.exec(ctx.headers.accept)?.[1]?.toLowerCase() ?? 'nometadata';
  if (!['nometadata', 'minimalmetadata'].includes(mode)) fail(406, 'Unsupported OData format');
  const minimal = mode === 'minimalmetadata';
  const headers = { 'Content-Type': 'application/json;odata=' + mode + ';charset=utf-8' };
  const metadata = type => minimal ? { 'odata.metadata': site + '/_api/$metadata#' + type } : {};
  function entity(row, schema, options, status = 200) {
    const data = projector(schema, options)(row);
    const etag = row['odata.etag'];
    if (minimal && etag) data['odata.etag'] = etag;
    return reply({ ...metadata(schema.type), ...data }, status, { ...headers, ...etag && { ETag: etag } });
  }
  function collection(rows, schema, options, cap = 500) {
    const project = projector(schema, options);
    const result = rows.filter(filterOf(schema.fields, options.$filter, schema.dates));
    const order = orderOf(schema.fields, options.$orderby);
    if (order) result.sort(order);
    const take = Math.min(integer(options.$top ?? cap, 1), cap);
    let start = 0;
    const key = schema.key ?? 'Id';
    if (options.$skiptoken !== undefined) {
      const token = /^Paged=TRUE&p_ID=([^&]+)$/.exec(options.$skiptoken);
      start = token ? result.findIndex(row => String(row[key]) === token[1]) + 1 : 0;
      if (!start) invalid('unknown continuation');
    }
    const page = result.slice(start, start + take);
    const data = { ...metadata('Collection(' + schema.type + ')'), value: page.map(row => {
      const value = project(row);
      if (minimal && row['odata.etag']) value['odata.etag'] = row['odata.etag'];
      return value;
    }) };
    if (start + page.length < result.length) {
      const params = new URLSearchParams(ctx.query);
      params.set('$skiptoken', 'Paged=TRUE&p_ID=' + page.at(-1)[key]);
      data['odata.nextLink'] = ctx.pathname + '?' + params;
    }
    return reply(data, 200, headers);
  }
  return { entity, collection, result: (body, status = 200) => reply(body, status, headers) };
}
