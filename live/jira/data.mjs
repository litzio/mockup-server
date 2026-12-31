import { readFileSync } from 'node:fs';

export const statuses = [
  ['Open', 'new', 2], ['In Progress', 'indeterminate', 4], ['Done', 'done', 3], ['Closed', 'done', 3],
].map(([name, key, id], i) => ({ id: String(i + 1), name, statusCategory: { key, id } }));
export const priorities = ['Highest', 'High', 'Medium', 'Low', 'Lowest'].map((name, i) => ({ name, id: String(i + 1) }));
export const types = [
  { id: '3', name: 'Task', subtask: false }, { id: '1', name: 'Bug', subtask: false },
  { id: '5', name: 'Sub-task', subtask: true },
];

export function bare({ id, key, self }) {
  return { id, key, self };
}

export function related(issue) {
  const { summary, status, issuetype } = issue.fields;
  return { ...bare(issue), fields: { summary, status, issuetype } };
}

export function seedJira(base, examples, started) {
  const api = base + '/rest/api/2';
  function fixture(file) {
    const url = new URL('../../services/jira/__files/' + file + '.json', import.meta.url);
    return JSON.parse(readFileSync(url, 'utf8').replaceAll('{{request.baseUrl}}', base));
  }
  const projects = fixture('projects/list');
  const issues = fixture('search/mock-all').issues;
  const me = fixture('users/current');
  const people = new Map([[me.key, me]]);
  for (const issue of issues) {
    const { assignee, reporter } = issue.fields;
    for (const user of [assignee, reporter]) if (user) people.set(user.key, user);
    Object.assign(issue, { histories: [], comments: [], worklogs: [] });
  }
  const users = [...people.values()];
  const files = new Map();
  if (examples) {
    const project = { id: '12000', key: 'DEMO', name: '별빛 지도 Star Atlas',
      self: api + '/project/12000', projectTypeKey: 'software', archived: false };
    projects.push(project);
    const at = days => new Date(started + days * 86400000).toISOString();
    const titles = ['별자리 검색', 'Map preview', '지도 색상 조정', 'Export catalog', '관측 목록 정리'];
    const sample = [];
    for (let n = 1; n <= 320; n++) {
      const id = String(12000 + n), key = 'DEMO-' + n;
      const status = statuses[n % statuses.length];
      const done = status.statusCategory.key === 'done';
      const created = at(-10 - n % 80), updated = at(-n % 80);
      const reporter = n % 5 === 1 || (n % 3 === 0 && n % 5 !== 0) ? me : users[1 + n % 2];
      const fields = {
        project, summary: titles[n % titles.length] + ' ' + n,
        description: 'Synthetic sky map. 가상의 관측 기록입니다.\n'.repeat(n % 21 === 1 ? 200 : 1),
        status, priority: priorities[n % priorities.length], issuetype: types[n % 10 === 0 ? 2 : n % 2],
        assignee: n % 7 === 0 ? null : n % 3 === 0 ? me : users[1 + (n + 1) % 2], reporter, created, updated,
        resolution: done ? { name: 'Fixed' } : null, resolutiondate: done ? updated : null,
        duedate: n % 11 ? at(n % 29 - 12).slice(0, 10) : null,
        labels: [n % 2 ? 'sky' : 'map', n % 3 ? 'review' : '관측'],
        subtasks: [], issuelinks: [], attachment: [],
      };
      const self = api + '/issue/' + id;
      const comments = Array.from({ length: n === 1 ? 24 : 1 }, (_, index) => ({
        id: String(index + 1), self: self + '/comment/' + (index + 1), author: reporter, updateAuthor: reporter,
        body: '지도 확인 ' + (index + 1), created, updated,
      }));
      const histories = [{ id: '1', author: reporter, created: updated,
        items: [{ field: 'status', fromString: 'Draft', toString: status.name }] }];
      const issue = { id, key, self, fields, comments, histories, worklogs: [] };
      if (n % 10 === 0) {
        const parent = sample.at(-1);
        fields.parent = related(parent);
        parent.fields.subtasks.push(related(issue));
      }
      if (n % 10 === 1) {
        const bytes = Buffer.from('Sky map ' + n);
        const content = base + '/secure/attachment/' + id + '/map.txt';
        files.set(content, bytes);
        fields.attachment.push({ id, content, author: reporter, created, filename: 'map.txt', size: bytes.length, mimeType: 'text/plain' });
      }
      if (n % 10 === 2) {
        const previous = sample.at(-1);
        const type = { name: 'Relates', outward: 'relates to', inward: 'relates to' };
        previous.fields.issuelinks.push({ id, type, outwardIssue: related(issue) });
        fields.issuelinks.push({ id, type, inwardIssue: related(previous) });
      }
      sample.push(issue);
    }
    issues.push(...sample);
  }
  return { projects, issues, users, me, files };
}
