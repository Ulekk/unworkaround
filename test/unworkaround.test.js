import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createApi } from '../src/api.js';
import { format } from '../src/cli.js';
import { githubRepo, ownRepos, packageFinder } from '../src/packages.js';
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
function fakeApi({ issue, events, graphql, fixedVersions = [], versions = ['1.0.0', '1.1.0', '1.2.0', '2.0.0'] }) {
  const close = { event: 'closed', commit_id: 'abc', commit_url: 'https://api.github.com/repos/o/r/commits/abc' };
  return {
    async github(path) {
      const ref = path.match(/compare\/v(.+)\.\.\.abc/)?.[1];
      if (ref) return { status: fixedVersions.includes(ref) ? 'behind' : 'diverged' };
      if (path.endsWith('/issues/1')) return issue ?? { state: 'closed', state_reason: 'completed' };
      if (path.endsWith('/pulls/7')) return { merge_commit_sha: 'abc' };
      return null;
    },
    graphql: async () => graphql ?? null,
    githubPages: async () => events ?? [close],
    npm: async (name) => ({ name, versions: Object.fromEntries(versions.map((version) => [version, {}])) }),
  };
}
const packages = () => [{ name: 'r', version: '1.0.0' }];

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
  const two = () => [{ name: 'a', version: '2.0.0' }, { name: 'b', version: '1.0.0' }];
  const result = await resolveLink(fakeApi({ fixedVersions: ['2.0.0'] }), link, two);
  assert.equal(result.status, 'upgrade');
  assert.equal(result.package, 'b');
});

test('rate limit is reported as an error, not as a result', async () => {
  const headers = { 'x-ratelimit-remaining': '0' };
  let calls = 0;
  const fetch = async () => (calls++, new Response('', { status: 403, headers }));
  const results = await resolveAll(createApi({ fetch }), [link, { ...link, number: 2 }], () => []);
  assert.equal(calls, 1, 'stops asking once the limit is reached');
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

test('skips minified lines', () => {
  assert.deepEqual(lines(`/* ${'x'.repeat(2000)} ${URL_1} */`), []);
});

test('looks for packages from the file folder upwards', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'unworkaround-'));
  t.after(() => rmSync(root, { recursive: true }));
  const write = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(value));
  };
  write('package.json', { repository: 'me/project' });
  write('node_modules/r/package.json', { name: 'r', version: '1.0.0', repository: 'o/r' });
  write('packages/a/node_modules/r/package.json', { name: 'r', version: '2.0.0', repository: 'o/r' });
  const find = packageFinder(root);
  assert.equal(find('packages/a/src/x.js', 'O/R')[0].version, '2.0.0');
  assert.equal(find('packages/b/src/x.js', 'o/r')[0].version, '1.0.0');
  assert.deepEqual(find('x.js', 'o/other'), []);
  assert.ok(ownRepos(root).has('me/project'));
});

test('leaves out links to the project itself, also after a rename', async () => {
  const api = { github: async (path) => (path.startsWith('/repos/new/r') || path === '/repos/o/r' ? { id: 5 } : null) };
  assert.deepEqual(await resolveAll(api, [link], packages, new Set(['o/r'])), []);
  assert.deepEqual(await resolveAll(api, [link], packages, new Set(['new/r'])), []);
});

test('matches packages through the new name of a renamed repo', async () => {
  const issue = { state: 'closed', state_reason: 'completed', repository_url: 'https://api.github.com/repos/new/r' };
  const events = [
    { event: 'closed', commit_id: 'abc', commit_url: 'https://api.github.com/repos/new/r/commits/abc' },
  ];
  const find = (_file, repo) => (repo === 'new/r' ? packages() : []);
  const result = await resolveLink(fakeApi({ issue, events, fixedVersions: ['1.0.0'] }), link, find);
  assert.equal(result.status, 'removable');
});

test('a linked pull request only suggests a check', async () => {
  const issue = { state: 'closed', pull_request: { merged_at: '2024-01-01' } };
  const api = fakeApi({ issue, fixedVersions: ['1.0.0'] });
  const github = async (path) => (path.endsWith('/pulls/1') ? { merge_commit_sha: 'abc' } : api.github(path));
  const result = await resolveLink({ ...api, github }, link, packages);
  assert.equal(result.status, 'included');
  assert.match(format([{ ...link, ...result }]), /check if still needed/);
});

test('GraphQL finds the fix when the REST timeline hides it', async () => {
  const repository = { nameWithOwner: 'o/r' };
  const run = (closer, pulls = []) => {
    const issue = { timelineItems: { nodes: [{ closer }] }, closedByPullRequestsReferences: { nodes: pulls } };
    const api = fakeApi({ events: [], graphql: { repository: { issue } }, fixedVersions: ['1.0.0'] });
    return resolveLink(api, link, packages);
  };
  const pull = { mergedAt: '2024-01-01', mergeCommit: { oid: 'abc' }, repository };
  assert.equal((await run({ oid: 'abc', repository })).status, 'removable');
  assert.equal((await run(pull)).status, 'removable');
  assert.equal((await run(null, [pull])).status, 'removable');
  assert.equal((await run(null, [{ mergedAt: null, mergeCommit: null, repository }])).status, 'unknown');
  assert.equal((await run({ oid: 'abc', repository: { nameWithOwner: 'x/fork' } })).status, 'unknown');
});

test('GraphQL is used only with a token and falls back on errors', async () => {
  const fetch = async () => new Response(JSON.stringify({ errors: [{ type: 'FORBIDDEN' }] }));
  assert.equal(await createApi({ fetch: () => assert.fail('no request expected') }).graphql('q', {}), null);
  assert.equal(await createApi({ token: 't', fetch }).graphql('q', {}), null);
  const limited = async () => new Response(JSON.stringify({ errors: [{ type: 'RATE_LIMITED' }] }));
  await assert.rejects(createApi({ token: 't', fetch: limited }).graphql('q', {}), /Rate limit/);
});
