// Throughput bench, jobs/s against one Redis: enqueue (sequential, 64 in
// flight) and a Worker running no-op jobs at concurrency 1, 8, 64.
//   npm run bench          Node, --experimental-transform-types (REDIS_URL, else a throwaway container)
//   npm run bench:bun      Bun
//   npm run bench:go       Go redisq counterpart (internal/tsinterop bench)
// Options: --n=<jobs per round> (default 10000), --rounds=<n> (default 3, median printed).
// Machine-specific: compare runs on one machine and one Redis only.
import { createClient } from "@redis/client"
import { Worker } from "@goptics/varmq"
import { RedisQueues, type RedisQueue } from "../src/index.ts"
import { randText } from "../src/queue.ts"
import type { Client } from "../src/script.ts"

const url = process.env.REDIS_URL
if (!url) throw new Error("REDIS_URL not set: run through npm run bench (tests/with-redis.mjs)")
const opt = (name: string, def: number) => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def)
const n = opt("n", 10_000)
const rounds = opt("rounds", 3)
const inFlight = 64
// same bytes as the Go side (internal/tsinterop bench)
const item = `{"id":"","status":"Created","data":{"n":1},"enqueued_at":1765101600000}`
const bun = (globalThis as { Bun?: { version: string } }).Bun
const runtime = bun ? `bun ${bun.version}` : `node ${process.version}`
const ns = "bench" + randText().slice(0, 8)

const raw: Client = createClient({ url })
raw.on("error", () => {})
await raw.connect()

/** Runs fn(i) for i < total, `workers` at a time. */
async function pool(total: number, workers: number, fn: (i: number) => Promise<unknown>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < total) await fn(next++)
  }))
}

async function fill(q: RedisQueue, total: number): Promise<void> {
  await pool(total, inFlight, async () => {
    if (!(await q.enqueue(item, ""))) throw new Error("enqueue refused")
  })
}

let seq = 0
/** Runs body on a fresh queue; returns jobs/s of the span body times. */
async function round(body: (q: RedisQueue, qs: RedisQueues) => Promise<number>): Promise<number> {
  const qs = await RedisQueues.connect(url!, { namespace: ns })
  const q = await qs.queue("q" + seq++)
  try {
    return n / (await body(q, qs)) * 1000
  } finally {
    await q.purge()
    await qs.close()
  }
}

const scenarios: Array<[string, (q: RedisQueue) => Promise<number>]> = [
  ["enqueue, sequential", async (q) => {
    const t = performance.now()
    for (let i = 0; i < n; i++) if (!(await q.enqueue(item, ""))) throw new Error("enqueue refused")
    return performance.now() - t
  }],
  [`enqueue, ${inFlight} in flight`, async (q) => {
    const t = performance.now()
    await fill(q, n)
    return performance.now() - t
  }],
  ...[1, 8, 64].map((c): [string, (q: RedisQueue) => Promise<number>] => [`worker, concurrency ${c}`, async (q) => {
    await fill(q, n)
    let ran = 0
    const w = new Worker<unknown>(() => void ran++, { concurrency: c, autoRun: false })
    w.withQueue(q)
    const t = performance.now()
    w.start()
    // clock stops when Redis counts n settled
    const stats = q.queueId() + ":stats"
    while (Number(await raw.sendCommand(["HGET", stats, "completed"])) < n) await new Promise((r) => setTimeout(r, 1))
    const took = performance.now() - t
    await w.stopAndWait()
    if (ran !== n) throw new Error(`ran ${ran} of ${n}`)
    return took
  }]),
]

console.log(`# ${runtime}, n=${n}, median of ${rounds}`)
for (const [name, body] of scenarios) {
  const rs: number[] = []
  for (let i = 0; i < rounds; i++) rs.push(await round(body))
  rs.sort((a, b) => a - b)
  console.log(`${name.padEnd(26)} ${Math.round(rs[rounds >> 1]!).toString().padStart(8)} jobs/s`)
}

// leftovers of closed queues (idle sets, heartbeats)
for await (const keys of raw.scanIterator({ MATCH: `redisq:${ns}:*`, COUNT: 1000 })) if (keys.length > 0) await raw.sendCommand(["DEL", ...keys])
await raw.close()
