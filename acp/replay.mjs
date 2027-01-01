// In an Orca checkout with dependencies installed, run node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --experimental-transform-types replay.mjs with Node 24.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const file = (path) => pathToFileURL(resolve(path)).href;
registerHooks({
  resolve(id, ctx, next) {
    if (id.startsWith("#shared/")) id = file("src/shared/" + id.slice(8));
    if (id.startsWith(".") || id.startsWith("file:")) {
      for (const ext of [".ts", "/index.ts"]) {
        const url = new URL(id + ext, ctx.parentURL);
        if (existsSync(url)) return next(url.href, ctx);
      }
    }
    return next(id, ctx);
  },
});

const acp = (name) => import(file("src/main/acp/" + name + ".ts"));
const { SessionConfigOptionSchema } = await acp("generated/acp-protocol.generated");
const { AcpStructuredOptions } = await acp("options/acp-structured-options");
const { applyAcpSessionOption } = await acp("options/acp-session-option-write");
const select = (id, category, values) => ({
  id,
  category,
  type: "select",
  name: id,
  currentValue: values[0],
  options: values.map((value) => ({ value, name: value })),
});
const engine = select("engine", "model", ["model-a", "model-b"]);
const context = select("model", "model_config", ["small", "large"]);
const effort = select("deliberation", "thought_level", ["low", "high"]);
const scenarios = {
  normal: [engine, { ...context, id: "context_size" }],
  reversed: [engine, context],
  legacy: [{ ...engine, id: "model", category: undefined }],
  nullCategory: [{ ...engine, id: "model", category: null }],
  vendorCategory: [{ ...engine, id: "model", category: "vendor" }],
  booleanFirst: [
    { id: "model", category: "model", name: "Toggle", type: "boolean", currentValue: true },
    engine,
  ],
  grouped: [{ ...engine, options: [{ group: "one", name: "One", options: engine.options }] }],
  collision: [context, engine],
};
const bound = { agent: "fixture", timeoutMs: 1200 };
const parse = (rows) => rows.map((row) => SessionConfigOptionSchema.parse(row));
const valuesOf = (options) =>
  Object.fromEntries(options.configOptions.map((row) => [row.id, row.currentValue]));
let passed = 0;
let failed = 0;
async function run(name, test) {
  let observed = "";
  try {
    await test((detail) => {
      observed = detail;
    });
    console.log("PASS", name, observed);
    passed++;
  } catch (error) {
    console.log("FAIL", name, observed || error.name);
    failed++;
  }
}

for (const [name, rows] of Object.entries(scenarios)) {
  await run(name, async (report) => {
    const configOptions = parse([...rows, effort]);
    const options = new AcpStructuredOptions();
    options.adoptSession({ configOptions }, "new");
    const { models, current } = options.read();
    const sent = [];
    const connection = {
      async setConfigOption(id, value) {
        const choices = configOptions.find((row) => row.id === id).options;
        assert(
          choices.flatMap((item) => item.options ?? [item]).some((item) => item.value === value),
        );
        sent.push([id, value]);
        return {
          configOptions: configOptions.map((row) =>
            row.id === id ? { ...row, currentValue: value } : row,
          ),
        };
      },
    };
    await applyAcpSessionOption(
      { spec: bound, connection, options },
      { key: "model", value: models[1].id },
      bound,
    );
    const values = valuesOf(options);
    const ids = models.map((model) => model.id);
    report(JSON.stringify({ ids, sent, values }));
    const key = ["legacy", "nullCategory", "vendorCategory"].includes(name) ? "model" : "engine";
    assert.deepEqual(sent, [[key, "model-b"]]);
    assert.deepEqual(ids, ["model-a", "model-b"]);
    assert.equal(current.model, "model-a");
    assert.equal(values[key], "model-b");
    assert.equal(values.deliberation, "low");
    if (name === "normal") assert.equal(values.context_size, "small");
    if (name === "reversed" || name === "collision") assert.equal(values.model, "small");
    if (name === "booleanFirst") assert.equal(values.model, true);
  });
}

// An effort change can return a new model. Only the model selector rejects this sentinel.
for (const [field, expected] of [
  ["engine", "rejected"],
  ["model", "accepted"],
]) {
  await run("effort-reply-" + field, async (report) => {
    const options = new AcpStructuredOptions({
      invalidOptionValue: (key, value) =>
        key === "model" && value === "internal" ? "invalid engine" : undefined,
    });
    options.adoptSession({ configOptions: parse([context, engine, effort]) }, "new");
    const sent = [];
    const connection = {
      async setConfigOption(id, value) {
        sent.push([id, value]);
        const reply = [context, engine, effort].map((row) => {
          if (row.id === id) return { ...row, currentValue: value };
          if (row.id === field) return select(row.id, row.category, ["internal"]);
          return row;
        });
        return { configOptions: parse(reply) };
      },
    };
    let result = "accepted";
    try {
      await applyAcpSessionOption(
        { spec: bound, connection, options },
        { key: "effort", value: "high" },
        bound,
      );
    } catch (error) {
      if (error.message !== "invalid engine") throw error;
      result = "rejected";
    }
    const values = valuesOf(options);
    report(JSON.stringify({ sent, result, expected, values }));
    assert.deepEqual(sent, [["deliberation", "high"]]);
    assert.equal(result, expected);
    assert.equal(values.engine, "model-a");
    assert.equal(values.deliberation, expected === "accepted" ? "high" : "low");
    assert.equal(values.model, expected === "accepted" ? "internal" : "small");
  });
}
console.log(passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
