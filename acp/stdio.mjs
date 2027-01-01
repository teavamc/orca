// Run from the checkout with Node 24 after pnpm build:packages.
// TSX_TSCONFIG_PATH=config/tsconfig.node.json node --require tsx/cjs stdio.mjs
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const acp = (name) => require(resolve("src/main/acp/" + name + ".ts"));
const { AcpSessionRuntime } = acp("protocol/acp-session-runtime");
const { AcpStructuredOptions } = acp("options/acp-structured-options");
const { applyAcpSessionOption } = acp("options/acp-session-option-write");
const fixture = fileURLToPath(new URL("./fixture-agent.mjs", import.meta.url));

async function run(order) {
  const agent = spawn(process.execPath, [fixture, order], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ORCA_BACKGROUND_LAUNCH: "1" },
  });
  const closed = once(agent, "close");
  const connection = new AcpSessionRuntime(agent.stdout, agent.stdin);
  try {
    const started = await connection.start({ cwd: process.cwd(), mcpServers: [] });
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
    connection.close();
    agent.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0);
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
