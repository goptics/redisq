// Go <-> TS on one Redis (design doc 6.3): K key parity, A Go->TS, B TS->Go,
// C Go owner gone -> TS picks up. Drives internal/tsinterop with `go run`.
import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { RedisQueues, type RedisQueue } from "../src/index.ts"
import { randText } from "../src/queue.ts"

const url = process.env.REDIS_URL
if (!url) throw new Error("REDIS_URL not set: run through npm test (tests/with-redis.mjs)")
const root = fileURLToPath(new URL("../../../", import.meta.url)) // typescript/.test-build/tests -> repo
const ns = () => "i" + randText().slice(0, 10)
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64")

/** Runs the Go helper; resolves its stdout. */
function go(...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("go", ["run", "./internal/tsinterop", ...args], { cwd: root, env: process.env }, (err, stdout, stderr) =>
      err ? reject(new Error(`go ${args.join(" ")}: ${stderr || err.message}`)) : resolve(stdout),
    )
  })
}

async function until<T>(fn: () => Promise<T | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v !== null) return v
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 50))
  }
}

// Scenario K items: the same bytes the Go helper pushes (internal/tsinterop ops).
const e1 = `{"id":"k1","status":"Created","data":{"n":1},"enqueued_at":1765101600000}`
const e2 = `{"id":"k2","status":"Created","data":"two","enqueued_at":1765101600001}`
const e3 = `{"id":"","status":"Created","data":[3],"enqueued_at":1765101600002}`
const e4 = `{"id":"k4","status":"Created","data":null,"enqueued_at":1765101600003}`
const p1 = `{"id":"p1","status":"Created","data":"five","enqueued_at":1765101600010}`
const p2 = `{"id":"","status":"Created","data":"one","enqueued_at":1765101600011}`
const p3 = `{"id":"p3","status":"Created","data":"three","enqueued_at":1765101600012}`

// Go []byte (base64), RFC 3339 time, an integer past 2^53: none survive a JSON round trip
const tricky = `{"id":"x1","status":"Created","data":{"bytes":"AAEC/w==","at":"2026-12-07T10:00:00.123456789Z","big":9007199254740993,"s":"<&>\\u2028"},"enqueued_at":1765101600000}`

const ok = (v: boolean) => assert.equal(v, true)

/** Scenario K on the TS side: internal/tsinterop ops, call for call. */
async function ops(n: string): Promise<void> {
  const qs = await RedisQueues.connect(url!, { namespace: n })
  const keep = { completedRetention: { most: 100, age: 3_600_000 } }
  const q = await qs.queue("k", keep)
  ok(await q.enqueue(e1, ""))
  ok(await q.enqueue(e2, "k2"))
  ok(await q.enqueue(e2, "k2"))
  ok(await q.enqueue(e3, ""))
  ok(await q.enqueue(e4, ""))
  const a = await q.dequeue()
  ok(await q.acknowledge(a!.ackId))
  const b = await q.dequeueBatchWithAckIds(2)
  assert.equal(b.items.length, 2)
  ok(await q.reject(b.items[0]!.ackId, "boom"))
  ok(await q.acknowledge(b.items[1]!.ackId))
  assert.ok(await q.dequeue())

  const pq = await qs.priorityQueue("kp", keep)
  ok(await pq.enqueueWithPriority(p1, 5, ""))
  ok(await pq.enqueueWithPriority(p2, 1, ""))
  ok(await pq.enqueueWithPriority(p3, 3, "p3"))
  const c = await pq.dequeue()
  ok(await pq.acknowledge(c!.ackId))
  const d = await pq.dequeueBatchWithAckIds(2)
  assert.equal(d.items.length, 2)
  ok(await pq.reject(d.items[0]!.ackId, "bad"))

  await q.close()
  await pq.close()
  await qs.close()
}

describe("Go interop", { timeout: 300_000 }, () => {
  test("queue and scope IDs equal Go's", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      for (const kind of ["fifo", "prio"] as const) {
        const q: RedisQueue = kind === "fifo" ? await qs.queue("ids") : await qs.priorityQueue("ids")
        const g = JSON.parse(await go("ids", n, kind, "ids"))
        assert.deepEqual({ queueId: q.queueId(), scopeId: q.scopeId() }, g)
      }
    } finally {
      await qs.close()
    }
  })

  test("K: same ops through Go and TS leave the same keys", async () => {
    const ng = ns()
    const nt = ns()
    await go("ops", ng)
    await ops(nt)
    const dg = JSON.parse(await go("dump", ng)) as Array<{ key: string }>
    const dt = JSON.parse(await go("dump", nt)) as Array<{ key: string }>
    assert.ok(dg.length >= 15, `Go wrote ${dg.length} keys`)
    assert.deepEqual(dt, dg)
  })

  test("A: Go enqueues, TS pops the same bytes and acks, Go reads the outcome", async () => {
    const n = ns()
    await go("enqueue", n, "a", b64(tricky))
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("a", { completedRetention: { most: 10, age: 3_600_000 } })
      const it = await q.dequeue()
      assert.equal(it?.payload, tricky)
      ok(await q.acknowledge(it!.ackId))
    } finally {
      await qs.close()
    }
    const out = await go("stats", n, "a")
    const st = JSON.parse(out)
    assert.deepEqual(st.stats.counts, { pending: 0, processing: 0, completed: 1, failed: 0 })
    assert.deepEqual(st.stats.totals, { submitted: 1, completed: 1, failed: 0 })
    assert.equal(st.completed.length, 1)
    assert.equal(st.completed[0].id, "x1")
    assert.equal(st.completed[0].attempts, 1)
    // the record keeps the item verbatim: Go's raw payload still holds the exact integer
    assert.ok(out.includes('"big":9007199254740993'), out)
    assert.ok(out.includes('"bytes":"AAEC/w=="'))
  })

  test("B: TS enqueues, Go pops the same bytes and acks", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("b")
      ok(await q.enqueue(tricky, "x1"))
      const g = JSON.parse(await go("pop", n, "b"))
      assert.equal(Buffer.from(g.item, "base64").toString("utf8"), tricky)
      assert.equal(g.acked, true)
      assert.equal(await q.len(), 0)
    } finally {
      await qs.close()
    }
    const st = JSON.parse(await go("stats", n, "b"))
    assert.deepEqual(st.stats.totals, { submitted: 1, completed: 1, failed: 0 })
  })

  for (const mode of ["close", "die"] as const) {
    test(`C: Go pops without ack and ${mode === "close" ? "closes" : "dies (1 s visibility)"}, TS picks the item up`, async () => {
      const n = ns()
      const qs = await RedisQueues.connect(url, { namespace: n })
      try {
        const q = await qs.queue("c")
        ok(await q.enqueue(tricky, ""))
        const g = JSON.parse(await go("hold", n, "c", mode))
        assert.equal(Buffer.from(g.item, "base64").toString("utf8"), tricky)
        // close: Go's release hands it back at once; die: TS's sweep requeues it past the deadline
        const it = await until(() => q.dequeue(), 10_000)
        assert.equal(it.payload, tricky)
        ok(await q.acknowledge(it.ackId))
        assert.equal(await q.len(), 0)
      } finally {
        await qs.close()
      }
    })
  }
})
