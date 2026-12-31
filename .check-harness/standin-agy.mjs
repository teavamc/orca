#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

try {
  process.title = 'agy'
  if (process.platform === 'linux') fs.writeFileSync('/proc/self/comm', 'agy')
} catch {}

const argv = process.argv.slice(2)

function opt(names) {
  for (const n of names) {
    const eq = argv.find((a) => a.startsWith(`${n}=`))
    if (eq !== undefined) return eq.slice(n.length + 1)
    const i = argv.indexOf(n)
    if (i >= 0 && i + 1 < argv.length) return argv[i + 1]
  }
  return undefined
}

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'
const homeDir = isWin
  ? process.env.USERPROFILE || process.env.HOME || ''
  : process.env.HOME || process.env.USERPROFILE || ''
const geminiDir = opt(['--gemini-dir', '--gemini_dir']) || path.join(homeDir, '.gemini')
const appDataDirArg = opt(['--app-data-dir', '--app_data_dir']) || 'antigravity-cli'
const storeDir = path.isAbsolute(appDataDirArg) ? appDataDirArg : path.join(geminiDir, appDataDirArg)
const forceFile =
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1' ||
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === 'true'

const runDirRaw = process.env.CHECK_AGY_RUN_DIR || path.dirname(process.env.CHECK_AGY_LOG || path.resolve(path.dirname(process.argv[1]), '..'))
const runDir = fs.existsSync(runDirRaw) ? fs.realpathSync(runDirRaw) : path.resolve(runDirRaw)
const logPath = process.env.CHECK_AGY_LOG || path.join(runDir, 'agy-events.jsonl')
const scenarioPath = process.env.CHECK_AGY_SCENARIO || path.join(runDir, 'agy-scenario.json')
const seqPath = path.join(runDir, '.agy-seq')
const keychainPath = process.env.CHECK_MAC_KEYCHAIN || ''
const binDir = path.dirname(process.env.CHECK_AGENT_EXE || process.argv[1])
const credTool = path.join(binDir, 'cred-tool.exe')

