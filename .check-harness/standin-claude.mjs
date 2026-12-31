#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const isWin = process.platform === 'win32'
try {
  process.title = 'claude'
  if (process.platform === 'linux') fs.writeFileSync('/proc/self/comm', 'claude')
} catch {}

const argv = process.argv.slice(2)
if (argv.includes('--version') || argv.includes('-v') || argv.includes('-V')) {
  process.stdout.write('2.1.354 (Claude Code)\n')
  process.exit(0)
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options] [prompt]\n  --dangerously-skip-permissions\n  --resume <id>\n')
  process.exit(0)
}

const homeDir = isWin ? process.env.USERPROFILE || process.env.HOME || '' : process.env.HOME || ''
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude')
const runDir = process.env.CHECK_AGY_RUN_DIR || path.dirname(process.env.CHECK_CLAUDE_LOG || path.resolve(path.dirname(process.argv[1]), '..'))
const logPath = process.env.CHECK_CLAUDE_LOG || path.join(runDir, 'claude-events.jsonl')
const parentPid = Number(process.env.CHECK_AGENT_PID || process.pid)

function readStartupAccount() {
  try {
    let email = null
    for (const cand of [path.join(claudeDir, '.claude.json'), path.join(homeDir, '.claude.json')]) {
      if (!fs.existsSync(cand)) continue
      const s = JSON.parse(fs.readFileSync(cand, 'utf8'))
      if (s?.oauthAccount?.emailAddress) {
        email = s.oauthAccount.emailAddress
        break
      }
    }
    let account = 'unknown'
    if (String(email || '').startsWith('claude-a@') || claudeDir.includes('claude-acct-a') || claudeDir.includes('qa-claude-a')) account = 'A'
    else if (String(email || '').startsWith('claude-b@') || claudeDir.includes('claude-acct-b') || claudeDir.includes('qa-claude-b')) account = 'B'
    else if (String(email || '').startsWith('claude-sys@')) account = 'System'
    return { account, email, configDir: claudeDir }
  } catch {
    return { account: 'error', email: null, configDir: claudeDir }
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
        configDir: path.relative(runDir, startup.configDir).replaceAll('\\', '/'),
        paneKey: process.env.ORCA_PANE_KEY || null,
        event,
        ...extra
      })}\n`
    )
  } catch {}
}

function opt(names) {
  for (const n of names) {
    const eq = argv.find((a) => a.startsWith(`${n}=`))
    if (eq !== undefined) return eq.slice(n.length + 1)
    const i = argv.indexOf(n)
    if (i >= 0 && i + 1 < argv.length) return argv[i + 1]
  }
  return undefined
}

const resumedId = opt(['--resume', '-r'])
const conversationId = resumedId || crypto.randomUUID()
const cwd = process.cwd()
const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
const projDir = path.join(claudeDir, 'projects', slug)
fs.mkdirSync(projDir, { recursive: true })
const transcriptPath = path.join(projDir, `${conversationId}.jsonl`)

function appendTranscript(role, text) {
  try {
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: role, sessionId: conversationId, message: { role, content: text }, timestamp: new Date().toISOString() })}\n`
    )
  } catch {}
}

