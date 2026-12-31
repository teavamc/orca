#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const isWin = process.platform === 'win32'
try {
  process.title = 'codex'
  if (process.platform === 'linux') fs.writeFileSync('/proc/self/comm', 'codex')
} catch {}

const argv = process.argv.slice(2)
if (argv.includes('--version') || argv.includes('-v') || argv.includes('-V')) {
  process.stdout.write('codex-cli 0.177.3\n')
  process.exit(0)
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: codex [OPTIONS] [PROMPT]\n  --dangerously-bypass-approvals-and-sandbox\n  resume <ID>\n')
  process.exit(0)
}
if (argv[0] === 'features') {
  process.stdout.write('shell_snapshot true\n')
  process.exit(0)
}
if (argv.includes('app-server')) {
  process.exit(0)
}

const homeDir = isWin ? process.env.USERPROFILE || process.env.HOME || '' : process.env.HOME || ''
const codexHome = process.env.CODEX_HOME || path.join(homeDir, '.codex')
const runDir = process.env.CHECK_AGY_RUN_DIR || path.dirname(process.env.CHECK_CODEX_LOG || path.resolve(path.dirname(process.argv[1]), '..'))
const logPath = process.env.CHECK_CODEX_LOG || path.join(runDir, 'codex-events.jsonl')
const parentPid = Number(process.env.CHECK_AGENT_PID || process.pid)
const binDir = path.dirname(process.env.CHECK_AGENT_EXE || process.argv[1])
const credTool = path.join(binDir, 'cred-tool.exe')

function readStartupAccount() {
  try {
    const authPath = path.join(codexHome, 'auth.json')
    if (!fs.existsSync(authPath)) return { account: 'none', email: null, codexHome }
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'))
    const acctId = raw?.tokens?.account_id || ''
    const idTok = raw?.tokens?.id_token || ''
    let email = null
    if (typeof idTok === 'string' && idTok.split('.').length === 3) {
      try {
        email = JSON.parse(Buffer.from(idTok.split('.')[1], 'base64url').toString('utf8')).email || null
      } catch {}
    }
    let account = 'unknown'
    if (acctId.includes('acct_fake_a') || acctId.includes('acct_a') || codexHome.includes('codex-acct-a') || codexHome.includes('fake-acct-a')) account = 'A'
    else if (acctId.includes('acct_fake_b') || acctId.includes('acct_b') || codexHome.includes('codex-acct-b') || codexHome.includes('fake-acct-b')) account = 'B'
    else if (acctId.includes('system')) account = 'System'
    return { account, email, codexHome }
  } catch {
    return { account: 'error', email: null, codexHome }
  }
}

const startup = readStartupAccount()

