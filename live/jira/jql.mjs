import { fail } from '../http.mjs';
import { priorities } from './data.mjs';

const dates = new Set(['created', 'updated', 'resolutiondate', 'duedate']);
const fields = new Set(['project', 'assignee', 'reporter', 'status', 'statuscategory', 'priority',
  'issuetype', 'labels', 'key', 'summary', 'description', 'text', 'resolution', ...dates]);
const aliases = new Map([['issuekey', 'key'], ['type', 'issuetype'], ['due', 'duedate'], ['resolved', 'resolutiondate']]);
const category = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };
const lower = value => String(value).toLowerCase();
const numeric = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const day = 86400000;

function bad(message) {
  fail(400, message);
}

function offset(value, defaultUnit) {
  const result = /^([+-]?\d{1,6})([wdhm]?)$/i.exec(value);
  if (!result || (!result[2] && !defaultUnit)) bad('Invalid relative date: ' + value);
  return Number(result[1]) * { w: 7 * day, d: day, h: 3600000, m: 60000 }[lower(result[2] || defaultUnit)];
}

function dateValue(value, now) {
  if (/^[+-]?\d+[wdhm]$/i.test(value)) return now + offset(value);
  const normalized = value.replaceAll('/', '-').replace(' ', 'T');
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d)?)?$/.test(normalized)) bad('Invalid date: ' + value);
  const time = Date.parse(normalized.length === 10 ? normalized : normalized + 'Z');
  if (!Number.isFinite(time) || !new Date(time).toISOString().startsWith(normalized)) bad('Invalid date: ' + value);
  return time;
}

function values(issue, field) {
  const f = issue.fields;
  if (field === 'text') return [f.summary, f.description, ...issue.comments.map(c => c.body)].filter(Boolean);
  if (field === 'key') return [issue.key, issue.id];
  if (field === 'statuscategory') {
    const { key, id } = f.status.statusCategory;
    return [category[key], key, id];
  }
  const value = f[field];
  if (value == null) return [];
  if (dates.has(field)) return [Date.parse(value)];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return [value.name, value.key, value.id, value.displayName].filter(Boolean);
  return [value];
}

function compare(left, right) {
  return typeof left === 'number' ? left - right : numeric.compare(left, right);
}

function predicate(field, op, terms) {
  const unresolved = field === 'resolution' && terms.some(x => lower(x) === 'unresolved');
  if (op === '~' && !['summary', 'description', 'text'].includes(field)) bad('Cannot use ~ with ' + field);
  if (['<', '>', '>=', '<='].includes(op) && !dates.has(field) && field !== 'key') bad('Cannot compare ' + field);
  return issue => {
    const actual = values(issue, field);
    if (op === 'is') return !actual.length;
    if (op === 'is not') return !!actual.length;
    if (!actual.length) return unresolved && ['=', 'in'].includes(op);
    if (op === '~') return actual.some(x => lower(x).includes(lower(terms[0])));
    if (['=', '!=', 'in', 'not in'].includes(op)) {
      const found = actual.some(x => terms.some(value => lower(x) === lower(value)));
      return op === '=' || op === 'in' ? found : !found;
    }
    const diff = compare(actual[0], terms[0]);
    return { '<': diff < 0, '<=': diff <= 0, '>': diff > 0, '>=': diff >= 0 }[op];
  };
}

function tokenize(source) {
  if (typeof source !== 'string' || !source.trim() || source.length > 8192) bad('Missing or too long JQL');
  const tokens = [];
  const pattern = /\s+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|!=|>=|<=|[=~><(),]|[\p{L}\p{N}_.@+-]+/uy;
  while (pattern.lastIndex < source.length) {
    const at = pattern.lastIndex;
    const token = pattern.exec(source)?.[0];
    if (!token) bad('Invalid JQL at position ' + at);
    if (token.trim()) tokens.push(token);
  }
  return tokens;
}

