import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StampedRecord } from '../buffer.js'
import { EXEC_WRAPPER_ENV } from '../otel-env.js'
import { useLayerExpected } from './layer-env.js'

// every handover here is to a receiver that exists, which is only attempted where the layer is attached
useLayerExpected()

// vi.hoisted: vi.mock's factory is lifted above imports, so a plain const would still be in its TDZ
const { requestSpy } = vi.hoisted(() => {
  return { requestSpy: vi.fn() }
})

// Wraps, never replaces: every test here still talks to a real receiver. The spy exists only so
// "stays off the network" can assert no request was ever opened, instead of waiting out a timer.
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()

  requestSpy.mockImplementation(actual.request)

  return { ...actual, default: actual, request: requestSpy }
})

// The warning latches and the timeout breaker are container-lifetime module state; a fresh module per
// test is what re-arms them.
let handOverRecords: typeof import('../local-transport.js').handOverRecords

// pins that the SDK speaks exactly the protocol wire-contract.json describes; the Go receiver has its
// own suite against the same file (wire_contract_test.go) — together a rename must touch three files or fail
const CONTRACT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../observability-extension/wire-contract.json',
)

interface WireContract {
  recordsPath: string
  rescueLeadMs: number
  defaultHost: string
  defaultPort: number
  listenAddrEnv: string
  ack: { acceptedField: string; rejectedField: string }
}

const contract = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8')) as WireContract

interface Captured {
  method: string | undefined
  url: string | undefined
  headers: IncomingMessage['headers']
  body: string
}

interface Receiver {
  server: Server
  port: number
  captured: Captured[]
  /** TCP connections accepted — one per handover proves the socket is never pooled. */
  connections: { count: number }
}

// port: 0 unless a caller needs the contract's own default; the default-port case is asserted separately
const startReceiver = async (ack: Record<string, unknown>, port = 0, statusCode = 200): Promise<Receiver> => {
  const captured: Captured[] = []
  const connections = { count: 0 }

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => {
      return chunks.push(chunk)
    })

    req.on('end', () => {
      captured.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })

      res.writeHead(statusCode, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(ack))
    })
  })

  server.on('connection', () => {
    connections.count += 1
  })

  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(port, contract.defaultHost, done)
  })

  const address = server.address()
  const bound = typeof address === 'object' && address ? address.port : port

  return { server, port: bound, captured, connections }
}

const stopReceiver = async (server: Server): Promise<void> => {
  return new Promise<void>((done) => {
    server.close(() => {
      return done()
    })
  })
}

const record = (id: string): StampedRecord => {
  return { eventId: id } as unknown as StampedRecord
}

const openServers: Server[] = []

// ~2 MiB in one body: past the flat ceiling at the extension's measured ack rate, well under the 4 MiB body cap.
const LARGE_BATCH_RECORDS = 2000
const LARGE_RECORD_PADDING = 1024

const receiverOn = async (
  ack: Record<string, unknown>,
  port?: number,
  statusCode?: number,
): Promise<Omit<Receiver, 'server'>> => {
  const started = await startReceiver(ack, port, statusCode)

  openServers.push(started.server)

  return { port: started.port, captured: started.captured, connections: started.connections }
}

beforeEach(async () => {
  requestSpy.mockClear()

  vi.resetModules()

  ;({ handOverRecords } = await import('../local-transport.js'))
})

afterEach(async () => {
  delete process.env[contract.listenAddrEnv]
  vi.restoreAllMocks()

  await Promise.all(openServers.splice(0).map(stopReceiver))
})

