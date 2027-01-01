// Run at the Orca repo root with Node 24 and the repo's zod dependency.
// ORCA_BACKGROUND_LAUNCH=1 timeout 15 node --experimental-transform-types /path/to/host.mjs
// Fixtures replace glab, project discovery, translation and the RPC transport. No shell or network.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const file = (path) => pathToFileURL(resolve(path)).href
const require = createRequire(file('package.json'))
const zod = file(require.resolve('zod').replace(/index\.cjs$/, 'index.js'))
const project = { host: 'gitlab.example.org', path: 'org/a' }
const stubs = {
  'mobile-i18n': 'export const translate = (key, message) => message',
  'glab-exec-file': 'export const glabExecFileAsync = args => globalThis.fixtureGlab(args)',
  'gitlab-known-host-probe': 'export const getGlabKnownHosts = async () => ["gitlab.example.org"]',
  'gitlab-issue-source-resolution':
    'export const resolveIssueSource = async () => ({source:' + JSON.stringify(project) + '})',
  'gitlab-project-ref-resolution': `
    export const glabHostnameArgs = project => ['--hostname', project.host]
    export const glabProjectExecOptions = () => ({})
    export const glabRepoExecOptions = null, getProjectRef = null`,
  'glab-host-trust': 'export const resolveAuthorizedGlabProjectRef = null',
  'glab-remote-web-origin': 'export const resolveGitLabRemoteProjectPath = null',
  'gitlab-auth-and-rate-limit': 'export const readGlabViewer = null',
  'task-repository-eligibility': 'export const isTaskRepositoryIneligible = null'
}
registerHooks({
  resolve(id, context, next) {
    if (id === 'zod') return { url: zod, shortCircuit: true }
    const stub = stubs[id.split('/').at(-1)]
    if (stub) return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
    if (id.startsWith('#shared/')) id = file('src/shared/' + id.slice(8))
    if (id.startsWith('.') || id.startsWith('file:')) {
      for (const suffix of ['.ts', '/index.ts']) {
        const url = new URL(id + suffix, context.parentURL)
        if (existsSync(url)) return { url: url.href, shortCircuit: true }
      }
    }
    return next(id, context)
  }
})

const { listWorkItems } = await import(file('src/main/gitlab/work-items/work-item-queries.ts'))
const issue = {
  iid: 8,
  title: 'Restore build cache on Linux',
  state: 'opened',
  updated_at: '2026-12-30T11:00:00Z',
  web_url: 'https://gitlab.example.org/org/a/-/issues/8'
}
const mr = {
  ...issue,
  title: 'Update Linux workflow',
  web_url: 'https://gitlab.example.org/org/a/-/merge_requests/8',
  source_branch: 'linux',
  target_branch: 'main'
}
const data = {}
for (const query of ['#8', '!8']) {
  const requests = []
  globalThis.fixtureGlab = async (args) => {
    const path = args.at(-1)
    requests.push(path)
    const issues = path.includes('/issues?')
    const matches = (issues ? '#' : '!') === query[0]
    if (matches) assert.match(path, /&iids\[\]=8$/)
    else assert.ok(path.endsWith('&search=' + encodeURIComponent(query)))
    const rows = matches ? [issues ? issue : mr] : []
    return {
      stdout: (issues ? '' : 'HTTP/1.1 200 OK\r\nX-Total: ' + rows.length + '\r\nX-Total-Pages: 1\r\n\r\n') + JSON.stringify(rows)
    }
  }
  const result = await listWorkItems('/fixture', 'opened', 1, 50, undefined, query)
  assert.equal(requests.length, 2)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].number, 8)
  assert.equal(result.items[0].type, query === '#8' ? 'issue' : 'mr')
  data[query] = { requests, result }
}
console.log(JSON.stringify(data, null, 2))
