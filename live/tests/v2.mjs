import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startLive } from '../server.mjs';

// Run the original modules unchanged. Their exact catalogue assertions use the original seed.
const jira = await startLive({ examples: false, context: '/jira', delay: async () => {} });
let confluence;
try {
  confluence = await startLive({ service: 'confluence', examples: false, context: '/confluence', delay: async () => {} });
  const skip = [
    'checked-in generated WireMock', 'parameter order, equivalent encodings and strict unsupported',
    'reject unsupported methods', 'unsupported query/method/path shapes',
    'C-GENERATED:', 'C-ERROR:', 'C-UNSUPPORTED:', 'C-ENCODING:',
  ].join('|');
  const files = ['current-user', 'numeric-alias', 'project-issue', 'search', 'current-user-search']
    .map(name => 'services/jira/tests/' + name + '.test.mjs');
  for (const name of ['current-user', 'pagination', 'personal-space', 'space-page']) {
    files.push('services/confluence/tests/' + name + '.test.mjs');
  }
  files.push('live/tests/v2-subsets.mjs');
  const child = spawn(process.execPath, ['--test', '--test-isolation=none', '--test-concurrency=1',
    '--test-skip-pattern=' + skip, ...files], {
    stdio: 'inherit', env: { ...process.env, JIRA_BASE_URL: jira.base, CONFLUENCE_BASE_URL: confluence.base },
  });
  const [code] = await once(child, 'exit');
  if (code !== 0) process.exitCode = 1;
} finally {
  await Promise.all([jira.close(), confluence?.close()]);
}
