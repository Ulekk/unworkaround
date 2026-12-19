import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

/** Map "owner/repo" to the installed packages that come from it. */
export function installedPackages(root) {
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