describe('handover wire contract', () => {
  it('rescues a looming timeout as early as the contract requires', async () => {
    const { TIMEOUT_FLUSH_MARGIN_MS } = await import('../handler.js')

    expect(TIMEOUT_FLUSH_MARGIN_MS).toBe(contract.rescueLeadMs)
  })

  it('posts to the path the receiver serves', async () => {
    const okAck = { [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 }
    const { port, captured } = await receiverOn(okAck)

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    await handOverRecords([record('a')])

    expect(captured).toHaveLength(1)
    expect(captured[0]?.method).toBe('POST')
    // a path renamed on one side means every handover 404s and books as `rejected`, not unreachable
    expect(captured[0]?.url).toBe(contract.recordsPath)
  })

  it('hands records over in their at-rest shape', async () => {
    const okAck = { [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 }
    const { port, captured } = await receiverOn(okAck)

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const metric = { signal: 'metrics', eventId: 'm', value: 2, dimensions: { dealType: 'x' } }

    await handOverRecords([metric as unknown as StampedRecord])

    expect(JSON.parse(captured[0]?.body ?? '[]')).toEqual([
      { signal: 'metrics', eventId: 'm', value: [2], dimensions: { dealtype: 'x' } },
    ])
  })

  it('reads the acknowledgement out of the fields the receiver writes', async () => {
    const { port } = await receiverOn({
      [contract.ack.acceptedField]: 3,
      [contract.ack.rejectedField]: 2,
    })

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const result = await handOverRecords([record('a'), record('b'), record('c'), record('d'), record('e')])

    // these two numbers are the only way a caller learns records were lost — nothing throws
    expect(result).toEqual({ accepted: 3, rejected: 2, unreachable: false })
  })

  it('treats a missing accepted field as full acceptance, which is why its name is pinned', async () => {
    // deliberate: an unparseable ack assumes acceptance rather than manufacturing a phantom gap
    const { port } = await receiverOn({ notTheAcceptedField: 1 })

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const result = await handOverRecords([record('a'), record('b')])

    expect(result).toEqual({ accepted: 2, rejected: 0, unreachable: false })
  })

  it('defaults to the host and port the receiver binds when the override is unset', async () => {
    // bound on the contract's own default; EADDRINUSE here means something else holds the port
    const { captured } = await receiverOn(
      { [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 },
      contract.defaultPort,
    )

    delete process.env[contract.listenAddrEnv]

    const result = await handOverRecords([record('a')])

    expect(result.unreachable).toBe(false)
    expect(captured).toHaveLength(1)
  })
})

describe('loopback socket lifecycle', () => {
  // Reproduced with the real Go receiver: `globalAgent` pooled the socket, the receiver (no `IdleTimeout`,
  // so `ReadTimeout` 5 s) closed it while the sandbox was frozen, and the next handover died with
  // ECONNRESET — every record of that invocation lost and a false "layer ARN" warning latched.
  it('opens a NEW connection per handover — never a pooled keep-alive socket', async () => {
    const okAck = { [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 }
    const { port, captured, connections } = await receiverOn(okAck)

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    await handOverRecords([record('a')])
    await handOverRecords([record('b')])

    expect(captured).toHaveLength(2)
    expect(connections.count).toBe(2)
    // `agent: false` is what Node turns into an explicit close on the wire
    expect(captured[0]?.headers.connection).toBe('close')
    expect(captured[1]?.headers.connection).toBe('close')
  })
})

describe('refused handover reporting', () => {
  it('warns ONCE per container, naming the status code, when the receiver refuses a batch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { port } = await receiverOn({}, undefined, 413)

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const first = await handOverRecords([record('a'), record('b')])
    const second = await handOverRecords([record('c')])

    // booked as rejected, not unreachable — the extension answered
    expect(first).toEqual({ accepted: 0, rejected: 2, unreachable: false })
    expect(second).toEqual({ accepted: 0, rejected: 1, unreachable: false })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('413')
  })

  it('stays silent on a 2xx ack', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const okAck = { [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 }
    const { port } = await receiverOn(okAck)

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    await handOverRecords([record('a')])

    expect(warn).not.toHaveBeenCalled()
  })
})

describe('handover chunking', () => {
  // ~1.1 MB each: four of them cross the 4 MiB body limit
  const bigRecord = (id: string): StampedRecord => {
    return { eventId: id, message: 'x'.repeat(1_100_000) } as unknown as StampedRecord
  }

  it('splits an oversized invocation into bodies under 4 MiB', async () => {
    const { port, captured } = await receiverOn({ [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 })

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const result = await handOverRecords([bigRecord('a'), bigRecord('b'), bigRecord('c'), bigRecord('d')])

    expect(captured.length).toBeGreaterThan(1)

    for (const body of captured) {
      expect(Buffer.byteLength(body.body)).toBeLessThanOrEqual(4 * 1024 * 1024)
    }

    const ids = captured.flatMap((body) => {
      return (JSON.parse(body.body) as { eventId: string }[]).map((item) => {
        return item.eventId
      })
    })

    expect(ids).toEqual(['a', 'b', 'c', 'd'])
    expect(result.accepted).toBe(captured.length)
  })

  it('sends nothing for an invocation that produced no records', async () => {
    const { port, captured } = await receiverOn({})

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    // the extension flushes on the platform's runtimeDone, so an empty handover has no job left
    const result = await handOverRecords([])

    expect(result).toEqual({ accepted: 0, rejected: 0, unreachable: false })
    expect(captured).toHaveLength(0)
  })

  it('costs one unserializable record, not the whole invocation', async () => {
    const { port, captured } = await receiverOn({ [contract.ack.acceptedField]: 1, [contract.ack.rejectedField]: 0 })

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const result = await handOverRecords([record('a'), { leaf: 1n } as unknown as StampedRecord])

    expect(result).toEqual({ accepted: 1, rejected: 1, unreachable: false })
    expect(JSON.parse(captured[0]?.body ?? '[]')).toEqual([{ eventId: 'a' }])
  })
})

describe('wedged extension breaker', () => {
  it('stops handing over after consecutive timeouts instead of paying the timeout on every invocation', async () => {
    // accepts the connection, never answers: the wedge the breaker exists for
    const silent = createServer(() => {})
    const connections = { count: 0 }

    silent.on('connection', () => {
      connections.count += 1
    })

    await new Promise<void>((done) => {
      silent.listen(0, contract.defaultHost, done)
    })

    openServers.push(silent)

    const address = silent.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const first = await handOverRecords([record('a')])
    const second = await handOverRecords([record('b')])

    // one late ack is a slow extension; the second in a row is the wedge, and a wedge never reads the body
    expect(first).toEqual({ accepted: 0, rejected: 0, unreachable: false, unacked: 1 })
    expect(second).toEqual({ accepted: 0, rejected: 1, unreachable: true, timedOut: true })

    const before = connections.count
    const started = performance.now()
    const skipped = await handOverRecords([record('c')])

    expect(performance.now() - started).toBeLessThan(100)
    expect(connections.count).toBe(before)
    expect(skipped).toEqual({ accepted: 0, rejected: 1, unreachable: true })
  }, 10_000)

  it('gives a large handover the time a healthy receiver needs to parse it', async () => {
    // Under the flat 300 ms ceiling this healthy ack was booked as a timeout and every record as lost.
    const parseDelayMs = 600

    const slow = createServer((req, res) => {
      let received = 0

      req.on('data', (chunk: Buffer) => {
        received += chunk.length
      })

      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ accepted: LARGE_BATCH_RECORDS, rejected: 0, received }))
        }, parseDelayMs)
      })
    })

    await new Promise<void>((done) => {
      slow.listen(0, contract.defaultHost, done)
    })

    openServers.push(slow)

    const address = slow.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const padding = 'x'.repeat(LARGE_RECORD_PADDING)

    const records = Array.from({ length: LARGE_BATCH_RECORDS }, (_, index) => {
      return { eventId: String(index), message: padding } as unknown as StampedRecord
    })

    const result = await handOverRecords(records)

    expect(result).toEqual({ accepted: LARGE_BATCH_RECORDS, rejected: 0, unreachable: false })
  }, 10_000)

  it('gives up on a receiver that trickles its answer, within the handover deadline', async () => {
    // keeps the socket busy (so an idle timeout never fires) but never finishes the response
    const trickling = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })

      const drip = setInterval(() => {
        res.write(' ')
      }, 50)

      res.on('close', () => {
        clearInterval(drip)
      })
    })

    await new Promise<void>((done) => {
      trickling.listen(0, contract.defaultHost, done)
    })

    openServers.push(trickling)

    const address = trickling.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const started = performance.now()
    const result = await handOverRecords([record('a')])

    expect(performance.now() - started).toBeLessThan(1000)
    // the one-record body left in full before the deadline: unconfirmed, never booked as lost
    expect(result).toEqual({ accepted: 0, rejected: 0, unreachable: false, unacked: 1 })
  }, 10_000)

  it('books a body handed over in full but acked late as unacked, not lost — the prod pattern', async () => {
    // reads the body (as the extension does before parsing) and acks past the response-path deadline
    const lateAck = createServer((req, res) => {
      req.resume()

      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ accepted: 3, rejected: 0 }))
        }, 600)
      })
    })

    await new Promise<void>((done) => {
      lateAck.listen(0, contract.defaultHost, done)
    })

    openServers.push(lateAck)

    const address = lateAck.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await handOverRecords([record('a'), record('b'), record('c')])

    expect(result).toEqual({ accepted: 0, rejected: 0, unreachable: false, unacked: 3 })
    expect(String(warn.mock.calls[0]?.[0])).toContain('unacked, not lost')
  }, 10_000)

  it('gives a mid-invocation slice the longer deadline floor, so the same late ack is accepted', async () => {
    const lateAck = createServer((req, res) => {
      req.resume()

      req.on('end', () => {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ accepted: 1, rejected: 0 }))
        }, 600)
      })
    })

    await new Promise<void>((done) => {
      lateAck.listen(0, contract.defaultHost, done)
    })

    openServers.push(lateAck)

    const address = lateAck.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const result = await handOverRecords([record('a')], { midRun: true })

    expect(result).toEqual({ accepted: 1, rejected: 0, unreachable: false })
  }, 10_000)

  it('counts the bodies a late ack left unsent as lost, and only those', async () => {
    const posts = { count: 0 }

    const silent = createServer((req) => {
      posts.count += 1
      req.resume()
    })

    await new Promise<void>((done) => {
      silent.listen(0, contract.defaultHost, done)
    })

    openServers.push(silent)

    const address = silent.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // ~6 MiB -> two bodies under the 4 MiB cap; the receiver never acks the first
    const padding = 'x'.repeat(LARGE_RECORD_PADDING)
    const total = 6000

    const records = Array.from({ length: total }, (_, index) => {
      return { eventId: String(index), message: padding } as unknown as StampedRecord
    })

    const result = await handOverRecords(records)

    expect(posts.count).toBe(1)
    expect(result.unacked).toBeGreaterThan(0)
    expect((result.unacked ?? 0) + result.rejected).toBe(total)
    expect(result).toMatchObject({ accepted: 0, unreachable: false, timedOut: true })
  }, 15_000)
})

