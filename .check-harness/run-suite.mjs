#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createRequire } from 'node:module'
import { connectInspector } from './inspector.mjs'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PW_CORE_PATH || 'playwright-core')

const IS_LINUX = process.platform === 'linux'
const IS_MAC = process.platform === 'darwin'
const IS_WIN = process.platform === 'win32'

const WORK_DIR = path.resolve(process.env.CHECK_WORK_DIR || (IS_WIN ? 'C:\\work\\orca-check' : '/tmp/orca-check'))
const BIN_DIR = path.resolve(process.env.CHECK_BIN_DIR || path.join(WORK_DIR, 'bin'))
const OUT_DIR = path.resolve(process.env.CHECK_OUT_DIR || path.join(WORK_DIR, 'results'))
const HARNESS_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const ELECTRON_BIN = path.resolve(process.env.CHECK_ELECTRON_BIN || '')
const ASAR_PATH = path.resolve(process.env.CHECK_ASAR_PATH || '')
const TERM_HOST_BIN = process.env.CHECK_TERM_HOST_BIN || ''
const TERM_HOST_SHA = process.env.CHECK_TERM_HOST_SHA || ''
const KEYCHAIN_PATH = process.env.CHECK_MAC_KEYCHAIN || ''
const BUILD_LABEL = process.env.CHECK_BUILD_LABEL || 'hourly'
const CRED_TOOL = path.join(BIN_DIR, 'cred-tool.exe')

fs.mkdirSync(OUT_DIR, { recursive: true })
const driverLogPath = path.join(OUT_DIR, 'driver.log')

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  console.log(line)
  try {
    fs.appendFileSync(driverLogPath, `${line}\n`)
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseCliArgs() {
  const args = process.argv.slice(2)
  let mode = 'hourly'
  let cases = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode' && args[i + 1]) mode = args[++i]
    else if (args[i] === '--cases' && args[i + 1]) cases = args[++i].split(',').map((s) => s.trim()).filter(Boolean)
  }
  return { mode, cases }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolve(addr.port))
    })
  })
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return []
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return { raw: l }
      }
    })
}

function makeJwt(sub, email) {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({
    iss: 'https://accounts.google.com',
    sub,
    email,
    aud: 'synthetic-client',
    exp: 4102444800
  })}.synthetic_sig`
}

function makeCodexJwt(email, sub, provId) {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  return `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({
    email,
    email_verified: true,
    sub,
    iat: now - 60,
    exp: now + 86400 * 30,
    'https://api.openai.com/auth': { chatgpt_account_id: provId, chatgpt_plan_type: 'plus', chatgpt_user_id: sub, user_id: sub },
    'https://api.openai.com/profile': { email, email_verified: true }
  })}.sig`
}

function makeAgyTokenObj(tag, sub, gen = 1) {
  const email = `${tag}@example.invalid`
  return {
    auth_method: 'consumer',
    unified: false,
    email,
    token: {
      access_token: `at-acct-${tag}-g${gen}`,
      refresh_token: `rt-acct-${tag}-g${gen}`,
      token_type: 'Bearer',
      expiry: '2035-01-01T00:00:00Z'
    },
    id_token: makeJwt(sub, email)
  }
}

function parseAgyTokenRaw(rawStr) {
  if (!rawStr) return { tag: 'none', refreshToken: null }
  try {
    const p = JSON.parse(rawStr)
    const at = p?.token?.access_token || ''
    const rt = p?.token?.refresh_token || null
    const email = p?.email || ''
    let tag = 'unknown'
    if (at.includes('acct-a') || email === 'a@example.invalid') tag = 'a'
    else if (at.includes('acct-b') || email === 'b@example.invalid') tag = 'b'
    else if (at.includes('acct-c') || email === 'c@example.invalid') tag = 'c'
    else if (at.includes('acct-d') || email === 'd@example.invalid') tag = 'd'
    return { tag, refreshToken: rt, email }
  } catch {
    return { tag: 'error', refreshToken: null }
  }
}

function decodeKeychainValue(raw) {
  const s = String(raw || '').trim()
  if (s.startsWith('go-keyring-base64:')) return Buffer.from(s.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
  if (s.startsWith('go-keyring-encoded:')) return Buffer.from(s.slice('go-keyring-encoded:'.length), 'hex').toString('utf8')
  return s
}

function clearMacKeychainItems(extraServices = []) {
  if (!IS_MAC) return
  for (const acct of ['antigravity', 'antigravity-unified']) {
    const args = ['delete-generic-password', '-s', 'gemini', '-a', acct]
    if (KEYCHAIN_PATH) args.push(KEYCHAIN_PATH)
    spawnSync('/usr/bin/security', args, { stdio: 'ignore', timeout: 5000 })
  }
  for (const svc of extraServices) {
    const args = ['delete-generic-password', '-s', svc]
    if (KEYCHAIN_PATH) args.push(KEYCHAIN_PATH)
    spawnSync('/usr/bin/security', args, { stdio: 'ignore', timeout: 5000 })
  }
}

function clearWinCredMan() {
  if (!IS_WIN || !fs.existsSync(CRED_TOOL)) return { os: 'win32', clean: true }
  spawnSync(CRED_TOOL, ['delete', 'gemini:antigravity'], { stdio: 'ignore', timeout: 5000 })
  spawnSync(CRED_TOOL, ['delete', 'gemini:antigravity-unified'], { stdio: 'ignore', timeout: 5000 })
  const r = spawnSync(CRED_TOOL, ['check'], { encoding: 'utf8', timeout: 5000 })
  const txt = (r.stdout || '').trim()
  return { os: 'win32', clean: txt === 'antigravity=ABSENT antigravity-unified=ABSENT', status: txt }
}

function checkKeyringClean() {
  if (IS_MAC) {
    const args = ['find-generic-password', '-s', 'gemini', '-a', 'antigravity']
    if (KEYCHAIN_PATH) args.push(KEYCHAIN_PATH)
    const r = spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 5000 })
    return { os: 'darwin', clean: r.status === 44, exitCode: r.status }
  }
  if (IS_WIN) {
    const r = spawnSync(CRED_TOOL, ['check'], { encoding: 'utf8', timeout: 5000 })
    const txt = (r.stdout || '').trim()
    return { os: 'win32', clean: txt === 'antigravity=ABSENT antigravity-unified=ABSENT', status: txt }
  }
  return { os: 'linux', clean: true, privateGnomeKeyring: true }
}

function claudeKeychainService(configDir) {
  const suffix = crypto.createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)
  return `Claude Code-credentials-${suffix}`
}

function writeClaudeKeychain(configDir, credsJson) {
  if (!IS_MAC) return null
  const service = claudeKeychainService(configDir)
  const account = process.env.USER || 'runner'
  const kc = KEYCHAIN_PATH ? ` "${KEYCHAIN_PATH}"` : ''
  const hex = Buffer.from(credsJson, 'utf8').toString('hex')
  const input = `add-generic-password -U -s "${service}" -a "${account}" -X ${hex}${kc}\n`
  spawnSync('/usr/bin/security', ['-i'], { input, encoding: 'utf8', timeout: 5000 })
  return service
}

function inspectLiveTerminalHost(userDataDir) {
  const expectedSet = new Set(TERM_HOST_SHA.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  const live = []
  if (IS_LINUX) {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ')
        if (!cmd.includes('orca-terminal-host') || !cmd.includes(userDataDir)) continue
        const execPath = fs.readlinkSync(`/proc/${entry}/exe`)
        if (path.basename(execPath) !== 'orca-terminal-host') continue
        const sha = fs.existsSync(execPath) ? sha256File(execPath) : null
        live.push({ pid: Number(entry), execPath, sha256: sha, cmd: cmd.slice(0, 220) })
      } catch {}
    }
  } else if (IS_MAC) {
    const ps = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 8000 })
    for (const line of (ps.stdout || '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (!m) continue
      const [, pidStr, ppidStr, cmd] = m
      if (!cmd.includes('orca-terminal-host') || !cmd.includes(userDataDir)) continue
      let execPath = null
      try {
        const lsof = spawnSync('lsof', ['-a', '-p', pidStr, '-d', 'txt', '-Fn'], { encoding: 'utf8', timeout: 5000 })
        const hit = (lsof.stdout || '').split('\n').find((l) => l.startsWith('n') && l.includes('orca-terminal-host'))
        if (hit) execPath = hit.slice(1).trim()
      } catch {}
      if (!execPath) {
        const pm = /(\S*orca-terminal-host)/.exec(cmd)
        if (pm) execPath = pm[1]
      }
      if (!execPath || path.basename(execPath) !== 'orca-terminal-host') continue
      const sha = fs.existsSync(execPath) ? sha256File(execPath) : null
      live.push({ pid: Number(pidStr), ppid: Number(ppidStr), execPath, sha256: sha, cmd: cmd.slice(0, 220) })
    }
  } else if (IS_WIN) {
    const escaped = userDataDir.replaceAll("'", "''")
    const psCmd = `for ($i = 0; $i -lt 4; $i++) { $p = @(Get-CimInstance Win32_Process -Filter "Name='orca-terminal-host.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine); if ($p.Count -gt 0) { $p | ConvertTo-Json -Compress; break }; Start-Sleep -Milliseconds 500 }`
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { encoding: 'utf8', timeout: 25_000 })
    const raw = (r.stdout || '').trim()
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        const arr = Array.isArray(parsed) ? parsed : [parsed]
        for (const p of arr) {
          if (!p?.ProcessId) continue
          const execPath = p.ExecutablePath || ''
          const sha = execPath && fs.existsSync(execPath) ? sha256File(execPath) : null
          live.push({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId || 0), execPath, sha256: sha, cmd: String(p.CommandLine || '').slice(0, 220) })
        }
      } catch {}
    }
  }
  return {
    expectedBin: TERM_HOST_BIN,
    expectedSha256: TERM_HOST_SHA,
    live,
    verified: live.length > 0 && live.every((p) => p.sha256 && expectedSet.has(p.sha256.toLowerCase()))
  }
}

let savedKeyringProof = false

