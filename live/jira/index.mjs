import { createAuth } from '../auth.mjs';
import { empty, fail, integer, json, object, reply, required, unsupported, uploads } from '../http.mjs';
import { bare, priorities, related, seedJira, statuses, types } from './data.mjs';
import { compileJql } from './jql.mjs';

const readable = ['summary', 'status', 'priority', 'updated', 'project', 'issuetype', 'assignee',
  'reporter', 'resolution', 'created', 'resolutiondate', 'duedate', 'description', 'labels',
  'parent', 'subtasks', 'issuelinks', 'attachment'];
const editable = ['summary', 'description', 'priority', 'assignee', 'reporter', 'duedate', 'labels'];
const paging = ['startAt', 'maxResults'];

function select(list, ref, keys) {
  object(ref, keys);
  const entries = Object.entries(ref);
  const value = entries.length && list.find(item => entries.every(([key, needle]) =>
    typeof needle === 'string' && item[key] === needle));
  if (!value) fail(400, 'Unknown reference');
  return value;
}

function projection(fields, expand) {
  if (expand !== undefined && expand !== 'changelog') fail(400, 'Unsupported expand');
  if (typeof fields === 'string') fields = fields.split(',');
  if (fields !== undefined && (!Array.isArray(fields) || !fields.length || fields.some(f => !readable.includes(f)))) {
    fail(400, 'Unknown issue field');
  }
  return issue => {
    const value = { ...bare(issue), fields: fields
      ? Object.fromEntries(fields.map(f => [f, issue.fields[f] ?? null])) : issue.fields };
    if (expand) {
      const { histories } = issue;
      value.changelog = { startAt: 0, maxResults: histories.length, total: histories.length, histories };
    }
    return value;
  };
}

function page(rows, input, key, limit = 100) {
  const startAt = integer(input.startAt === undefined ? 0 : input.startAt);
  const maxResults = Math.min(integer(input.maxResults === undefined ? 50 : input.maxResults, 1), limit);
  return { startAt, maxResults, total: rows.length, [key]: rows.slice(startAt, startAt + maxResults) };
}

function edit(fields, users) {
  object(fields, editable);
  if (!Object.keys(fields).length) fail(400, 'No fields to change');
  const changes = { ...fields };
  if ('summary' in changes) required(changes.summary, 'summary');
  if (changes.description != null && typeof changes.description !== 'string') fail(400, 'Invalid description');
  if (changes.priority != null) changes.priority = select(priorities, changes.priority, ['name', 'id']);
  for (const key of ['assignee', 'reporter']) {
    if (key in changes && !(key === 'assignee' && changes[key] === null)) {
      changes[key] = select(users, changes[key], ['name', 'key']);
    }
  }
  const { labels, duedate } = changes;
  if (labels !== undefined && (!Array.isArray(labels) || labels.some(v => typeof v !== 'string' || !v.trim()))) {
    fail(400, 'Invalid labels');
  }
  if (duedate != null && (typeof duedate !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(duedate)
    || !Number.isFinite(Date.parse(duedate)) || new Date(duedate).toISOString().slice(0, 10) !== duedate)) {
    fail(400, 'Invalid due date');
  }
  return changes;
}

function asText(value) {
  return value == null ? null : String(value.name ?? value);
}

