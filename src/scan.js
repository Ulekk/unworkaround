import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const EXTENSIONS = new Set(
  '.js .mjs .cjs .jsx .ts .mts .cts .tsx .vue .svelte .astro .css .scss .less .html .yml .yaml .sh'.split(' '),
);
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.yarn', 'dist', 'build', 'coverage']);
const MAX_LINE = 1000; // longer lines are minified code
const ISSUE_URL = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/g;
// The [^:] guard keeps the "//" of "https://" from counting as a comment.
const COMMENT_START = /(?:^|[^:])\/\/|\/\*|<!--|(?:^|\s)#/;

/** Find GitHub issue and PR links that sit inside comments. */
export function findLinks(text, file) {
  const links = [];
  let blockEnd = null;
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.length > MAX_LINE) return;
    if (!line.includes('unworkaround-ignore')) {
      for (const match of line.matchAll(ISSUE_URL)) {
        if (blockEnd || COMMENT_START.test(line.slice(0, match.index))) {
          links.push({
            file,
            line: index + 1,
            owner: match[1],
            repo: match[2],
            number: Number(match[3]),
            url: match[0],
          });
        }
      }
    }
    blockEnd = blockStateAfter(line, blockEnd);
  });
  return links;
}

function blockStateAfter(line, blockEnd) {
  let position = 0;
  for (;;) {
    if (blockEnd) {
      const end = line.indexOf(blockEnd, position);
      if (end < 0) return blockEnd;
      position = end + blockEnd.length;
      blockEnd = null;
    }
    // Requiring a space before "/*" avoids globs such as "src/**/*.js".
    const open = /(?:^|[\s{(;,])\/\*|<!--/g;
    open.lastIndex = position;
    const match = open.exec(line);
    if (!match) return null;
    blockEnd = match[0] === '<!--' ? '-->' : '*/';
    position = open.lastIndex;
  }
}

/** List source files, honouring .gitignore when the folder is a git repository. */
export function listFiles(root) {
  let files;
  try {
    files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0');
  } catch {
    files = walk(root, '');
  }
  return files.filter(
    (file) => EXTENSIONS.has(extname(file)) && !file.split('/').some((part) => SKIPPED_DIRS.has(part)),
  );
}

function walk(root, dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : walk(root, path);
    return entry.isFile() ? [path] : [];
  });
}

export function scan(root) {
  return listFiles(root).flatMap((file) => {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      return []; // deleted but still tracked by git
    }
    return findLinks(text, file);
  });
}
