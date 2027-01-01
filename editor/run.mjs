import { createRequire } from 'node:module'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
const req = createRequire(resolve('package.json'))
const { chromium } = req('playwright')
const { build } = req('esbuild')
const out = resolve(dirname(fileURLToPath(import.meta.url)), process.argv[2])
mkdirSync(out, { recursive: true })
const source = `
import { Editor } from '@tiptap/core'
import { createRichMarkdownEditorCodec } from './document/rich-markdown-source-transport'
import { createRichMarkdownExtensions } from './schema/rich-markdown-extensions'
const live = {}
window.mount = (id,content='')=>{
  live[id]?.destroy()
  const codec=createRichMarkdownEditorCodec()
  live[id]=new Editor({element:document.getElementById(id),content,contentType:'markdown',extensions:createRichMarkdownExtensions({codec})})
}
window.read = (id)=>{
  const editor=live[id]
  const img=document.querySelector('#'+id+' img[src]')
  return {source:editor.getMarkdown().trimEnd(),nodes:editor.state.doc.firstChild.toJSON().content, width:img?.naturalWidth}
}
window.mount('typed')
window.mount('control')
`
const stubs = {
  'connection-context': 'getConnectionId',
  'pierre-highlights-loader':
    'isPierreHighlightsReady subscribePierreHighlightsReady ensurePierreHighlightsLoaded',
  useLocalImageSrc: 'acquireLocalImageSrcLease loadLocalImageSrc',
  'local-image-src-cache': 'subscribeToLocalImageCacheInvalidation',
  'local-file-access': 'documentResourceAccess',
  'rich-markdown-image-error-link': 'attachRichMarkdownImageErrorLink',
  RichMarkdownCodeBlock: 'RichMarkdownCodeBlock'
}
const bundle = await build({
  stdin: {
    contents: source,
    resolveDir: resolve('src/renderer/src/components/editor/rich-markdown')
  },
  platform: 'browser',
  bundle: true,
  write: false,
  tsconfig: 'config/tsconfig.web.json',
  loader: { '.wasm': 'empty', '.png': 'empty' },
  logLevel: 'error',
  define: {
    'import.meta.env': '{}',
    'process.env.NODE_ENV': '"production"',
    'import.meta.env.DEV': 'false'
  },
  plugins: [
    {
      name: 'offline',
      setup(b) {
        b.onResolve({ filter: /.*/ }, ({ path }) => {
          const id = path.split('/').pop()
          if (stubs[id]) return { namespace: 'stub', path: id }
        })
        b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({
          contents: stubs[path]
            .split(' ')
            .map((n) => 'export const ' + n + '=()=>()=>{}')
            .join('\n')
        }))
      }
    }
  ]
})
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true
})
try {
  const page = await browser.newPage({
    viewport: { width: 750, height: 494 },
    ...(process.env.VIDEO ? { recordVideo: { dir: out, size: { width: 750, height: 494 } } } : {})
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><meta charset="utf-8"><style>
      body{margin:26px;background:#eef1f5;color:#152539;font:16px Arial}header{font-size:20px;font-weight:bold;margin-bottom:18px}
      section{background:white;border:1px solid #d3dae5;border-radius:9px;padding:12px 16px;margin-bottom:12px}
      h4{color:#45607a;margin:0 0 12px}code{float:right;font-size:14px;color:#304c6a}p{margin:0}img{vertical-align:middle}.tiptap{outline:0; min-height:70px}
      </style><header>Orca Markdown input · rich editor fixture</header>
      <section><code>![plot](chart(1).svg)</code><h4>Typed one key at a time</h4><div id="typed"></div></section>
      <section><code>![plot](chart(1).svg)</code><h4>Same Markdown parsed again</h4><div id="parsed"></div></section>
      <section><code>![plot](chart-1.svg)</code><h4>Control typed one key at a time</h4><div id="control"></div></section></html>`
      })
    if (['/chart(1).svg', '/chart-1.svg'].includes(url.pathname))
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="156" height="64"><rect width="156" height="64" rx="5" fill="#ddeef9"/><path d="M10 50L35 34 53 40 90 17 105 29 145 10" fill="none" stroke="#196ba1" stroke-width="4"/></svg>'
      })
    return route.fulfill({ status: 404, body: '' })
  })
  page.on('pageerror', (e) => console.error(e.message))
  await page.goto('https://fixture.invalid/')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.locator('#typed .tiptap').pressSequentially('![plot](chart(1).svg)', { delay: 55 })
  await page.evaluate(() => {
    window.mount('parsed', window.read('typed').source)
  })
  await page.locator('#control .tiptap').pressSequentially('![plot](chart-1.svg)', { delay: 35 })
  await page.locator('header').click()
  await page.waitForFunction(() => [...document.images].every((img) => img.complete))
  const records = await page.evaluate(() =>
    ['typed', 'parsed', 'control'].map((id) => window.read(id))
  )
  await page.screenshot({ path: resolve(out, 'keyboard.png') })
  const check = page.locator('#typed .tiptap')
  const input = async (text) => {
    await page.evaluate(() => window.mount('typed'))
    await check.pressSequentially(text)
    await page.waitForFunction(() => [...document.images].every((img) => img.complete))
    return page.evaluate(() => window.read('typed'))
  }
  const extra = {}
  for (const [key, text] of Object.entries({
    escapeClose: '![plot](part\\)two.png)',
    escapeOpen: '![plot](part\\(two.png)',
    angle: '![plot](<part(1.svg>)',
    title: '![plot](chart(1).svg "Plot")',
    codeAlt: '![`[`](x.png)',
    emptyAlt: '![](chart(1).svg)',
    escapedClosePartial: '![plot](part\\)',
    anglePartial: '![plot](<chart(1)'
  }))
    extra[key] = await input(text)
  const cases = []
  for (const file of [
    'chart(1).svg',
    'plot((x)).png',
    'dir(a)/chart(b).svg',
    'chart-1.svg',
    'chart%281%29.svg',
    'x.png',
    'https://fixture.invalid/chart(1).svg'
  ]) {
    const text = '![plot](' + file + ')'
    const actual = await input(text)
    const reopened = await page.evaluate((s) => {
      window.mount('parsed', s)
      return window.read('parsed').nodes
    }, actual.source)
    const correct = actual.nodes.length === 1 && actual.nodes[0].attrs?.src === file
    cases.push({ text, actual, correct, reopened })
  }
  const partial = await input('![plot](chart(1)')
  await check.pressSequentially('.svg)')
  await check.press('Backspace')
  const undo = await page.evaluate(() => window.read('typed'))
  const results = {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    chromium: browser.version(),
    node: process.version,
    records,
    cases,
    partial,
    undo,
    extra
  }
  writeFileSync(resolve(out, 'results.json'), JSON.stringify(results, null, 2) + '\n')
  console.log(
    records,
    cases.map((c) => [c.text, c.correct]),
    partial,
    undo
  )
  const clip = page.video()
  await page.close()
  if (clip) {
    await clip.saveAs(resolve(out, 'typing.webm'))
    await clip.delete()
  }
  for (const c of cases) {
    assert.equal(c.actual.source, c.text)
    assert.equal(c.reopened.length, 1)
    assert.equal(c.reopened[0].attrs.src, c.text.slice(8, -1))
    assert.ok(c.correct, c.text)
  }
  assert.deepEqual(
    records.map((x) => x.width),
    [156, 156, 156]
  )
  assert.equal(partial.nodes[0].text, '![plot](chart(1)')
  assert.equal(undo.nodes[0].text, '![plot](chart(1).svg)')
  assert.equal(extra.escapedClosePartial.nodes[0].type, 'text')
  assert.equal(extra.anglePartial.nodes[0].type, 'text')
  assert.equal(extra.emptyAlt.nodes[0].attrs.src, 'chart(1).svg')
  assert.equal(extra.title.nodes[0].attrs.title, 'Plot')
  assert.equal(extra.codeAlt.nodes[0].attrs.alt, '`[`')
} finally {
  await browser.close()
}