class AppCase {
  constructor(caseId, opts = {}) {
    this.caseId = caseId
    this.opts = opts
    this.runDir = path.join(WORK_DIR, 'cases', `${caseId}-${Date.now().toString(36)}`)
    fs.mkdirSync(this.runDir, { recursive: true })
    this.runDir = fs.realpathSync(this.runDir)
    this.homeDir = IS_MAC ? process.env.HOME || this.runDir : path.join(this.runDir, 'home')
    this.userData = path.join(this.runDir, 'userData')
    this.repoDir = path.join(this.runDir, 'repo')
    this.wsDir = path.join(this.runDir, 'workspaces')
    this.tmpDir = path.join(this.runDir, 'tmp')
    this.xdgRuntime = IS_LINUX ? fs.mkdtempSync('/tmp/xr-') : path.join(this.runDir, 'xdg-runtime')
    this.emptyGitConfig = path.join(this.runDir, 'empty.gitconfig')
    this.agyLogPath = path.join(this.runDir, 'agy-events.jsonl')
    this.codexLogPath = path.join(this.runDir, 'codex-events.jsonl')
    this.claudeLogPath = path.join(this.runDir, 'claude-events.jsonl')
    this.inspectorLogPath = path.join(this.runDir, 'inspector-events.jsonl')
    this.scenarioPath = path.join(this.runDir, 'agy-scenario.json')
    this.appLogPath = path.join(this.runDir, 'app.log')
    this.sinkLogPath = path.join(this.runDir, 'sink.log')
    this.keyringLogPath = path.join(this.runDir, 'keyring-daemon.log')
    this.claudeServices = []
    this.child = null
    this.browser = null
    this.page = null
    this.inspector = null
    this.sinkProc = null
    this.xvfbProc = null
    this.dbusProc = null
    this.keyringProc = null
    this.dbusAddr = null
    this.display = null
    this.keyringProof = null
    this.worktreeId = null
    this.bootCount = 0

    for (const d of [
      this.userData,
      this.repoDir,
      this.wsDir,
      this.tmpDir,
      ...(IS_MAC
        ? []
        : [
            this.homeDir,
            path.join(this.homeDir, '.gemini', 'antigravity-cli'),
            path.join(this.homeDir, '.config'),
            path.join(this.homeDir, '.local', 'share'),
            path.join(this.homeDir, '.local', 'state'),
            path.join(this.homeDir, '.cache'),
            path.join(this.homeDir, '.codex'),
            path.join(this.homeDir, '.claude')
          ]),
      ...(IS_WIN ? [path.join(this.homeDir, 'AppData', 'Roaming'), path.join(this.homeDir, 'AppData', 'Local')] : []),
      ...(IS_LINUX ? [this.xdgRuntime, path.join(this.xdgRuntime, 'keyring')] : [])
    ]) {
      fs.mkdirSync(d, { recursive: true })
    }
    if (IS_LINUX) {
      fs.chmodSync(this.xdgRuntime, 0o700)
      fs.chmodSync(path.join(this.xdgRuntime, 'keyring'), 0o700)
    }
    fs.writeFileSync(this.emptyGitConfig, '')
    this.initRepo()
    this.seedOrcaData()
  }

