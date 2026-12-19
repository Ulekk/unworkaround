# unworkaround

**Find workarounds in your code that you can delete, because the upstream bug is already fixed in the version you have.**

You hit a bug in a library, write a workaround and leave a link to the issue:

```js
// workaround for https://github.com/some/library/issues/123
```

Months later the bug is fixed, but nobody remembers the workaround. `unworkaround` finds these links and tells you which ones are ready to go:

```
✔ src/api.js:42  can be removed: some-library 2.4.0 has the fix
↑ src/db.js:17  upgrade other-library 5.0.2 → 5.1.0, then remove
… src/ui.js:88  issue still open
```

It only reads your code and never changes it.

## Usage

Requires Node.js 20 or newer, and an npm project with its dependencies installed.

```sh
npx unworkaround path/to/your/project
```

| Option | Effect |
| --- | --- |
| `--check` | Exit with code 1 if any workaround can be removed (useful in CI) |
| `--json` | Print results as JSON |

Exit code 2 means that something went wrong, for example a rate limit.

GitHub allows only 60 requests per hour without a token. For anything but a small project, set `GITHUB_TOKEN`. A token with no extra permissions is enough for public repositories.

Links to the project's own issues are left out. To skip any other link, put `unworkaround-ignore` on the same line.

## How it works

1. Finds GitHub issue and pull request links in comments.
2. Finds the commit that fixed the issue: the commit that closed it, or a merged pull request that says "Fixes #123".
3. Matches the repository to your installed packages using their `package.json`.
4. Checks in git history whether your installed version contains that commit. If not, finds the first newer version that does.

When a step has no clear answer, it says "check by hand" instead of guessing.

## Limitations

- Supports npm packages and GitHub issues only.
- Any issue link in a comment is checked, even if the comment is not about a workaround.
- A linked pull request may be the fix or the cause of the problem, so for those the tool only suggests a check. `--check` ignores them.
- Issues closed by hand, without a linked commit or pull request, need a manual check.
- Fixes cherry-picked to an older release line have a different commit, so they may be missed.
- Only packages you can import directly from `node_modules` are checked, not nested copies.
- "Has the fix" means the release contains the fixing commit. Run your tests after removing a workaround.

## Privacy

Your code is not uploaded. The tool asks GitHub about the linked issues and asks npm about the matching packages by name.

## Development

```sh
npm test
```

There are no dependencies to install.

## License

MIT
