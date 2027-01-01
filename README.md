# Orca reproduction records

Two isolated fixes tested against [stablyai/orca at 8ba0bbb0](https://github.com/stablyai/orca/commit/8ba0bbb0de38169e1529c5c97672b35c2939755f). Each directory contains its own inputs, instructions, before and after screenshots, assertion results and limits. No single build contains both changes.

| Case | Baseline | Patched checkout |
| --- | --- | --- |
| [Mobile New Workspace and GitLab](mobile/) | 0 of 4 partial searches kept the match | [9de9e746](https://github.com/teavamc/orca/commit/9de9e7468baf3fb3dfcc7af20aa00c82d3e55ec7) kept it in 4 of 4 |
| [Custom ACP model picker](acp/) | The next prompt used `model-a` with a large context | [0393e43c](https://github.com/teavamc/orca/commit/0393e43c4e4064724c8233b119ba6fcc9582e1d9) used `model-b` with a small context |

## Setup

Use a separate checkout for this record and each Orca revision. Follow the [Orca prerequisites](https://github.com/stablyai/orca/blob/8ba0bbb0de38169e1529c5c97672b35c2939755f/.github/CONTRIBUTING.md#local-setup). From each Orca checkout run the following.

```sh
export ORCA_BACKGROUND_LAUNCH=1
pnpm install --frozen-lockfile
pnpm -C mobile install --frozen-lockfile
pnpm build:packages
```

The recorded environment was Linux x86_64, Node 24.22.3, pnpm 12.18.0, Bun 1.5.0 and Chromium 156.0.8078.79. The fixtures use local source and synthetic data. Run the checks in a development environment that permits local child processes and pipes. The five replay scripts exit 1 on a baseline mismatch and 0 when all expectations hold. Capture scripts verify the expected screen for each revision, so they should exit 0 on both.

Each row is one deterministic input on the named revision. Counts from different scripts overlap in coverage. They do not estimate failure rates on live services. Checks are local. Vitest summaries use `<checkout>` in place of the local path.
