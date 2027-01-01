# A custom ACP model choice can change context size

A fixture declares `engine` as the model selector but puts context size first, with the ID `model`. Choosing the second row on [8ba0bbb0](https://github.com/stablyai/orca/commit/8ba0bbb0de38169e1529c5c97672b35c2939755f) changes context size to `large` and leaves the model at `model-a`. On [0393e43c](https://github.com/teavamc/orca/commit/0393e43c4e4064724c8233b119ba6fcc9582e1d9) the same action changes the model to `model-b` and keeps context size at `small`.

| Before | After |
| --- | --- |
| ![The menu shows context sizes and picking large leaves the model unchanged](acp-before.png) | ![The menu shows models and picking model-b keeps the context small](acp-after.png) |

The upper panel preserves the menu as opened. The lower panel is a fixture readout of the state after Playwright clicked row two and the in-memory provider replied. Compare [before](click-before.json) and [after](click-after.json). The [capture script](capture.mjs) loads the generated option schema, Orca's actual model projection, `NativeChatHarnessSwitcherPopover` and `applyAcpSessionOption`. Provider, inventory, translations, host services and surrounding shell are simulated. Both images use English, light mode and 496 × 506 CSS pixels at 2× in Chromium.

## Independent check at the next prompt

The [fixture agent](fixture-agent.mjs) supplies these select options on `session/new`. There is no legacy `models` list. The control exchanges the first two rows.

| ID | Category | First choice | Second choice |
| --- | --- | --- | --- |
| model | model_config | small | large |
| engine | model | model-a | model-b |
| deliberation | thought_level | low | high |

[managed-stdio.mjs](managed-stdio.mjs) opens a fresh connection with `createAcpAgentConnection`. Orca manages the local process and exchanges JSON-RPC over stdio. The probe takes the second model choice, applies it, sends `session/prompt` on that same session and asks the child for the received write and a snapshot it took at the prompt. The child validates each value against its own options.

| Order | Write before | Write after | At next prompt before → after |
| --- | --- | --- | --- |
| Context first | `model=large` | `engine=model-b` | model-a, large, low → model-b, small, low |
| Engine first | `engine=model-b` | `engine=model-b` | model-b, small, low → model-b, small, low |

[Managed before](managed-stdio-before.txt) · [Managed after](managed-stdio-after.txt). A [direct child process](stdio.mjs) using `AcpSessionRuntime` produced identical [before](stdio-before.txt) and [after](stdio-after.txt) results. The UI and process runs are separate. No external provider, full Electron app, SSH host or persistent settings were used. This is a synthetic, schema-valid collision. Its prevalence in deployed agents is unknown.

## Other checks

- [Standalone replay](replay.mjs) passed [7 of 10 before](before.txt) and [10 of 10 after](after.txt). The three changed cases are the collision and two checks of an effort response. A synthetic dialect rejects `internal` only for the model. The corrected code rejects that value on `engine` and accepts it on the unrelated option. Controls cover reversed order, distinct IDs, absent, null and vendor categories, grouped choices and a boolean.
- The existing [retry test](https://github.com/teavamc/orca/blob/0393e43c4e4064724c8233b119ba6fcc9582e1d9/src/main/acp/session/acp-kimi-busy-prompt.test.ts#L471-L529) uses `fast` and `smart`. Running the updated test with the old implementation [failed](vitest-red.txt) with `[large, fast]`. With the fix it [passed](vitest-green.txt) with `[small, smart]` after the busy response and one retry. The focused name filter skipped seven other tests on each run.
- The [five-file run](vitest-targeted.txt) passed all 56 tests on the fixed checkout. [Node typecheck](typecheck.txt) and [34 changed-file checks](checks.txt) passed separately.

## Reproduce

After [setup](../README.md#setup), run from each checkout. Set `E` to this directory. Use `phase=before` on the baseline and `phase=after` on the patch. Each of the first three probes exits 1 on the baseline. Run the commands independently. Both managed runs used the same Linux x64 helper from the fixed checkout. Its source was identical.

```sh
E=/absolute/path/to/evidence/acp
HELPER=/absolute/path/to/patched/orca
phase=before
OUT=$(mktemp -d)
export ORCA_BACKGROUND_LAUNCH=1 ORCA_FIXTURES_BROWSER=/usr/bin/chromium
export TSX_TSCONFIG_PATH=config/tsconfig.node.json
(cd "$HELPER" && node config/scripts/native-build/posix/build-provider-exec.mjs --host-compiler)
timeout 20 node --require tsx/cjs "$E/managed-stdio.mjs" "$HELPER"
timeout 20 node --require tsx/cjs "$E/stdio.mjs"
timeout 15 node --no-warnings --experimental-transform-types "$E/replay.mjs"
ROOT=$PWD
(cd "$OUT" && timeout 40 node --no-warnings --experimental-transform-types "$E/capture.mjs" "$ROOT" "$phase")
```

From the fixed checkout, run the following for the branch checks. To verify the failure separately, apply just the test diff to a clean baseline checkout and run the first command there with `-t 'retries the declared model selector'`.

```sh
pnpm test src/main/acp/session/acp-kimi-busy-prompt.test.ts --maxWorkers=2
pnpm test src/main/acp/acp-dialects/dsh-dialect.test.ts \
  src/main/acp/session/acp-kimi-busy-prompt.test.ts \
  src/main/acp/session/start/acp-structured-handshake-session-open.test.ts \
  src/main/minimax-code/minimax-code-acp-launch-spec.test.ts \
  src/main/providers/accounts/automatic-antigravity-account-switch.test.ts --maxWorkers=2
pnpm tc:node
pnpm check:changed --maxWorkers=2
```