export function compileJql(source, user, now) {
  const tokens = tokenize(source);
  let i = 0, currentUser = false, scoped = false;
  const peek = token => tokens[i]?.toLowerCase() === token;
  function eat(token) {
    if (!peek(token)) return false;
    i++;
    return true;
  }
  function expect(token) {
    if (!eat(token)) bad('Expected ' + token + ' at token ' + (i + 1));
  }
  function atom() {
    const token = tokens[i++];
    if (!token || /^[=~><!(),]/.test(token)) bad('Synthetic invalid JQL');
    if (token[0] === '"') {
      try { return JSON.parse(token); } catch { bad('Invalid quoted value'); }
    }
    if (token[0] === "'") return token.slice(1, -1).replace(/\\(.)/g, '$1');
    if (/^(and|or|not|order|by|is|in)$/i.test(token)) bad('Expected a value before ' + token);
    return token;
  }
  function readField() {
    const name = lower(atom());
    const field = aliases.get(name) ?? name;
    if (!fields.has(field)) bad('Unknown JQL field: ' + name);
    return field;
  }
  function readTerm(field) {
    const value = atom();
    if (!eat('(')) return dates.has(field) ? dateValue(value, now) : value;
    const name = lower(value);
    if (name === 'currentuser' && ['assignee', 'reporter'].includes(field)) {
      expect(')');
      currentUser = true;
      return user.name;
    }
    if (dates.has(field) && (name === 'startofday' || name === 'endofday')) {
      const shift = peek(')') ? 0 : offset(atom(), 'd');
      expect(')');
      return Math.floor(now / day) * day + (name === 'endofday' ? day - 1 : 0) + shift;
    }
    bad('Unsupported function for ' + field + ': ' + value);
  }
  function condition(depth) {
    if (depth > 50) bad('JQL nesting too deep');
    if (eat('not')) {
      const test = condition(depth + 1);
      return issue => !test(issue);
    }
    if (eat('(')) {
      const test = expression(depth + 1);
      expect(')');
      return test;
    }
    const field = readField();
    if (field === 'project') scoped = true;
    if (eat('is')) {
      const op = eat('not') ? 'is not' : 'is';
      if (!eat('null')) expect('empty');
      return predicate(field, op, []);
    }
    const negate = eat('not');
    if (negate || peek('in')) {
      expect('in');
      expect('(');
      const terms = [readTerm(field)];
      while (eat(',')) terms.push(readTerm(field));
      expect(')');
      return predicate(field, negate ? 'not in' : 'in', terms);
    }
    const op = tokens[i++];
    if (!['=', '!=', '<', '<=', '>', '>=', '~'].includes(op)) bad('Expected operator for ' + field);
    if ((op === '=' || op === '!=') && (eat('empty') || eat('null'))) {
      return predicate(field, op === '=' ? 'is' : 'is not', []);
    }
    return predicate(field, op, [readTerm(field)]);
  }
  function conjunction(depth) {
    const clauses = [condition(depth)];
    while (eat('and')) clauses.push(condition(depth));
    return issue => clauses.every(test => test(issue));
  }
  function expression(depth) {
    const clauses = [conjunction(depth)];
    while (eat('or')) clauses.push(conjunction(depth));
    return issue => clauses.some(test => test(issue));
  }
  const matches = peek('order') ? () => true : expression(0);
  const sort = [];
  if (eat('order')) {
    expect('by');
    do {
      const field = readField();
      const descending = eat('desc');
      if (!descending) eat('asc');
      sort.push({ field, direction: descending ? -1 : 1 });
    } while (eat(','));
  }
  if (i < tokens.length) bad('Unexpected JQL token: ' + tokens[i]);
  function order(left, right) {
    for (const { field, direction } of sort) {
      const [a] = values(left, field), [b] = values(right, field);
      if (a == null && b == null) continue;
      if (a == null || b == null) return a == null ? 1 : -1;
      const diff = field === 'priority'
        ? priorities.findIndex(p => p.name === b) - priorities.findIndex(p => p.name === a)
        : compare(a, b);
      if (diff) return direction * diff;
    }
    return numeric.compare(left.key, right.key);
  }
  return { matches, order, personal: currentUser && !scoped };
}
