// Run from an Orca checkout with the root and mobile lockfiles installed.
// TSX_TSCONFIG_PATH=config/tsconfig.node.json timeout 60 node --require tsx/cjs repro.mjs before|after [output-directory]
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(resolve("package.json"));
const { chromium } = require("playwright");
const esbuild = require("esbuild");
const mode = process.argv[2]
assert.ok(['before','after'].includes(mode))
const out = resolve(process.argv[3] || ".")
const {execFileSync} = require('node:child_process')
const source = 'mobile/src/source-control/review/pull-request/sheets/MobileLinkPrForm.tsx'
const blob = execFileSync('git', ['hash-object', source], {encoding:'utf8'}).trim()
const rows = []
const expectedHash = mode==='before' ? 8 : null
const version = {}
mkdirSync(out, { recursive: true });
const mocks = {
  SheetHeader: `export function SheetHeader({title,leading}) {return <div style={{padding:'8px 0 12px',font:'600 17px Arial',textAlign:'center',color:'#fafafa',position:'relative'}}>{title}<span style={{position:'absolute',right:0,fontSize:15}}>{leading.label}</span></div>}`,
  "react-native-svg": "export default 'svg'; export const Path='path'",
  "mobile-i18n": `export const getMobileUiLocale=()=>'en';export const translate=(key,fallback,opts)=>fallback.replace(/{{(\\w+)}}/g,(_,k)=>opts[k])`,
  "use-mobile-translation": `const translate=(key,fallback,opts)=>fallback.replace(/{{(\\w+)}}/g,(_,k)=>opts[k]); export const useMobileUiLocale=()=>'en';export const useMobileTranslation=()=>translate`,
  haptics: "export const triggerStart=()=>{},triggerError=()=>{},triggerMediumImpact=()=>{},triggerSelection=()=>{}",
  WaitSpinner: "export const WaitSpinner=()=>null",
};
const app = `
  import {createRoot} from 'react-dom/client'
  import {MobileLinkPrForm} from './src/source-control/review/pull-request/sheets/MobileLinkPrForm'
  import {fetchWorktreeGitHubPRLink} from './src/source-control/review/creation/mobile-pr-link'
  import {loadPrBranchReview} from './src/source-control/review/pull-request/mobile-pr-sidebar-state'
  import {createGitLabTask} from './src/tasks/item-detail/mobile-tasks-item-mapping'
  window.labels=['issue','mr'].map(type=>createGitLabTask({id:'app',displayName:'App'},
      {type,number:8,title:'Build',state:'opened',updatedAt:'2026-12-31T00:00:00Z'}).subtitle)
  const worktreeId = "current"
  const root = createRoot(document.getElementById('root'))
  const client = {async sendRequest(method,params) {
    window.calls.push({method,params})
    if (method === "worktree.set") {
      window.saved = {...params}
      return {ok:true,result:{}}
    }
    if (method === "worktree.show") return {ok:true,result:{worktree:window.saved}}
    throw Error('Unexpected RPC')
  }}
  window.mount = provider=>{
    window.calls=[]
    window.saved={}
    window.done=false
    window.reads=[]
    const accept=async()=>{
      const record = async(id, params) => {
        window.reads.push({id,params})
        return {ok:true,result:null}
      }
      await loadPrBranchReview({
        fetchWorktreeGitHubPRLink:id=>fetchWorktreeGitHubPRLink(client,id),
        fetchForBranch:record,
        fetchPRForBranch:record
      }, {provider,worktreeId,branch:"feature"})
      window.done=true
    }
    root.render(<MobileLinkPrForm provider={provider} worktreeId={worktreeId}
        client={client} onCancel={()=>{}} onLinked={accept}/>)
  }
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
    viewport: { width: 412, height: 215 },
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
  version.chromium = browser.version()
  version.node = process.version
  for (const [name,provider,input,link,action] of [
    ['issue marker', 'gitlab', '#8', expectedHash, 'click'],
    ['issue marker return', 'gitlab', '#8', expectedHash, 'Enter'],
    ['padded issue marker', 'gitlab', '  #8  ', expectedHash, 'Enter'],
    ['MR marker', 'gitlab', '!8', 8, 'click'],
    ['number', 'gitlab', '8', 8, 'Enter'],
    ['padded MR marker', 'gitlab', '  !8  ', 8, 'Enter'],
    ['MR URL', 'gitlab', 'https://gitlab.com/team/app/-/merge_requests/8', 8, 'click'],
    ['self-managed MR URL', 'gitlab', 'https://git.example.test:8443/team/sub/app/-/merge_requests/8#note_12', 8, 'Enter'],
    ['issue URL', 'gitlab', 'https://gitlab.com/team/app/-/issues/8', null, 'Enter'],
    ['work item URL', 'gitlab', 'https://gitlab.com/team/app/-/work_items/8', null, 'Enter'],
    ['zero', 'gitlab', '!0', null, 'Enter'],
    ['unsafe integer', 'gitlab', '!9007199254740992', null, 'Enter'],
    ['GitHub PR marker', 'github', '#8', 8, 'Enter'],
    ['GitHub PR URL', 'github', 'https://github.com/team/app/pull/8', 8, 'click'],
    ['GitHub issue URL', 'github', 'https://github.com/team/app/issues/8', null, 'Enter']
  ]) {
    await page.reload()
    await page.setContent('<!doctype html><meta charset="utf-8"><style>body{padding:10px 18px;margin:0;background:#171717}*{caret-color:transparent!important}</style><div id="root"></div>')
    await page.addScriptTag({content:bundle.outputFiles[0].text})
    await page.evaluate(p=>window.mount(p),provider)
    const labels=await page.evaluate(()=>window.labels)
    assert.deepEqual(labels,['App #8','App !8'])
    const field=page.locator('input')
    const marker=provider==='gitlab' && input==='#8'?labels[0]:input==='!8'?labels[1]:null
    if (marker) await field.pressSequentially(marker.split(' ').at(-1))
    else await field.fill(input)
    assert.equal(await field.inputValue(),input)
    const button=page.getByRole('button',{name:/^Link/})
    await button.waitFor()
    await page.waitForTimeout(100)
    const label=await button.getAttribute('aria-label') || await button.innerText()
    const enabled=await button.isEnabled()
    assert.equal(enabled,link!==null,name)
    if (name==='issue marker') await page.screenshot({path:join(out,mode+'.png')})
    if (name==='MR marker') await page.screenshot({path:join(out,mode+'-control.png')})
    if (action==='click') {
      if (enabled) await button.click()
      else {
        const rect=await button.boundingBox()
        await page.mouse.click(rect.x+rect.width/2,rect.y+rect.height/2)
      }
    } else await field.press('Enter')
    if (enabled) await page.waitForFunction(()=>window.done)
    else await page.waitForTimeout(100)
    const {calls,reads,done}=await page.evaluate(()=>({calls:window.calls,reads:window.reads,done:window.done}))
    const writes=calls.filter(c=>c.method==='worktree.set')
    const key=provider==='github'?'linkedPR':'linkedGitLabMR'
    assert.equal(done,enabled)
    if (enabled) {
      assert.deepEqual(writes,[{method:'worktree.set',params:{worktree:'id:current',[key]:link}}])
      assert.equal(reads.at(-1).params[provider==='github'?'linkedPRNumber':key],link)
    } else {
      assert.deepEqual(calls,[])
      assert.deepEqual(reads,[])
    }
    console.log(name,label,enabled,action,writes.length)
    rows.push({name,provider,input,taskLabel:marker,label,enabled,action,writes,refresh:reads.at(-1)?.params??null})
  }
  assert.deepEqual(errors,[])
} finally {await browser.close()}

// Re-run submissions through the host handler and metadata merge in memory.
const {WORKTREE_SET_METHOD: rpc} = require('./src/main/runtime/rpc/methods/workspaces/worktree-set-method.ts')
const {mergeWorktreeMetaForWrite} = require('./src/main/persistence/loading-store/worktree-metadata/worktree-meta-write-normalization.ts')
for (const row of rows) {
  if (!row.writes.length) continue
  let metadata
  const runtime = {parts:{
    commands:{getUIState:()=>({workspaceStatuses:[]})},
    workspaces:{async updateManagedWorktreeMeta(id,updates) {
      assert.equal(id,'id:current')
      const defined = Object.fromEntries(Object.entries(updates).filter(([,v])=>v!==undefined))
      metadata = mergeWorktreeMetaForWrite(undefined,defined)
      return {id, ...metadata}
    }}
  }}
  const [{params,method}]=row.writes
  assert.equal(rpc.name,method)
  await rpc.handler(rpc.params.parse(params),{runtime})
  const {linkedPR,linkedGitLabMR,linkedGitLabIssue,linkedItems}=metadata
  row.normalized={linkedPR,linkedGitLabMR,linkedGitLabIssue,linkedItems}
  assert.deepEqual(linkedItems,[{provider:row.provider,type:row.provider==='github'?'pr':'mr',number:8}])
  assert.equal(row.provider==='github'?linkedPR:linkedGitLabMR,8)
}
const summary={cases:rows.length,linked:rows.filter(x=>x.enabled).length,blocked:rows.filter(x=>!x.enabled).length}
console.log({mode,blob,version,summary})
writeFileSync(join(out,mode+'.json'),JSON.stringify({mode,source,blob,version,summary,rows},null,2)+'\n')
