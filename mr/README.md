# GitLab issue references in the mobile MR link form

From a GitLab worktree, open **Source Control → Merge request → Link merge request**. Type the issue marker `#8` and try the primary button or Return. Repeat with `!8` as the MR control. Each screenshot shows the form before the attempted submission.

| Input | Base | Change |
| --- | --- | --- |
| GitLab `#8` by click or Return, or `  #8  ` by Return | One MR 8 write per run | Disabled, no write or refresh |
| GitLab `!8`, `8`, padded `!8`, MR URL, self-managed nested MR URL | MR 8 | MR 8 |
| GitLab issue URL, work item URL, zero, unsafe integer | Blocked | Blocked |
| GitHub `#8` or PR URL | PR 8 | PR 8 |
| GitHub issue URL | Blocked | Blocked |

[Before](before.png) · [After](after.png) · [MR control before](before-control.png) · [MR control after](after-control.png) · [Base results](before.json) · [Changed results](after.json)

## Reproduce

Use [the base checkout](https://github.com/stablyai/orca/commit/4ad13a6abc0d7446ac5dc4b3f1de3ca8aa0d1f6b) and [the PR checkout](https://github.com/teavamc/orca/commit/c985b8d82007b480546074c5edef902e3ee3dc9e) separately. Install root and mobile dependencies from the lockfiles and run `pnpm build:packages` in each. Run from the root of each checkout. Set `OUT` to an absolute path to a writable copy of this evidence directory. Use `MODE=before` on the base and `MODE=after` on the PR. The mode selects the expected result for the three issue marker cases and the output names. Each JSON file includes the tested form's Git blob ID.

```sh
export ORCA_BACKGROUND_LAUNCH=1
export TSX_TSCONFIG_PATH=config/tsconfig.node.json
export CHROMIUM=/usr/bin/chromium
timeout 60 node --require tsx/cjs "$OUT/repro.mjs" "$MODE" "$OUT"
```

The 15 cases run serially in fresh form instances. The script derives `#8` and `!8` from Orca's `createGitLabTask` using seeded items and types those markers one key at a time. It fills other examples directly, checks the button state, clicks the button or presses Enter, and checks the outgoing writes and refresh. When the button is disabled, the click case targets the same button coordinates. Each accepted request is separately replayed through the host's `worktree.set` schema and handler, with `mergeWorktreeMetaForWrite` producing the metadata in memory.

## Scope

Linux x86_64, Node 24.22.3, Chromium 156.0.8078.79, Playwright 1.66.1, React Native Web 0.21.4, esbuild 0.28.2. The viewport is 412 × 215 CSS pixels at 2×. The real mobile form, text field, button, reference parsers, mobile link commands and review selector run in an offline browser fixture. The sheet shell, header, translations, haptics, transport, worktree store and review responses are simulated. No provider, disk-backed Orca profile, native device or SSH host is involved.
