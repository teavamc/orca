// Run from an Orca checkout with the root and mobile lockfiles installed.
// node capture.mjs before|after [output-directory]. CHROMIUM selects the local browser.
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(resolve("package.json"));
const { chromium } = require("playwright");
const esbuild = require("esbuild");
const mode = process.argv[2];
assert(["before", "after"].includes(mode));
const out = resolve(process.argv[3] || ".");
mkdirSync(out, { recursive: true });
const fixed = mode === "after";
const mocks = {
  BottomDrawer: `export function BottomDrawer({children}) {return <div style={{display:'flex',flexDirection:'column',height:'100vh',boxSizing:'border-box',padding:'16px 16px 6px',background:'#171717'}}>{children}</div>}`,
  SheetHeader: `export function SheetHeader({title,trailing}) {return <div style={{padding:'8px 0 12px',font:'600 17px Arial',textAlign:'center',color:'#fafafa'}}>{title}<span style={{float:'right',fontSize:15}}>{trailing.label}</span></div>}`,
  "react-native-svg": "export default 'svg'; export const Path='path'",
  "mobile-i18n": `export const getMobileUiLocale=()=>'en';export const translate=(key,fallback,opts)=>fallback.replace(/{{(\\w+)}}/g,(_,k)=>opts[k])`,
  "use-mobile-translation": `const translate=(key,fallback,opts)=>fallback.replace(/{{(\\w+)}}/g,(_,k)=>opts[k]); export const useMobileUiLocale=()=>'en';export const useMobileTranslation=()=>translate`,
  haptics: "export const triggerMediumImpact=()=>{},triggerSelection=()=>{}",
  WaitSpinner: "export const WaitSpinner=()=>null",
  ListGroup: "export * from './src/components/list/ListRow'",
};
const envelope = JSON.parse(readFileSync(new URL("./reply.json", import.meta.url), "utf8"));
assert.equal(envelope.error.type, "network_error");
const app = `
  import {createRoot} from 'react-dom/client'
  import {SmartWorkspaceSourceDrawer} from './src/new-workspace/source-selection/presentation/SmartWorkspaceSourceDrawer'
  const envelope=${JSON.stringify(envelope)}
  window.calls=[]
  const client={async sendRequest(method,params){
    if(method==='gitlab.listWorkItems'){
      window.calls.push(params)
      return {ok:true,result:params.query==='build'?envelope:{items:[]}}
    }
    return {ok:true,result:{refs:[]}}
  }}
  const composer={handleSmartGitLabItemSelect:item=>window.selection=item}
  createRoot(document.getElementById('root')).render(<SmartWorkspaceSourceDrawer
    visible client={client} repoId="alpha" repos={[]} composer={composer} sshReady
    availability={{tasksSupported:true,hasRepo:true,gitlabAvailable:true}}
    onRepoChange={()=>{}} onClose={reason=>window.closeReason=reason}/>)
`;
const mobile = resolve("mobile");
const bundle = await esbuild.build({
  stdin: { contents: app, resolveDir: mobile, loader: "jsx" },
  write: false,
  bundle: true,
  platform: "browser",
  loader: { ".woff2": "dataurl" },
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"', __DEV__: "false", global: "globalThis" },
  resolveExtensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".web.js", ".js", ".json"],
  nodePaths: [join(mobile, "node_modules"), resolve("node_modules")],
  alias: {
    "react-native": join(mobile, "node_modules/react-native-web"),
    "lucide-react-native": resolve("node_modules/lucide-react"),
    react: join(mobile, "node_modules/react"),
    "#shared": resolve("src/shared"),
  },
  plugins: [
    {
      name: "mobile-fixture",
      setup(b) {
        b.onResolve({ filter: /.*/ }, ({ path }) => {
          const leaf = path.split("/").at(-1);
          if (Object.hasOwn(mocks, leaf)) return { path: leaf, namespace: "fixture" };
        });
        b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
          contents: mocks[path],
          loader: "jsx",
          resolveDir: mobile,
        }));
      },
    },
  ],
  logLimit: 5,
});
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
  headless: true,
});
try {
  const page = await browser.newPage({
    viewport: { width: 412, height: 460 },
    deviceScaleFactor: 2,
    locale: "en-US",
    colorScheme: "dark",
    offline: true,
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => {
    console.error(err);
    errors.push(err.message);
  });
  await page.setContent(
    '<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#171717}*{caret-color:transparent!important}</style><div id="root"></div>',
  );
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.getByRole("tab", { name: "GitLab" }).click();
  await page.locator("input").fill("build");
  await page.waitForFunction(() => window.calls.some((x) => x.query === "build"));
  await page.getByText(envelope.error.message).waitFor();
  await page.waitForTimeout(350);
  const title = page.getByText("Fix the Linux build", { exact: true });
  assert.equal(await title.count(), fixed ? 1 : 0);
  const capture = async (name) => {
    console.log(name, await page.locator("body").innerText());
    await page.screenshot({ path: join(out, name + ".png"), animations: "disabled" });
  };
  await capture(mode);
  await page.getByRole("tab", { name: "Smart" }).click();
  await page.waitForFunction(() => window.calls.filter((x) => x.query === "build").length >= 2);
  await page.waitForTimeout(350);
  assert.equal(await title.count(), fixed ? 1 : 0);
  assert.equal(await page.getByText(envelope.error.message).count(), 0);
  await capture(mode + "-smart");
  await page.getByRole("tab", { name: "GitLab" }).click();
  await page.getByText(envelope.error.message).waitFor();
  if (fixed) await title.click();
  const record = await page.evaluate(() => ({
    calls: window.calls,
    selection: window.selection,
    closeReason: window.closeReason,
  }));
  if (fixed) {
    assert.equal(record.selection.repoId, "alpha");
    assert.equal(record.selection.number, 8);
    assert.equal(record.selection.type, "mr");
    assert.deepEqual(record.selection.projectRef, envelope.items[0].projectRef);
    assert.equal(record.selection.url, envelope.items[0].url);
    assert.equal(record.closeReason, "source");
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify(record));
  writeFileSync(join(out, mode + ".json"), JSON.stringify(record, null, 2) + "\n");
} finally {
  await browser.close();
}
