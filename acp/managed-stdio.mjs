// Run from the checkout with Node 24 with a built orca-provider-exec. Optionally pass the checkout containing that same native helper.
// TSX_TSCONFIG_PATH=config/tsconfig.node.json node --require tsx/cjs managed-stdio.mjs
import { mkdtempDisposableSync } from "node:fs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const acp = (name) => require(resolve("src/main/acp/" + name + ".ts"));
const { setAppEnvironment } = require(resolve("src/shared/app-lifecycle/app-environment.ts"));
const profile = mkdtempDisposableSync(resolve(import.meta.dirname, "fixture-run-"));
process.on("exit", () => profile.remove());
setAppEnvironment({
  getPath: () => profile.path,
  getAppPath: () => resolve(process.argv[2] ?? "."),
  getVersion: () => "0.0.0-test",
  isPackaged: () => false,
  onWillQuit() {},
  exit() {},
  getAppMetrics: () => [],
});
const { createAcpAgentConnection } = acp("process/acp-agent-connection");
const { AcpStructuredOptions } = acp("options/acp-structured-options");
const { applyAcpSessionOption } = acp("options/acp-session-option-write");
const fixture = fileURLToPath(new URL("./fixture-agent.mjs", import.meta.url));

async function run(order) {
  const connection = createAcpAgentConnection({
    command: process.execPath,
    args: [fixture, order],
    cwd: profile.path,
    envToDelete: Object.keys(process.env).filter((key) => !["PATH", "SystemRoot"].includes(key)),
  });
  try {
    await connection.spawned;
    const started = await connection.start({ cwd: profile.path, mcpServers: [] });
    const options = new AcpStructuredOptions();
    options.adoptSession(started.response, started.kind);
    const models = options.read().models.map((row) => row.id);
    const spec = { agent: "fixture" };
    await applyAcpSessionOption(
      { spec, connection, options },
      { key: "model", value: models[1] },
      { agent: spec.agent, timeoutMs: 2000 },
    );
    await connection.prompt([{ type: "text", text: "Report settings" }]);
    const state = await connection.requestExtension(
      "_fixture/read",
      { sessionId: started.sessionId },
      2000,
    );
    return { models, ...state };
  } finally {
    assert(await connection.close());
  }
}

for (const order of ["reversed", "collision"]) {
  let observed;
  try {
    observed = await run(order);
    assert.deepEqual(observed, {
      models: ["model-a", "model-b"],
      writes: [["engine", "model-b"]],
      atPrompt: { engine: "model-b", context: "small", effort: "low" },
    });
    console.log("PASS", order, JSON.stringify(observed));
  } catch (error) {
    console.log("FAIL", order, observed ? JSON.stringify(observed) : error.name);
    process.exitCode = 1;
  }
}
