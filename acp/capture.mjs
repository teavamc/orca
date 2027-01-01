// Run from an output directory against an Orca checkout with its pnpm dependencies.
// ORCA_BACKGROUND_LAUNCH=1 ORCA_FIXTURES_BROWSER=/path/to/chromium \
//   node --experimental-transform-types capture.mjs /path/to/orca before
// Repeat with the patched checkout and 'after'. Requires Node 24 and Chromium.
// Local React fixture only. No Electron, provider process, credentials, or network.
import { existsSync, readFileSync } from "node:fs";
import { resolve, basename } from "node:path";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const [dir, phase] = process.argv.slice(2);
assert(
  ["before", "after"].includes(phase),
  "Usage: node --experimental-transform-types capture.mjs CHECKOUT before|after",
);
const root = resolve(dir);
const require = createRequire(resolve(root, "package.json"));
const load = (path) => import(pathToFileURL(resolve(root, path)));
registerHooks({
  resolve(id, ctx, next) {
    if (id.startsWith("#shared/"))
      id = pathToFileURL(resolve(root, "src/shared", id.slice(8))).href;
    if (id.startsWith(".") || id.startsWith("file:")) {
      for (const ending of [".ts", "/index.ts"]) {
        const url = new URL(id + ending, ctx.parentURL);
        if (existsSync(url)) return { url: url.href, shortCircuit: true };
      }
    }
    return next(id, ctx);
  },
});
const { SessionConfigOptionSchema } = await load(
  "src/main/acp/generated/acp-protocol.generated.ts",
);
const { AcpStructuredOptions } = await load("src/main/acp/options/acp-structured-options.ts");
const { applyAcpSessionOption } = await load("src/main/acp/options/acp-session-option-write.ts");
const { structuredAgentSessionSeedCatalog } = await load(
  "src/shared/agent-session/options/model-catalog/structured-agent-session-seed-catalog.ts",
);
const { applyStructuredAgentSessionOptions, createStructuredAgentSessionOptionState } = await load(
  "src/shared/agent-session/options/structured-agent-session-options.ts",
);
const { structuredAgentSessionShownSnapshot } = await load(
  "src/shared/agent-session/options/view/structured-agent-session-option-view.ts",
);
const agent = "fixture-acp";
const config = (id, category, name, values) =>
  SessionConfigOptionSchema.parse({
    id,
    category,
    name,
    type: "select",
    currentValue: values[0],
    options: values.map((value) => ({ name: value, value })),
  });
const configOptions = [
  config("model", "model_config", "Context size", ["small", "large"]),
  config("engine", "model", "Model", ["model-a", "model-b"]),
];
const options = new AcpStructuredOptions();
options.adoptSession({ configOptions }, "new");
const seed = structuredAgentSessionSeedCatalog(agent);
const state = applyStructuredAgentSessionOptions(
  createStructuredAgentSessionOptionState(agent, seed),
  seed,
  options.read(),
);
const descriptors = structuredAgentSessionShownSnapshot(state);
const model = descriptors.find((d) => d.id === "model");
console.log(JSON.stringify(model));
assert.equal(model?.settable, true);
const expected = phase === "before" ? ["small", "large"] : ["model-a", "model-b"];
assert.deepEqual(
  model.kind.choices.map((c) => c.value),
  expected,
);

const { chromium } = require("playwright-core");
const { compile } = require("@tailwindcss/node");
const { Scanner } = require("@tailwindcss/oxide");
const { build } = require("esbuild");

