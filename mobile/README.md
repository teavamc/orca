# Mobile New Workspace loses a valid GitLab match

An issue search times out while a merge request matches `build`. Both the old and new host produce the [same response](reply.json) with MR `!8` and a network error. On [8ba0bbb0](https://github.com/stablyai/orca/commit/8ba0bbb0de38169e1529c5c97672b35c2939755f) the Start from drawer drops the row. On [9de9e746](https://github.com/teavamc/orca/commit/9de9e7468baf3fb3dfcc7af20aa00c82d3e55ec7) the user can select it.

| GitLab before | GitLab after |
| --- | --- |
| ![A network warning with no matches](before.png) | ![The warning and a selectable Fix the Linux build MR](after.png) |

| Smart before | Smart after |
| --- | --- |
| ![Only Use build is visible](before-smart.png) | ![Use build and the matching MR are visible](after-smart.png) |

The [before trace](before.json) and [after trace](after.json) cover GitLab → Smart → GitLab. Playwright clicks the recovered MR in the last view. The selection callback receives `repoId=alpha`, `type=mr`, `number=8`, the original URL and project. The drawer closes with reason `source`.

## What changed

[host.mjs](host.mjs) exercises Orca's `listWorkItems`, MR and issue mapping, error classification, JSON serialization, mobile RPC reader, `fanOutSmartSearch` and row builder. It replaces the CLI, project discovery, RPC transport and translations. The Open filter uses page 1 with 50 rows per request. Both modes use the same plain query.

| Fixture | Host rows | Picker before | Picker after | Notice on both revisions |
| --- | --- | --- | --- | --- |
| Both lists succeed | MR 8, issue 7 | Both | Both | None |
| Issue list times out | MR 8 | Empty | MR 8 | GitLab only |
| MR list times out | Issue 7 | Empty | Issue 7 | GitLab only |
| Issues disabled, HTTP 404 | MR 8 | MR 8 | MR 8 | None |
| Both time out | Empty | Empty | Empty | GitLab only |

The table counts GitLab rows. [Before](host-before.txt) 6 of 10 cases passed. [After](host-after.txt) all 10 passed. Four partial searches changed and six controls stayed the same.

[replay.mjs](replay.mjs) separately injects RPC responses, including a synthetic timeout message. [Before](before.txt) 15 of 19 passed. [After](after.txt) all 19 passed. It checks the repository, URL, project and item type through the linked task conversion. It also covers rejected RPCs, missing projects, a stopped WSL distribution, GitHub and branch results.

## Reproduce

After [setup](../README.md#setup), run from the Orca checkout. Set `E` to this directory. Use `phase=before` for the baseline and `phase=after` for the fix. The two baseline probes each report four failures. Run the capture even when the baseline probes exit 1.

```sh
E=/absolute/path/to/evidence/mobile
phase=before
OUT=$(mktemp -d)
export ORCA_BACKGROUND_LAUNCH=1 CHROMIUM=/usr/bin/chromium
timeout 15 node --no-warnings --experimental-transform-types "$E/host.mjs" "$OUT/reply.json"
cmp "$E/reply.json" "$OUT/reply.json"
timeout 15 node --no-warnings --experimental-transform-types "$E/replay.mjs"
timeout 35 node "$E/capture.mjs" "$phase" "$OUT"
```

The [capture script](capture.mjs) renders Orca's `SmartWorkspaceSourceDrawer` and search hook with React Native Web. The drawer shell, header, haptics, localization, icons and surrounding services are simulated. Both runs use the saved host reply, offline Chromium, English, dark mode, 412 × 460 CSS pixels at 2×. No native device, live GitLab server, SSH connection, pasted URL or actual workspace creation was tested.

On the fixed checkout [mobile typecheck](typecheck.txt) passed with `pnpm -C mobile typecheck` and [27 checks](checks.txt) passed with `pnpm check:changed --maxWorkers=2`. The standalone probes are outside the patch.