function nextSeq(prefix) {
  let n = 1
  try {
    fs.mkdirSync(path.dirname(seqPath), { recursive: true })
    const fd = fs.openSync(seqPath, 'a+')
    try {
      const raw = fs.readFileSync(fd, 'utf8').trim()
      n = (raw ? raw.split('\n').length : 0) + 1
      fs.writeSync(fd, '1\n')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    n = Math.floor(Math.random() * 1e6)
  }
  return `${prefix}-${n}`
}

const procId = nextSeq('agy')

function decodeKeychainValue(raw) {
  const s = String(raw || '').trim()
  if (s.startsWith('go-keyring-base64:')) {
    return Buffer.from(s.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
  }
  if (s.startsWith('go-keyring-encoded:')) {
    return Buffer.from(s.slice('go-keyring-encoded:'.length), 'hex').toString('utf8')
  }
  return s
}

function encodeKeychainValue(jsonStr) {
  return `go-keyring-base64:${Buffer.from(jsonStr, 'utf8').toString('base64')}`
}

function parseAccountObj(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return { tag: 'none', sub: null, email: null, accessToken: null, refreshToken: null, expiry: null, raw: null }
  }
  const at = parsed?.token?.access_token || parsed?.access_token || ''
  const rt = parsed?.token?.refresh_token || parsed?.refresh_token || ''
  const expiry = parsed?.token?.expiry || parsed?.expiry || null
  let sub = null
  let email = parsed?.email || parsed?.id_token_email || null
  const idTok = parsed?.id_token || parsed?.token?.id_token
  if (typeof idTok === 'string' && idTok.split('.').length === 3) {
    try {
      const claims = JSON.parse(Buffer.from(idTok.split('.')[1], 'base64url').toString('utf8'))
      if (typeof claims.sub === 'string') sub = claims.sub
      if (typeof claims.email === 'string') email = claims.email
    } catch {}
  }
  let tag = 'unknown'
  if (sub === '1001' || email === 'a@example.invalid' || at.includes('acct-a')) tag = 'A'
  else if (sub === '1002' || email === 'b@example.invalid' || at.includes('acct-b')) tag = 'B'
  else if (sub === '1003' || email === 'c@example.invalid' || at.includes('acct-c')) tag = 'C'
  else if (sub === '1004' || email === 'd@example.invalid' || at.includes('acct-d')) tag = 'D'
  return { tag, sub, email, accessToken: at, refreshToken: rt, expiry, raw: parsed }
}

function activeUnified() {
  if (forceFile) return fs.existsSync(path.join(storeDir, 'antigravity-oauth-token-unified-session'))
  return fs.existsSync(path.join(geminiDir, 'antigravity-unified-session'))
}

function readMachineLogin() {
  try {
    const unified = activeUnified()
    const fileName = unified ? 'antigravity-oauth-token-unified' : 'antigravity-oauth-token'
    const tokenFile = path.join(storeDir, fileName)
    if (forceFile) {
      if (!fs.existsSync(tokenFile)) return { ...parseAccountObj(null), source: 'file', file: tokenFile, unified }
      const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
      return { ...parseAccountObj(parsed), source: 'file', file: tokenFile, unified }
    }
    if (isMac) {
      const acct = unified ? 'antigravity-unified' : 'antigravity'
      const args = ['find-generic-password', '-s', 'gemini', '-a', acct, '-w']
      if (keychainPath) args.push(keychainPath)
      const r = spawnSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 5000 })
      if (r.status === 0 && r.stdout.trim()) {
        const parsed = JSON.parse(decodeKeychainValue(r.stdout))
        return { ...parseAccountObj(parsed), source: 'keychain', slot: acct, unified }
      }
      if (fs.existsSync(tokenFile)) {
        const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
        return { ...parseAccountObj(parsed), source: 'file', file: tokenFile, unified }
      }
      return { ...parseAccountObj(null), source: 'keychain', slot: acct, unified }
    }
    if (isWin) {
      const target = unified ? 'gemini:antigravity-unified' : 'gemini:antigravity'
      const user = unified ? 'antigravity-unified' : 'antigravity'
      if (fs.existsSync(credTool)) {
        const r = spawnSync(credTool, ['read', target], { encoding: 'utf8', timeout: 8000 })
        if (r.status === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout)
          return { ...parseAccountObj(parsed), source: 'credman', target, user, unified }
        }
      }
      if (fs.existsSync(tokenFile)) {
        const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
        return { ...parseAccountObj(parsed), source: 'file', file: tokenFile, unified }
      }
      return { ...parseAccountObj(null), source: 'credman', target, user, unified }
    }
    if (!fs.existsSync(tokenFile)) return { ...parseAccountObj(null), source: 'file', file: tokenFile, unified }
    const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
    return { ...parseAccountObj(parsed), source: 'file', file: tokenFile, unified }
  } catch (err) {
    return { tag: 'error', sub: null, email: null, accessToken: null, refreshToken: null, expiry: null, raw: null, error: String(err) }
  }
}

function writeMachineLogin(info, dataObj) {
  const jsonStr = JSON.stringify(dataObj)
  if (info.source === 'file' && info.file) {
    fs.mkdirSync(path.dirname(info.file), { recursive: true })
    fs.writeFileSync(info.file, jsonStr, isWin ? undefined : { mode: 0o600 })
    return
  }
  if (isMac) {
    const slot = info.slot || (info.unified ? 'antigravity-unified' : 'antigravity')
    const encoded = encodeKeychainValue(jsonStr)
    const kc = keychainPath ? ` "${keychainPath}"` : ''
    const input = `add-generic-password -U -s "gemini" -a "${slot}" -w ${encoded}${kc}\n`
    const r = spawnSync('/usr/bin/security', ['-i'], { input, encoding: 'utf8', timeout: 5000 })
    if (r.status !== 0) throw new Error(`keychain write failed: ${r.stderr}`)
    return
  }
  if (isWin) {
    const target = info.target || (info.unified ? 'gemini:antigravity-unified' : 'gemini:antigravity')
    const user = info.user || (info.unified ? 'antigravity-unified' : 'antigravity')
    const tmp = path.join(runDir, `cred-write-${process.pid}-${Date.now()}.tmp`)
    fs.mkdirSync(path.dirname(tmp), { recursive: true })
    fs.writeFileSync(tmp, jsonStr, 'utf8')
    try {
      const r = spawnSync(credTool, ['write', target, user, tmp], { encoding: 'utf8', timeout: 8000 })
      if (r.status !== 0) throw new Error(`cred-tool write failed: ${r.stderr || r.stdout}`)
    } finally {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
}

const startupAccount = readMachineLogin()

function readScenario() {
  try {
    if (fs.existsSync(scenarioPath)) return JSON.parse(fs.readFileSync(scenarioPath, 'utf8'))
  } catch {}
  return {}
}

function logEvent(event, extra = {}) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    const entry = {
      t: Date.now(),
      id: procId,
      pid: Number(process.env.CHECK_AGENT_PID || process.pid),
      account: startupAccount.tag,
      refreshToken: startupAccount.refreshToken,
      source: startupAccount.source || null,
      slot: path.relative(runDir, storeDir).replaceAll('\\', '/'),
      event,
      ...extra
    }
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  } catch {}
}

