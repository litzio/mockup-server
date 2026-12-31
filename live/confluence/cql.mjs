import { fail } from '../http.mjs';
import { xhtml } from './xhtml.mjs';

const lower = value => String(value).toLowerCase();
const fields = ['title', 'text', 'space', 'type', 'label', 'ancestor', 'parent', 'lastmodified', 'id', 'container',
  'creator', 'created'];
const dateField = field => field === 'created' || field === 'lastmodified';
const day = 86400000;
const textOf = node => typeof node === 'string' ? node : node.children.map(textOf).join(' ');

function bad(reason) {
  fail(400, 'Invalid CQL: ' + reason);
}

function time(value) {
  const normalized = value.replaceAll('/', '-').replace(' ', 'T');
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d)?)?$/.test(normalized)) bad('invalid date');
  const stamp = Date.parse(normalized.length === 10 ? normalized : normalized + 'Z');
  if (!Number.isFinite(stamp) || !new Date(stamp).toISOString().startsWith(normalized)) bad('invalid date');
  return stamp;
}

function tokensOf(cql) {
  if (!cql?.trim() || cql.length > 8192) bad('missing or too long expression');
  const pattern = /\s+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|!=|!~|>=|<=|[=~><(),]|\d{4}\/\d\d\/\d\d|[\p{L}\p{N}_@.+-]+/uy;
  const tokens = [];
  while (pattern.lastIndex < cql.length) {
    const token = pattern.exec(cql)?.[0];
    if (!token) bad('unexpected character');
    if (token.trim()) tokens.push(token);
  }
  return tokens;
}

function values(item, field, parents) {
  switch (field) {
    case 'space': return [item.space.key];
    case 'ancestor': return parents(item).map(parent => parent.id);
    case 'parent':
    case 'container': return item.parentId ? [item.parentId] : [];
    case 'label': return item.labels.map(label => label.name);
    case 'creator': return [item.history.createdBy.username];
    case 'created': return [Date.parse(item.history.createdDate)];
    case 'lastmodified': return [Date.parse(item.version.when)];
    case 'text': return [item.title, ...xhtml(item.body?.storage.value ?? '').map(textOf)];
    default: return [item[field]];
  }
}

export function cqlSearch(items, cql, { parents, me }, now) {
  const tokens = tokensOf(cql);
  let at = 0;
  function eat(word) {
    if (tokens[at]?.toLowerCase() !== word) return false;
    at++;
    return true;
  }
  function expect(word) {
    if (!eat(word)) bad('expected ' + word);
  }
  function atom() {
    const token = tokens[at++];
    if (!token || /^[()=~><!,]/.test(token) || /^(and|not|or|order|by|in)$/i.test(token)) bad('expected a value');
    return /^['"]/.test(token) ? token.slice(1, -1).replace(/\\(.)/g, '$1') : token;
  }
  function value(field) {
    if (field === 'creator' && tokens[at + 1] === '(' && eat('currentuser')) {
      expect('(');
      expect(')');
      return lower(me.username);
    }
    const v = atom();
    if (!dateField(field)) return lower(v);
    if (!eat('(')) return time(v);
    const start = Math.floor(now / day) * day;
    let base;
    if (lower(v) === 'now') base = now;
    else if (lower(v) === 'startofday') base = start;
    else if (lower(v) === 'endofday') base = start + day - 1;
    else bad('unsupported date function');
    if (eat(')')) return base;
    const match = /^([+-]?\d{1,5})([wdhm])$/.exec(atom());
    if (!match) bad('expected a time offset');
    expect(')');
    return base + Number(match[1]) * { w: 7 * day, d: day, h: 3600000, m: 60000 }[match[2]];
  }
  function condition(depth) {
    if (depth > 40) bad('nesting too deep');
    if (eat('not')) {
      const nested = condition(depth + 1);
      return item => !nested(item);
    }
    if (eat('(')) {
      const group = expression(depth + 1);
      expect(')');
      return group;
    }
    const field = lower(atom());
    if (!fields.includes(field)) bad('unknown field ' + field);
    let op = lower(tokens[at++]);
    if (op === 'not') {
      expect('in');
      op = 'not in';
    }
    if (op === 'in' || op === 'not in') {
      if (field === 'created') bad('unsupported operator for created');
      expect('(');
      const list = [value(field)];
      while (eat(',')) list.push(value(field));
      expect(')');
      return item => values(item, field, parents).some(v => list.includes(field === 'lastmodified' ? v : lower(v))) === (op === 'in');
    }
    const expected = value(field);
    if (dateField(field)) {
      if (!['=', '!=', '>', '>=', '<', '<='].includes(op)) bad('invalid time operator');
      return item => {
        const [actual] = values(item, field, parents);
        return { '=': actual === expected, '!=': actual !== expected, '>': actual > expected,
          '>=': actual >= expected, '<': actual < expected, '<=': actual <= expected }[op];
      };
    }
    if (!['=', '!=', '~', '!~'].includes(op) || (op.includes('~') && !['title', 'text'].includes(field))) {
      bad('unsupported operator for ' + field);
    }
    return item => values(item, field, parents).some(v =>
      op.includes('~') ? lower(v).includes(expected) : lower(v) === expected) !== op.startsWith('!');
  }
  function expression(depth) {
    const first = condition(depth), steps = [];
    // CQL combines ungrouped clauses from left to right.
    while (['or', 'and'].includes(lower(tokens[at]))) {
      const op = lower(tokens[at++]);
      steps.push({ op, test: condition(depth) });
    }
    return item => steps.reduce((result, { op, test }) =>
      op === 'and' ? result && test(item) : result || test(item), first(item));
  }
  const filter = expression(0);
  const sort = [];
  if (eat('order')) {
    expect('by');
    do {
      const field = lower(atom());
      if (!['created', 'lastmodified', 'title', 'id'].includes(field)) bad('unsupported ordering');
      const desc = eat('desc');
      if (!desc) eat('asc');
      sort.push([field, desc ? -1 : 1]);
    } while (eat(','));
  }
  if (at !== tokens.length) bad('unexpected token ' + tokens[at]);
  return items.filter(filter).sort((a, b) => {
    for (const [field, direction] of sort) {
      const [left] = values(a, field, parents), [right] = values(b, field, parents);
      const result = field === 'title' ? left.localeCompare(right, 'en', { numeric: true }) : left - right;
      if (result) return result * direction;
    }
    return Number(a.id) - Number(b.id);
  });
}
