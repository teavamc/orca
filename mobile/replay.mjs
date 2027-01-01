// Run from an Orca checkout with the root and mobile lockfiles installed.
// Usage: node replay.mjs output-directory before|after. Set VIDEO=1 to record the switch and GitLab search sequences.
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
  ListGroup: "export * from './src/components/list/ListRow'",
};
const {execFileSync}=require('node:child_process')
const host=JSON.parse(execFileSync(process.execPath, ['--experimental-transform-types',new URL('./host.mjs',import.meta.url).pathname],{encoding:'utf8'}))
writeFileSync(join(out,'host.json'),JSON.stringify(host,null,2)+'\n')
const app = `
  import {createRoot} from 'react-dom/client'
  import {SmartWorkspaceSourceDrawer} from './src/new-workspace/source-selection/presentation/SmartWorkspaceSourceDrawer'
  import {formHostRepos} from './src/new-workspace/creation/modal/new-workspace-form-host'
  import {createGitLabTask} from './src/tasks/item-detail/mobile-tasks-item-mapping'
  import {launcherAddMenu} from './src/new-workspace/launcher/launcher-add-menu'
  import {filterAvailableTaskProviders, normalizeVisibleTaskProviders} from '#shared/work-items/task-providers'
  const host=${JSON.stringify(host)}
  const projects = [
    {id:'alpha',displayName:'Alpha',gitRemoteIdentity:{remoteUrl:'https://gitlab.example.org/org/a.git'}},
    {id:'beta',displayName:'Beta',gitRemoteIdentity:{remoteUrl:'https://github.com/org/beta.git'}}
  ]
  const {pasteRepos:repos}=formHostRepos(projects,undefined)
  window.tokens=Object.values(host).map(({result})=>createGitLabTask(projects[0],result.items[0]).subtitle.split(' ').at(-1))
  window.calls=[];window.events=[];window.selected=[]
  const githubItem=(repo,number,type='issue')=>({id:type+'-'+number,type,number,labels:[],title:'Retry build',state:'open',
    url:'https://github.com/org/'+repo+'/'+(type==='pr'?'pull':'issues')+'/'+number})
  const client={async sendRequest(method,params){
    window.calls.push({method,params})
    window.events.push('start '+method)
    let result
    if(method==='gitlab.listWorkItems') result=host[params.query]?.result??{items:[]}
    else if(method==='github.listWorkItems') result={items:[]}
    else if(method==='github.workItem'){
      if(window.hold) await new Promise(resolve=>window.release=resolve)
      result=window.hold?null:githubItem('alpha',params.number)
    }
    else if(method==='github.workItemByOwnerRepo') result=githubItem(params.ownerRepo,params.number,params.type)
    else if(method==='gitlab.workItemByPath') result=host['#8'].result.items[0]
    else if(method==='linear.searchIssues'||method==='linear.listIssues') result=[]
    else if(method==='repo.searchRefs') result={refs:[]}
    else {window.events.push('unexpected '+method);throw Error(method)}
    window.events.push('reply '+method)
    return {ok:true,result}
  }}
  const composer={
    handleSmartGitHubItemSelect:item=>window.selected.push({provider:'github',item}),
    handleSmartGitLabItemSelect:item=>window.selected.push({provider:'gitlab',item})
  }
  const root=createRoot(document.getElementById('root'))
  window.openDrawer=({hidden=false,add=false,hold=false,linear=false,githubRepo=false})=>{
    if(githubRepo) repos[0].slug={owner:'org',repo:'alpha'}
    window.hold=hold
    const visible=normalizeVisibleTaskProviders([...(hidden?[]:['github']),'gitlab',...(linear?['linear']:[])])
    const providers=filterAvailableTaskProviders(visible,{gitlabInstalled:true,linearConnected:linear})
    const availability={tasksSupported:true,textOnly:false,hasRepo:true,githubAvailable:providers.includes('github'),
      gitlabAvailable:providers.includes('gitlab'),linearAvailable:providers.includes('linear'),jiraAvailable:false}
    const render=page=>root.render(<SmartWorkspaceSourceDrawer
      visible page={page} client={client} repoId="alpha" repos={repos} composer={composer} sshReady
      availability={availability} onRepoChange={repo=>window.chosenRepo=repo}
      onClose={reason=>{window.closeReason=reason;root.unmount()}}/>)
    if(add) launcherAddMenu({t:(_k,t)=>t,sourceAvailability:availability,composer,selectedRepo:projects[0],
      bots:{},groupPick:{},openSource:render},false).flat().find(a=>a.id==='gitlab').onPress()
    else render()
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
const after=process.argv[3]==="after"
const verdicts=[]
const github='https://github.com/org/beta/issues/8'
const gitlab='https://gitlab.example.org/org/a/-/issues/8'
const errors=[]
const tests=[
  ['tab',{hold:true},'GitLab','#8'],
  ['add',{hold:true,hidden:true,add:true},null,'#8'],
  ['smart-hidden',{hold:true,hidden:true},null,'#8'],
  ['switch',{},'GitHub',github],
  ['github-hidden',{hidden:true},null,github],
  ['linear',{linear:true},'Linear','#8'],
  ['gitlab-in-github',{githubRepo:true},'GitHub',gitlab],
  ['mr',{},'GitLab','!8'],
  ['gitlab-link',{},'GitLab',gitlab],
  ['github-number',{githubRepo:true},'GitHub','#8'],
  ['smart',{githubRepo:true},null,'#8'],
  ['branch',{},'Branch','#8'],
  ['fresh',{},'GitHub',github]
]
try{
  for(const [test,options,tab,query] of tests){
    const record=process.env.VIDEO==='1' && ['switch','tab'].includes(test)
    const page=await browser.newPage({
      viewport:{width:412,height:460},deviceScaleFactor:2,locale:'en-US',colorScheme:'dark',offline:true,
      ...(record?{recordVideo:{dir:out,size:{width:412,height:460}}}:{})
    })
    page.setDefaultTimeout(4000)
    page.on('pageerror',error=>{console.error(error.message); errors.push(error.message)})
    const video=page.video()
    await page.setContent('<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#171717}*{caret-color:transparent!important}</style><div id="root"></div>')
    await page.addScriptTag({content:bundle.outputFiles[0].text})
    await page.evaluate(opts=>window.openDrawer(opts),options)
    const input=page.locator('input')
    const pickTab=name=>page.getByRole('tab',{name,exact:true}).click()
    const exact=title=>page.getByText(title,{exact:true})
    const prompt=exact('Switch to Beta')
    const issue=exact(host['#8'].result.items[0].title)
    const mr=exact(host['!8'].result.items[0].title)
    if(tab)await pickTab(tab)
    assert.deepEqual(await page.evaluate(()=>window.tokens),['#8','!8'])
    if(options.add)await page.getByText(/^GitLab issues and MRs/).waitFor()
    await input.fill(query)
    await page.waitForFunction(q=>window.calls.some(c=>c.params.query===q),query)
    const sample=async name=>{
      await page.waitForTimeout(560)
      const snapshot=await page.evaluate(()=>({events:[...window.events],text:document.body.innerText,spinners:document.querySelectorAll('[role=progressbar]').length}))
      if(['tab','add','switch','fresh','mr'].includes(test))await page.screenshot({path:join(out,name+'.png')})
      return snapshot
    }
    let observed
    if(options.hold){
      observed=await sample(test)
      assert.equal(observed.events.includes('reply gitlab.listWorkItems'),true)
      assert.equal(observed.events.includes('reply github.workItem'),false)
      assert.equal(await issue.isVisible(),after)
      if(record)await page.waitForTimeout(850)
      await page.evaluate(()=>window.release?.())
      await issue.click()
    }else if(test==='switch'||test==='fresh'){
      await prompt.waitFor()
      if(test==='switch'){
        await page.waitForTimeout(500)
        await pickTab('GitLab')
        await page.waitForFunction(q=>window.calls.some(c=>c.method==='gitlab.listWorkItems'&&c.params.query===q),query)
      }
      observed=await sample(test)
      assert.equal(await prompt.isVisible(),!after||test==='fresh')
      if(test==='switch'&&after){
        await pickTab('GitHub')
        await prompt.waitFor()
      }
      await prompt.click()
    }else{
      observed=await sample(test)
      if(test==='github-hidden')assert.equal(await prompt.isVisible(),!after)
      if(test==='mr')await mr.click()
      if(test==='gitlab-link')await issue.click()
      if(test==='github-number'||test==='smart')await exact('Retry build').click()
    }
    const trace=await page.evaluate(()=>({calls:window.calls,events:window.events,selected:window.selected,repo:window.chosenRepo,closed:window.closeReason}))
    const count=name=>trace.calls.filter(c=>c.method===name).length
    assert.equal(trace.events.some(t=>t.startsWith('unexpected')),false)
    const ghNumber=test==='github-number'||test==='smart'||(!after&&(options.hold||test==='linear'))
    assert.equal(count('github.workItem'),ghNumber?1:0)
    assert.equal(count('gitlab.workItemByPath'),test==='gitlab-link'||(!after&&test==='gitlab-in-github')?1:0)
    assert.equal(count('github.workItemByOwnerRepo'),test==='switch'||test==='fresh'?1:0)
    const selected=trace.selected[0]
    if(!['github-hidden','linear','gitlab-in-github','branch'].includes(test)){
      assert.equal(trace.closed,'source')
      assert.equal(trace.selected.length,1)
      assert.equal(selected.item.number,8)
      assert.equal(selected.item.type,test==='mr'?'mr':'issue')
      assert.equal(selected.provider,options.hold||test==='mr'||test==='gitlab-link'?'gitlab':'github')
      assert.equal(selected.item.repoId,test==='switch'||test==='fresh'?'beta':'alpha')
    }else assert.equal(trace.selected.length,0)
    const entry={test,query,githubNumberRequests:count('github.workItem'),gitlabPathRequests:count('gitlab.workItemByPath'),switchShown:observed.text.includes('Switch to Beta'),issueShown:observed.text.includes(host['#8'].result.items[0].title),selected:selected?.provider??null}
    verdicts.push(entry)
    console.log(JSON.stringify(entry))
    writeFileSync(join(out,test+'.json'),JSON.stringify({observed,...trace},null,2)+'\n')
    await page.close()
    if(video){
      const {renameSync}=await import('node:fs')
      renameSync(await video.path(),join(out,test+'.webm'))
    }
  }
  assert.deepEqual(errors,[])
  writeFileSync(join(out,'summary.json'),JSON.stringify(verdicts,null,2)+'\n')
}finally{await browser.close()}
