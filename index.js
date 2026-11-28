/**
 * dsh-drag-settings — host half.
 *
 * The whole feature lives in client.js (the settings panel is a DOM overlay, not an OS
 * window). This module only hosts an optional local diagnostic sink:
 *
 *     DSH_DRAG_SETTINGS_DEBUG=1  →  listen on 127.0.0.1:8768 and append the client's
 *                                   reports to a jsonl file in the OS temp directory.
 *
 * Nothing is started and nothing is written unless that variable is set, so a normal
 * install is a pure client plugin.
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PORT = 8768
const DEBUG = process.env.DSH_DRAG_SETTINGS_DEBUG === '1'

export function apply(ctx) {
  if (!DEBUG) return

  const reportFile = path.join(os.tmpdir(), 'dsh-drag-settings-report.jsonl')
  const append = (entry) => {
    try {
      fs.appendFileSync(reportFile, JSON.stringify(entry) + '\n', 'utf8')
    } catch {
      /* diagnostics must never break the app */
    }
  }

  const server = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'content-type')
    res.setHeader('access-control-allow-methods', 'POST, OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 65536) req.destroy()
    })
    req.on('end', () => {
      append({ at: new Date().toISOString(), body })
      res.writeHead(204)
      res.end()
    })
  })

  server.on('error', () => {
    /* port busy: the feature still works, we just lose the report */
  })

  try {
    server.listen(PORT, '127.0.0.1')
  } catch {
    return
  }

  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        server.close()
      } catch {
        /* ignore */
      }
    })
  }
}