// Replace shell services, the agent inventory, icons, translations and unused panes.
// Keep the actual switcher, live catalog merge, picker, rows and onSetOption path.
const services = {
  "use-harness-switcher-entries": `export const useHarnessSwitcherEntries=()=>({entries:[], customChats:[{agent:'fixture-acp',kind:'chat',custom:true,displayName:'Fixture ACP'}]})`,
  "use-translate": `const t=(_,s,params)=>s?.replace(/\\{\\{(\\w+)\\}\\}/g,(_,k)=>params?.[k]??k); export const useTranslate=()=>t`,
  i18n: "export const translate=(_,s)=>s",
  "app-state-view": "export const useAppStateValue=f=>f({})",
  "use-runtime-status-view": "export const useRuntimeHostStatusViewSelector=()=>null",
  "native-chat-cli-update":
    "export const useNativeChatCliUpdate=()=>null,sessionOptionsCliUpdateFromView=()=>undefined",
  "agent-launch-picker-drafts":
    "export const useAgentPickerDraftScope=()=>({}), useAgentPickerSetup=()=>{}",
  AgentLaunchPickerMenu: "export const useRetiredAgentPickerDrafts=()=>{}",
  AgentIcon: `import {Bot} from 'lucide-react';export const DynamicAgentIcon=({size})=><Bot size={size}/>`,
  "agent-combobox-items": "export const AgentDefaultContextMenu=({children})=>children",
  "structured-agent-session-launch-label": 'export const structuredAgentLabel=()=> "Fixture ACP"',
  "agent-launch-setup-state":
    "export const useAgentLaunchSetupState=()=>{},useDemandSetupModelEfforts=()=>{},agentLaunchSetupShownChoices=()=>{},agentLongestLevelCount=()=>0",
};
const unused = new Set([
  "@/store/index",
  "agent-cli-product-name",
  "open-agent-settings",
  "runtime-environment-catalog-index",
  "host-model-catalog-snapshots",
  "agent-launch-picker-acquisition",
  "agent-picker-saved-answers",
  "structured-agent-session-owner",
  "AgentVariantIcon",
  "NativeChatModelCliUpdatePrompt",
  "AgentLaunchInstallPrompt",
  "AgentLaunchSetupPermission",
  "AgentLaunchEffortColumn",
  "AgentLaunchOpenIn",
  "agent-menu-row-presentation",
  "agent-session-failure-words-text",
  "dialog",
  "dropdown-menu",
]);
const renderer = resolve(root, "src/renderer/src");
const output = await build({
  absWorkingDir: root,
  write: false,
  bundle: true,
  metafile: true,
  logLevel: "silent",
  jsx: "automatic",
  format: "iife",
  platform: "browser",
  alias: { "@": renderer, "#shared": resolve(root, "src/shared") },
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
  loader: { ".svg": "dataurl", ".png": "dataurl", ".woff2": "dataurl", ".css": "empty" },
  plugins: [
    {
      name: "fixture",
      setup(builder) {
        builder.onResolve({ filter: /./ }, ({ path }) => {
          const key = basename(path);
          if (Object.hasOwn(services, key)) return { path: key, namespace: "fixture" };
          if (unused.has(key) || unused.has(path)) return { path: key, namespace: "unused" };
        });
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
          contents: services[path],
          loader: "tsx",
          resolveDir: root,
        }));
        builder.onLoad({ filter: /.*/, namespace: "unused" }, () => ({
          contents: "module.exports={}",
          loader: "js",
        }));
      },
    },
  ],
  stdin: {
    loader: "tsx",
    resolveDir: renderer,
    contents: `
    import {createRoot} from 'react-dom/client'
    import {TooltipProvider} from '@/components/ui/tooltip'
    import {NativeChatHarnessSwitcherPopover} from '@/components/native-chat/session/options/controls/NativeChatHarnessSwitcherPopover'
    const agent='fixture-acp'
    const {model,options}=window.input
    const changes=window.changes=[]
    const control={activeAgent:agent,selectedAgent:agent, switchTo:async next=>{
      if(next!==agent) throw new Error('Cross-agent switch')
      return true
    }}
    createRoot(document.getElementById('picker'), { onUncaughtError: (error, info)=>{ console.error(info.componentStack); throw error } }).render(
      <TooltipProvider>
        <NativeChatHarnessSwitcherPopover
          harnessSwitch={control} model={model} options={options} pendingIds={new Set()}
          onSetOption={(descriptor,value)=>changes.push({key:descriptor.id,value})}
          onClose={()=>{}} onNotePick={()=>{}}/>
      </TooltipProvider>
    )
  `,
  },
}).catch((error) => {
  console.error(error.errors?.slice(0, 6).map((e) => [e.location?.file, e.text]));
  throw error;
});
const inputs = Object.keys(output.metafile.inputs).filter((k) => k.startsWith("src/renderer/"));
console.log("renderer files", inputs.length, "bundle bytes", output.outputFiles[0].contents.length);
const cssBase = resolve(renderer, "assets");
const mainCss = readFileSync(resolve(cssBase, "main.css"), "utf8");
const tw = await compile(mainCss, { base: cssBase, onDependency: () => {} });
const scanner = new Scanner({ sources: [] });
const candidates = scanner.scanFiles(
  inputs.map((k) => ({ content: readFileSync(resolve(root, k), "utf8"), extension: "tsx" })),
);
const css = tw
  .build(candidates)
  .replace(
    "url('./fonts/Geist-Variable.woff2')",
    "url(data:font/woff2;base64," +
      readFileSync(resolve(cssBase, "fonts/Geist-Variable.woff2")).toString("base64") +
      ")",
  );
