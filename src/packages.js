import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function list(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Turn any package.json "repository" value into "owner/repo", or null if it is not on GitHub. */
export function githubRepo(repository) {
  const value = typeof repository === 'string' ? repository : repository?.url;
  if (typeof value !== 'string') return null;
  const match =
    value.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)/) ?? value.match(/^(?:github:)?([\w.-]+)\/([\w.-]+)$/);
  return match ? `${match[1]}/${match[2].replace(/\.git$/, '')}`.toLowerCase() : null;
}

/** Map "owner/repo" to the packages in this folder's node_modules that come from it. */
function installedPackages(root) {
  const manifest = readJson(join(root, 'package.json')) ?? {};
  const direct = new Set(
    ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((key) =>
      Object.keys(manifest[key] ?? {}),
    ),
  );
  const modules = join(root, 'node_modules');
  const names = list(modules).flatMap((name) =>
    name.startsWith('@') ? list(join(modules, name)).map((child) => `${name}/${child}`) : [name],
  );

  const byRepo = new Map();
  for (const name of names) {
    const pkg = readJson(join(modules, name, 'package.json'));
    const repo = githubRepo(pkg?.repository);
    if (!repo || !pkg.version) continue;
    if (!byRepo.has(repo)) byRepo.set(repo, []);
    byRepo.get(repo).push({ name: pkg.name ?? name, version: pkg.version, direct: direct.has(name) });
  }
  // A monorepo can supply many packages. The ones you chose yourself matter most.
  for (const [repo, packages] of byRepo) {
    const chosen = packages.filter((pkg) => pkg.direct);
    if (chosen.length) byRepo.set(repo, chosen);
  }
  return byRepo;
}

/**
 * Look up the packages a file would use from a repo. Searches from the file's folder up to the
 * root, as Node.js does, so monorepo packages with their own node_modules work.
 */
export function packageFinder(root) {
  const cache = new Map();
  return (file, repo) => {
    let dir = file;
    do {
      dir = dirname(dir);
      if (!cache.has(dir)) cache.set(dir, installedPackages(join(root, dir)));
      const packages = cache.get(dir).get(repo.toLowerCase());
      if (packages) return packages;
    } while (dir !== '.');
    return [];
  };
}

/** The GitHub names of the scanned project itself. */
export function ownRepos(root) {
  const repos = [githubRepo(readJson(join(root, 'package.json'))?.repository)];
  try {
    const options = { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
    repos.push(githubRepo(execFileSync('git', ['remote', 'get-url', 'origin'], options).trim()));
  } catch {
    // not a git repository, or no remote
  }
  return new Set(repos.filter(Boolean));
}