// Node runs expired timers before it polls sockets: a handler holding the loop past the deadline used to
// book a healthy extension's ack as a timeout (live on syncHotelsCatalogProcess, ~1 s synchronous stretches).
const holdEventLoop = (ms: number): void => {
  const until = Date.now() + ms

  while (Date.now() < until) {
    // a synchronous stretch of handler work
  }
}

const startHandoverThenHoldLoop = async (records: StampedRecord[], holdMs: number) => {
  const pending = handOverRecords(records)

  // let the request leave, then block the loop the way the handler does while the slice is on the wire
  await new Promise<void>((done) => {
    setImmediate(done)
  })

  holdEventLoop(holdMs)

  return pending
}

describe('handover deadline under a busy event loop', () => {
  it('acks a healthy receiver even when the handler holds the loop past the deadline', async () => {
    const okAck = { [contract.ack.acceptedField]: 2, [contract.ack.rejectedField]: 0 }
    const { port, captured } = await receiverOn(okAck)

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await startHandoverThenHoldLoop([record('a'), record('b')], 1000)

    expect(result).toEqual({ accepted: 2, rejected: 0, unreachable: false })
    expect(captured).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()
  }, 10_000)

  it('still times out a wedged receiver, and says timeout — not "check the layer ARN"', async () => {
    const silent = createServer(() => {})

    await new Promise<void>((done) => {
      silent.listen(0, contract.defaultHost, done)
    })

    openServers.push(silent)

    const address = silent.address()
    const port = typeof address === 'object' && address ? address.port : 0

    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const started = performance.now()

    const result = await startHandoverThenHoldLoop([record('a')], 500)

    // the held 500 ms is the handler's; the receiver still gets only one budget of free loop time on top
    expect(performance.now() - started).toBeLessThan(1500)
    // a small body still reaches the socket of a receiver that never answers: unacked; the breaker covers the wedge
    expect(result).toEqual({ accepted: 0, rejected: 0, unreachable: false, unacked: 1 })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('timed out')
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('layer ARN')
  }, 10_000)

  it('keeps the unreachable warning for a refused connection', async () => {
    // bind then close: nothing listens on this port any more
    const closed = createServer(() => {})

    await new Promise<void>((done) => {
      closed.listen(0, contract.defaultHost, done)
    })

    const address = closed.address()
    const port = typeof address === 'object' && address ? address.port : 0

    await stopReceiver(closed)
    process.env[contract.listenAddrEnv] = `${contract.defaultHost}:${port}`

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await handOverRecords([record('a')])

    expect(result).toEqual({ accepted: 0, rejected: 1, unreachable: true })
    expect(String(warn.mock.calls[0]?.[0])).toContain('unreachable')
  })
})

describe('no extension on this stage', () => {
  it('stays off the network when the layer is not attached', async () => {
    delete process.env[EXEC_WRAPPER_ENV]

    const result = await handOverRecords([record('a')])

    expect(requestSpy).not.toHaveBeenCalled()
    expect(result).toEqual({ accepted: 0, rejected: 1, unreachable: true })
  })
})
