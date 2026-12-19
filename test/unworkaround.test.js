import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from '../src/api.js';
import { format } from '../src/cli.js';
import { githubRepo } from '../src/packages.js';
import { closesIssue, compareVersions, resolveAll, resolveLink } from '../src/resolve.js';
import { findLinks } from '../src/scan.js';

const URL_1 = 'https://github.com/o/r/issues/1';
const link = { file: 'a.js', line: 1, owner: 'o', repo: 'r', number: 1, url: URL_1 };
const lines = (text) => findLinks(text, 'a.js').map((found) => found.line);

test('finds links in comments only', () => {
  assert.deepEqual(lines(`// ${URL_1}`), [1]);
  assert.deepEqual(lines(`run(); // see ${URL_1}`), [1]);
  assert.deepEqual(lines(`/*\n  ${URL_1}\n*/\nconst a = '${URL_1}';`), [2]);
  assert.deepEqual(lines(`<!--\n${URL_1}\n-->\n${URL_1}`), [2]);
  assert.deepEqual(lines(`# ${URL_1}`), [1]);
  assert.deepEqual(lines(`const a = '${URL_1}';`), []);
  assert.deepEqual(lines(`const g = 'src/**/*.js';\nconst a = '${URL_1}';`), []);
});

test('honours the ignore marker', () => {
  assert.deepEqual(lines(`// unworkaround-ignore ${URL_1}`), []);
});

test('reads repository fields', () => {
  assert.equal(githubRepo('git+https://github.com/Foo/bar.js.git'), 'foo/bar.js');
  assert.equal(githubRepo({ url: 'git@github.com:foo/bar.git' }), 'foo/bar');
  assert.equal(githubRepo('foo/bar'), 'foo/bar');
  assert.equal(githubRepo('https://gitlab.com/foo/bar'), null);
  assert.equal(githubRepo(undefined), null);
});

test('compares versions as numbers', () => {
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
});

test('only accepts closing keywords for the same issue', () => {
  assert.ok(closesIssue('Fixes #1', link));
  assert.ok(closesIssue(`closes ${URL_1}`, link));
  assert.ok(!closesIssue('Fixes #12', link));
  assert.ok(!closesIssue('Related to #1', link));
  assert.ok(!closesIssue('Fixes other/repo#1', link));
});

/** Fake GitHub and npm: the fix is in every version listed in fixedVersions. */
function fakeApi({ issue, events, fixedVersions = [], versions = ['1.0.0', '1.1.0', '1.2.0', '2.0.0'] }) {
  const close = { event: 'closed', commit_id: 'abc', commit_url: 'https://api.github.com/repos/o/r/commits/abc' };
  return {
    async github(path) {
      const ref = path.match(/compare\/v(.+)\.\.\.abc/)?.[1];
      if (ref) return { status: fixedVersions.includes(ref) ? 'behind' : 'diverged' };
      if (path.endsWith('/issues/1')) return issue ?? { state: 'closed', state_reason: 'completed' };
      if (path.endsWith('/pulls/7')) return { merge_commit_sha: 'abc' };
      return null;
    },
    githubPages: async () => events ?? [close],
    npm: async (name) => ({ name, versions: Object.fromEntries(versions.map((version) => [version, {}])) }),
  };
}
const packages = [{ name: 'r', version: '1.0.0' }];

test('removable when the installed version has the fix', async () => {
  const result = await resolveLink(fakeApi({ fixedVersions: ['1.0.0'] }), link, packages);
  assert.equal(result.status, 'removable');
});

test('upgrade names the first version with the fix', async () => {
  const result = await resolveLink(fakeApi({ fixedVersions: ['1.2.0', '2.0.0'] }), link, packages);
  assert.equal(result.status, 'upgrade');
  assert.equal(result.fixedIn, '1.2.0');
});

test('unreleased when no version has the fix', async () => {
  assert.equal((await resolveLink(fakeApi({}), link, packages)).status, 'unreleased');
});

test('open and not-planned issues keep the workaround', async () => {
  assert.equal((await resolveLink(fakeApi({ issue: { state: 'open' } }), link, packages)).status, 'open');
  const issue = { state: 'closed', state_reason: 'not_planned' };
  assert.equal((await resolveLink(fakeApi({ issue }), link, packages)).status, 'wontfix');
});

test('finds the fix through a merged PR, but not through a mere mention', async () => {
  const mention = (body) => [
    {
      event: 'cross-referenced',
      source: {
        issue: { number: 7, body, pull_request: { merged_at: '2024-01-01' }, repository: { full_name: 'o/r' } },
      },
    },
  ];
  const run = (body) => resolveLink(fakeApi({ events: mention(body), fixedVersions: ['1.0.0'] }), link, packages);
  assert.equal((await run('Fixes #1')).status, 'removable');
  assert.equal((await run('See #1')).status, 'unknown');
});

test('every package from the repo must have the fix', async () => {
  const two = [{ name: 'a', version: '2.0.0' }, { name: 'b', version: '1.0.0' }];
  const result = await resolveLink(fakeApi({ fixedVersions: ['2.0.0'] }), link, two);
  assert.equal(result.status, 'upgrade');
  assert.equal(result.package, 'b');
});

test('rate limit is reported as an error, not as a result', async () => {
  const headers = { 'x-ratelimit-remaining': '0' };
  const api = createApi({ fetch: async () => new Response('', { status: 403, headers }) });
  const results = await resolveAll(api, [link], new Map());
  assert.equal(results[0].status, 'error');
  assert.match(format(results), /GITHUB_TOKEN/);
});

test('the token is sent to GitHub but never to npm', async () => {
  const sent = {};
  const fetch = async (url, { headers }) => {
    sent[new URL(url).host] = headers.authorization;
    return new Response('{}');
  };
  const api = createApi({ token: 'secret', fetch });
  await api.github('/x');
  await api.npm('x');
  assert.deepEqual(sent, { 'api.github.com': 'Bearer secret', 'registry.npmjs.org': undefined });
});
