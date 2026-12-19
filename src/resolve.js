import { ApiError } from './api.js';

const STABLE = /^\d+\.\d+\.\d+$/;

export function compareVersions(a, b) {
  const left = a.split(/[-+]/)[0].split('.').map(Number);
  const right = b.split(/[-+]/)[0].split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** Does this PR text say that it closes the given issue ("Fixes #12")? */
export function closesIssue(text, { owner, repo, number }) {
  const name = `${owner}/${repo}`.replace(/[.]/g, '\\.');
  const target = `(?:(?:${name})?#|https?://github\\.com/${name}/issues/)${number}(?!\\d)`;
  return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+${target}`, 'i').test(text ?? '');
}

const CLOSER_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      timelineItems(last: 1, itemTypes: CLOSED_EVENT) {
        nodes {
          ... on ClosedEvent {
            closer {
              ... on Commit { oid repository { nameWithOwner } }
              ... on PullRequest { mergeCommit { oid } repository { nameWithOwner } }
            }
          }
        }
      }
      closedByPullRequestsReferences(last: 20, includeClosedPrs: true) {
        nodes { mergedAt mergeCommit { oid } repository { nameWithOwner } }
      }
    }
  }
}`;

/** Find the commit that fixed an issue. Returns null rather than guessing. */
async function findFixCommit(api, link) {
  // Some tokens make the REST timeline leave out linked pull requests without any error,
  // so GraphQL comes first. It needs a token, which is why REST is still there.
  const data = await api.graphql(CLOSER_QUERY, { owner: link.owner, repo: link.repo, number: link.number });
  const issue = data?.repository?.issue;
  return issue ? commitFromGraphql(issue, link) : commitFromTimeline(api, link);
}

function commitFromGraphql(issue, link) {
  const sameRepo = (item) =>
    item?.repository?.nameWithOwner.toLowerCase() === `${link.owner}/${link.repo}`.toLowerCase();
  const closer = issue.timelineItems.nodes[0]?.closer;
  if (sameRepo(closer)) {
    const commit = closer.oid ?? closer.mergeCommit?.oid;
    if (commit) return commit;
  }
  const pulls = issue.closedByPullRequestsReferences.nodes
    .filter((pull) => pull.mergeCommit && sameRepo(pull))
    .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  return pulls.at(-1)?.mergeCommit.oid ?? null;
}

async function commitFromTimeline(api, link) {
  const base = `/repos/${link.owner}/${link.repo}`;
  const events = await api.githubPages(`${base}/issues/${link.number}/timeline?per_page=100`);

  const closed = events.filter((event) => event.event === 'closed').at(-1);
  const sameRepo = closed?.commit_url?.toLowerCase().includes(`${base}/commits/`.toLowerCase());
  if (closed?.commit_id && sameRepo) return closed.commit_id;

  const pull = events
    .filter((event) => event.event === 'cross-referenced')
    .map((event) => event.source?.issue)
    .filter(
      (issue) =>
        issue?.pull_request?.merged_at &&
        issue.repository?.full_name?.toLowerCase() === `${link.owner}/${link.repo}`.toLowerCase() &&
        closesIssue(issue.body, link),
    )
    .sort((a, b) => a.pull_request.merged_at.localeCompare(b.pull_request.merged_at))
    .at(-1);
  if (!pull) return null;
  return (await api.github(`${base}/pulls/${pull.number}`))?.merge_commit_sha ?? null;
}

/** Is the commit part of this release? Returns null when the release cannot be found in git. */
async function releaseContains(api, link, metadata, version, commit) {
  const { name } = metadata;
  const refs = [
    metadata.versions[version]?.gitHead,
    `${name}@${version}`,
    `${name.split('/').at(-1)}@${version}`,
    `v${version}`,
    version,
  ];
  for (const ref of new Set(refs.filter(Boolean))) {
    const result = await api.github(
      `/repos/${link.owner}/${link.repo}/compare/${encodeURIComponent(ref)}...${commit}?per_page=1&page=2`,
    );
    if (result) return result.status === 'behind' || result.status === 'identical';
  }
  return null;
}

async function checkPackage(api, link, pkg, commit) {
  const found = { package: pkg.name, installed: pkg.version };
  const unknown = { ...found, status: 'unknown', reason: `cannot match ${pkg.name} releases to git history` };

  const metadata = await api.npm(pkg.name);
  if (!metadata?.versions) return { ...found, status: 'unknown', reason: `${pkg.name} is not on npm` };

  const contains = (version) => releaseContains(api, link, metadata, version, commit);
  const installed = await contains(pkg.version);
  if (installed === null) return unknown;
  if (installed) return { ...found, status: 'removable' };

  const newer = Object.keys(metadata.versions)
    .filter((version) => STABLE.test(version) && compareVersions(version, pkg.version) > 0)
    .sort(compareVersions);
  const latest = newer.length ? await contains(newer.at(-1)) : false;
  if (latest === null) return unknown;
  if (!latest) return { ...found, status: 'unreleased' };

  // Binary search for the lowest newer version that contains the fix.
  let low = 0;
  let high = newer.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    const result = await contains(newer[middle]);
    if (result === null) return unknown;
    if (result) high = middle;
    else low = middle + 1;
  }
  return { ...found, status: 'upgrade', fixedIn: newer[low] };
}

/** Work out what can be done about one linked issue. */
export async function resolveLink(api, link, findPackages) {
  const issue = await api.github(`/repos/${link.owner}/${link.repo}/issues/${link.number}`);
  if (!issue) return { status: 'unknown', reason: 'issue not found or private' };
  if (issue.state === 'open') return { status: 'open' };

  // GitHub redirects renamed repositories, so the link may use an old name.
  const [owner, repo] = issue.repository_url?.split('/').slice(-2) ?? [link.owner, link.repo];
  const oldName = `${link.owner}/${link.repo}`;
  link = { ...link, owner, repo };

  const closedWithoutFix = issue.pull_request
    ? !issue.pull_request.merged_at
    : ['not_planned', 'duplicate'].includes(issue.state_reason);
  if (closedWithoutFix) return { status: 'wontfix' };

  let packages = findPackages(link.file, oldName);
  if (!packages.length) packages = findPackages(link.file, `${owner}/${repo}`);
  if (!packages.length) return { status: 'unknown', reason: 'closed, but no installed package comes from this repo' };

  let commit;
  if (issue.pull_request) {
    commit = (await api.github(`/repos/${link.owner}/${link.repo}/pulls/${link.number}`))?.merge_commit_sha;
  } else {
    commit = await findFixCommit(api, link);
  }
  if (!commit) return { status: 'unknown', reason: 'closed, but no linked fix was found' };

  const results = [];
  for (const pkg of packages) results.push(await checkPackage(api, link, pkg, commit));
  // Report the least ready package: a workaround can go only when all of them have the fix.
  const order = ['unknown', 'unreleased', 'upgrade', 'removable'];
  const result = results.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0];
  if (!issue.pull_request) return result;
  // A linked pull request may be the fix, but also the change that caused the problem.
  return { ...result, pull: true, status: result.status === 'removable' ? 'included' : result.status };
}

/** Does the link point to the scanned project itself, possibly under an older name? */
async function isOwn(api, link, own) {
  const name = `${link.owner}/${link.repo}`.toLowerCase();
  if (own.has(name)) return true;
  for (const repo of own) {
    if (repo.split('/')[1] !== link.repo.toLowerCase()) continue;
    const [mine, theirs] = [await api.github(`/repos/${repo}`), await api.github(`/repos/${name}`)];
    if (mine && mine.id === theirs?.id) return true;
  }
  return false;
}

export async function resolveAll(api, links, findPackages, own = new Set()) {
  const results = [];
  for (const link of links) {
    try {
      if (await isOwn(api, link, own)) continue;
      results.push({ ...link, ...(await resolveLink(api, link, findPackages)) });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ ...link, status: 'error', reason: error.message });
    }
  }
  return results;
}
