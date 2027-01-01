# Mobile Start from searches the selected provider

[Base](https://github.com/stablyai/orca/commit/a76f493afc3d986fb5f9792030f7ad434d61548a) · [Change](https://github.com/teavamc/orca/commit/4cca18de9303865bc9c00047cbac6b3e46a1af01) · [Base observations](before/summary.json) · [Changed observations](after/summary.json)

## Try it

From New Workspace with a Git project selected, open **Workspace settings → Start from**. With GitLab available, pick **GitLab** and enter the reference of an open issue such as `#8`. Inspect the RPCs. A GitLab list request should suffice. In the base run, the drawer also requests `github.workItem` and keeps spinning until that unrelated lookup returns. The same thing happens through **Add → GitLab issues and MRs**.

For a visible case without a slow connection, add another project with a GitHub remote on the same host. On **GitHub**, paste an issue link for that second project. Leave the switch prompt open and tap **GitLab**. The base offers the same GitHub switch again on the GitLab tab. Accepting it selects the GitHub issue. With the change, return to **GitHub** to get that prompt and select the issue.

| Input or action | Base | Change |
| --- | --- | --- |
| GitLab tab, `#8` | [Spinner](before/tab.png) · [clip](before/tab.webm) · [RPCs](before/tab.json) | [Issue #8](after/tab.png) · [clip](after/tab.webm) · [RPCs](after/tab.json) |
| GitLab Add page, GitHub hidden, `#8` | [Spinner](before/add.png) | [Issue #8](after/add.png) |
| GitHub URL retained across a switch to GitLab | [Switch to Beta](before/switch.png) · [clip](before/switch.webm) · [RPCs](before/switch.json) | [No switch on GitLab](after/switch.png) · [clip](after/switch.webm) · [RPCs](after/switch.json) |
| GitLab `!8` control | [MR !8](before/mr.png) | [MR !8](after/mr.png) |

## What the replay checks

The fixture runs 13 cases per checkout in fresh offline pages. The selected mode and enabled providers should govern exact lookups just as they govern list searches.

- `tab`, `add`, `smart-hidden` exercise the GitLab tab, Add page and Smart with GitHub hidden (the latter two hide GitHub). The test holds only the unrelated GitHub number response. GitLab has already answered at the snapshot. The base issues three extra requests and shows the issue in 0/3 snapshots. The change issues zero and shows it in 3/3. After releasing any held request, clicking the issue selects GitLab issue 8 in Alpha and closes with `source` on both revisions.
- `switch` and `github-hidden` offer a GitHub switch on the GitLab tab and in Smart with GitHub hidden respectively. The prompt appears in 2/2 base snapshots and 0/2 after. In `switch`, the base accepts the prompt from GitLab. The changed run returns to GitHub before accepting. Both choose Beta issue 8 exactly once.
- `linear` searches Linear for `#8`. `gitlab-in-github` pastes a GitLab link on the GitHub tab. The unrelated GitHub number and GitLab path requests each drop from one to zero.
- Six controls keep their behavior. GitLab `!8` and a GitLab issue link select the MR and issue respectively. GitHub and Smart with GitHub enabled both resolve `#8` via GitHub. Branch search skips GitHub. A fresh GitHub cross-repository switch still selects Beta.

`observed` in each JSON file records the state before choosing a row or releasing a response. The other fields show the complete calls and selection. The pause is deterministic. No network timing or real-world frequency is inferred.

## Reproduce locally

Install the root and mobile lockfiles and build the workspace packages on each checkout. Set `OUT` to the absolute path of a writable copy of this evidence directory. Set `MODE=before` on the base and `MODE=after` on the change. From each checkout root run the command below. Set `VIDEO=1` to include WebM recordings if Playwright's FFmpeg is installed.

```sh
export ORCA_BACKGROUND_LAUNCH=1
CHROMIUM=/usr/bin/chromium timeout 90 node "$OUT/replay.mjs" "$OUT/$MODE" "$MODE"
```

[host.mjs](host.mjs) runs the host's actual `listWorkItems` with seeded CLI responses and checks that `#8` filters issues by IID and `!8` filters merge requests by IID. Compare the generated [base](before/host.json) and [changed](after/host.json) request paths and replies. [replay.mjs](replay.mjs) checks those tokens against Orca's own `createGitLabTask` subtitles, passes the host replies to the real `SmartWorkspaceSourceDrawer`, exercises the real search hook and RPC readers, then checks the selected provider, type, number, repository and close reason.

Linux x86_64, Node 24.22.3, Chromium 156.0.8078.79, Playwright 1.66.1, React Native Web 0.21.4, esbuild 0.28.2. The viewport is 412 × 460 CSS pixels at 2× in dark mode with English text. The sheet container, header, translations, haptics, project discovery, transport and provider data use fixtures. No native device, live provider, SSH server, or workspace creation was involved.