function invokeClaudeHook(eventName, extra = {}) {
  const payload = JSON.stringify({
    hook_event_name: eventName,
    session_id: conversationId,
    transcript_path: transcriptPath,
    cwd,
    model: 'claude-sonnet-4-6',
    ...extra
  })
  const pluginDir = opt(['--plugin-dir'])
  const jsonCandidates = [
    path.join(claudeDir, 'settings.json'),
    path.join(homeDir, '.claude', 'settings.json'),
    ...(pluginDir ? [path.join(pluginDir, 'hooks', 'hooks.json')] : [])
  ]
  const seenCmds = new Set()
  let ranCount = 0
  const sources = []
  for (const cfgPath of jsonCandidates) {
    if (!fs.existsSync(cfgPath)) continue
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      const groups = cfg?.hooks?.[eventName] || []
      if (!Array.isArray(groups) || groups.length === 0) continue
      for (const grp of groups) {
        const list = Array.isArray(grp?.hooks) ? grp.hooks : [grp]
        for (const h of list) {
          if (h?.type !== 'command' || typeof h.command !== 'string' || !h.command.trim()) continue
          const cmdStr = pluginDir ? h.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginDir) : h.command
          if (seenCmds.has(cmdStr)) continue
          seenCmds.add(cmdStr)
          if (isWin) {
            spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdStr], {
              input: payload,
              encoding: 'utf8',
              timeout: 6000,
              env: { ...process.env, ORCA_HOOK_AGENT_PID: String(parentPid) }
            })
          } else {
            spawnSync('/bin/sh', ['-c', cmdStr], {
              input: payload,
              encoding: 'utf8',
              timeout: 6000,
              env: { ...process.env, ORCA_HOOK_AGENT_PID: String(parentPid) }
            })
          }
          ranCount++
          sources.push(path.basename(cfgPath))
        }
      }
    } catch (err) {
      logEvent('hook_error', { eventName, file: cfgPath, error: String(err) })
    }
  }
  if (ranCount > 0) {
    logEvent('hook', { eventName, conversationId, ranCount, sources })
    return
  }
  const hookFile = isWin ? 'claude-hook.cmd' : 'claude-hook.sh'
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
        env: { ...process.env, ORCA_HOOK_AGENT_PID: String(parentPid) },
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 6000
      })
    } else {
      execFileSync('/bin/sh', [hookScript], {
        input: payload,
        env: { ...process.env, ORCA_HOOK_AGENT_PID: String(parentPid) },
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 6000
      })
    }
    logEvent('hook', { eventName, conversationId, ranCount: 1, sources: [hookFile] })
  } catch (err) {
    logEvent('hook_error', { eventName, error: String(err) })
  }
}

let initialPrompt = null
const valueFlags = new Set(['--resume', '-r', '--model', '--permission-mode', '--append-system-prompt', '--settings', '--plugin-dir', '--add-dir', '--effort', '--prefill'])
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--') {
    if (i + 1 < argv.length) initialPrompt = argv.slice(i + 1).join(' ')
    break
  }
  if (valueFlags.has(a)) {
    i++
    continue
  }
  if (a.startsWith('-')) continue
  initialPrompt = a
  break
}

function drawPrompt() {
  process.stdout.write(`\nClaude stand-in (Account ${startup.account}, ${conversationId})\n> `)
}

logEvent('start', { argv, conversationId, resumed: Boolean(resumedId) })
appendTranscript('system', `started account=${startup.account}`)
invokeClaudeHook('SessionStart', { source: resumedId ? 'resume' : 'startup' })
invokeClaudeHook('Stop')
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
    logEvent('exit_cmd', { conversationId })
    process.exit(0)
  }
  if (text.includes('HOLD_BUSY')) {
    appendTranscript('user', text)
    logEvent('held_busy', { conversationId })
    invokeClaudeHook('UserPromptSubmit', { prompt: text })
    process.stdout.write(`\nWorking on Account ${startup.account} (holding busy)...\n`)
    return
  }
  appendTranscript('user', text)
  logEvent('prompt', { conversationId, resumed: Boolean(resumedId), text: text.slice(0, 200) })
  invokeClaudeHook('UserPromptSubmit', { prompt: text })
  setTimeout(() => {
    const reply = `Claude reply on Account ${startup.account} (${conversationId})`
    appendTranscript('assistant', reply)
    process.stdout.write(`\n${reply}\n`)
    invokeClaudeHook('Stop', { last_assistant_message: reply })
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
  logEvent('stdin_close', { conversationId })
  process.exit(0)
})
process.stdin.resume()
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    logEvent(sig.toLowerCase(), { conversationId })
    process.exit(0)
  })
}
