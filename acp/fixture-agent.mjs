// Local ACP fixture. The first incoming prompt captures the settings applied by the agent.
import { createInterface } from "node:readline";

const select = (id, name, category, values) => ({
  id,
  name,
  category,
  type: "select",
  currentValue: values[0],
  options: values.map((value) => ({ name: value, value })),
});
const sessionId = "test-session";
const context = select("model", "Context size", "model_config", ["small", "large"]);
const engine = select("engine", "Model", "model", ["model-a", "model-b"]);
const effort = select("deliberation", "Reasoning", "thought_level", ["low", "high"]);
const configOptions =
  process.argv[2] === "reversed" ? [engine, context, effort] : [context, engine, effort];
const writes = [];
let atPrompt;

function answer(method, params) {
  if (method === "initialize")
    return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  if (method === "session/new") return { sessionId, configOptions };
  if (params.sessionId !== sessionId) throw Error();
  if (method === "session/set_config_option") {
    const option = configOptions.find((row) => row.id === params.configId);
    if (!option?.options.some((choice) => choice.value === params.value)) throw Error();
    writes.push([params.configId, params.value]);
    option.currentValue = params.value;
    return { configOptions };
  }
  if (method === "session/prompt") {
    atPrompt = {
      engine: engine.currentValue,
      context: context.currentValue,
      effort: effort.currentValue,
    };
    return { stopReason: "end_turn" };
  }
  if (method === "_fixture/read") return { writes, atPrompt };
  throw Error();
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = { jsonrpc: "2.0", id };
  try {
    reply.result = answer(method, params);
  } catch {
    reply.error = { code: -32602, message: "Unexpected fixture request" };
  }
  process.stdout.write(JSON.stringify(reply) + "\n");
}