  initRepo() {
    const gitEnv = {
      ...process.env,
      HOME: this.homeDir,
      USERPROFILE: this.homeDir,
      GIT_CONFIG_GLOBAL: this.emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: '1'
    }
    fs.writeFileSync(path.join(this.repoDir, 'README.md'), '# Sample Repo\n')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.name', 'Check User'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.email', 'check@example.invalid'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['add', 'README.md'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: this.repoDir, env: gitEnv })
  }

  seedOrcaData() {
    const now = Date.now()
    const repoId = 'repo-sample'
    const repoNorm = this.repoDir.replaceAll('\\', '/')
    this.worktreeId = `${repoId}::${repoNorm}`
    const codexManagedAccounts = []
    const claudeManagedAccounts = []

    if (this.opts.seedCodex) {
      const codexConfig = `model = "gpt-5.4"\ncli_auth_credentials_store = "file"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\ncheck_for_update_on_startup = false\n`
      const defs = [
        { id: 'codex-acct-a', email: 'codex-a@example.invalid', provId: 'acct_fake_a', label: 'Codex Account A' },
        { id: 'codex-acct-b', email: 'codex-b@example.invalid', provId: 'acct_fake_b', label: 'Codex Account B' }
      ]
      for (let i = 0; i < defs.length; i++) {
        const d = defs[i]
        const managedHomePath = path.join(this.userData, 'codex-accounts', d.id, 'home')
        fs.mkdirSync(managedHomePath, { recursive: true })
        fs.writeFileSync(path.join(managedHomePath, '.orca-managed-home'), `${d.id}\n`)
        const jwt = makeCodexJwt(d.email, `user_${d.id}`, d.provId)
        fs.writeFileSync(
          path.join(managedHomePath, 'auth.json'),
          JSON.stringify(
            {
              auth_mode: 'chatgpt',
              OPENAI_API_KEY: null,
              tokens: { id_token: jwt, access_token: jwt, refresh_token: `refresh-${d.id}`, account_id: d.provId },
              last_refresh: new Date().toISOString()
            },
            null,
            2
          ),
          IS_WIN ? undefined : { mode: 0o600 }
        )
        fs.writeFileSync(path.join(managedHomePath, 'config.toml'), codexConfig)
        codexManagedAccounts.push({
          id: d.id,
          email: d.email,
          displayName: d.label,
          managedHomePath,
          managedHomeRuntime: 'host',
          providerAccountId: d.provId,
          workspaceAccountId: d.provId,
          workspaceLabel: 'Plus',
          chatgptUser: { id: `user_${d.id}`, email: d.email, lastAuthenticatedAt: now - 60_000 },
          createdAt: now - 120_000 + i,
          updatedAt: now - 120_000 + i,
          lastAuthenticatedAt: now - 120_000 + i
        })
      }
    }

    if (this.opts.seedClaude) {
      const claudeBaseSettings = { skipDangerousModePermissionPrompt: true }
      const defs = [
        { tag: 'a', id: 'claude-acct-a', email: 'claude-a@example.invalid', org: 'org-a', label: 'Claude Account A' },
        { tag: 'b', id: 'claude-acct-b', email: 'claude-b@example.invalid', org: 'org-b', label: 'Claude Account B' }
      ]
      for (let i = 0; i < defs.length; i++) {
        const d = defs[i]
        const profileRoot = path.join(this.userData, 'claude-profiles', d.id)
        const managedAuthPath = path.join(profileRoot, 'home')
        fs.mkdirSync(managedAuthPath, { recursive: true })
        fs.writeFileSync(path.join(profileRoot, 'profile.json'), JSON.stringify({ version: 1, accountId: d.id, runtime: 'host' }))
        const hexTag = Buffer.from(`chk-${d.tag}`).toString('hex').padStart(12, '0').slice(-12)
        const accountUuid = `00000000-0000-4000-8000-${hexTag}`
        const orgUuid = `00000000-0000-4000-9000-${hexTag}`
        const credsStr = JSON.stringify(
          {
            claudeAiOauth: {
              accessToken: `sk-ant-oat01-synthetic-oauth-${d.tag}`,
              refreshToken: `sk-ant-ort01-synthetic-refresh-${d.tag}`,
              expiresAt: now + 30 * 86400 * 1000,
              scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'],
              subscriptionType: 'max',
              rateLimitTier: 'default_claude_max_20x'
            }
          },
          null,
          2
        )
        fs.writeFileSync(path.join(managedAuthPath, '.credentials.json'), credsStr, IS_WIN ? undefined : { mode: 0o600 })
        if (IS_MAC) {
          const svc = writeClaudeKeychain(managedAuthPath, credsStr)
          if (svc) this.claudeServices.push(svc)
        }
        fs.writeFileSync(
          path.join(managedAuthPath, '.claude.json'),
          JSON.stringify(
            {
              oauthAccount: {
                accountUuid,
                emailAddress: d.email,
                organizationUuid: orgUuid,
                organizationName: `Org ${d.tag.toUpperCase()}`,
                organizationRole: 'admin',
                billingType: 'stripe_subscription',
                displayName: d.label
              },
              hasCompletedOnboarding: true,
              bypassPermissionsModeAccepted: true,
              projects: {
                [this.repoDir]: {
                  allowedTools: [],
                  hasTrustDialogAccepted: true,
                  hasCompletedProjectOnboarding: true
                }
              }
            },
            null,
            2
          )
        )
        fs.writeFileSync(path.join(managedAuthPath, 'settings.json'), JSON.stringify(claudeBaseSettings, null, 2))
        claudeManagedAccounts.push({
          id: d.id,
          email: d.email,
          displayName: d.label,
          managedAuthPath: IS_WIN ? '' : managedAuthPath,
          managedAuthRuntime: 'host',
          authMethod: 'subscription-oauth',
          organizationUuid: orgUuid,
          organizationName: `Org ${d.tag.toUpperCase()}`,
          claudeUser: { id: accountUuid, organizationUuid: orgUuid },
          createdAt: now - 120_000 + i,
          updatedAt: now - 120_000 + i,
          lastAuthenticatedAt: now - 120_000 + i
        })
      }
    }

    const agyBin = path.join(BIN_DIR, IS_WIN ? 'agy.exe' : 'agy')
    const codexBin = path.join(BIN_DIR, IS_WIN ? 'codex.exe' : 'codex')
    const claudeBin = path.join(BIN_DIR, IS_WIN ? 'claude.exe' : 'claude')

    const settings = {
      workspaceDir: this.wsDir,
      machineName: 'Desktop Check',
      agentDefaultSurface: this.opts.surface || 'terminal',
      agentStatusHooksEnabled: true,
      claudeOAuthUsageEnabled: false,
      codexShareHistoryAcrossAccounts: true,
      automaticAccountSwitching: true,
      nativeChatAutoContinueAfterUsageLimit: true,
      nativeChatAutoContinueAfterUsageLimitDefaultedOn: true,
      nativeChatInheritShellEnvironment: false,
      antigravityAccountSwitchRunningSessions: 'restart',
      claudeAccountSwitchRunningSessions: 'ask',
      statusBarUsageMode: 'verbose',
      usagePercentageDisplay: 'used',
      automaticUpdateMode: 'off',
      automaticUpdates: false,
      checkAgentCliUpdates: false,
      nativeChatProviders: { claude: false, codex: false, antigravity: Boolean(this.opts.nativeChat) },
      agentCmdOverrides: { antigravity: agyBin, codex: codexBin, claude: claudeBin },
      telemetry: { optedIn: false, installId: '00000000-0000-4000-8000-000000000000', existedBeforeTelemetryRelease: false },
      automaticAccountSwitchFloors: { codex: now - 60_000, claude: now - 60_000, antigravity: now - 60_000 },
      codexManagedAccounts,
      ...(this.opts.seedCodex
        ? {
            activeCodexManagedAccountId: 'codex-acct-a',
            activeCodexManagedAccountIdsByRuntime: { host: 'codex-acct-a', wsl: {} }
          }
        : {}),
      claudeManagedAccounts,
      ...(this.opts.seedClaude
        ? {
            activeClaudeManagedAccountId: 'claude-acct-a',
            activeClaudeManagedAccountIdsByRuntime: { host: 'claude-acct-a', wsl: {} }
          }
        : {}),
      providerAccountOrder: {
        codex: codexManagedAccounts.map((a) => a.id),
        claude: claudeManagedAccounts.map((a) => a.id)
      }
    }

    const orcaData = {
      schemaVersion: 2,
      repos: [
        {
          id: repoId,
          path: repoNorm,
          displayName: 'sample-repo',
          badgeColor: '#14b8a6',
          addedAt: now - 10_000,
          kind: 'git',
          agentWorkspaceTrust: 'pre-trust'
        }
      ],
      settings,
      ui: {
        activeWorktreeId: this.worktreeId,
        activeRepoId: repoId,
        contextualToursAutoEligible: false,
        usagePercentageDisplayChangeNoticeDismissed: true,
        starNagCompleted: true
      },
      onboarding: {
        flowVersion: 4,
        closedAt: now - 5000,
        outcome: 'completed',
        lastCompletedStep: 5
      }
    }
    fs.writeFileSync(path.join(this.userData, 'orca-data.json'), `${JSON.stringify(orcaData, null, 2)}\n`)
    fs.writeFileSync(path.join(this.userData, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`)
  }

  writeScenario(obj) {
    fs.writeFileSync(this.scenarioPath, `${JSON.stringify(obj, null, 2)}\n`)
  }

  writeAgyLogin(tag, sub, gen = 1) {
    const obj = makeAgyTokenObj(tag, sub, gen)
    const jsonStr = JSON.stringify(obj)
    if (IS_LINUX) {
      const dir = path.join(this.homeDir, '.gemini', 'antigravity-cli')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), jsonStr, { mode: 0o600 })
      return
    }
    if (IS_MAC) {
      const tokFile = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      try {
        if (fs.existsSync(tokFile)) fs.unlinkSync(tokFile)
      } catch {}
      const encoded = `go-keyring-base64:${Buffer.from(jsonStr, 'utf8').toString('base64')}`
      const kc = KEYCHAIN_PATH ? ` "${KEYCHAIN_PATH}"` : ''
      const input = `add-generic-password -U -s "gemini" -a "antigravity" -w ${encoded}${kc}\n`
      const r = spawnSync('/usr/bin/security', ['-i'], { input, encoding: 'utf8', timeout: 5000 })
      if (r.status !== 0) throw new Error(`Keychain write failed: ${r.stderr}`)
      return
    }
    if (IS_WIN) {
      const tmp = path.join(this.runDir, `seed-cred-${tag}-${Date.now()}.json`)
      fs.writeFileSync(tmp, jsonStr, 'utf8')
      try {
        const r = spawnSync(CRED_TOOL, ['write', 'gemini:antigravity', 'antigravity', tmp], { encoding: 'utf8', timeout: 8000 })
        if (r.status !== 0) throw new Error(`cred-tool write failed: ${r.stderr || r.stdout}`)
      } finally {
        try {
          fs.unlinkSync(tmp)
        } catch {}
      }
    }
  }

  readActiveAgyLogin() {
    if (IS_LINUX) {
      const p = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      return fs.existsSync(p) ? parseAgyTokenRaw(fs.readFileSync(p, 'utf8')) : { tag: 'none', refreshToken: null }
    }
    if (IS_MAC) {
      const args = ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']
      if (KEYCHAIN_PATH) args.push(KEYCHAIN_PATH)
      const r = spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 5000 })
      if (r.status !== 0 || !r.stdout.trim()) return { tag: 'none', refreshToken: null }
      return parseAgyTokenRaw(decodeKeychainValue(r.stdout))
    }
    if (IS_WIN) {
      const r = spawnSync(CRED_TOOL, ['read', 'gemini:antigravity'], { encoding: 'utf8', timeout: 8000 })
      if (r.status !== 0 || !r.stdout) return { tag: 'none', refreshToken: null }
      return parseAgyTokenRaw(r.stdout)
    }
    return { tag: 'none', refreshToken: null }
  }

  readAgyEvents() {
    return readJsonl(this.agyLogPath)
  }

  readCodexEvents() {
    return readJsonl(this.codexLogPath)
  }

  readClaudeEvents() {
    return readJsonl(this.claudeLogPath)
  }

  async waitLogEvent(filePath, pred, timeoutMs = 25_000, fromIdx = 0, desc = 'event') {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      const evs = readJsonl(filePath)
      for (let i = fromIdx; i < evs.length; i++) {
        if (pred(evs[i])) return { hit: evs[i], index: i }
      }
      await sleep(80)
    }
    const evs = readJsonl(filePath)
    throw new Error(`Timed out waiting for ${desc} (events=${evs.length}, tail=${JSON.stringify(evs.slice(-4))})`)
  }

  async waitAgyEvent(pred, timeoutMs = 25_000, fromIdx = 0, desc = 'agy event') {
    return this.waitLogEvent(this.agyLogPath, pred, timeoutMs, fromIdx, desc)
  }

  async startInfraOnce() {
    if (!this.sinkProc) {
      this.sinkPort = await freePort()
      this.sinkProc = spawn(process.execPath, [path.join(HARNESS_DIR, 'sink-proxy.mjs'), String(this.sinkPort), this.sinkLogPath], {
        stdio: 'ignore'
      })
    }
    if (IS_LINUX && !this.xvfbProc) {
      const dispNum = 40 + (Math.floor(Math.random() * 45) % 45)
      this.display = `:${dispNum}`
      this.xvfbProc = spawn('Xvfb', [this.display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
      await sleep(400)
    }
    if (IS_LINUX && !this.dbusProc) {
      // Set HOME and XDG folders BEFORE starting the private D-Bus session bus
      const busEnv = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: this.homeDir,
        XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
        XDG_DATA_HOME: path.join(this.homeDir, '.local', 'share'),
        XDG_STATE_HOME: path.join(this.homeDir, '.local', 'state'),
        XDG_CACHE_HOME: path.join(this.homeDir, '.cache'),
        XDG_RUNTIME_DIR: this.xdgRuntime,
        LANG: 'C.UTF-8'
      }
      this.dbusProc = spawn('dbus-daemon', [`--config-file=${path.join(HARNESS_DIR, 'bus.conf')}`, '--nofork', '--print-address=1'], {
        env: busEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      this.dbusAddr = await new Promise((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => reject(new Error('dbus-daemon address timeout')), 8000)
        this.dbusProc.stdout.on('data', (d) => {
          out += d.toString('utf8')
          if (out.includes('\n')) {
            clearTimeout(timer)
            resolve(out.trim().split('\n')[0])
          }
        })
        this.dbusProc.on('error', (e) => {
          clearTimeout(timer)
          reject(e)
        })
      })

      const krEnv = { ...busEnv, DBUS_SESSION_BUS_ADDRESS: this.dbusAddr }
      const preCheck = spawnSync('busctl', ['--user', 'status', 'org.freedesktop.secrets'], { env: krEnv, encoding: 'utf8', timeout: 5000 })
      if (preCheck.status === 0) {
        throw new Error(`Refusing already-owned org.freedesktop.secrets on private bus: ${preCheck.stdout}`)
      }
      const krLogFd = fs.openSync(this.keyringLogPath, 'a')
      this.keyringProc = spawn(
        'gnome-keyring-daemon',
        ['--foreground', '--unlock', '--components=secrets', `--control-directory=${path.join(this.xdgRuntime, 'keyring')}`],
        { env: krEnv, stdio: ['pipe', krLogFd, krLogFd] }
      )
      fs.closeSync(krLogFd)
      this.keyringProc.stdin.write('invented-qa-keyring-password\n')
      this.keyringProc.stdin.end()

      const krPid = this.keyringProc.pid
      let busctlOut = ''
      let owned = false
      for (let i = 0; i < 50; i++) {
        const st = spawnSync('busctl', ['--user', 'status', 'org.freedesktop.secrets'], { env: krEnv, encoding: 'utf8', timeout: 5000 })
        if (st.status === 0 && (st.stdout || '').includes(`PID=${krPid}`)) {
          busctlOut = st.stdout
          owned = true
          break
        }
        if (this.keyringProc.exitCode !== null) {
          const klog = fs.existsSync(this.keyringLogPath) ? fs.readFileSync(this.keyringLogPath, 'utf8') : ''
          throw new Error(`gnome-keyring-daemon exited early (${this.keyringProc.exitCode}): ${klog}`)
        }
        await sleep(100)
      }
      if (!owned) {
        throw new Error(`gnome-keyring-daemon PID=${krPid} did not claim org.freedesktop.secrets`)
      }
      const stStore = spawnSync('secret-tool', ['store', '--label', 'Isolated check probe', 'chkProbe', String(krPid)], {
        env: krEnv,
        input: 'invented-private-secret',
        encoding: 'utf8',
        timeout: 5000
      })
      if (stStore.status !== 0) throw new Error(`secret-tool store probe failed: ${stStore.stderr}`)
      const stLookup = spawnSync('secret-tool', ['lookup', 'chkProbe', String(krPid)], { env: krEnv, encoding: 'utf8', timeout: 5000 })
      if (stLookup.status !== 0 || stLookup.stdout !== 'invented-private-secret') {
        throw new Error(`secret-tool lookup probe mismatch: status=${stLookup.status} out=${stLookup.stdout}`)
      }
      spawnSync('secret-tool', ['clear', 'chkProbe', String(krPid)], { env: krEnv, timeout: 5000 })
      this.keyringProof = {
        pid: krPid,
        dbusAddr: this.dbusAddr,
        busctlStatusFirstLines: busctlOut.split('\n').slice(0, 6).join('\n'),
        secretToolProbe: 'passed'
      }
      if (!savedKeyringProof) {
        savedKeyringProof = true
        fs.writeFileSync(path.join(OUT_DIR, 'keyring-proof.txt'), `${busctlOut}\nsecret-tool store/lookup/clear probe: PASSED (PID=${krPid})\n`)
      }
    }
  }

  buildEnv() {
    const cleanPathParts = (process.env.PATH || '')
      .split(path.delimiter)
      .filter((p) => p && !/[/\\](agy|codex|claude)([/\\]|$)/i.test(p))

    const env = {
      ...process.env,
      PATH: IS_MAC ? `${BIN_DIR}:/usr/bin:/bin:/usr/sbin:/sbin` : [BIN_DIR, ...cleanPathParts].join(path.delimiter),
      HOME: this.homeDir,
      USERPROFILE: this.homeDir,
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_E2E_USER_DATA_DIR: this.userData,
      ORCA_E2E_HOME_DIR: this.homeDir,
      DISABLE_AUTOUPDATER: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DO_NOT_TRACK: '1',
      HTTP_PROXY: `http://127.0.0.1:${this.sinkPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${this.sinkPort}`,
      ALL_PROXY: `http://127.0.0.1:${this.sinkPort}`,
      NO_PROXY: '127.0.0.1,localhost',
      GIT_CONFIG_GLOBAL: this.emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      CHECK_WORK_DIR: WORK_DIR,
      CHECK_AGY_RUN_DIR: this.runDir,
      CHECK_AGY_LOG: this.agyLogPath,
      CHECK_CODEX_LOG: this.codexLogPath,
      CHECK_CLAUDE_LOG: this.claudeLogPath,
      CHECK_AGY_SCENARIO: this.scenarioPath
    }

    if (IS_LINUX) {
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
      env.SHELL = '/bin/bash'
      env.XDG_CONFIG_HOME = path.join(this.homeDir, '.config')
      env.XDG_DATA_HOME = path.join(this.homeDir, '.local', 'share')
      env.XDG_STATE_HOME = path.join(this.homeDir, '.local', 'state')
      env.XDG_CACHE_HOME = path.join(this.homeDir, '.cache')
      env.XDG_RUNTIME_DIR = this.xdgRuntime
      env.DISPLAY = this.display
      env.DBUS_SESSION_BUS_ADDRESS = this.dbusAddr
      env.CODEX_HOME = path.join(this.homeDir, '.codex')
      env.CLAUDE_CONFIG_DIR = path.join(this.homeDir, '.claude')
    } else if (IS_MAC) {
      env.SHELL = '/bin/zsh'
      env.PS1 = '$ '
      env.PROMPT = '$ '
      env.ORCA_DISABLE_MACOS_LOGIN_SHELL = '1'
      env.CHECK_MAC_KEYCHAIN = KEYCHAIN_PATH
      delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    } else if (IS_WIN) {
      const drive = path.parse(this.homeDir).root.slice(0, 2)
      env.HOMEDRIVE = drive
      env.HOMEPATH = this.homeDir.slice(2)
      env.APPDATA = path.join(this.homeDir, 'AppData', 'Roaming')
      env.LOCALAPPDATA = path.join(this.homeDir, 'AppData', 'Local')
      env.XDG_CONFIG_HOME = path.join(this.homeDir, '.config')
      env.XDG_DATA_HOME = path.join(this.homeDir, '.local', 'share')
      env.XDG_STATE_HOME = path.join(this.homeDir, '.local', 'state')
      env.XDG_CACHE_HOME = path.join(this.homeDir, '.cache')
      env.CODEX_HOME = path.join(this.homeDir, '.codex')
      env.CLAUDE_CONFIG_DIR = path.join(this.homeDir, '.claude')
      env.TEMP = this.tmpDir
      env.TMP = this.tmpDir
      env.TMPDIR = this.tmpDir
      if (process.env.PSModuleAnalysisCachePath) {
        env.PSModuleAnalysisCachePath = process.env.PSModuleAnalysisCachePath
      }
      delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    }

    for (const k of Object.keys(env)) {
      if (/^(ANTHROPIC_|OPENAI_|GOOGLE_|GEMINI_|ELECTRON_RUN_AS_NODE$|ORCA_CODEX_HOME$)/i.test(k)) {
        delete env[k]
      }
    }
    return env
  }

  async launch(connectInsp = true) {
    this.bootCount += 1
    await this.startInfraOnce()
    this.cdpPort = await freePort()
    this.inspectPort = await freePort()
    const env = this.buildEnv()
    const args = [
      `--user-data-dir=${this.userData}`,
      `--remote-debugging-port=${this.cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--inspect=127.0.0.1:${this.inspectPort}`,
      '--window-size=1280,800',
      '--disable-gpu'
    ]
    if (IS_LINUX) args.push('--no-sandbox', '--disable-dev-shm-usage', '--password-store=gnome-libsecret')

    const logFd = fs.openSync(this.appLogPath, 'a')
    this.launchedAt = Date.now()
    this.child = spawn(ELECTRON_BIN, args, { env, stdio: ['ignore', logFd, logFd] })
    fs.closeSync(logFd)
    this.child.on('exit', (code, sig) => log(`[${this.caseId}:b${this.bootCount}] app exit code=${code} sig=${sig}`))

    const dead = Date.now() + 45_000
    let cdpReady = false
    while (Date.now() < dead && !cdpReady) {
      if (this.child.exitCode !== null || this.child.signalCode) break
      try {
        const r = await fetch(`http://127.0.0.1:${this.cdpPort}/json/version`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) cdpReady = true
      } catch {}
      if (!cdpReady) await sleep(250)
    }
    if (!cdpReady) {
      const tail = fs.existsSync(this.appLogPath) ? fs.readFileSync(this.appLogPath, 'utf8').slice(-2000) : ''
      throw new Error(`CDP port ${this.cdpPort} not ready (${this.caseId}:b${this.bootCount}, exit=${this.child.exitCode}/${this.child.signalCode}). Log tail:\n${tail}`)
    }

    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.cdpPort}`, { timeout: 25_000 })
    let page = null
    const pageDead = Date.now() + 35_000
    while (Date.now() < pageDead && !page) {
      for (const ctx of this.browser.contexts()) {
        for (const p of ctx.pages()) {
          try {
            if (await p.evaluate(() => Boolean(window.api?.runtime?.call && window.api?.pty && window.api?.repos))) {
              page = p
              break
            }
          } catch {}
        }
        if (page) break
      }
      if (!page) await sleep(250)
    }
    if (!page) throw new Error(`Renderer page not ready (${this.caseId}:b${this.bootCount})`)
    this.page = page
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(1200)
    await this.dismissPopups()

    if (connectInsp) {
      this.inspector = await connectInspector({
        port: this.inspectPort,
        asarPath: ASAR_PATH,
        logFile: this.inspectorLogPath
      })
      this.inspectorReadyAt = Date.now()
    }
  }

  async dismissPopups() {
    for (let r = 0; r < 3; r++) {
      const clicked = await this.page
        .evaluate(() => {
          let c = 0
          for (const b of document.querySelectorAll('button')) {
            const t = (b.textContent || '').trim()
            const rect = b.getBoundingClientRect()
            if (rect.width <= 0 || rect.height <= 0) continue
            if (/^(Keep Minimal|Stay in terminal|Got it|Dismiss|Skip|Not now|Maybe later|Later|No thanks|Skip tour)$/i.test(t)) {
              b.click()
              c++
            }
          }
          return c
        })
        .catch(() => 0)
      if (!clicked) break
      await sleep(200)
    }
  }

  async rpc(method, params = {}, withOrch = false) {
    const payload = {
      method,
      params,
      ...(withOrch ? { orchestration: { contractVersion: 1, requestId: crypto.randomUUID() } } : {})
    }
    const resp = await this.page.evaluate((a) => window.api.runtime.call(a), payload)
    if (!resp || resp.ok === false) throw new Error(`RPC ${method} failed: ${JSON.stringify(resp)}`)
    return resp.result ?? resp.data ?? resp
  }

  async refreshActiveUsage(accountId) {
    await this.page.evaluate(async () => {
      await window.api.rateLimits?.refreshAntigravity?.().catch(() => {})
    })
    const dead = Date.now() + 15_000
    while (Date.now() < dead) {
      const state = await this.page.evaluate(() => window.api.rateLimits.get())
      const entry = (state?.antigravityAccounts || []).find((a) => a.accountId === accountId)
      if (entry?.rateLimits?.status === 'ok') return entry
      await sleep(250)
    }
    return null
  }

  async seedAccounts({ refreshTags = ['b', 'a'], initialSelect = 'a' } = {}) {
    const defs = [
      { tag: 'a', sub: '1001', name: 'Account A' },
      { tag: 'b', sub: '1002', name: 'Account B' },
      { tag: 'c', sub: '1003', name: 'Account C' }
    ]
    const savedScenario = fs.existsSync(this.scenarioPath) ? JSON.parse(fs.readFileSync(this.scenarioPath, 'utf8')) : null
    if (savedScenario) {
      const seedSc = JSON.parse(JSON.stringify(savedScenario))
      seedSc.accounts = seedSc.accounts || {}
      for (const d of defs) {
        if (!refreshTags.includes(d.tag)) {
          const upper = d.tag.toUpperCase()
          seedSc.accounts[upper] = { ...(seedSc.accounts[upper] || {}), usageError: true }
        }
      }
      this.writeScenario(seedSc)
    }
    const ids = {}
    for (const d of defs) {
      this.writeAgyLogin(d.tag, d.sub, 1)
      const added = await this.rpc('accounts.antigravityAddCurrent', { runtime: 'host' })
      const found = (added.accounts || []).find((a) => a.subject === d.sub)
      if (!found) throw new Error(`Failed to add ${d.name}: ${JSON.stringify(added)}`)
      ids[d.tag] = found.id
      await this.rpc('accounts.antigravityRename', { target: { runtime: 'host' }, accountId: found.id, displayName: d.name })
    }
    await this.rpc('accounts.antigravityReorder', { target: { runtime: 'host' }, accountIds: defs.map((d) => ids[d.tag]) })
    for (const t of refreshTags) {
      await this.rpc('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: ids[t], runningSessions: 'keep' })
      await sleep(250)
      await this.refreshActiveUsage(ids[t])
    }
    await this.rpc('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: ids[initialSelect], runningSessions: 'keep' })
    await sleep(400)
    if (savedScenario) this.writeScenario(savedScenario)
    this.seededAt = Date.now()
    return ids
  }

  async openAntigravityUsageMenu() {
    await this.dismissPopups()
    const direct = this.page.locator('button[aria-label*="Open Antigravity details and account switcher" i]').first()
    if (await direct.waitFor({ state: 'visible', timeout: 1200 }).then(() => true, () => false)) {
      await direct.click({ force: true })
      return { uiClicked: true, direct: true }
    }
    const usageBtn = this.page
      .locator('div[data-usage-row]:not([aria-hidden="true"]) button[data-usage-trigger]:visible, button[aria-label="Usage"]:visible')
      .first()
    if (await usageBtn.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
      await usageBtn.click({ force: true })
      await sleep(300)
      const sub = this.page
        .locator('[data-slot="dropdown-menu-sub-trigger"]:has-text("Antigravity"), [role="menu"] :text-is("Antigravity")')
        .first()
      if (await sub.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
        await sub.hover({ force: true })
        await sleep(300)
        return { uiClicked: true, direct: false }
      }
    }
    await this.page.evaluate(() => {
      void window.api.rateLimits?.fetchInactiveAntigravityAccounts?.(true)?.catch?.(() => {})
      void window.api.rateLimits?.refreshAntigravity?.()?.catch?.(() => {})
    })
    return { uiClicked: false, direct: false }
  }

  async settleShellEnvRefresh() {
    if (IS_WIN || !this.inspector) return
    const latestShellEv = () => {
      for (let i = this.inspector.events.length - 1; i >= 0; i--) {
        const e = this.inspector.events[i]
        if ((e.event === 'shellEnvCaptured' || e.event === 'shellEnvCheck') && Number.isFinite(e.attemptedAt)) {
          return e
        }
      }
      return null
    }
    const probeRefresh = async (agent) => {
      await this.rpc('preflight.agentModels', { worktreeId: this.worktreeId, agent }).catch(() => {})
    }
    // Probe once to learn exact entry.attemptedAt (and trigger refresh immediately if already stale).
    const startIdx = this.inspector.events.length
    let ev = latestShellEv()
    if (!ev || Date.now() - ev.attemptedAt >= 3000) {
      await probeRefresh('codex')
      await sleep(500)
      ev = latestShellEv()
    }
    if (ev && Date.now() - ev.attemptedAt < 3000) {
      log(`[${this.caseId}] shellEnvFresh ageMs=${Date.now() - ev.attemptedAt} rev=${ev.rev ?? '?'}`)
      return
    }
    // Wait until the 10 s login-shell TTL expires, then trigger a clean capture so the upcoming 3 s read has > 9 s of clean TTL.
    const agents = ['codex', 'claude', 'antigravity']
    for (let attempt = 0; attempt < agents.length; attempt++) {
      ev = latestShellEv()
      const baseAt = ev && Number.isFinite(ev.attemptedAt) ? ev.attemptedAt : (this.inspectorReadyAt || this.launchedAt || Date.now())
      const waitMs = Math.max(0, 10_400 - (Date.now() - baseAt))
      if (waitMs > 0) await sleep(waitMs)
      const capIdx = this.inspector.events.length
      await probeRefresh(agents[attempt])
      const cap = await this.inspector
        .waitEvent((e) => e.event === 'shellEnvCaptured', 2500, capIdx, 'shellEnvCaptured')
        .then((r) => r.hit, () => null)
      if (cap) {
        log(`[${this.caseId}] shellEnvSettled rev=${cap.rev} ageMs=${Date.now() - cap.attemptedAt} attempt=${attempt + 1}`)
        return
      }
      const afterEv = latestShellEv()
      if (afterEv && Date.now() - afterEv.attemptedAt < 3000) {
        log(`[${this.caseId}] shellEnvFreshAfterProbe ageMs=${Date.now() - afterEv.attemptedAt} attempt=${attempt + 1}`)
        return
      }
      await sleep(1000)
    }
    const finalEv = latestShellEv()
    log(`[${this.caseId}] shellEnvUnsettled events=${this.inspector.events.length - startIdx} ageMs=${finalEv ? Date.now() - finalEv.attemptedAt : 'unknown'}`)
  }

  async startHeldRead({ id, holdMs = 3000 }) {
    if (IS_LINUX) {
      await this.inspector.armHold({ id, kind: 'usage', ms: holdMs })
      const evIdx = this.inspector.events.length
      const menuRes = await this.openAntigravityUsageMenu()
      const { hit: holdStart } = await this.inspector.waitEvent(
        (e) => e.event === 'readHoldStart' && e.id === id,
        15_000,
        evIdx,
        `readHoldStart(${id})`
      )
      return { trigger: 'menu-read-c', menuRes, holdStart, listPromise: null }
    }
    await this.inspector.armHold({ id, kind: 'list', ms: holdMs })
    const evIdx = this.inspector.events.length
    const listPromise = this.rpc('accounts.antigravityList', { runtime: 'host' })
    const { hit: holdStart } = await this.inspector.waitEvent(
      (e) => e.event === 'readHoldStart' && e.id === id,
      15_000,
      evIdx,
      `readHoldStart(${id})`
    )
    return { trigger: 'settings-account-list', menuRes: null, holdStart, listPromise }
  }

  async launchTerminalAgent(agent = 'antigravity', initialPrompt = null) {
    const launch = await this.rpc('agent.launch', {
      agent,
      surface: 'terminal',
      target: { kind: 'existing', worktree: `path:${this.repoDir}` },
      ...(initialPrompt ? { prompt: { text: initialPrompt, delivery: 'submit' } } : {}),
      presentation: 'focused'
    })
    const paneKey = launch?.outcome?.paneKey ?? launch?.paneKey
    const handle = launch?.outcome?.handle ?? launch?.handle ?? paneKey
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      const ptys = await this.getPtys()
      const found = (ptys || []).find((p) => (paneKey && p.paneKey === paneKey) || (!paneKey && p.worktreeId === this.worktreeId))
      if (found) return { ptyId: found.id, paneKey: found.paneKey || paneKey, handle }
      await sleep(200)
    }
    throw new Error(`No PTY found for ${agent} launch (${JSON.stringify(launch)})`)
  }

  async ptyWrite(ptyId, data) {
    await this.page.evaluate(({ id, d }) => window.api.pty.write(id, d, 'driving'), { id: ptyId, d: data })
  }

  async getPtys() {
    return (await this.page.evaluate(() => window.api.pty.listSessions())) || []
  }

  async getAccountState() {
    const list = await this.rpc('accounts.antigravityList', { runtime: 'host' })
    return { list }
  }

  async screenshot(name) {
    try {
      const dest = path.join(OUT_DIR, name)
      await this.page.screenshot({ path: dest, timeout: 10_000 })
      return dest
    } catch {
      return null
    }
  }

  async closeAppForRestart() {
    if (this.inspector) {
      await Promise.race([this.inspector.clearHold().catch(() => {}), sleep(1500)])
      this.inspector.close()
      this.inspector = null
    }
    if (this.browser) {
      const b = this.browser
      this.browser = null
      this.page = null
      try {
        const s = await Promise.race([b.newBrowserCDPSession(), sleep(2000).then(() => null)])
        if (s) await Promise.race([s.send('Browser.close').catch(() => {}), sleep(3000)])
      } catch {}
      await Promise.race([b.close().catch(() => {}), sleep(1500)])
    }
    let graceful = false
    if (this.child) {
      for (let i = 0; i < 60 && this.child.exitCode === null && !this.child.signalCode; i++) await sleep(100)
      graceful = this.child.exitCode === 0
      if (this.child.exitCode === null && !this.child.signalCode) {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else this.child.kill('SIGKILL')
        } catch {}
      }
      this.child = null
    }
    const hostInfo = inspectLiveTerminalHost(this.userData)
    for (const h of hostInfo.live) {
      try {
        if (IS_WIN) spawnSync('taskkill', ['/PID', String(h.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
        else process.kill(h.pid, 'SIGTERM')
      } catch {}
    }
    await sleep(600)
    return { graceful }
  }

  async stop() {
    await this.closeAppForRestart()
    for (const p of [this.sinkProc, this.xvfbProc, this.keyringProc, this.dbusProc]) {
      if (p && p.exitCode === null) {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else p.kill('SIGTERM')
        } catch {}
      }
    }
    this.sinkProc = this.xvfbProc = this.keyringProc = this.dbusProc = null
    if (IS_LINUX && this.xdgRuntime && this.xdgRuntime.startsWith('/tmp/xr-')) {
      try { fs.rmSync(this.xdgRuntime, { recursive: true, force: true }) } catch {}
    }
    if (IS_MAC) clearMacKeychainItems(this.claudeServices)
    if (IS_WIN) clearWinCredMan()
    for (const [src, suffix] of [
      [this.agyLogPath, 'agy-events.jsonl'],
      [this.codexLogPath, 'codex-events.jsonl'],
      [this.claudeLogPath, 'claude-events.jsonl'],
      [this.inspectorLogPath, 'inspector-events.jsonl'],
      [this.appLogPath, 'app.log'],
      [this.sinkLogPath, 'sink.log']
    ]) {
      try {
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT_DIR, `${this.caseId}-${suffix}`))
      } catch {}
    }
  }
}

function baseScenario() {
  return {
    cUsageDelayMs: 600,
    accounts: {
      A: { limitOnTrigger: true, usageRemainingFraction: 0.85 },
      B: { usageRemainingFraction: 0.85 },
      C: { usageRemainingFraction: 0.75 }
    }
  }
}

// Case 1: Antigravity terminal at limit on A during 3 s held read
async function runCase1Trial(tag, trialNum, captureShot = false) {
  const caseId = `${tag}-case1-t${trialNum}`
  log(`=== Starting ${caseId} ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch(true)
    app.writeScenario(baseScenario())
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    const { ptyId } = await app.launchTerminalAgent('antigravity', 'SEED_TERM CTX_TERM')
    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'terminal start A')
    const convId = startA.conversationId
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    const hostProof = inspectLiveTerminalHost(app.userData)
    await sleep(400)

    let menuProbe = null
    if (!IS_LINUX && trialNum === 1 && tag === 'hourly') {
      const beforeMenu = app.inspector.events.length
      const opened = await app.openAntigravityUsageMenu()
      await sleep(1500)
      await app.page.keyboard.press('Escape').catch(() => {})
      await sleep(300)
      const usageOps = app.inspector.events.slice(beforeMenu).filter((e) => e.event === 'usageOpSerialize')
      const cEvs = app.readAgyEvents().filter((e) => e.event === 'usage/c-start')
      menuProbe = {
        opened,
        inactiveReadsCount: cEvs.length,
        usageOpsCount: usageOps.length,
        reason: 'Inactive usage reads are disabled on macOS/Windows; using Settings account list (listAccounts)'
      }
    }

    if (tag === 'hourly') await app.settleShellEnvRefresh()
    const hold = await app.startHeldRead({ id: caseId, holdMs: 3000 })
    const beforeLimitIdx = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A please continue\r')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimitIdx,
      'terminal Stop ERROR'
    )
    const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
    if (hold.listPromise) await hold.listPromise

    let bStart = null
    let bPrompt = null
    let bCompleted = null
    if (tag === 'hourly') {
      bStart = (await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeLimitIdx, 'terminal start B')).hit
      bPrompt = (await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeLimitIdx, 'terminal prompt B')).hit
      bCompleted = (
        await app.waitAgyEvent(
          (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
          30_000,
          beforeLimitIdx,
          'terminal COMPLETED B'
        )
      ).hit
      if (captureShot) await app.screenshot(`shot-${caseId}.png`)
    } else {
      await sleep(8000)
    }

    const evsAfter = app.readAgyEvents().slice(beforeLimitIdx)
    const bStarts = evsAfter.filter((e) => e.event === 'terminal/start' && e.account === 'B')
    const bPrompts = evsAfter.filter((e) => e.event === 'terminal/prompt' && e.account === 'B')
    const cUsageEvents = app.readAgyEvents().filter((e) => e.event === 'usage/c-start')
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const loginAfter = app.readActiveAgyLogin()
    const overlap = stopErr.t >= hold.holdStart.t && stopErr.t < holdEnd.t
    const autoBlocks = app.inspector.events.filter((e) => e.event === 'autoBlock' || e.event === 'busyDefer')

    const passed =
      tag === 'hourly'
        ? Boolean(
            overlap &&
              hostProof.verified &&
              selectedAfter === 'b' &&
              loginAfter.tag === 'b' &&
              bStarts.length === 1 &&
              bPrompts.length === 1 &&
              bStart?.conversationId === convId &&
              bStart?.resumed === true &&
              bCompleted &&
              (!IS_LINUX || cUsageEvents.length >= 1)
          )
        : Boolean(
            overlap &&
              hostProof.verified &&
              selectedAfter === 'a' &&
              loginAfter.tag === 'a' &&
              bStarts.length === 0 &&
              bPrompts.length === 0 &&
              autoBlocks.some((e) => e.event === 'autoBlock' && e.block === 'busy')
          )

    const res = {
      caseId,
      tag,
      passed,
      trigger: hold.trigger,
      menuProbe,
      convId,
      overlap,
      holdDurationMs: holdEnd.t - hold.holdStart.t,
      cUsageCount: cUsageEvents.length,
      bStarts: bStarts.length,
      bPrompts: bPrompts.length,
      bSameConv: bStart?.conversationId === convId,
      bResumed: Boolean(bStart?.resumed),
      bCompleted: Boolean(bCompleted),
      selectedAfter,
      loginAfter: loginAfter.tag,
      hostProof,
      autoBlocks
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} overlap=${overlap} selected=${selectedAfter} login=${loginAfter.tag} bStarts=${bStarts.length} sameConv=${res.bSameConv}`)
    return res
  } finally {
    await app.stop()
  }
}

// Case 2: Orchestration terminal worker at limit on A during 3 s held read
async function runCase2Trial(trialNum) {
  const caseId = `hourly-case2-t${trialNum}`
  log(`=== Starting ${caseId} ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch(true)
    app.writeScenario(baseScenario())
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    const coord = await app.rpc('terminal.create', {
      worktree: `path:${app.repoDir}`,
      presentation: 'background'
    })
    const coordHandle = coord?.handle || coord?.terminal?.handle || coord?.paneKey
    if (!coordHandle) throw new Error(`terminal.create missing handle: ${JSON.stringify(coord)}`)
    const runRes = await app.rpc('orchestration.runCreate', { from: coordHandle, objective: `Worker check ${caseId}` }, true)
    const runId = runRes?.run?.id || runRes?.id
    if (!runId) throw new Error(`runCreate missing runId: ${JSON.stringify(runRes)}`)

    const workerRes = await app.rpc(
      'orchestration.workerStart',
      {
        from: coordHandle,
        run: runId,
        worktree: `path:${app.repoDir}`,
        agent: 'antigravity',
        model: 'gemini-3-pro-m',
        spec: 'CTX_WORKER check status then TRIGGER_WORKER_LIMIT'
      },
      true
    )
    const workerMode = workerRes?.mode?.mode || null

    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'worker start A')
    const convId = startA.conversationId
    await app.waitAgyEvent((e) => e.event === 'terminal/worker_wait_gate' && e.account === 'A', 25_000, 0, 'worker wait gate')
    const hostProof = inspectLiveTerminalHost(app.userData)

    await app.settleShellEnvRefresh()
    const hold = await app.startHeldRead({ id: caseId, holdMs: 3000 })
    const beforeLimitIdx = app.readAgyEvents().length
    fs.writeFileSync(path.join(app.runDir, 'worker-fire-limit'), '1')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimitIdx,
      'worker Stop ERROR'
    )
    const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
    if (hold.listPromise) await hold.listPromise

    const bStart = (await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeLimitIdx, 'worker start B')).hit
    const bPrompt = (await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeLimitIdx, 'worker prompt B')).hit
    const bCompleted = (
      await app.waitAgyEvent(
        (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
        30_000,
        beforeLimitIdx,
        'worker COMPLETED B'
      )
    ).hit

    const evsAfter = app.readAgyEvents().slice(beforeLimitIdx)
    const bStarts = evsAfter.filter((e) => e.event === 'terminal/start' && e.account === 'B')
    const bPrompts = evsAfter.filter((e) => e.event === 'terminal/prompt' && e.account === 'B')
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const loginAfter = app.readActiveAgyLogin()
    const overlap = stopErr.t >= hold.holdStart.t && stopErr.t < holdEnd.t

    const passed = Boolean(
      workerMode === 'terminal' &&
        overlap &&
        hostProof.verified &&
        selectedAfter === 'b' &&
        loginAfter.tag === 'b' &&
        bStarts.length === 1 &&
        bPrompts.length === 1 &&
        bStart?.conversationId === convId &&
        bStart?.resumed === true &&
        bCompleted
    )

    const res = {
      caseId,
      passed,
      workerMode,
      trigger: hold.trigger,
      convId,
      overlap,
      bStarts: bStarts.length,
      bPrompts: bPrompts.length,
      bSameConv: bStart?.conversationId === convId,
      bResumed: Boolean(bStart?.resumed),
      bCompleted: Boolean(bCompleted),
      selectedAfter,
      loginAfter: loginAfter.tag,
      hostProof,
      autoBlocks: app.inspector.events.filter((e) => e.event === 'autoBlock' || e.event === 'busyDefer')
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} workerMode=${workerMode} overlap=${overlap} selected=${selectedAfter} bStarts=${bStarts.length}`)
    return res
  } finally {
    await app.stop()
  }
}

// Case 3: Chat at limit during 3 s held read (3a: moves on next try; 3b: person's own message in between not held up)
async function runCase3() {
  log('=== Starting Case 3 (chat retry + person message in between) ===')
  let retryRes
  {
    const caseId = 'hourly-case3a-retry'
    const app = new AppCase(caseId, { surface: 'chat', nativeChat: true })
    try {
      await app.launch(true)
      app.writeScenario(baseScenario())
      const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

      const launched = await app.rpc('agent.launch', {
        agent: 'antigravity',
        surface: 'chat',
        target: { kind: 'existing', worktree: `path:${app.repoDir}` },
        sessionOptions: { model: 'gemini-3-pro-m' },
        prompt: { text: 'SEED_CHAT CTX_CHAT', delivery: 'submit' },
        presentation: 'focused'
      })
      const sessionId = launched?.outcome?.sessionId || launched?.sessionId
      const { hit: newSess } = await app.waitAgyEvent((e) => e.event === 'session/new' && e.account === 'A', 25_000, 0, 'chat session/new A')
      const convId = newSess.sessionId
      await app.waitAgyEvent((e) => e.event === 'session/reply' && e.account === 'A', 25_000, 0, 'chat seed reply A')
      await sleep(600)

      const hold = await app.startHeldRead({ id: caseId, holdMs: 5000 })
      const beforeLimit = app.readAgyEvents().length
      const inspBefore = app.inspector.events.length
      await app.rpc('agent.send', { id: sessionId, text: 'TRIGGER_LIMIT_A chat limit' }, true)
      const { hit: refusal } = await app.waitAgyEvent((e) => e.event === 'session/quota_refusal' && e.account === 'A', 20_000, beforeLimit, 'chat refusal A')
      const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
      if (hold.listPromise) await hold.listPromise

      const busyBeforeEnd = app.inspector.events
        .slice(inspBefore)
        .some((e) => (e.event === 'autoBlock' && e.block === 'busy' && e.t <= holdEnd.t + 500) || (e.event === 'busyDefer' && e.t <= holdEnd.t + 500))

      const { hit: bResume } = await app.waitAgyEvent(
        (e) => (e.event === 'session/load' || e.event === 'session/resume') && e.account === 'B',
        35_000,
        beforeLimit,
        'chat resume B'
      )
      const { hit: bReply } = await app.waitAgyEvent((e) => e.event === 'session/reply' && e.account === 'B', 25_000, beforeLimit, 'chat reply B')
      const state = await app.getAccountState()
      const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
      const bPrompts = app.readAgyEvents().slice(beforeLimit).filter((e) => e.event === 'session/prompt' && e.account === 'B')
      const overlap = refusal.t >= hold.holdStart.t && refusal.t < holdEnd.t

      retryRes = {
        caseId,
        passed: Boolean(overlap && busyBeforeEnd && selectedAfter === 'b' && bResume.sessionId === convId && bPrompts.length === 1 && bReply),
        trigger: hold.trigger,
        convId,
        overlap,
        busyBeforeEnd,
        selectedAfter,
        bSameConv: bResume.sessionId === convId,
        bPrompts: bPrompts.length,
        retryDelayMs: bResume.t - refusal.t
      }
      fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(retryRes, null, 2))
      log(`[${caseId}] passed=${retryRes.passed} busyBeforeEnd=${busyBeforeEnd} selected=${selectedAfter} retryDelayMs=${retryRes.retryDelayMs}`)
    } finally {
      await app.stop()
    }
  }

  let personRes
  {
    const caseId = 'hourly-case3b-person-msg'
    const app = new AppCase(caseId, { surface: 'chat', nativeChat: true })
    try {
      await app.launch(true)
      app.writeScenario(baseScenario())
      const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

      const launched = await app.rpc('agent.launch', {
        agent: 'antigravity',
        surface: 'chat',
        target: { kind: 'existing', worktree: `path:${app.repoDir}` },
        sessionOptions: { model: 'gemini-3-pro-m' },
        prompt: { text: 'SEED_CHAT CTX_CHAT', delivery: 'submit' },
        presentation: 'focused'
      })
      const sessionId = launched?.outcome?.sessionId || launched?.sessionId
      await app.waitAgyEvent((e) => e.event === 'session/reply' && e.account === 'A', 25_000, 0, 'chat seed reply A')
      await sleep(600)

      const hold = await app.startHeldRead({ id: caseId, holdMs: 5000 })
      const beforeLimit = app.readAgyEvents().length
      const inspBefore = app.inspector.events.length
      await app.rpc('agent.send', { id: sessionId, text: 'TRIGGER_LIMIT_A chat limit' }, true)
      const { hit: refusal } = await app.waitAgyEvent((e) => e.event === 'session/quota_refusal' && e.account === 'A', 20_000, beforeLimit, 'chat refusal A')
      await sleep(400)

      const personSentAt = Date.now()
      const idxBeforePerson = app.readAgyEvents().length
      await app.rpc('agent.send', { id: sessionId, text: 'PERSON_OWN_MSG quick reply please' }, true)
      const { hit: turnStart } = await app.waitAgyEvent((e) => e.event === 'version' || e.event === 'acp/start' || e.event === 'session/prompt', 5000, idxBeforePerson, 'person turn start')
      const { hit: personReply } = await app.waitAgyEvent(
        (e) => e.event === 'session/reply' && e.promptPreview?.includes('PERSON_OWN_MSG'),
        20_000,
        idxBeforePerson,
        'person own reply'
      )
      const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
      if (hold.listPromise) await hold.listPromise
      await sleep(1000)

      const state = await app.getAccountState()
      const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
      const busyBeforeEnd = app.inspector.events
        .slice(inspBefore)
        .some((e) => (e.event === 'autoBlock' && e.block === 'busy' && e.t <= holdEnd.t + 500) || (e.event === 'busyDefer' && e.t <= holdEnd.t + 500))
      const turnStartWaitMs = turnStart.t - personSentAt
      const turnStartedBeforeHoldEnd = turnStart.t < holdEnd.t - 500 && turnStartWaitMs < 2000
      const personWaitMs = personReply.t - personSentAt
      const overlap = refusal.t >= hold.holdStart.t && refusal.t < holdEnd.t

      personRes = {
        caseId,
        passed: Boolean(overlap && busyBeforeEnd && turnStartedBeforeHoldEnd && personReply && selectedAfter === 'a'),
        trigger: hold.trigger,
        overlap,
        busyBeforeEnd,
        turnStartWaitMs,
        turnStartedBeforeHoldEnd,
        personWaitMs,
        repliedBeforeHoldEnd: personReply.t < holdEnd.t,
        selectedAfter
      }
      fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(personRes, null, 2))
      log(`[${caseId}] passed=${personRes.passed} busy=${busyBeforeEnd} turnStartWaitMs=${turnStartWaitMs} personWaitMs=${personWaitMs} selected=${selectedAfter}`)
    } finally {
      await app.stop()
    }
  }

  return { passed: Boolean(retryRes.passed && personRes.passed), retry: retryRes, personMsg: personRes }
}

// Case 4: Person picks C by hand during the 3 s held read -> C stays
async function runCase4() {
  const caseId = 'hourly-case4'
  log(`=== Starting ${caseId} (manual pick C in between) ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch(true)
    app.writeScenario(baseScenario())
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    const { ptyId } = await app.launchTerminalAgent('antigravity', 'SEED_TERM CTX_TERM')
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    const hostProof = inspectLiveTerminalHost(app.userData)
    await sleep(400)

    await app.settleShellEnvRefresh()
    const hold = await app.startHeldRead({ id: caseId, holdMs: 3500 })
    const beforeLimit = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A manual pick race\r')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimit,
      'terminal Stop ERROR'
    )
    await sleep(500)
    const manualPickAt = Date.now()
    const pickPromise = app.rpc('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: ids.c, runningSessions: 'keep' })
    const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
    await pickPromise
    if (hold.listPromise) await hold.listPromise
    await sleep(8000)

    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const loginAfter = app.readActiveAgyLogin()
    const bStarts = app.readAgyEvents().slice(beforeLimit).filter((e) => e.event === 'terminal/start' && e.account === 'B')
    const manualInBetween = manualPickAt >= stopErr.t && manualPickAt < holdEnd.t

    const res = {
      caseId,
      passed: Boolean(hostProof.verified && manualInBetween && selectedAfter === 'c' && loginAfter.tag === 'c' && bStarts.length === 0),
      trigger: hold.trigger,
      manualInBetween,
      selectedAfter,
      loginAfter: loginAfter.tag,
      bStarts: bStarts.length,
      hostProof
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${res.passed} manualInBetween=${manualInBetween} selected=${selectedAfter} login=${loginAfter.tag} bStarts=${bStarts.length}`)
    return res
  } finally {
    await app.stop()
  }
}

// Case 5 (Linux only): B renews its login during the read -> B works with new login, nobody signed out
async function runCase5() {
  const caseId = 'hourly-case5'
  if (!IS_LINUX) {
    const skipped = { caseId, status: 'not_applicable', passed: false, reason: 'Case 5 is Linux-only (inactive B renewal probe does not run on macOS/Windows).' }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(skipped, null, 2))
    return skipped
  }
  log(`=== Starting ${caseId} (Linux: B renews login during read) ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch(true)
    app.writeScenario({
      rotate: 'B',
      renewTag: 'renewed',
      holdMs: 3000,
      accounts: {
        A: { limitOnTrigger: true, usageRemainingFraction: 0.85 },
        B: { usageRemainingFraction: 0.85 },
        C: { usageRemainingFraction: 0.75 }
      }
    })
    const ids = await app.seedAccounts({ refreshTags: ['c', 'a'], initialSelect: 'a' })

    const { ptyId } = await app.launchTerminalAgent('antigravity', 'SEED_TERM CTX_TERM')
    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'terminal start A')
    const convId = startA.conversationId
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    const hostProof = inspectLiveTerminalHost(app.userData)
    await sleep(400)

    const beforeEvIdx = app.readAgyEvents().length
    const probeFile = path.join(app.runDir, 'probe-start')
    try { fs.unlinkSync(probeFile) } catch {}
    await app.openAntigravityUsageMenu()
    let pDead = Date.now() + 8000
    while (Date.now() < pDead && !fs.existsSync(probeFile)) await sleep(40)
    if (!fs.existsSync(probeFile)) {
      await app.page.evaluate(() => {
        void window.api.rateLimits?.fetchInactiveAntigravityAccounts?.(true)
      })
    }
    const { hit: probeStart } = await app.waitAgyEvent((e) => e.event === 'probe-start' && e.account === 'B', 15_000, beforeEvIdx, 'B probe-start')
    const { hit: renewed } = await app.waitAgyEvent((e) => e.event === 'renewed' && e.account === 'B', 15_000, beforeEvIdx, 'B renewed')

    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A during B renewal\r')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeEvIdx,
      'terminal Stop ERROR'
    )
    const { hit: released } = await app.waitAgyEvent((e) => e.event === 'released' && e.account === 'B', 15_000, beforeEvIdx, 'B probe released')

    const { hit: bStart } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeEvIdx, 'terminal start B')
    await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeEvIdx, 'terminal prompt B')
    const { hit: bCompleted } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      30_000,
      beforeEvIdx,
      'terminal COMPLETED B'
    )

    const evsAfter = app.readAgyEvents().slice(beforeEvIdx)
    const refused = evsAfter.filter((e) => e.event === 'refused')
    const acceptedB = evsAfter.filter((e) => e.event === 'accepted' && e.account === 'B')
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const signedOutAccounts = (state.list.accounts || []).filter((a) => a.signedOut || a.authStatus === 'signed_out')
    const loginAfter = app.readActiveAgyLogin()
    const overlap = stopErr.t >= probeStart.t && stopErr.t < released.t

    const res = {
      caseId,
      status: 'passed',
      passed: Boolean(
        hostProof.verified &&
          overlap &&
          selectedAfter === 'b' &&
          bStart.conversationId === convId &&
          bStart.resumed === true &&
          bStart.refreshToken === renewed.newRefresh &&
          loginAfter.refreshToken === renewed.newRefresh &&
          refused.length === 0 &&
          acceptedB.length >= 1 &&
          signedOutAccounts.length === 0 &&
          (state.list.accounts || []).length === 3 &&
          bCompleted
      ),
      convId,
      overlap,
      renewedToken: renewed.newRefresh,
      loginRefreshToken: loginAfter.refreshToken,
      bStartRefreshToken: bStart.refreshToken,
      refusedCount: refused.length,
      acceptedBCount: acceptedB.length,
      signedOutCount: signedOutAccounts.length,
      accountCount: (state.list.accounts || []).length,
      selectedAfter,
      hostProof
    }
    if (!res.passed) res.status = 'failed'
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${res.passed} overlap=${overlap} token=${loginAfter.refreshToken} refused=${refused.length} signedOut=${signedOutAccounts.length}`)
    return res
  } finally {
    await app.stop()
  }
}

// Case 6: Quick look for something newly broken:
// 6a: No-read Antigravity terminal limit goes on once on B, same conv
// 6b: Codex and Claude Restart after switch by hand bring same conversation back
// 6c: Quit and restart Orca: selection, names and logins as before
async function runCase6() {
  const caseId = 'hourly-case6'
  log(`=== Starting ${caseId} (no-read limit + Codex/Claude Restart + quit/restart Orca) ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false, seedCodex: true, seedClaude: true })
  try {
    await app.launch(false)
    app.writeScenario(baseScenario())
    const ids = await app.seedAccounts({ refreshTags: ['b', 'c', 'a'], initialSelect: 'a' })

    // --- 6a: Without any read, Antigravity terminal at limit goes on once on B, same conv ---
    const agyTerm = await app.launchTerminalAgent('antigravity', 'SEED_6A CTX_TERM')
    const { hit: agyStartA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, '6a start A')
    const agyConvId = agyStartA.conversationId
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      '6a seed COMPLETED A'
    )
    const hostProofBoot1 = inspectLiveTerminalHost(app.userData)
    await sleep(300)

    const before6a = app.readAgyEvents().length
    await app.ptyWrite(agyTerm.ptyId, 'TRIGGER_LIMIT_A no read\r')
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      before6a,
      '6a Stop ERROR'
    )
    const { hit: agyStartB } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, before6a, '6a start B')
    await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, before6a, '6a prompt B')
    const { hit: agyDoneB } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      30_000,
      before6a,
      '6a COMPLETED B'
    )
    const evs6a = app.readAgyEvents().slice(before6a)
    const st6a = await app.getAccountState()
    const sel6a = Object.entries(ids).find(([, v]) => v === st6a.list.selectedAccountId)?.[0] || st6a.list.selectedAccountId
    const login6a = app.readActiveAgyLogin()
    const part6a = {
      passed: Boolean(
        hostProofBoot1.verified &&
          sel6a === 'b' &&
          login6a.tag === 'b' &&
          evs6a.filter((e) => e.event === 'terminal/start' && e.account === 'B').length === 1 &&
          evs6a.filter((e) => e.event === 'terminal/prompt' && e.account === 'B').length === 1 &&
          agyStartB.conversationId === agyConvId &&
          agyStartB.resumed === true &&
          agyDoneB
      ),
      convId: agyConvId,
      bSameConv: agyStartB.conversationId === agyConvId,
      bResumed: Boolean(agyStartB.resumed),
      selectedAfter: sel6a,
      loginAfter: login6a.tag
    }
    log(`[${caseId}:6a] passed=${part6a.passed} sameConv=${part6a.bSameConv} selected=${sel6a}`)

    // --- 6b-i: Codex manual switch A -> B + Restart brings same conversation back ---
    const codexTerm = await app.launchTerminalAgent('codex')
    const { hit: codexStartA } = await app.waitLogEvent(
      app.codexLogPath,
      (e) => e.event === 'start' && e.paneKey === codexTerm.paneKey && e.account === 'A',
      25_000,
      0,
      'codex start A'
    )
    const codexConvId = codexStartA.conversationId
    await app.ptyWrite(codexTerm.ptyId, 'CODEX_SEED_ALPHA\r')
    await app.waitLogEvent(app.codexLogPath, (e) => e.event === 'prompt' && e.account === 'A', 15_000, 0, 'codex prompt A')
    await sleep(400)

    const codexIdxBefore = app.readCodexEvents().length
    await app.page.evaluate(() => window.api.codexAccounts.select({ accountId: 'codex-acct-b', runtime: 'host' }))
    const codexDlg = app.page.locator('[role="dialog"]:visible').filter({ hasText: /Codex account switched|Restart/i }).first()
    await codexDlg.waitFor({ state: 'visible', timeout: 15_000 })
    const codexRestartBtn = codexDlg.locator('button:visible:not([disabled])').filter({ hasText: /^Restart$|Restart all/i }).first()
    await codexRestartBtn.click({ force: true })
    const { hit: codexStartB } = await app.waitLogEvent(
      app.codexLogPath,
      (e) => e.event === 'start' && e.paneKey === codexTerm.paneKey && e.account === 'B',
      25_000,
      codexIdxBefore,
      'codex start B'
    )
    await sleep(600)
    const codexPtyB = (await app.getPtys()).find((p) => p.paneKey === codexTerm.paneKey)
    let codexPromptB = null
    if (codexPtyB) {
      const pIdx = app.readCodexEvents().length
      await app.ptyWrite(codexPtyB.id, 'CODEX_VERIFY_BRAVO\r')
      codexPromptB = (
        await app.waitLogEvent(app.codexLogPath, (e) => e.event === 'prompt' && e.account === 'B' && e.conversationId === codexConvId, 15_000, pIdx, 'codex prompt B')
      ).hit
    }
    const part6bCodex = {
      passed: Boolean(codexStartB.resumed === true && codexStartB.conversationId === codexConvId && codexPromptB),
      origConvId: codexConvId,
      resumedConvId: codexStartB.conversationId,
      resumed: Boolean(codexStartB.resumed),
      answeredOnB: Boolean(codexPromptB)
    }
    log(`[${caseId}:6b-codex] passed=${part6bCodex.passed} sameConv=${codexStartB.conversationId === codexConvId} resumed=${codexStartB.resumed}`)

    // --- 6b-ii: Claude manual switch A -> B + Restart brings same conversation back ---
    const claudeTerm = await app.launchTerminalAgent('claude')
    const { hit: claudeStartA } = await app.waitLogEvent(
      app.claudeLogPath,
      (e) => e.event === 'start' && e.paneKey === claudeTerm.paneKey && e.account === 'A',
      25_000,
      0,
      'claude start A'
    )
    const claudeConvId = claudeStartA.conversationId
    await app.ptyWrite(claudeTerm.ptyId, 'CLAUDE_SEED_ALPHA\r')
    await app.waitLogEvent(app.claudeLogPath, (e) => e.event === 'prompt' && e.account === 'A', 15_000, 0, 'claude prompt A')
    await sleep(300)
    await app.ptyWrite(claudeTerm.ptyId, 'HOLD_BUSY\r')
    await app.waitLogEvent(app.claudeLogPath, (e) => e.event === 'held_busy' && e.account === 'A', 15_000, 0, 'claude held_busy')
    await sleep(400)

    const claudeIdxBefore = app.readClaudeEvents().length
    // Switch Claude via Usage menu -> Claude -> claude-b@example.invalid
    await app.dismissPopups()
    let clickedClaudeMenu = false
    const usageBtn = app.page
      .locator('div[data-usage-row]:not([aria-hidden="true"]) button[data-usage-trigger]:visible, button[aria-label="Usage"]:visible')
      .first()
    if (await usageBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
      await usageBtn.click({ force: true })
      await sleep(450)
      const claudeRow = app.page
        .locator('[data-slot="dropdown-menu-sub-trigger"]:has-text("Claude"), [role="menu"] :text-is("Claude")')
        .first()
      if (await claudeRow.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
        await claudeRow.hover({ force: true })
        await sleep(450)
        const optB = app.page
          .locator('[role="menuitem"]:visible, [role="menuitemradio"]:visible')
          .filter({ hasText: /Claude Account B|claude-b@example\.invalid/i })
          .first()
        if (await optB.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
          await optB.click({ force: true })
          clickedClaudeMenu = true
        }
      }
    }
    if (!clickedClaudeMenu) {
      await app.page.keyboard.press('Escape').catch(() => {})
      await app.dismissPopups()
      await app.page.evaluate(() => window.api.claudeAccounts.select({ accountId: 'claude-acct-b', runtime: 'host' }).catch(() => {}))
    }
    await app.dismissPopups()
    const claudeRestartBtn = app.page
      .locator('[role="dialog"] button:visible, [data-sonner-toast] button:visible')
      .filter({ hasText: /^Restart/i })
      .first()
    const restartBtnVisible = await claudeRestartBtn.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)
    log(`[${caseId}:6b-claude] clickedClaudeMenu=${clickedClaudeMenu} restartBtnVisible=${restartBtnVisible}`)
    if (restartBtnVisible) {
      await claudeRestartBtn.click({ force: true })
    }
    const { hit: claudeStartB } = await app.waitLogEvent(
      app.claudeLogPath,
      (e) => e.event === 'start' && e.paneKey === claudeTerm.paneKey && e.account === 'B',
      25_000,
      claudeIdxBefore,
      'claude start B'
    )
    await sleep(600)
    const claudePtyB = (await app.getPtys()).find((p) => p.paneKey === claudeTerm.paneKey)
    let claudePromptB = null
    if (claudePtyB) {
      const pIdx = app.readClaudeEvents().length
      await app.ptyWrite(claudePtyB.id, 'CLAUDE_VERIFY_BRAVO\r')
      claudePromptB = (
        await app.waitLogEvent(app.claudeLogPath, (e) => e.event === 'prompt' && e.account === 'B' && e.conversationId === claudeConvId, 15_000, pIdx, 'claude prompt B')
      ).hit
    }
    const part6bClaude = {
      passed: Boolean(claudeStartB.resumed === true && claudeStartB.conversationId === claudeConvId && claudePromptB),
      switchedViaMenu: clickedClaudeMenu,
      origConvId: claudeConvId,
      resumedConvId: claudeStartB.conversationId,
      resumed: Boolean(claudeStartB.resumed),
      answeredOnB: Boolean(claudePromptB)
    }
    log(`[${caseId}:6b-claude] passed=${part6bClaude.passed} viaMenu=${clickedClaudeMenu} sameConv=${claudeStartB.conversationId === claudeConvId} resumed=${claudeStartB.resumed}`)

    // --- 6c: Quit and restart Orca -> selection, names and logins as before ---
    await app.rpc('accounts.antigravityRename', { target: { runtime: 'host' }, accountId: ids.c, displayName: 'Account C Renamed' })
    await sleep(300)
    const beforeQuit = await app.getAccountState()
    const quitInfo = await app.closeAppForRestart()
    await app.launch(false)
    await sleep(1200)
    const afterRestart = await app.getAccountState()
    const selAfterRestart = Object.entries(ids).find(([, v]) => v === afterRestart.list.selectedAccountId)?.[0] || afterRestart.list.selectedAccountId
    const namesAfter = (afterRestart.list.accounts || []).map((a) => ({ id: a.id, name: a.displayName, signedOut: Boolean(a.signedOut) }))
    const namesMatch =
      namesAfter.length === 3 &&
      namesAfter.find((a) => a.id === ids.a)?.name === 'Account A' &&
      namesAfter.find((a) => a.id === ids.b)?.name === 'Account B' &&
      namesAfter.find((a) => a.id === ids.c)?.name === 'Account C Renamed' &&
      namesAfter.every((a) => !a.signedOut)
    const loginAfterRestart = app.readActiveAgyLogin()

    // Prove all 3 saved logins still work after cold restart
    const loginChecks = {}
    for (const tag of ['c', 'a', 'b']) {
      await app.rpc('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: ids[tag], runningSessions: 'keep' })
      await sleep(300)
      const active = app.readActiveAgyLogin()
      const usage = await app.refreshActiveUsage(ids[tag])
      loginChecks[tag] = { activeTag: active.tag, usageStatus: usage?.rateLimits?.status || null, ok: active.tag === tag && usage?.rateLimits?.status === 'ok' }
    }
    const postIdx = app.readAgyEvents().length
    await app.launchTerminalAgent('antigravity', 'SEED_POST_RESTART')
    const { hit: postStartB } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, postIdx, 'post-restart terminal B')
    const hostProofBoot2 = inspectLiveTerminalHost(app.userData)
    await app.screenshot('shot-case6-restarted.png')

    const part6c = {
      passed: Boolean(
        hostProofBoot2.verified &&
          Boolean(postStartB) &&
          selAfterRestart === 'b' &&
          loginAfterRestart.tag === 'b' &&
          namesMatch &&
          loginChecks.a.ok &&
          loginChecks.b.ok &&
          loginChecks.c.ok
      ),
      gracefulQuit: quitInfo.graceful,
      selectedBefore: Object.entries(ids).find(([, v]) => v === beforeQuit.list.selectedAccountId)?.[0] || null,
      selectedAfter: selAfterRestart,
      loginAfterRestart: loginAfterRestart.tag,
      namesAfter,
      namesMatch,
      loginChecks,
      hostProofBoot2
    }
    log(`[${caseId}:6c] passed=${part6c.passed} graceful=${quitInfo.graceful} selAfter=${selAfterRestart} namesMatch=${namesMatch}`)

    const res = {
      caseId,
      passed: Boolean(part6a.passed && part6bCodex.passed && part6bClaude.passed && part6c.passed),
      part6a,
      part6bCodex,
      part6bClaude,
      part6c,
      hostProofBoot1
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    return res
  } finally {
    await app.stop()
  }
}

