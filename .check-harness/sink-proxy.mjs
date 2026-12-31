#!/usr/bin/env node
import fs from 'node:fs'
import http from 'node:http'

const port = Number(process.argv[2] || 9402)
const logFile = process.argv[3] || '/tmp/sink.log'

function log(line) {
  try {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}

const server = http.createServer((req, res) => {
  log(`HTTP ${req.method} ${req.url}`)
  res.writeHead(503, { 'Content-Type': 'text/plain' })
  res.end('Blocked by local sink proxy\n')
})

server.on('connect', (req, socket) => {
  log(`CONNECT ${req.url}`)
  socket.write('HTTP/1.1 503 Blocked\r\n\r\n')
  socket.destroy()
})

server.listen(port, '127.0.0.1', () => {
  log(`READY 127.0.0.1:${port}`)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
  })
}