function logEvent(event, extra = {}) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({
        t: Date.now(),
        pid: parentPid,
        account: startup.account,
        email: startup.email,
        codexHome: path.relative(runDir, startup.codexHome).replaceAll('\\', '/'),
        paneKey: process.env.ORCA_PANE_KEY || null,
        event,
        ...extra
      })}\n`
    )
  } catch {}
}

let resumedId = null
let initialPrompt = null
const resumeIdx = argv.indexOf('resume')
if (resumeIdx >= 0 && argv[resumeIdx + 1] && !argv[resumeIdx + 1].startsWith('-')) {
  resumedId = argv[resumeIdx + 1]
  for (let i = resumeIdx + 2; i < argv.length; i++) {
    if (!argv[i].startsWith('-')) {
      initialPrompt = argv[i]
      break
    }
  }
} else {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('-')) {
      if (['-m', '--model', '-c', '--config', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval'].includes(a)) i++
      continue
    }
    initialPrompt = a
    break
  }
}

const conversationId = resumedId || crypto.randomUUID()
const cwd = process.cwd()

function rolloutPathFor(id) {
  const dir = path.join(codexHome, 'sessions', '2026', '12', '31')
  fs.mkdirSync(dir, { recursive: true })
  const existing = fs.readdirSync(dir).find((f) => f.endsWith(`-${id}.jsonl`))
  if (existing) return path.join(dir, existing)
  return path.join(dir, `rollout-2026-12-31T04-00-00-${id}.jsonl`)
}

const transcriptPath = rolloutPathFor(conversationId)

function appendRollout(role, text) {
  try {
    if (!fs.existsSync(transcriptPath)) {
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd, timestamp: new Date().toISOString() } })}\n`
      )
    }
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'response_item', payload: { role, content: [{ type: 'input_text', text }] } })}\n`
    )
  } catch {}
}

function invokeCodexHook(eventName, extra = {}) {
  const payload = JSON.stringify({
    hook_event_name: eventName,
    session_id: conversationId,
    transcript_path: transcriptPath,
    cwd,
    model: 'gpt-5.4',
    ...extra
  })
  if (isWin) {
    const candidates = [path.join(codexHome, 'hooks.json'), path.join(homeDir, '.codex', 'hooks.json')]
    const hooksFile = candidates.find((p) => fs.existsSync(p))
    if (hooksFile) {
      try {
        const cfg = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
        const groups = cfg?.hooks?.[eventName] || []
        for (const grp of groups) {
          const list = Array.isArray(grp?.hooks) ? grp.hooks : [grp]
          for (const h of list) {
            if (h?.type === 'command' && typeof h.command === 'string' && h.command.trim()) {
              const cmd = h.command.trim()
              const args = !cmd.includes(' ') && /\.cmd$/i.test(cmd) ? ['/d', '/c', cmd.replaceAll('/', '\\')] : ['/d', '/s', '/c', cmd]
              spawnSync(process.env.ComSpec || 'cmd.exe', args, {
                input: payload,
                encoding: 'utf8',
                timeout: 6000,
                env: { ...process.env, ORCA_HOOK_AGENT_PID: String(parentPid) }
              })
            }
          }
        }
        logEvent('hook', { eventName, conversationId })
        return
      } catch (err) {
        logEvent('hook_error', { eventName, error: String(err) })
        return
      }
    }
  }
  const hookFile = isWin ? 'codex-hook.cmd' : 'codex-hook.sh'
  const candidates = [
    process.env.ORCA_AGENT_HOOK_ROOT && path.join(process.env.ORCA_AGENT_HOOK_ROOT, 'agent-hooks', hookFile),
    path.join(homeDir, '.orca', 'agent-hooks', hookFile)
  ].filter(Boolean)
  const hookScript = candidates.find((p) => fs.existsSync(p))
  if (!hookScript) {
    logEvent('hook_missing', { eventName })
    return
  }
  try {
    if (isWin) {
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', hookScript], {
        input: payload,
        env: process.env,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 6000
      })
    } else {
      execFileSync('/bin/sh', [hookScript], {
        input: payload,
        env: process.env,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 6000
      })
    }
    logEvent('hook', { eventName, conversationId })
  } catch (err) {
    logEvent('hook_error', { eventName, error: String(err) })
  }
}

let lockProc = null
if (isWin && fs.existsSync(credTool)) {
  const lockPath = path.join(codexHome, 'thread-writer-locks', `${conversationId}.lock`)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  lockProc = spawn(credTool, ['holdlock', lockPath], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
}
function releaseLock() {
  if (!lockProc) return
  try { lockProc.stdin.end('\n') } catch {}
  try { lockProc.kill() } catch {}
  lockProc = null
}

function drawPrompt() {
  process.stdout.write(`\nCodex stand-in (Account ${startup.account}, ${conversationId})\n> `)
}

logEvent('start', { argv, conversationId, resumed: Boolean(resumedId) })
appendRollout('system', `started account=${startup.account}`)
invokeCodexHook('SessionStart', { source: resumedId ? 'resume' : 'startup' })
invokeCodexHook('Stop')
drawPrompt()

function handlePrompt(raw) {
  const text = raw
    .replace(/\x1b\[200~/g, '')
    .replace(/\x1b\[201~/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .trim()
  if (!text) return
  if (text === '/exit' || text === '/quit') {
    releaseLock()
    logEvent('exit_cmd', { conversationId })
    process.exit(0)
  }
  appendRollout('user', text)
  logEvent('prompt', { conversationId, resumed: Boolean(resumedId), text: text.slice(0, 200) })
  invokeCodexHook('UserPromptSubmit', { prompt: text })
  setTimeout(() => {
    const reply = `Codex reply on Account ${startup.account} (${conversationId})`
    appendRollout('assistant', reply)
    process.stdout.write(`\n${reply}\n`)
    invokeCodexHook('Stop', { last_assistant_message: reply })
    drawPrompt()
  }, 120)
}

if (initialPrompt) {
  setTimeout(() => handlePrompt(initialPrompt), 250)
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.search(/[\r\n]/)) >= 0) {
    const line = buf.slice(0, nl)
    buf = buf.slice(nl + 1)
    if (line.trim()) handlePrompt(line)
  }
})
process.stdin.on('end', () => {
  releaseLock()
  logEvent('stdin_close', { conversationId })
  process.exit(0)
})
process.stdin.resume()
process.on('exit', () => releaseLock())
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    releaseLock()
    logEvent(sig.toLowerCase(), { conversationId })
    process.exit(0)
  })
}
