// Run from an Orca checkout with the root and mobile lockfiles installed.
// Usage: node replay.mjs output-directory before|after. Set VIDEO=1 to record the Cancel sequence.
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const require = createRequire(resolve("package.json"));
const { chromium } = require("playwright");
const esbuild = require("esbuild");
const out = resolve(process.argv[2] || ".");
mkdirSync(out, { recursive: true });
const mocks = {
  BottomDrawer: `export function BottomDrawer({children,visible}) {if(!visible)return null;return <div style={{display:'flex',flexDirection:'column',height:'100vh',boxSizing:'border-box',padding:'16px 16px 6px',background:'#171717'}}>{children}</div>}`,
  SheetHeader: `export function SheetHeader({title,trailing}) {return <div style={{padding:'8px 0 12px',font:'600 17px Arial',textAlign:'center',color:'#fafafa'}}>{title}<span style={{float:'right',fontSize:15}}>{trailing.label}</span></div>}`,
  "react-native-svg": "export default 'svg'; export const Path='path'",
  "mobile-i18n": `export const getMobileUiLocale=()=>'en';export const translate=(key,fallback,opts)=>fallback.replace(/{{(\\w+)}}/g,(_,k)=>opts[k])`,
  "use-mobile-translation": `const translate=(key,fallback,opts)=>fallback.replace(/{{(\\w+)}}/g,(_,k)=>opts[k]); export const useMobileUiLocale=()=>'en';export const useMobileTranslation=()=>translate`,
  haptics: "export const triggerMediumImpact=()=>{},triggerSelection=()=>{}",
  WaitSpinner: "export const WaitSpinner=()=>null",
  ListGroup: "export * from './src/components/list/ListRow'",
};
const app = `
  import {createRoot} from 'react-dom/client'
  import {SmartWorkspaceSourceDrawer} from './src/new-workspace/source-selection/presentation/SmartWorkspaceSourceDrawer'
  import {formHostRepos} from './src/new-workspace/creation/modal/new-workspace-form-host'
  const {pasteRepos:repos}=formHostRepos(['Alpha','Beta'].map(displayName=>({
    displayName,id:displayName.toLowerCase(),
    gitRemoteIdentity:{remoteUrl:'https://github.com/org/'+displayName.toLowerCase()+'.git'}
  })),undefined)
  window.calls=[]
  const client={async sendRequest(method,params){
    window.calls.push({method,params})
    if(method==='github.listWorkItems'){
      if(window.delayList) await new Promise(r=>window.finishList=r)
      return {ok:true,result:{items:[]}}
    }
    if(method==='github.workItemByOwnerRepo'){
      if(window.delayExact) await new Promise(r=>window.finishExact=r)
      if(window.fail)throw new Error('timeout')
      return {ok:true,result:{id:'issue-'+params.number,type:params.type,number:params.number,
        labels:[],title:'Broken build',url:'https://github.com/org/beta/'+(params.type==='pr'?'pull':'issues')+'/'+params.number,state:'OPEN'}}
    }
    return {ok:true,result:{refs:[]}}
  }}
  const composer={handleSmartGitHubItemSelect:item=>window.selected.push(item)};window.selected=[]
  const root=createRoot(document.getElementById('root'))
  window.showDrawer=(visible=true,issues=false)=>root.render(<SmartWorkspaceSourceDrawer
    visible={visible} page={issues?{mode:'github',githubType:'issue',title:'GitHub issues'}:undefined} client={client} repoId="alpha" repos={repos} composer={composer} sshReady
    availability={{tasksSupported:true,hasRepo:true,githubAvailable:true}}
    onRepoChange={repo=>window.chosenRepo=repo} onClose={reason=>{window.closeReason=reason;window.showDrawer(false)}}/>)
  window.showDrawer()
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
const after=process.argv[3]==="after"
const verdicts=[]
const issue="https://github.com/org/beta/issues/8"
const other="https://github.com/org/beta/issues/9"
const pr="https://github.com/org/beta/pull/8"
const errors=[]
try {
  for(const test of ["cancel","timeout","rapid","reopen","pr","unchanged","fresh","different","late","during-refresh"]){
    const record=process.env.VIDEO==="1" && test==="cancel"
    const page=await browser.newPage({
      viewport:{width:412,height:460},deviceScaleFactor:2,locale:"en-US",colorScheme:"dark",offline:true,
      ...(record?{recordVideo:{dir:out,size:{width:412,height:460}}}:{})
    })
    page.setDefaultTimeout(5000)
    page.on("pageerror",error=>errors.push(error.message))
    const video=page.video()
    await page.setContent('<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#171717}*{caret-color:transparent!important}</style><div id="root"></div>')
    await page.addScriptTag({content:bundle.outputFiles[0].text})
    const input=page.locator("input")
    const prompt=page.getByText("Switch to Beta",{exact:true})
    const cancel=page.getByText("Cancel",{exact:true})
    const initial=test==="pr"?pr:issue
    const paste=async(url)=>{
      const start=await page.evaluate(()=>window.calls.length)
      await input.fill(url)
      await page.waitForFunction(({start,url})=>window.calls.slice(start).some(
        c=>c.method==="github.listWorkItems" && c.params.query===url.trim()),{start,url})
      await page.waitForTimeout(170)
    }
    await page.getByRole("tab",{name:"GitHub"}).click()
    await paste(initial)
    await prompt.waitFor()
    if(test==="cancel"){
      await page.screenshot({path:join(out,"initial.png")})
      await page.waitForTimeout(600)
    }
    let choose=8
    if(test==="fresh"){
      await prompt.click()
    } else if(test==="late"){
      await page.evaluate(()=>window.delayExact=true)
      await prompt.click()
      await page.waitForFunction(()=>typeof window.finishExact==="function")
      await paste(other)
      await prompt.waitFor()
      await page.evaluate(()=>{window.delayExact=false;window.finishExact()})
      await page.waitForTimeout(130)
      assert.equal(await page.evaluate(()=>window.selected.length),0)
      await prompt.click()
      choose=9
    } else if(test==="during-refresh"){
      await page.evaluate(()=>window.delayList=true)
      await input.fill(initial+" ")
      await page.waitForFunction(()=>typeof window.finishList==="function")
      await cancel.click()
      await prompt.waitFor({state:"hidden"})
      await page.evaluate(()=>window.finishList())
      await page.waitForTimeout(200)
      choose=null
    } else {
      if(test==="timeout"){
        await page.evaluate(()=>window.fail=true)
        await prompt.click()
        await prompt.waitFor({state:"hidden"})
        await page.evaluate(()=>window.fail=false)
      } else await cancel.click()
      await prompt.waitFor({state:"hidden"})
      if(test==="cancel")await page.waitForTimeout(520)
      if(test==="reopen"){
        await page.evaluate(()=>window.showDrawer(false))
        await input.waitFor({state:"hidden"})
        await page.evaluate(()=>window.showDrawer(true,true))
        await page.getByText(/^GitHub issues/).waitFor()
        assert.equal(await input.inputValue(),"")
      } else if(test==="rapid") {
        await input.fill("")
      } else if(test==="unchanged"){
        await paste(initial+" ")
        assert.equal(await prompt.count(),0)
        choose=null
      } else if(test!=="different") {
        await paste("")
        if(test==="cancel")await page.waitForTimeout(290)
      }
      if(test==="different"){
        await paste(other)
        await prompt.click()
        choose=9
      } else if(test!=="unchanged"){
        await paste(initial)
        if(test==="cancel"||test==="timeout"||test==="reopen")await page.screenshot({path:join(out,test+".png")})
        if(test==="cancel")await page.waitForTimeout(950)
        if(test==="rapid")assert.equal(await page.evaluate(()=>window.calls.some(c=>c.params.query==="")),false)
        if(after){await prompt.waitFor();await prompt.click()}
        else {assert.equal(await prompt.count(),0);choose=null}
      }
    }
    if(choose!==null)await page.waitForFunction(()=>window.closeReason==="source")
    const trace=await page.evaluate(()=>({calls:window.calls,selected:window.selected,repo:window.chosenRepo,closed:window.closeReason}))
    const shown=await prompt.count()>0
    assert.equal(trace.selected.length,choose===null?0:1)
    if(choose!==null){
      assert.equal(trace.repo,"beta")
      assert.equal(trace.selected[0].repoId,"beta")
      assert.equal(trace.selected[0].number,choose)
      assert.equal(trace.selected[0].type,test==="pr"?"pr":"issue")
    }
    if(test==="during-refresh" && after)assert.equal(shown,false)
    const numbers=trace.calls.filter(c=>c.method==="github.workItemByOwnerRepo").map(c=>c.params.number)
    assert.deepEqual(numbers,[...(test==="timeout"||test==="late"?[8]:[]),...(choose?[choose]:[])])
    const entry={test,exactLookups:numbers,selected:trace.selected[0]?.number??null,promptAtEnd:shown}
    verdicts.push(entry)
    console.log(JSON.stringify(entry))
    writeFileSync(join(out,test+".json"),JSON.stringify(trace,null,2)+"\n")
    await page.close()
    if(video){
      const {renameSync}=await import('node:fs')
      renameSync(await video.path(),join(out,"cancel.webm"))
    }
  }
  assert.deepEqual(errors,[])
  writeFileSync(join(out,"summary.json"),JSON.stringify(verdicts,null,2)+"\n")
}finally{await browser.close()}
