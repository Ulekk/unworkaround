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

/** Find the commit that fixed an issue. Returns null rather than guessing. */
async function findFixCommit(api, link) {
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
export async function resolveLink(api, link, packages) {
  const issue = await api.github(`/repos/${link.owner}/${link.repo}/issues/${link.number}`);
  if (!issue) return { status: 'unknown', reason: 'issue not found or private' };
  if (issue.state === 'open') return { status: 'open' };

  let commit;
  if (issue.pull_request) {
    if (!issue.pull_request.merged_at) return { status: 'wontfix' };
    commit = (await api.github(`/repos/${link.owner}/${link.repo}/pulls/${link.number}`))?.merge_commit_sha;
  } else {
    if (issue.state_reason === 'not_planned' || issue.state_reason === 'duplicate') return { status: 'wontfix' };
    commit = await findFixCommit(api, link);
  }
  if (!commit) return { status: 'unknown', reason: 'closed, but no linked fix was found' };
  if (!packages?.length) return { status: 'unknown', reason: 'fixed, but no installed package comes from this repo' };

  const results = [];
  for (const pkg of packages) results.push(await checkPackage(api, link, pkg, commit));
  // Report the least ready package: a workaround can go only when all of them have the fix.
  const order = ['unknown', 'unreleased', 'upgrade', 'removable'];
  return results.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0];
}

export async function resolveAll(api, links, byRepo) {
  const results = [];
  for (const link of links) {
    const packages = byRepo.get(`${link.owner}/${link.repo}`.toLowerCase());
    try {
      results.push({ ...link, ...(await resolveLink(api, link, packages)) });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ ...link, status: 'error', reason: error.message });
    }
  }
  return results;
}