console.log("styles", candidates.length, css.length);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.ORCA_FIXTURES_BROWSER,
});
try {
  const page = await browser.newPage({
    viewport: { width: 496, height: 506 },
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("console", (msg) => console.log(msg.text().slice(0, 480)));
  page.on("pageerror", (e) => {
    console.error(e.message, e.stack?.slice(0, 350));
    errors.push(e.message);
  });
  await page.route("**/*", (r) => r.abort());
  await page.setContent(`<!doctype html><html lang="en"><meta charset="utf-8"><body>
 <main>
  <header><span>ACP fixture &nbsp; / &nbsp; Model picker on open</span><b>${phase === "before" ? "Before" : "After"}</b></header>
  <div id="picker" role="dialog"></div>
  <section id="result">
   <div id="write"></div>
   <dl><dt>Model <code>id="engine"</code></dt><dd id="model"></dd>
       <dt>Context size <code>id="model"</code></dt><dd id="context"></dd></dl>
  </section>
 </main></body></html>`);
  await page.addStyleTag({ content: css });
  await page.addStyleTag({
    content: `
   body {background:var(--muted); color:var(--foreground)}
   main {margin:24px auto; width:416px; font-family:var(--app-font-family)}
   header {display:flex; justify-content:space-between; align-items:center; height:24px; margin-bottom:18px; font-size:15px; font-weight:600}
   header b {border-radius:6px; padding:3px 9px; background:var(--background); font-size:13px; font-weight:500; border:1px solid var(--border)}
   #picker {background:var(--popover); color:var(--popover-foreground);display:flex; flex-direction:column; border-radius:12px; overflow:hidden; box-shadow:var(--shadow-md); border:1px solid var(--border)}
   section {margin-top:24px; font-size:14px}
   section div {font-weight:600; font-size:15px; margin-bottom:12px}
   dl {display:grid; grid-template-columns:1fr auto; align-items:center; border-top:1px solid var(--border); padding-top:12px; gap:8px}
   dt,dd {display:flex; align-items:center; gap:8px; line-height:1.4}
   dd {justify-content:flex-end; font-weight:500; font-variant-numeric:tabular-nums}
   code {color:var(--muted-foreground); font-size:12px}
   dd span {color:var(--muted-foreground);font-weight:400}
   dd.changed {font-weight:650}
   input {caret-color:transparent}
 `,
  });
  await page.evaluate(
    (payload) => {
      window.input = payload;
    },
    { model, options: descriptors.filter((d) => d.id !== "model") },
  );
  await page.addScriptTag({ content: output.outputFiles[0].text });
  const items = page.locator("[cmdk-item][data-current]");
  await items.first().waitFor({ timeout: 3500 });
  await page.evaluate(() => document.fonts.ready);
  console.log("rows", await items.allTextContents());
  assert.deepEqual(
    (await items.allTextContents()).map((s) => s.trim()),
    expected,
  );
  // A selection writes through the actual switcher's onSetOption, with an in-memory provider.
  await items.nth(1).click({ timeout: 3000 });
  const changes = await page.evaluate(() => window.changes);
  assert.deepEqual(changes, [{ key: "model", value: expected[1] }]);
  const sent = [];
  const connection = {
    async setConfigOption(id, value) {
      assert(configOptions.find((o) => o.id === id).options.some((o) => o.value === value));
      sent.push({ id, value });
      return {
        configOptions: configOptions.map((o) => (o.id === id ? { ...o, currentValue: value } : o)),
      };
    },
  };
  await applyAcpSessionOption({ spec: { agent }, connection, options }, changes[0], {
    agent,
    timeoutMs: 1200,
  });
  const actual = Object.fromEntries(options.configOptions.map((o) => [o.id, o.currentValue]));
  const initial = Object.fromEntries(configOptions.map((o) => [o.id, o.currentValue]));
  assert.deepEqual(sent, [{ id: phase === "before" ? "model" : "engine", value: expected[1] }]);
  assert.deepEqual(
    actual,
    phase === "before"
      ? { model: "large", engine: "model-a" }
      : { model: "small", engine: "model-b" },
  );
  console.log(JSON.stringify({ sent, initial, actual }));
  await page.mouse.move(4, 4);
  await page.evaluate(
    ({ actual, initial, selected }) => {
      document.getElementById("write").textContent =
        "Provider state after choosing “" + selected + "”";
      for (const [id, key] of [
        ["model", "engine"],
        ["context", "model"],
      ]) {
        const value = document.getElementById(id);
        const before = document.createElement("span");
        before.textContent = initial[key] + "  →";
        value.replaceChildren(before, actual[key]);
        value.classList.toggle("changed", initial[key] !== actual[key]);
      }
    },
    { actual, initial, selected: sent[0].value },
  );
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  // No prop refresh: the menu must still show what the user saw on open.
  assert.deepEqual(
    await items.evaluateAll((rows) =>
      rows.map((row) => [row.textContent.trim(), row.dataset.current]),
    ),
    [
      [expected[0], "true"],
      [expected[1], "false"],
    ],
  );
  assert.deepEqual(errors, []);
  await page.screenshot({ path: "acp-" + phase + ".png", animations: "disabled" });
} finally {
  await browser.close();
}
