// `make smoke` handler: one record through the extension's receiver. A layer whose extension never
// registers fails the invoke itself (Extension.Crash or an Init timeout), before this code runs.
import http from 'node:http'

const RECORD = JSON.stringify([{ eventId: 'smoke', signal: 'log', message: 'observability-extension smoke' }])

export const handler = () =>
  new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 9009,
        path: '/records',
        method: 'POST',
        agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(RECORD) },
      },
      (res) => {
        let body = ''
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode, body }))
      },
    )
    req.on('error', (error) => resolve({ error: String(error) }))
    req.end(RECORD)
  })