export function createJira({ service, base, examples, now, started }) {
  const { projects, issues, users, me, files } = seedJira(base, examples, started);
  const auth = createAuth({ service, base, username: me.name, now });
  const api = base + '/rest/api/2';
  let nextId = 20000, nextComment = 1000, nextFile = 30000, nextWork = 1;
  const counters = new Map(projects.map(p => [p.key, issues.filter(i => i.fields.project.key === p.key).length]));
  const findIssue = key => issues.find(i => i.key === key || i.id === key);

  function search(options, emptySearch) {
    const { jql, fields, expand } = options;
    const { matches, order, personal } = compileJql(jql, me, now());
    const project = projection(fields, expand);
    const found = emptySearch && personal ? [] : issues.filter(matches).sort(order);
    // Preserve the original two-row cap for personal searches and the projected empty page.
    const limit = !examples && (personal || (!found.length && fields && Number(options.maxResults) === 100)) ? 2 : 100;
    const result = page(found, options, 'issues', limit);
    result.issues = result.issues.map(project);
    return reply(result);
  }

  function create(bytes) {
    const { fields } = json(bytes, ['fields']);
    const { project: ref, issuetype, parent, ...rest } = object(fields);
    const project = select(projects, ref, ['key', 'id']);
    const type = select(types, issuetype, ['id', 'name']);
    required(rest.summary, 'summary');
    const changes = edit(rest, users);
    const owner = parent === undefined ? null : select(issues, parent, ['key', 'id']);
    if (type.subtask !== Boolean(owner) || (owner && (owner.fields.issuetype.subtask
      || owner.fields.project.key !== project.key))) fail(400, 'Invalid sub-task parent');
    const id = String(nextId++), n = counters.get(project.key) + 1;
    counters.set(project.key, n);
    const created = new Date(now()).toISOString();
    const issue = {
      id, self: api + '/issue/' + id, key: project.key + '-' + n, comments: [], histories: [], worklogs: [],
      fields: { project, issuetype: type, status: statuses[0], priority: priorities[2], assignee: null, reporter: me,
        created, updated: created, resolution: null, resolutiondate: null, description: null, duedate: null,
        labels: [], subtasks: [], issuelinks: [], attachment: [], ...changes },
    };
    if (owner) {
      issue.fields.parent = related(owner);
      (owner.fields.subtasks ??= []).push(related(issue));
    }
    issues.push(issue);
    return reply(bare(issue), 201);
  }

  function touch(issue, changes, items = []) {
    const updated = new Date(Math.max(now(), Date.parse(issue.fields.updated) + 1)).toISOString();
    for (const [field, value] of Object.entries(changes)) {
      items.push({ field, fromString: asText(issue.fields[field]), toString: asText(value) });
    }
    Object.assign(issue.fields, changes, { updated });
    issue.histories.push({ id: String(issue.histories.length + 1), author: me, created: updated, items });
    if ('summary' in changes || 'status' in changes) {
      for (const { fields } of issues) {
        const links = (fields.issuelinks ?? []).map(link => link.inwardIssue ?? link.outwardIssue);
        for (const ref of [fields.parent, ...fields.subtasks ?? [], ...links]) {
          if (ref?.id === issue.id) ref.fields = related(issue).fields;
        }
      }
    }
    return updated;
  }

  function transitions(issue, { method, bytes }) {
    const choices = {
      Open: [1, 2], 'In Progress': [0, 2], Done: [0, 3], Closed: [0],
    }[issue.fields.status.name].map(index => {
      const to = statuses[index];
      return { id: String(10 * (index + 1)), name: to.name, to };
    });
    if (method === 'GET') return reply({ transitions: choices });
    const { transition } = json(bytes, ['transition']);
    const { id } = object(transition, ['id']);
    const target = choices.find(t => t.id === required(id, 'transition.id'))?.to;
    if (!target) fail(409, 'Transition not available');
    const done = target.statusCategory.key === 'done';
    const at = touch(issue, { status: target, resolution: done ? { name: 'Fixed' } : null });
    issue.fields.resolutiondate = done ? at : null;
    return empty();
  }

  function comment(issue, { method, bytes }, id, query) {
    const { comments } = issue;
    const entry = comments.find(c => c.id === id);
    if (id && !entry) fail(404, 'Comment not found');
    if (method === 'GET') return reply(entry ?? page(comments, query, 'comments'));
    const body = method === 'DELETE' ? null : required(json(bytes, ['body']).body, 'body');
    const updated = touch(issue, {}, [{ field: 'comment', fromString: entry?.body ?? null, toString: body }]);
    if (method === 'DELETE') {
      comments.splice(comments.indexOf(entry), 1);
      return empty();
    }
    if (entry) return reply(Object.assign(entry, { body, updated, updateAuthor: me }));
    const key = String(nextComment++);
    const value = { id: key, self: issue.self + '/comment/' + key, author: me, updateAuthor: me, body, created: updated, updated };
    comments.push(value);
    return reply(value, 201);
  }

  function worklog(issue, { method, bytes }, id, options) {
    const rows = issue.worklogs;
    const entry = rows.find(row => row.id === id);
    if (id && !entry) fail(404, 'Worklog not found');
    if (method === 'GET') return reply(entry ?? page(rows, options, 'worklogs'));
    if (method === 'DELETE') {
      rows.splice(rows.indexOf(entry), 1);
      touch(issue, {}, [{ field: 'worklog', fromString: String(entry.timeSpentSeconds), toString: null }]);
      return empty();
    }
    const data = json(bytes, ['timeSpentSeconds', 'comment', 'started']);
    const seconds = integer(data.timeSpentSeconds, 1);
    if (data.comment !== undefined && typeof data.comment !== 'string') fail(400, 'Invalid comment');
    if (data.started !== undefined && !Number.isFinite(Date.parse(required(data.started, 'started')))) {
      fail(400, 'Invalid start time');
    }
    const updated = touch(issue, {}, [{ field: 'worklog', fromString: asText(entry?.timeSpentSeconds), toString: String(seconds) }]);
    const changes = { ...data, timeSpentSeconds: seconds, updated, updateAuthor: me };
    if (entry) return reply(Object.assign(entry, changes));
    const key = String(nextWork++);
    const row = { id: key, issueId: issue.id, self: issue.self + '/worklog/' + key,
      author: me, created: updated, started: updated, ...changes };
    rows.push(row);
    return reply(row, 201);
  }

  async function attach(issue, ctx) {
    const entries = await uploads(ctx);
    if (!issues.includes(issue)) fail(404, 'Issue Does Not Exist');
    const created = touch(issue, {}, entries.map(({ filename }) => ({
      field: 'attachment', fromString: null, toString: filename,
    })));
    const results = entries.map(({ filename, mimeType, bytes }) => {
      const id = String(nextFile++);
      const content = base + '/secure/attachment/' + id + '/' + encodeURIComponent(filename);
      files.set(content, bytes);
      return { id, filename, mimeType, size: bytes.length, content, author: me, created };
    });
    (issue.fields.attachment ??= []).push(...results);
    return reply(results);
  }

  function remove(issue) {
    if (issue.fields.subtasks?.length) fail(409, 'Delete sub-tasks first');
    issues.splice(issues.indexOf(issue), 1);
    for (const file of issue.fields.attachment ?? []) files.delete(file.content);
    for (const { fields } of issues) {
      if (fields.subtasks) fields.subtasks = fields.subtasks.filter(ref => ref.id !== issue.id);
      if (fields.issuelinks) fields.issuelinks = fields.issuelinks.filter(link =>
        (link.inwardIssue ?? link.outwardIssue).id !== issue.id);
    }
    return empty();
  }

  function route(ctx) {
    const { path, method, bytes, authorize } = ctx;
    if (method === 'GET' && /^\/secure\/attachment\/\d+\/[^/]+$/.test(path)) {
      authorize('download');
      const data = files.get(base + path);
      if (!data) fail(404, 'Attachment not found');
      return reply(data, 200, { 'Content-Disposition': 'attachment' });
    }
    if (!path.startsWith('/rest/api/2/')) unsupported();
    const resource = path.slice('/rest/api/2/'.length);
    if (method === 'GET') {
      const lists = { myself: me, project: projects, status: statuses, issuetype: types, priority: priorities };
      if (Object.hasOwn(lists, resource)) {
        authorize(resource);
        return reply(lists[resource]);
      }
      if (resource === 'projects/picker' || resource === 'user/picker') {
        const people = resource === 'user/picker';
        const { query = '', maxResults = 50, showAvatar } = authorize(resource,
          people ? ['query', 'maxResults', 'showAvatar'] : ['query', 'maxResults']);
        if (showAvatar !== undefined && showAvatar !== 'false') fail(400, 'Only showAvatar=false is supported');
        const matches = (people ? users : projects).filter(row =>
          [row.key, row.name, row.displayName].some(s => s?.toLowerCase().includes(query.toLowerCase())));
        return reply({ [people ? 'users' : 'projects']: matches.slice(0, integer(maxResults, 1)), total: matches.length });
      }
      if (resource === 'jql/autocompletedata/suggestions') {
        const { fieldName, fieldValue = '' } = authorize(resource, ['fieldName', 'fieldValue']);
        if (fieldName !== 'labels') fail(400, 'Expected labels');
        const labels = new Set(issues.flatMap(issue => issue.fields.labels ?? []));
        return reply({ results: [...labels].filter(v => v.toLowerCase().includes(fieldValue.toLowerCase()))
          .map(value => ({ value, displayName: value })) });
      }
    }
    if (resource === 'search' && ['GET', 'POST'].includes(method)) {
      const keys = ['jql', 'fields', 'expand', ...paging];
      const options = authorize('search', method === 'GET' ? keys : []);
      return search(method === 'GET' ? options : json(bytes, keys), ctx.emptySearch);
    }
    if (resource === 'issue' && method === 'POST') {
      authorize('issue');
      return create(bytes);
    }
    const match = /^issue\/([A-Z][A-Z0-9_]*-[1-9]\d*|[1-9]\d*)(?:\/(assignee|transitions|comment|attachments|worklog)(?:\/([1-9]\d*))?)?$/.exec(resource);
    if (!match) unsupported();
    const [, key, action = 'issue', id] = match;
    const collection = action === 'comment' || action === 'worklog';
    if (id && !collection) unsupported();
    const entries = id ? ['GET', 'PUT', 'DELETE'] : ['GET', 'POST'];
    const methods = { issue: ['GET', 'PUT', 'DELETE'], assignee: ['PUT'], transitions: ['GET', 'POST'],
      attachments: ['POST'], comment: entries, worklog: entries };
    if (!methods[action].includes(method)) unsupported();
    const args = method === 'GET' && action === 'issue' ? ['fields', 'expand']
      : method === 'GET' && collection && !id ? paging : [];
    const options = authorize(action, args);
    const issue = findIssue(key);
    if (!issue) fail(404, 'Issue Does Not Exist');
    if (action === 'transitions') return transitions(issue, ctx);
    if (action === 'comment') return comment(issue, ctx, id, options);
    if (action === 'worklog') return worklog(issue, ctx, id, options);
    if (action === 'attachments') return attach(issue, ctx);
    if (method === 'DELETE') return remove(issue);
    if (method === 'GET') return reply(projection(options.fields, options.expand)(issue));
    if (action === 'assignee') {
      const { name } = json(bytes, ['name']);
      touch(issue, edit({ assignee: name === null ? null : { name } }, users));
    } else {
      touch(issue, edit(json(bytes, ['fields']).fields, users));
    }
    return empty();
  }

  function error(status, message) {
    return reply(status === 401 ? { 'status-code': status, message } : { errorMessages: [message], errors: {} }, status);
  }
  return { auth, route, error };
}
