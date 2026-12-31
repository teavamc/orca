import fs from 'node:fs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function posToLineCol(src, idx) {
  const before = src.slice(0, idx)
  const lines = before.split('\n')
  return { lineNumber: lines.length - 1, columnNumber: lines[lines.length - 1].length }
}

export function readAsarMainChunks(asarPath) {
  const fd = fs.openSync(asarPath, 'r')
  try {
    const hdr = Buffer.alloc(16)
    fs.readSync(fd, hdr, 0, 16, 0)
    const hdrLen = hdr.readUInt32LE(12)
    const hdrBuf = Buffer.alloc(hdrLen)
    fs.readSync(fd, hdrBuf, 0, hdrLen, 16)
    const meta = JSON.parse(hdrBuf.toString('utf8'))
    const base = 8 + hdr.readUInt32LE(4)
    const chunks = meta?.files?.out?.files?.main?.files?.chunks?.files
    if (!chunks) throw new Error(`No out/main/chunks in ${asarPath}`)
    const readEntry = (name) => {
      const e = chunks[name]
      if (!e) return null
      const buf = Buffer.alloc(e.size)
      fs.readSync(fd, buf, 0, e.size, base + Number(e.offset))
      return { name, src: buf.toString('utf8') }
    }
    const backendName = Object.keys(chunks).find((k) => /^packed-backend-[\w-]{8}\.js$/.test(k))
    const lazyMiscName = Object.keys(chunks).find((k) => /^packed-backend-lazy-misc-[\w-]{8}\.js$/.test(k))
    if (!backendName || !lazyMiscName) {
      throw new Error(`Missing chunks in ${asarPath}: backend=${backendName} lazyMisc=${lazyMiscName}`)
    }
    const backend = readEntry(backendName)
    const lazyMisc = readEntry(lazyMiscName)
    let shellEnvChunk = null
    const findShellEnv = (entry) => entry && entry.src.includes('lastRank') && entry.src.includes('refreshAfterMs')
    if (findShellEnv(backend)) shellEnvChunk = backend
    else if (findShellEnv(lazyMisc)) shellEnvChunk = lazyMisc
    else {
      for (const name of Object.keys(chunks)) {
        if (!name.endsWith('.js') || name === backendName || name === lazyMiscName) continue
        const ent = readEntry(name)
        if (findShellEnv(ent)) {
          shellEnvChunk = ent
          break
        }
      }
      if (!shellEnvChunk) {
        const idxEntry = meta?.files?.out?.files?.main?.files?.['index.js']
        if (idxEntry) {
          const buf = Buffer.alloc(idxEntry.size)
          fs.readSync(fd, buf, 0, idxEntry.size, base + Number(idxEntry.offset))
          const ent = { name: 'index.js', src: buf.toString('utf8') }
          if (findShellEnv(ent)) shellEnvChunk = ent
        }
      }
    }
    return { backend, lazyMisc, shellEnvChunk }
  } finally {
    fs.closeSync(fd)
  }
}