if (argv.includes('--version') || argv.includes('-v')) {
  logEvent('version', { argv })
  process.stdout.write('1.6.5\n')
  process.exit(0)
}

const owner = startupAccount.tag
const settings = readScenario()
const markerPath = path.join(runDir, `rotated-${owner}`)
const isPrivateUsageHome = storeDir.replaceAll('\\', '/').includes('antigravity-usage')

if (['A', 'B', 'C', 'D'].includes(owner) && startupAccount.raw) {
  if (fs.existsSync(markerPath)) {
    const requiredRefresh = fs.readFileSync(markerPath, 'utf8').trim()
    if (requiredRefresh && startupAccount.refreshToken !== requiredRefresh) {
      logEvent('refused', { requiredRefresh, hadRefresh: startupAccount.refreshToken })
      process.stderr.write('Please sign in again.\n')
      process.exit(1)
    }
    logEvent('accepted', { refreshToken: startupAccount.refreshToken })
  }
  if (
    owner === settings.rotate &&
    isPrivateUsageHome &&
    !fs.existsSync(markerPath) &&
    (argv.includes('usage') || argv.includes('/usage'))
  ) {
    const data = JSON.parse(JSON.stringify(startupAccount.raw))
    const renewTag = settings.renewTag || 'renewed'
    logEvent('probe-start', { argv })
    fs.writeFileSync(path.join(runDir, 'probe-start'), '1')
    await new Promise((r) => setTimeout(r, 150))
    const newRefresh = `${data.token.refresh_token}-${renewTag}`
    const newAccess = `${data.token.access_token}-${renewTag}`
    data.token.refresh_token = newRefresh
    data.token.access_token = newAccess
    data.token.expiry = '2035-01-01T00:00:00Z'
    writeMachineLogin(startupAccount, data)
    fs.writeFileSync(markerPath, `${newRefresh}\n`)
    logEvent('renewed', { newRefresh })
    const holdMs = Number(settings.holdMs || 2500)
    const until = Date.now() + holdMs
    while (!fs.existsSync(path.join(runDir, 'release')) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 35))
    }
    logEvent('released')
  }
}

const MODEL_GEM = { modelId: 'gemini-3-pro-m', name: 'Gemini 3 Pro M' }
const MODEL_3P = { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }

function modelQuotaGroup(modelId) {
  const m = String(modelId || '').trim()
  if (/^(?:anthropic\/|openai\/)?(?:claude-|gpt-|o[134](?:-|$))/i.test(m)) return '3p'
  return 'gemini'
}

function accountConfig(tag) {
  const sc = readScenario()
  return {
    models: [MODEL_GEM, MODEL_3P],
    currentModelId: MODEL_GEM.modelId,
    ...(sc.accounts?.[tag] || {})
  }
}

function formatResetSpec(cfg) {
  if (typeof cfg.limitResetTargetMs === 'number' && Number.isFinite(cfg.limitResetTargetMs)) {
    const secs = Math.max(2, Math.floor((cfg.limitResetTargetMs - Date.now()) / 1000))
    return `${secs}s`
  }
  return cfg.limitResetText || '96h0m0s'
}

function isWorkerLimitPrompt(promptText) {
  return (
    promptText.includes('TRIGGER_WORKER_LIMIT') ||
    (promptText.includes('Get your task from Orca') && promptText.includes('orchestration brief --dispatch'))
  )
}

