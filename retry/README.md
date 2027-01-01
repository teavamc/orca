# Retry a GitHub link in Start from

Compared unmodified [4ad13a6](https://github.com/stablyai/orca/commit/4ad13a6abc0d7446ac5dc4b3f1de3ca8aa0d1f6b) with [e8538f6](https://github.com/teavamc/orca/commit/e8538f6118dbbdc3c3501139c3e2790c1e0e6685). Each checkout ran the same ten scenarios once, in separate browser contexts. The before and after modes change assertions and click the restored button where available.

In a new workspace for Alpha, open **Start from → GitHub** and paste a link to issue 8 in Beta. Cancel the suggested switch. Clear the field and paste the link again. The screenshots capture the second paste. The clips show the whole sequence at normal speed. On the changed build the script then accepts the switch. Its callback hides the drawer.

[Before](before/cancel.png) · [After](after/cancel.png) · [Before recording](before/cancel.webm) · [After recording](after/cancel.webm) · [Base summary](before/summary.json) · [Changed summary](after/summary.json)

| Run | Base | Change |
| --- | --- | --- |
| cancel | No switch on retry | Selected Beta issue 8 |
| timeout | One failed exact lookup, no second lookup | Two exact lookups, selected Beta issue 8 on retry |
| rapid | No switch when clearing and pasting before the 200 ms timer fires | Selected Beta issue 8 without an empty list query |
| reopen | No switch after closing and reopening the mounted drawer | Selected Beta issue 8 |
| pr | No switch on retry with a pull request URL | Selected Beta PR 8 |
| during-refresh | The cancelled prompt returned | Stayed dismissed |
| unchanged | Adding trailing whitespace after Cancel kept it hidden | Same |
| fresh | First paste selected Beta issue 8 | Same |
| different | Pasting a different link after Cancel selected issue 9 | Same |
| late | An old response for issue 8 could not select it over issue 9 | Same |

In during-refresh the fixture holds a list response for the same URL with a trailing space, cancels the visible prompt, then releases that response. In late it holds the exact lookup for issue 8 until the prompt for issue 9 appears, releases 8 and checks that no selection has fired before choosing 9. In timeout only the first switch request throws. No actual service outage is needed. The per-case JSON files contain the calls and selection. In the summaries promptAtEnd is sampled after accepting available retries, when the drawer has closed.

## Replay

Install the locked root and mobile dependencies and build the workspace packages in both checkouts. Run from each checkout root. Set OUT to this evidence directory in a writable copy. Set MODE to before for the base or after for the change. Set VIDEO=1 to also record the Cancel case when Playwright's FFmpeg executable is installed.

```sh
export ORCA_BACKGROUND_LAUNCH=1
CHROMIUM=/usr/bin/chromium timeout 65 node "$OUT/replay.mjs" "$OUT/$MODE" "$MODE"
```

Linux x86_64, Node 24.22.3, pnpm 12.18.0, Playwright 1.66.1, React Native Web 0.21.4, esbuild 0.28.2, headless Chromium 156.0.8078.79. Both runs used a 412 × 460 CSS pixel viewport at 2×, English, dark mode. Recordings use the system FFmpeg and show only the local fixture.

The fixture renders Orca's SmartWorkspaceSourceDrawer, source hook, repository mapping, paste handling and RPC adapters. The sheet shell, header, haptics, translations, transport and provider data are simulated. Both repositories belong to the same host. Alpha has no list matches and the fake exact endpoint can return the item in Beta. The test ends at the selection and close callbacks. It does not create workspaces or connect to a live provider, native phone or SSH host.