async function main() {
  const { mode, cases: requestedCases } = parseCliArgs()
  if (IS_MAC) clearMacKeychainItems()
  if (IS_WIN) clearWinCredMan()

  const summary = {
    env: {
      startedAt: new Date().toISOString(),
      buildLabel: BUILD_LABEL,
      mode,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      electronBin: ELECTRON_BIN,
      asarPath: ASAR_PATH,
      termHostBin: TERM_HOST_BIN,
      termHostExpectedSha: TERM_HOST_SHA,
      psModuleAnalysisCachePathSet: IS_WIN ? Boolean(process.env.PSModuleAnalysisCachePath) : null,
      keyringBefore: checkKeyringClean()
    },
    results: {},
    cases: {},
    errors: {}
  }

  async function runStep(name, fn) {
    try {
      const r = await fn()
      summary.results[name] = r
      return r
    } catch (err) {
      log(`ERROR in ${name}: ${err?.stack || err}`)
      summary.errors[name] = String(err?.stack || err)
      summary.results[name] = { passed: false, error: String(err?.message || err) }
      return summary.results[name]
    }
  }

  if (mode === 'compare') {
    const trials = []
    for (let i = 1; i <= 2; i++) {
      trials.push(await runStep(`compare-case1-t${i}`, () => runCase1Trial('compare', i, false)))
    }
    const passCount = trials.filter((t) => t?.passed).length
    summary.cases.compareCase1 = passCount === 2 ? 'passed' : 'failed'
    summary.score = `${passCount}/2`
  } else {
    const want = (k) => !requestedCases || requestedCases.includes(k)

    if (want('case1')) {
      const trials = []
      for (let i = 1; i <= 5; i++) {
        trials.push(await runStep(`case1-t${i}`, () => runCase1Trial('hourly', i, i === 1)))
      }
      const passCount = trials.filter((t) => t?.passed).length
      summary.results.case1 = { passed: passCount === 5, passCount, total: 5, trials }
      summary.cases.case1 = passCount === 5 ? 'passed' : 'failed'
    }

    if (want('case2')) {
      const trials = []
      for (let i = 1; i <= 3; i++) {
        trials.push(await runStep(`case2-t${i}`, () => runCase2Trial(i)))
      }
      const passCount = trials.filter((t) => t?.passed).length
      summary.results.case2 = { passed: passCount === 3, passCount, total: 3, trials }
      summary.cases.case2 = passCount === 3 ? 'passed' : 'failed'
    }

    if (want('case3')) {
      const r = await runStep('case3', () => runCase3())
      summary.cases.case3 = r?.passed ? 'passed' : 'failed'
    }

    if (want('case4')) {
      const r = await runStep('case4', () => runCase4())
      summary.cases.case4 = r?.passed ? 'passed' : 'failed'
    }

    if (want('case5')) {
      const r = await runStep('case5', () => runCase5())
      summary.cases.case5 = r?.status === 'not_applicable' ? 'not_applicable' : r?.passed ? 'passed' : 'failed'
    }

    if (want('case6')) {
      const r = await runStep('case6', () => runCase6())
      summary.cases.case6 = r?.passed ? 'passed' : 'failed'
    }

    const applicable = Object.values(summary.cases).filter((v) => v !== 'not_applicable')
    const passedCount = applicable.filter((v) => v === 'passed').length
    summary.score = `${passedCount}/${applicable.length}`
  }

  summary.keyringAfter = checkKeyringClean()
  summary.finishedAt = new Date().toISOString()
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2))
  log(`=== Finished mode=${mode} score=${summary.score} cases=${JSON.stringify(summary.cases)} ===`)

  const anyFailed = Object.values(summary.cases).some((v) => v === 'failed') || Object.keys(summary.errors).length > 0
  if (anyFailed) process.exitCode = 1
}

main().catch((err) => {
  log(`FATAL: ${err?.stack || err}`)
  process.exit(1)
})