function shouldHitLimit(cfg, promptText, modelId) {
  const grp = modelQuotaGroup(modelId)
  if (Array.isArray(cfg.limitGroups) && !cfg.limitGroups.includes(grp)) return false
  if (cfg.limitAlways) return true
  if (typeof cfg.limitOnToken === 'string' && promptText.includes(cfg.limitOnToken)) return true
  if (Array.isArray(cfg.limitOnToken) && cfg.limitOnToken.some((tok) => promptText.includes(tok))) return true
  if (cfg.limitOnTrigger && (promptText.includes('TRIGGER_LIMIT') || isWorkerLimitPrompt(promptText))) return true
  return false
}

function quotaNoticeText(modelId, resetSpec) {
  if (modelQuotaGroup(modelId) === '3p') {
    return `⚠ Third-party quota reached. Please upgrade your subscription to increase your limits. Resets in ${resetSpec}.`
  }
  return `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${resetSpec}.`
}

function transcriptFilePath(sessionId) {
  return path.join(storeDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
}

function readTranscriptTokens(sessionId) {
  try {
    const p = transcriptFilePath(sessionId)
    if (!fs.existsSync(p)) return { found: false, tokens: [] }
    const raw = fs.readFileSync(p, 'utf8')
    const tokens = []
    for (const tok of ['CTX_CHAT', 'CTX_TERM', 'CTX_WORKER']) {
      if (raw.includes(tok)) tokens.push(tok)
    }
    return { found: true, tokens }
  } catch {
    return { found: false, tokens: [] }
  }
}

function appendTranscript(sessionId, cwd, role, text, stepIndex) {
  try {
    const logsDir = path.join(storeDir, 'brain', sessionId, '.system_generated', 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const row =
      role === 'user'
        ? {
            step_index: stepIndex,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            created_at: new Date().toISOString(),
            content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`
          }
        : {
            step_index: stepIndex,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            created_at: new Date().toISOString(),
            content: text
          }
    const line = `${JSON.stringify(row)}\n`
    fs.appendFileSync(path.join(logsDir, 'transcript_full.jsonl'), line)
    fs.appendFileSync(path.join(logsDir, 'transcript.jsonl'), line)
    if (role === 'user') {
      fs.appendFileSync(
        path.join(storeDir, 'history.jsonl'),
        `${JSON.stringify({ conversationId: sessionId, workspace: cwd, display: text.slice(0, 200), timestamp: Date.now() })}\n`
      )
    }
  } catch {}
}

// Usage mode
if (argv.includes('usage') || argv.includes('/usage')) {
  const sc = readScenario()
  const acctCfg = sc.accounts?.[owner] || {}
  if (owner === 'C' && isPrivateUsageHome) {
    logEvent('usage/c-start', { argv })
    try {
      fs.writeFileSync(path.join(runDir, 'c-usage-started'), String(Date.now()))
    } catch {}
    const delayMs = Number(sc.cUsageDelayMs || 0)
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
  const usageLogFile = opt(['--log-file'])
  if (usageLogFile) {
    try {
      fs.mkdirSync(path.dirname(usageLogFile), { recursive: true })
      fs.appendFileSync(
        usageLogFile,
        `auth_method=consumer email=${startupAccount.email || `${owner.toLowerCase()}@example.invalid`}\n`
      )
    } catch {}
  }
  if (acctCfg.usageError) {
    logEvent('usage', { argv, error: true, isPrivateUsageHome })
    process.stderr.write('Failed to fetch usage\n')
    process.exit(1)
  }
  const spent = Boolean(acctCfg.usageSpent)
  const defaultRem =
    typeof acctCfg.usageRemainingFraction === 'number'
      ? acctCfg.usageRemainingFraction
      : spent
        ? 0.0
        : 0.85
  const g5h = typeof acctCfg.gemini5hRemaining === 'number' ? acctCfg.gemini5hRemaining : defaultRem
  const gWk = typeof acctCfg.geminiWeeklyRemaining === 'number' ? acctCfg.geminiWeeklyRemaining : spent ? 0.0 : 0.8
  const tp5h = typeof acctCfg.tp5hRemaining === 'number' ? acctCfg.tp5hRemaining : 0.85
  const tpWk = typeof acctCfg.tpWeeklyRemaining === 'number' ? acctCfg.tpWeeklyRemaining : 0.85
  const g5hResetIso = new Date(Date.now() + 5 * 3600 * 1000).toISOString()
  const gWkResetIso =
    typeof acctCfg.limitResetTargetMs === 'number'
      ? new Date(acctCfg.limitResetTargetMs).toISOString()
      : new Date(Date.now() + 96 * 3600 * 1000).toISOString()
  const payload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'gemini-5h', name: '5-hour', window: '5h', remaining_fraction: g5h, reset_time: g5hResetIso },
              { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: gWk, reset_time: gWkResetIso }
            ]
          },
          {
            name: 'Third-party',
            buckets: [
              { id: '3p-5h', name: '5-hour', window: '5h', remaining_fraction: tp5h, reset_time: g5hResetIso },
              { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: tpWk, reset_time: gWkResetIso }
            ]
          }
        ]
      }
    }
  }
  logEvent('usage', { argv, g5h, gWk, isPrivateUsageHome })
  process.stdout.write(`${JSON.stringify(payload)}\n`)
  process.exit(0)
}

// Interactive terminal mode
if (!argv.includes('acp')) {
  const resumedArg = opt(['--conversation', '--resume'])
  const conversationId = resumedArg || crypto.randomUUID()
  const cfgInit = accountConfig(owner)
  const currentModel = opt(['--model', '-m']) || cfgInit.currentModelId || MODEL_GEM.modelId
  const initialPrompt = opt(['--prompt-interactive', '-p', '--prompt'])
  const cwd = process.cwd()
  let stepIndex = resumedArg ? 2 : 0
  let turnCount = 0

  logEvent('terminal/start', {
    argv,
    conversationId,
    model: currentModel,
    resumed: Boolean(resumedArg),
    paneKey: process.env.ORCA_PANE_KEY || null
  })

  function drawIdleComposer() {
    process.stdout.write(
      `\x1b[?2004h\nAntigravity CLI 1.6.5 (Account ${owner}, ${currentModel})\n` +
        `────────────────────────────────────────\n` +
        `> \n` +
        `────────────────────────────────────────\n` +
        `? for shortcuts\n`
    )
  }

  function invokeOrcaHook(eventName, payload) {
    const hookFile = isWin ? 'antigravity-hook.cmd' : 'antigravity-hook.sh'
    const candidates = [
      process.env.ORCA_AGENT_HOOK_ROOT && path.join(process.env.ORCA_AGENT_HOOK_ROOT, 'agent-hooks', hookFile),
      path.join(homeDir, '.orca', 'agent-hooks', hookFile)
    ].filter(Boolean)
    const hookScript = candidates.find((p) => fs.existsSync(p))
    if (!hookScript) {
      logEvent('terminal/hook_missing', { eventName, candidates })
      return
    }
    try {
      if (isWin) {
        execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', hookScript], {
          input: JSON.stringify(payload),
          env: { ...process.env, ORCA_ANTIGRAVITY_EVENT: eventName },
          stdio: ['pipe', 'ignore', 'ignore'],
          timeout: 8000
        })
      } else {
        execFileSync('/bin/sh', [hookScript], {
          input: JSON.stringify(payload),
          env: { ...process.env, ORCA_ANTIGRAVITY_EVENT: eventName },
          stdio: ['pipe', 'ignore', 'ignore'],
          timeout: 8000
        })
      }
      logEvent('terminal/hook', {
        eventName,
        conversationId,
        terminationReason: payload.terminationReason || null
      })
    } catch (err) {
      logEvent('terminal/hook_error', { eventName, error: String(err) })
    }
  }

  async function runTerminalTurn(rawText) {
    const promptText = rawText
      .replace(/\x1b\[200~/g, '')
      .replace(/\x1b\[201~/g, '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\r/g, '')
      .trim()
    if (!promptText) return
    if (promptText === '/exit' || promptText === '/quit') {
      logEvent('terminal/exit_cmd', { conversationId })
      process.exit(0)
    }

    const cfg = accountConfig(owner)
    turnCount += 1
    const hitLimit = shouldHitLimit(cfg, promptText, currentModel)
    const tPath = transcriptFilePath(conversationId)
    const prior = readTranscriptTokens(conversationId)
    appendTranscript(conversationId, cwd, 'user', promptText, stepIndex++)

    logEvent('terminal/prompt', {
      conversationId,
      model: currentModel,
      turnCount,
      resumed: Boolean(resumedArg),
      promptPreview: promptText.slice(0, 240),
      priorTranscriptFound: prior.found,
      action: hitLimit ? 'quota_limit' : 'reply',
      paneKey: process.env.ORCA_PANE_KEY || null
    })

    invokeOrcaHook('PreInvocation', {
      conversationId,
      model: currentModel,
      transcriptPath: tPath,
      cwd,
      lastUserInput: promptText
    })

    if (hitLimit && owner === 'A' && isWorkerLimitPrompt(promptText)) {
      logEvent('terminal/worker_wait_gate', { conversationId })
      const gateFile = path.join(runDir, 'worker-fire-limit')
      const until = Date.now() + 25_000
      while (!fs.existsSync(gateFile) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 30))
      }
      logEvent('terminal/worker_gate_released', { conversationId, gateFound: fs.existsSync(gateFile) })
    } else {
      await new Promise((r) => setTimeout(r, 150))
    }

    if (hitLimit) {
      const notice = quotaNoticeText(currentModel, formatResetSpec(cfg))
      process.stdout.write(`\n${notice}\n`)
      logEvent('terminal/quota_refusal', { conversationId, model: currentModel })
      invokeOrcaHook('Stop', {
        conversationId,
        model: currentModel,
        transcriptPath: tPath,
        cwd,
        fullyIdle: true,
        terminationReason: 'ERROR',
        error: notice
      })
      drawIdleComposer()
      return
    }
    const replyText = `Terminal reply on Account ${owner} (${conversationId}).`
    appendTranscript(conversationId, cwd, 'assistant', replyText, stepIndex++)
    process.stdout.write(`\n${replyText}\n`)
    invokeOrcaHook('Stop', {
      conversationId,
      model: currentModel,
      transcriptPath: tPath,
      cwd,
      fullyIdle: true,
      terminationReason: 'COMPLETED'
    })
    drawIdleComposer()
  }

  drawIdleComposer()
  if (initialPrompt) {
    setTimeout(() => {
      void runTerminalTurn(initialPrompt)
    }, 300)
  }

  let buf = ''
  let inPaste = false
  let pasteBuf = ''
  let pasteSubmitTimer = null
  const flushPaste = () => {
    pasteSubmitTimer = null
    if (pasteBuf.trim()) {
      const text = pasteBuf
      pasteBuf = ''
      void runTerminalTurn(text)
    }
  }
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    while (buf.length > 0) {
      if (inPaste) {
        const endIdx = buf.indexOf('\x1b[201~')
        if (endIdx < 0) {
          pasteBuf += buf
          buf = ''
          break
        }
        pasteBuf += buf.slice(0, endIdx)
        buf = buf.slice(endIdx + 6)
        inPaste = false
        continue
      }
      const startIdx = buf.indexOf('\x1b[200~')
      const nlIdx = buf.search(/[\r\n]/)
      if (startIdx >= 0 && (nlIdx < 0 || startIdx < nlIdx)) {
        pasteBuf += buf.slice(0, startIdx)
        buf = buf.slice(startIdx + 6)
        inPaste = true
        if (pasteSubmitTimer) clearTimeout(pasteSubmitTimer)
        continue
      }
      if (nlIdx < 0) break
      const line = pasteBuf + buf.slice(0, nlIdx)
      pasteBuf = ''
      buf = buf.slice(nlIdx + 1)
      if (pasteSubmitTimer) {
        clearTimeout(pasteSubmitTimer)
        pasteSubmitTimer = null
      }
      if (line.trim()) void runTerminalTurn(line)
    }
    if (!inPaste && pasteBuf.trim() && !pasteSubmitTimer) {
      pasteSubmitTimer = setTimeout(flushPaste, 350)
    }
  })
  process.stdin.on('end', () => {
    logEvent('terminal/stdin_close', { conversationId })
    process.exit(0)
  })
  process.stdin.resume()
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      logEvent(`terminal/${sig.toLowerCase()}`, { conversationId })
      process.exit(0)
    })
  }
  await new Promise(() => {})
}

// ACP mode over stdio
const sessions = new Map()
const buildModeOption = (v = 'default') => ({
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  currentValue: v,
  options: [...new Set(['default', 'plan', 'bypassPermissions', 'ask', 'auto', v])].map((x) => ({
    value: x,
    name: x
  }))
})
const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })
const notify = (method, params) => send({ jsonrpc: '2.0', method, params })

logEvent('acp/start', { argv })
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  if (msg.id === undefined) return
  const cfg = accountConfig(owner)
  const method = msg.method
  const params = msg.params || {}

  if (method === 'initialize') {
    logEvent('initialize')
    reply(msg.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {},
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
        mcpCapabilities: { http: true },
        _meta: { antigravity: { systemPrompt: { append: true } } }
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.5' },
      authMethods: []
    })
    return
  }
  if (method === 'session/list') {
    if (owner === 'none') {
      fail(msg.id, -32000, 'Authentication required')
      return
    }
    reply(msg.id, { sessions: [...sessions.entries()].map(([sessionId, s]) => ({ sessionId, cwd: s.cwd })) })
    return
  }
  if (method === 'session/new') {
    const sid = crypto.randomUUID()
    sessions.set(sid, { cwd: params.cwd || process.cwd(), currentModelId: cfg.currentModelId, mode: 'default', turnCount: 0, stepIndex: 0 })
    logEvent('session/new', { sessionId: sid })
    reply(msg.id, {
      sessionId: sid,
      configOptions: [buildModeOption('default')],
      models: { availableModels: cfg.models, currentModelId: cfg.currentModelId }
    })
    return
  }
  if (method === 'session/load' || method === 'session/resume') {
    const sid = params.sessionId
    const existing = sessions.get(sid)
    const tr = readTranscriptTokens(sid)
    sessions.set(sid, {
      cwd: params.cwd || existing?.cwd || process.cwd(),
      currentModelId: cfg.currentModelId,
      mode: existing?.mode || 'default',
      turnCount: existing?.turnCount ?? 1,
      stepIndex: existing?.stepIndex ?? 2,
      priorTranscriptFound: tr.found
    })
    logEvent(method, { sessionId: sid, priorTranscriptFound: tr.found })
    reply(msg.id, {
      configOptions: [buildModeOption(existing?.mode || 'default')],
      models: { availableModels: cfg.models, currentModelId: cfg.currentModelId }
    })
    return
  }
  if (method === 'session/set_model') {
    const s = sessions.get(params.sessionId)
    if (s) s.currentModelId = params.modelId
    reply(msg.id, {})
    return
  }
  if (method === 'session/set_config_option') {
    const s = sessions.get(params.sessionId)
    if (s && params.configId === 'mode') s.mode = params.value
    if (s && params.configId === 'model') s.currentModelId = params.value
    reply(msg.id, { configOptions: [buildModeOption(s?.mode || 'default')] })
    return
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId
    const s = sessions.get(sid) || { cwd: process.cwd(), currentModelId: cfg.currentModelId, turnCount: 0, stepIndex: 0 }
    sessions.set(sid, s)
    const promptText = (Array.isArray(params.prompt) ? params.prompt : [])
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
    s.turnCount += 1
    const hitLimit = shouldHitLimit(cfg, promptText, s.currentModelId)
    logEvent('session/prompt', {
      sessionId: sid,
      model: s.currentModelId,
      turnCount: s.turnCount,
      promptPreview: promptText.slice(0, 240),
      action: hitLimit ? 'quota_limit' : 'reply'
    })
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 10, size: 1048576 } })
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: promptText } } })
    if (hitLimit) {
      const notice = quotaNoticeText(s.currentModelId, formatResetSpec(cfg))
      logEvent('session/quota_refusal', { sessionId: sid, model: s.currentModelId })
      notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n${notice}\n` } } })
      reply(msg.id, { stopReason: 'end_turn' })
      return
    }
    const replyText = `Completed on Account ${owner} (${sid}).`
    appendTranscript(sid, s.cwd, 'user', promptText, s.stepIndex++)
    appendTranscript(sid, s.cwd, 'assistant', replyText, s.stepIndex++)
    notify('session/update', { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } })
    logEvent('session/reply', { sessionId: sid, promptPreview: promptText.slice(0, 120) })
    reply(msg.id, { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 12, totalTokens: 32 } })
    return
  }
  reply(msg.id, {})
})
rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