export async function connectInspector({ port, asarPath, logFile }) {
  let wsUrl = null
  const dead = Date.now() + 30_000
  while (Date.now() < dead && !wsUrl) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) {
        const list = await r.json()
        if (Array.isArray(list) && list[0]?.webSocketDebuggerUrl) {
          wsUrl = list[0].webSocketDebuggerUrl
          break
        }
      }
    } catch {}
    await sleep(150)
  }
  if (!wsUrl) throw new Error(`Inspector port ${port} did not become ready`)

  const ws = new WebSocket(wsUrl)
  const pending = new Map()
  const events = []
  let nextId = 0

  function record(obj) {
    events.push(obj)
    if (logFile) {
      try {
        fs.appendFileSync(logFile, `${JSON.stringify(obj)}\n`)
      } catch {}
    }
  }

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(String(data))
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.args?.[0]?.value === 'CHK_LP') {
      const raw = msg.params.args[1]?.value
      if (typeof raw === 'string') {
        try {
          record(JSON.parse(raw))
        } catch {
          record({ event: 'raw', raw, t: Date.now() })
        }
      }
    }
    if (msg.method === 'Debugger.paused') {
      void call('Debugger.resume').catch(() => {})
    }
    if (msg.id) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (p) {
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      }
    }
  }

  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (e) => reject(new Error(`Inspector WS error: ${e?.message || e}`))
  })

  await call('Runtime.enable')
  await call('Debugger.enable')

  const { backend, lazyMisc, shellEnvChunk } = readAsarMainChunks(asarPath)
  const bpSummary = []

  async function setCond(fileName, src, idx, condition, label) {
    const { lineNumber, columnNumber } = posToLineCol(src, idx)
    const urlRegex = `${fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
    const res = await call('Debugger.setBreakpointByUrl', {
      urlRegex,
      lineNumber,
      columnNumber,
      condition
    })
    bpSummary.push({ label, fileName, lineNumber, columnNumber, locations: res.locations?.length ?? 0 })
    return res
  }

  const backendSrc = backend.src
  const listStart = backendSrc.indexOf('async listAccounts(){')
  if (listStart < 0) throw new Error('Could not locate listAccounts in backend chunk')
  const listSerRel = backendSrc.slice(listStart, listStart + 600).indexOf('this.serialize(')
  if (listSerRel < 0) throw new Error('Could not locate this.serialize in listAccounts')
  await setCond(
    backend.name,
    backendSrc,
    listStart + listSerRel,
    '(globalThis.__chkReadTag="list",console.log("CHK_LP",JSON.stringify({event:"listAccountsSerialize",t:Date.now(),pending:this.pending,blockers:this.selectionBlockers??null})),false)',
    'listAccounts.serialize'
  )

  const usageStart = backendSrc.indexOf('runPromptFreeUsageOp(')
  if (usageStart < 0) throw new Error('Could not locate runPromptFreeUsageOp in backend chunk')
  const usageSerRel = backendSrc.slice(usageStart, usageStart + 400).indexOf('this.serialize(')
  if (usageSerRel < 0) throw new Error('Could not locate this.serialize in runPromptFreeUsageOp')
  await setCond(
    backend.name,
    backendSrc,
    usageStart + usageSerRel,
    '(globalThis.__chkReadTag="usage",console.log("CHK_LP",JSON.stringify({event:"usageOpSerialize",t:Date.now(),pending:this.pending,blockers:this.selectionBlockers??null})),false)',
    'runPromptFreeUsageOp.serialize'
  )

  const serMatch = /serialize=\((\w+),(\w+)=!0(?:,(\w+)=`blocking`)?\)=>\{/.exec(backendSrc.slice(listStart, listStart + 10000))
  if (!serMatch) throw new Error('Could not locate AntigravityAccountService.serialize in backend chunk')
  const serBodyIdx = listStart + serMatch.index + serMatch[0].length
  const opVar = serMatch[1]
  const selVar = serMatch[3] || null
  const selExpr = selVar ? selVar : '"legacy"'
  const wrapCond = `((() => {
    const tag = globalThis.__chkReadTag;
    globalThis.__chkReadTag = null;
    const h = globalThis.__chkHold;
    console.log("CHK_LP", JSON.stringify({ event: "serializeEnter", tag, sel: ${selExpr}, pendingBefore: this.pending, blockersBefore: this.selectionBlockers ?? null, holdArmed: Boolean(h && h.armed), holdKind: h?.kind ?? null, t: Date.now() }));
    if (h && h.armed && (!h.kind || h.kind === tag)) {
      h.armed = false;
      const orig = ${opVar};
      const self = this;
      ${opVar} = async () => {
        console.log("CHK_LP", JSON.stringify({ event: "readHoldStart", id: h.id, kind: tag, ms: h.ms, pending: self.pending, blockers: self.selectionBlockers ?? null, t: Date.now() }));
        await new Promise((res) => {
          globalThis.__chkReleaseHold = res;
          setTimeout(res, h.ms);
        });
        globalThis.__chkReleaseHold = null;
        console.log("CHK_LP", JSON.stringify({ event: "readHoldEnd", id: h.id, kind: tag, pending: self.pending, blockers: self.selectionBlockers ?? null, t: Date.now() }));
        return orig();
      };
    }
  })(), false)`
  await setCond(backend.name, backendSrc, serBodyIdx, wrapCond, 'service.serialize')

  const selAcctMatch = /selectAccount\((\w+),(\w+),(\w+)\)\{/.exec(backendSrc.slice(listStart, listStart + 5000))
  if (selAcctMatch) {
    const selAcctIdx = listStart + selAcctMatch.index + selAcctMatch[0].length
    const idVar = selAcctMatch[1]
    const guardVar = selAcctMatch[3]
    await setCond(
      backend.name,
      backendSrc,
      selAcctIdx,
      `(console.log("CHK_LP",JSON.stringify({event:"selectAccount",accountId:${idVar},guarded:Boolean(${guardVar}),kind:${guardVar}?.kind??null,pending:this.pending,blockers:this.selectionBlockers??null,t:Date.now()})),false)`,
      'service.selectAccount'
    )
  }

  const lazySrc = lazyMisc.src
  const blockMatch = /let (\w+)=await \w+\.automaticSelectionBlock\([^;]*\);/.exec(lazySrc)
  if (blockMatch) {
    const afterBlockIdx = blockMatch.index + blockMatch[0].length
    const bVar = blockMatch[1]
    await setCond(
      lazyMisc.name,
      lazySrc,
      afterBlockIdx,
      `(console.log("CHK_LP",JSON.stringify({event:"autoBlock",block:${bVar}??null,t:Date.now()})),false)`,
      'openAgyAttempt.autoBlock'
    )
  }
  const deferMatch = /defer\(\w+,\w+,(\w+),\w+=\[\]\)\{/.exec(lazySrc)
  if (deferMatch) {
    const deferBodyIdx = deferMatch.index + deferMatch[0].length
    const midVar = deferMatch[1]
    await setCond(
      lazyMisc.name,
      lazySrc,
      deferBodyIdx,
      `(console.log("CHK_LP",JSON.stringify({event:"busyDefer",midRun:Boolean(${midVar}),t:Date.now()})),false)`,
      'agySwitchDeferral.defer'
    )
  }
  const stillValidMatch = /let (\w+)=P\.mIt\.get\(\)\.revision,(\w+)=P\.fRt\(\),[^;]*(\w+)=\(\)=>P\.W3\((\w+),`antigravity`\)&&(\w+)\(\)&&P\.mIt\.get\(\)\.revision===\1&&P\.fRt\(\)===\2/.exec(lazySrc)
  if (stillValidMatch) {
    const bodyIdx = stillValidMatch.index + stillValidMatch[0].indexOf('()=>') + 4
    const [, revVar, envVar, , setVar, sameVar] = stillValidMatch
    await setCond(
      lazyMisc.name,
      lazySrc,
      bodyIdx,
      `(console.log("CHK_LP",JSON.stringify({event:"stillValid",autoOn:P.W3(${setVar},"antigravity"),sameSet:${sameVar}(),signInInit:${revVar},signInNow:P.mIt.get().revision,envInit:${envVar},envNow:P.fRt(),t:Date.now()})),false)`,
      'agySwitch.stillValid'
    )
  }

  if (shellEnvChunk) {
    const capMatch = /(\w+)\.lastRank\s*=\s*\w+\s*[,;]\s*(?:\+\+(\w+)|(\w+)\+\+)/.exec(shellEnvChunk.src)
    if (capMatch) {
      const entryVar = capMatch[1]
      const revVar = capMatch[2] || capMatch[3]
      await setCond(
        shellEnvChunk.name,
        shellEnvChunk.src,
        capMatch.index,
        `(console.log("CHK_LP",JSON.stringify({event:"shellEnvCaptured",attemptedAt:${entryVar}.attemptedAt,rev:${revVar}+1,t:Date.now()})),false)`,
        'loginShellEnv.captured'
      )
    }
    const chkMatch = /Date\.now\(\)\s*-\s*(\w+)\.attemptedAt\s*>=\s*(\w+)\.refreshAfterMs/.exec(shellEnvChunk.src)
    if (chkMatch) {
      const entryVar = chkMatch[1]
      const optVar = chkMatch[2]
      await setCond(
        shellEnvChunk.name,
        shellEnvChunk.src,
        chkMatch.index,
        `(console.log("CHK_LP",JSON.stringify({event:"shellEnvCheck",attemptedAt:${entryVar}.attemptedAt,ageMs:Date.now()-${entryVar}.attemptedAt,refreshAfterMs:${optVar}.refreshAfterMs,t:Date.now()})),false)`,
        'loginShellEnv.check'
      )
    }
  }

  record({ event: 'inspectorReady', backendFile: backend.name, lazyMiscFile: lazyMisc.name, shellEnvFile: shellEnvChunk?.name || null, breakpoints: bpSummary, t: Date.now() })

  return {
    events,
    breakpoints: bpSummary,
    async evalExpr(expression) {
      return await call('Runtime.evaluate', { expression, returnByValue: true })
    },
    async armHold({ id, kind, ms }) {
      const spec = JSON.stringify({ id, kind, ms, armed: true })
      await call('Runtime.evaluate', { expression: `globalThis.__chkHold = ${spec}; true` })
    },
    async clearHold() {
      await call('Runtime.evaluate', { expression: 'globalThis.__chkHold = null; globalThis.__chkReleaseHold?.(); true' })
    },
    async releaseHold() {
      await call('Runtime.evaluate', { expression: 'globalThis.__chkReleaseHold?.(); true' })
    },
    async waitEvent(pred, timeoutMs = 25_000, fromIdx = 0, desc = 'inspector event') {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        for (let i = fromIdx; i < events.length; i++) {
          if (pred(events[i])) return { hit: events[i], index: i }
        }
        await sleep(50)
      }
      throw new Error(`Timed out waiting for ${desc} (events=${events.length})`)
    },
    close() {
      try {
        ws.close()
      } catch {}
    }
  }
}
