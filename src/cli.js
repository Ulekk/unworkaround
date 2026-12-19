import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, styleText } from 'node:util';
import { createApi } from './api.js';
import { ownRepos, packageFinder } from './packages.js';
import { resolveAll } from './resolve.js';
import { scan } from './scan.js';

const HELP = `Usage: unworkaround [folder] [options]

Find workarounds you can delete, because the upstream bug is already fixed.

Options:
  --check   exit with code 1 if any workaround can be removed
  --json    print results as JSON
  --help    show this help

Set GITHUB_TOKEN to raise the GitHub rate limit.`;

const VIEW = {
  removable: ['✔', 'green', (r) => `can be removed: ${r.package} ${r.installed} has the fix`],
  included: ['✔', 'cyan', (r) => `check if still needed: ${r.package} ${r.installed} includes this pull request`],
  upgrade: ['↑', 'yellow', (r) => `upgrade ${r.package} ${r.installed} → ${r.fixedIn}, then ${r.pull ? 'check if still needed' : 'remove'}`],
  unreleased: ['…', 'cyan', (r) => `${r.pull ? 'merged' : 'fixed'}, but not in a newer stable ${r.package} release yet`],
  open: ['…', 'gray', () => 'issue still open'],
  wontfix: ['✖', 'gray', () => 'closed without a fix, keep the workaround'],
  unknown: ['?', 'gray', (r) => `check by hand: ${r.reason}`],
  error: ['!', 'red', (r) => r.reason],
};

export function format(results, paint = (_color, text) => text) {
  const order = Object.keys(VIEW);
  return [...results]
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
    .map((result) => {
      const [icon, color, message] = VIEW[result.status];
      return `${paint(color, `${icon} ${result.file}:${result.line}  ${message(result)}`)}\n    ${result.url}`;
    })
    .join('\n');
}

export async function main(argv) {
  let options;
  try {
    options = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { check: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const { values, positionals } = options;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const root = resolve(positionals[0] ?? '.');
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`Not a folder: ${root}`);
    return 2;
  }

  const api = createApi({ token: process.env.GITHUB_TOKEN });
  const results = await resolveAll(api, scan(root), packageFinder(root), ownRepos(root));

  if (values.json) {
    console.log(JSON.stringify(results, null, 2));
  } else if (!results.length) {
    console.log('No links to issues in other GitHub projects found in comments.');
  } else {
    const color = process.stdout.isTTY && !process.env.NO_COLOR;
    console.log(format(results, color ? styleText : undefined));
    const count = results.filter((result) => result.status === 'removable').length;
    console.log(`\n${results.length} linked, ${count} can be removed.`);
  }
  if (results.some((result) => result.status === 'error')) return 2;
  return values.check && results.some((result) => result.status === 'removable') ? 1 : 0;
}
