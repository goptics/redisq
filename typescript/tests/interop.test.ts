// Go <-> TS on one Redis (design doc 6.3): K key parity, A Go->TS, B TS->Go,
// C Go owner gone -> TS picks up, F instance records, G Go pause/cancel ->
// TS, outcomes both ways, D Go workflow run across both, E plan hash, t:
// golden bytes. Drives internal/tsinterop with `go run`.
import { after, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile, execFileSync, spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { createClient } from "@redis/client"
import {
  JobCancelledError,
  ProducerErrQueue,
  ProducerPriorityQueue,
  ProducerQueue,
  ResultWorker,
  Worker,
  Workflow,
  getInstanceId,
  serializeJob,
  setInstanceId,
  type JobOutcome,
  type TaskRecord,
  type WorkflowPlan,
  type WorkflowRecord,
} from "@goptics/varmq"
import { RedisQueues, type RedisQueue } from "../src/index.ts"
import { randText } from "../src/queue.ts"
import type { Client } from "../src/script.ts"

const url = process.env.REDIS_URL
if (!url) throw new Error("REDIS_URL not set: run through npm test (tests/with-redis.mjs)")
const root = fileURLToPath(new URL("../../../", import.meta.url)) // typescript/.test-build/tests -> repo
const ns = () => "i" + randText().slice(0, 10)
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64")

/** Runs the Go helper; resolves its stdout. A trailing env object overrides the environment. */
function go(...args: Array<string | NodeJS.ProcessEnv>): Promise<string> {
  const env = typeof args[args.length - 1] === "object" ? (args.pop() as NodeJS.ProcessEnv) : process.env
  const argv = args as string[]
  return new Promise((resolve, reject) => {
    execFile("go", ["run", "./internal/tsinterop", ...argv], { cwd: root, env }, (err, stdout, stderr) =>
      err ? reject(new Error(`go ${argv.join(" ")}: ${stderr || err.message}`)) : resolve(stdout),
    )
  })
}

/** Runs the Go helper as a stream: line() resolves its next stdout line. */
function goStream(...args: string[]): { line: () => Promise<string>; exited: Promise<void> } {
  const child = spawn("go", ["run", "./internal/tsinterop", ...args], { cwd: root, env: process.env })
  let stderr = ""
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()))
  return {
    line: async () => {
      const r = await lines.next()
      if (r.done) throw new Error(`go ${args.join(" ")}: no output: ${stderr}`)
      return r.value
    },
    exited,
  }
}

const raw: Client = createClient({ url })
raw.on("error", () => {})
await raw.connect()
after(() => raw.close())

/** Subscribers of channel (PUBSUB NUMSUB; RESP3 map or RESP2 pairs). */
async function numsub(channel: string): Promise<number> {
  const r = (await raw.sendCommand(["PUBSUB", "NUMSUB", channel])) as unknown
  return Number(Array.isArray(r) ? r[1] : (r as Record<string, unknown>)[channel])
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

/** WorkflowRecord as Go's contract.WorkflowRecord marshals it (snake_case, omitempty). */
function wire(r: WorkflowRecord): unknown {
  const task = (t: TaskRecord): unknown => ({
    name: t.name, state: t.state, deps: t.deps, queue_id: t.queueId, job_id: t.jobId, always: t.always, reason: t.reason,
    result_size: t.resultSize, enqueued_at: t.enqueuedAt, started_at: t.startedAt, finished_at: t.finishedAt, undo: t.undo && task(t.undo),
  })
  return JSON.parse(JSON.stringify({ id: r.id, state: r.state, created_at: r.createdAt, finished_at: r.finishedAt, undo_on_cancel: r.undoOnCancel, tasks: r.tasks.map(task) }))
}

/** The envelope varmq writes for a workflow task (internal/tsinterop envelope). */
function envelope(wf: string, task: string, undo: boolean, data: string): string {
  const id = `wf:${wf}:${task}` + (undo ? ":undo" : "")
  return `{"id":${JSON.stringify(id)},"status":"Created","data":${data},"enqueued_at":1765101600000,"wf":${JSON.stringify(wf)},"task":${JSON.stringify(task)}${undo ? ',"undo":true' : ""}}`
}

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

  test("scope ID equals Go's on a non-default database, over a URL and an injected client", async () => {
    const n = ns()
    const u = new URL(url!)
    u.pathname = "/2"
    const url2 = u.toString()
    const viaUrl = await RedisQueues.connect(url2, { namespace: n })
    const client = createClient({ socket: { host: u.hostname, port: Number(u.port || 6379) }, database: 2 })
    client.on("error", () => {})
    await client.connect()
    const viaClient = await RedisQueues.connect({ client, namespace: n })
    try {
      const g = JSON.parse(await go("ids", n, "fifo", "ids", { ...process.env, REDIS_URL: url2 })) as { scopeId: string }
      assert.match(g.scopeId, /\/2\/redisq:/)
      assert.equal((await viaUrl.queue("ids")).scopeId(), g.scopeId)
      assert.equal((await viaClient.queue("ids")).scopeId(), g.scopeId)
    } finally {
      await viaUrl.close()
      await viaClient.close()
      await client.close()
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

  test("B: a TS consumer holds an item; Go leaves it in processing and pops nothing", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("b-hold")
      ok(await q.enqueue(tricky, "x1"))
      const held = await q.dequeue()
      assert.equal(held?.payload, tricky)
      const t0 = Date.now()
      const st = JSON.parse(await go("stats", n, "b-hold"))
      assert.equal(st.stats.counts.processing, 1)
      await assert.rejects(go("pop", n, "b-hold"), /queue empty/)
      const left = 4_000 - (Date.now() - t0)
      if (left > 0) await new Promise((r) => setTimeout(r, left))
      const again = JSON.parse(await go("stats", n, "b-hold"))
      assert.deepEqual(again.stats.counts, { pending: 0, processing: 1, completed: 0, failed: 0 })
      ok(await q.acknowledge(held!.ackId))
    } finally {
      await qs.close()
    }
  })

  test("B: a TS crash hands its held item to Go once the heartbeat lapses", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n, onError: () => {} })
    try {
      const q = await qs.queue("b-die", { heartbeatTimeout: 5_000 })
      ok(await q.enqueue(tricky, ""))
      assert.ok(await q.dequeue())
      // crash: no close, no sweep, connections gone
      const p = qs as unknown as { timer: ReturnType<typeof setInterval>; client: Client; sub: Client }
      clearInterval(p.timer)
      p.client.destroy()
      p.sub.destroy()
      const g = await until(async () => {
        try {
          return JSON.parse(await go("pop", n, "b-die")) as { item: string }
        } catch {
          return null
        }
      }, 20_000)
      assert.equal(Buffer.from(g.item, "base64").toString("utf8"), tricky)
    } finally {
      await qs.close().catch(() => {})
    }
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

  test("F: Go and TS report instances in one namespace; each lists both", async () => {
    const n = ns()
    const tsId = "ts-" + randText().slice(0, 8)
    const goId = "go-" + randText().slice(0, 8)
    const name = "f-" + randText().slice(0, 8)
    const prev = getInstanceId()
    setInstanceId(tsId)
    let qs!: RedisQueues
    try {
      qs = await RedisQueues.connect(url, { namespace: n, instanceReports: 1_000 })
    } finally {
      setInstanceId(prev)
    }
    const worker = new Worker<number>(() => {}, { name, concurrency: 2 })
    try {
      const q = await qs.queue("f")
      worker.withQueue(q)
      const mine = (r: { id: string; workers: Array<{ name: string; queueIds: string[] }> }) => r.id === tsId && r.workers.some((w) => w.name === name && w.queueIds.length > 0)
      await until(async () => ((await qs.instances()).some(mine) ? true : null))

      const seen = JSON.parse(await go("instances", n, goId, q.queueId())) as Array<{ id: string; lost?: boolean; interval_ms: number; workers: Array<{ name: string; concurrency: number; queue_ids: string[] }> }>
      const tsRec = seen.find((r) => r.id === tsId)!
      assert.equal(tsRec.lost, undefined, "live")
      assert.equal(tsRec.interval_ms, 1_000)
      assert.deepEqual(tsRec.workers.filter((w) => w.name === name).map((w) => [w.concurrency, w.queue_ids]), [[2, [q.queueId()]]])
      assert.ok(seen.some((r) => r.id === goId))

      const both = await qs.instances()
      const goRec = both.find((r) => r.id === goId)!
      assert.equal(goRec.lost, false)
      assert.deepEqual(goRec.workers, [{ name: "go-w", status: "Running", concurrency: 3, numProcessing: 0, numIdleWorkers: 3, completed: 0, successful: 0, failed: 0, queueIds: [q.queueId()] }])
      assert.equal(both.find((r) => r.id === tsId)?.lost, false)
    } finally {
      await worker.stopAndWait()
      await qs.close()
    }
  })

  test("G: Go Pause stops a TS consumer within 1 s; Resume wakes it", async () => {
    const n = ns()
    const consumer = await RedisQueues.connect(url, { namespace: n })
    const producer = await RedisQueues.connect(url, { namespace: n })
    const seen: number[] = []
    const worker = new Worker<number>(async (job) => {
      seen.push(job.data)
    }, 2)
    try {
      const cq = await consumer.queue("g")
      worker.withQueue(cq)
      const pq = await producer.queue("g")
      await go("pause", n, "g")
      await until(async () => (cq.paused() ? true : null), 2_500)
      for (let i = 0; i < 3; i++) ok(await pq.enqueue(serializeJob(`g${i}`, i), ""))
      await new Promise((r) => setTimeout(r, 1_500))
      assert.deepEqual(seen, [])
      await go("resume", n, "g")
      await until(async () => (seen.length === 3 ? true : null), 5_000)
    } finally {
      await worker.stopAndWait()
      await consumer.close()
      await producer.close()
    }
  })

  test("G: Go CancelJob reaches a running TS job and drops a waiting one at TS pop", async () => {
    const n = ns()
    const consumer = await RedisQueues.connect(url, { namespace: n })
    const producer = await RedisQueues.connect(url, { namespace: n })
    let started = (): void => {}
    const running = new Promise<void>((resolve) => (started = resolve))
    const worker = new Worker<string>(async (job) => {
      started()
      await new Promise((_, reject) => job.signal.addEventListener("abort", () => reject(new JobCancelledError())))
    }, 1)
    try {
      worker.withQueue(await consumer.queue("gc"))
      const pq = await producer.queue("gc")
      const job = await new ProducerErrQueue<string>(pq).add("work", { jobId: "c1" })
      await running
      assert.deepEqual(JSON.parse(await go("cancel", n, "gc", "c1")), { ended: false })
      assert.ok((await job!.err()) instanceof JobCancelledError)
      await worker.stopAndWait()

      // waiting: no consumer runs; TS's own pop drops it
      ok(await pq.enqueue(serializeJob("w1", "x"), "w1"))
      const dropped = new Promise<JobOutcome>((resolve) => pq.watchOutcome("w1", resolve))
      await go("cancel", n, "gc", "w1")
      assert.equal(await pq.dequeue(), null)
      assert.deepEqual(await dropped, { id: "w1", state: "cancelled", error: "cancelled" })
      assert.deepEqual(JSON.parse(await go("cancel", n, "gc", "w1")), { ended: true })

      const st = JSON.parse(await go("stats", n, "gc"))
      assert.deepEqual(st.stats.totals, { submitted: 2, completed: 0, failed: 1 }, "the run counts failed, the drop counts nothing")
      assert.deepEqual(st.failed.map((j: { id: string; state: string }) => [j.id, j.state]), [["w1", "cancelled"], ["c1", "cancelled"]])
    } finally {
      await worker.stopAndWait()
      await consumer.close()
      await producer.close()
    }
  })

  test("G: TS Pause stops a Go consumer; Resume lets it pop", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const pq = await qs.queue("gp2")
      await pq.pause()
      await assert.rejects(go("pop", n, "gp2"), /queue empty/)
      const g1 = serializeJob("g1", 1)
      ok(await pq.enqueue(g1, "g1"))
      await assert.rejects(go("pop", n, "gp2"), /queue empty/)
      await pq.resume()
      const g = JSON.parse(await go("pop", n, "gp2"))
      assert.equal(Buffer.from(g.item, "base64").toString("utf8"), g1)
      assert.equal(g.acked, true)
    } finally {
      await qs.close()
    }
  })

  test("G: TS CancelJob drops a waiting job at Go pop; Go stats shows it cancelled", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const pq = await qs.queue("gc2")
      const w1 = serializeJob("w1", "x")
      const w2 = serializeJob("w2", "y")
      ok(await pq.enqueue(w1, "w1"))
      ok(await pq.enqueue(w2, "w2"))
      await pq.cancelJob("w1")
      const g = JSON.parse(await go("pop", n, "gc2"))
      assert.equal(Buffer.from(g.item, "base64").toString("utf8"), w2)
      const st = JSON.parse(await go("stats", n, "gc2"))
      assert.deepEqual(st.failed.map((j: { id: string; state: string }) => [j.id, j.state]), [["w1", "cancelled"]])
    } finally {
      await qs.close()
    }
  })

  const result = '{"n":1,"s":"<&>","big":9007199254740993}'

  test("outcome: TS acknowledgeResult reaches Go WatchOutcome, bytes raw", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("o")
      const g = goStream("watch", n, "o", "o1")
      assert.deepEqual(JSON.parse(await g.line()), { ready: true })
      await until(async () => ((await numsub(q.queueId() + ":done:o1")) > 0 ? true : null))
      ok(await q.enqueue(serializeJob("o1", 1), "o1"))
      ok(await q.acknowledgeResult((await q.dequeue())!.ackId, result)) // no completed record: the message is the only carrier
      const line = await g.line()
      await g.exited
      assert.ok(line.includes(`"result":${result}`), line)
      const got = JSON.parse(line)
      assert.deepEqual([got.outcome.id, got.outcome.state], ["o1", "completed"])
      assert.deepEqual(got.decoded, JSON.parse(result))
    } finally {
      await qs.close()
    }
  })

  test("outcome: Go AcknowledgeResult reaches TS watchOutcome, decoded", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("o")
      const got = new Promise<JobOutcome>((resolve) => q.watchOutcome("o2", resolve))
      await until(async () => ((await numsub(q.queueId() + ":done:o2")) > 0 ? true : null))
      ok(await q.enqueue(serializeJob("o2", 2), "o2"))
      assert.deepEqual(JSON.parse(await go("result", n, "o", b64(result))), { acked: true })
      assert.deepEqual(await got, { id: "o2", state: "completed", result: JSON.parse(result) })
    } finally {
      await qs.close()
    }
  })
  test("t:<task> and the other fields TS's Submit writes equal Go's, byte for byte", async () => {
    const ng = ns()
    const nt = ns()
    const want = JSON.parse(await go("wfgolden", ng)) as Record<string, string>
    const qs = await RedisQueues.connect(url, { namespace: nt })
    try {
      const store = await qs.workflowStore()
      const a = await qs.queue("ga&<b>")
      const p = await qs.priorityQueue("gp")
      const u = await qs.priorityQueue("gu")
      const tp = (name: string, q: RedisQueue, data: string, x: Partial<WorkflowPlan["tasks"][number]> = {}, undo?: [RedisQueue, string]) => ({
        name, jobId: `wf:g1:${name}`, queueId: q.queueId(), queue: q, priority: 0, hasPriority: false, deps: [], always: false,
        item: envelope("g1", name, false, data), ...x,
        ...(undo ? { undo: { jobId: `wf:g1:${name}:undo`, queueId: undo[0].queueId(), queue: undo[0], item: envelope("g1", name, true, undo[1]) } } : {}),
      })
      await store.submit({
        id: "g1", failFast: true, undoOnCancel: false, hash: "golden",
        tasks: [
          tp("a", a, '{"n":1}', {}, [u, '"undo-a"']),
          tp("b", p, "[1,2]", { priority: 3, hasPriority: true, deps: ["a"], always: true }),
          tp("c", a, '"c"', { deps: ["a", "b"] }, [a, '{"big":12345678901234567890}']),
        ],
      })
      const got = Object.fromEntries(
        Object.entries((await raw.HGETALL(`redisq:${nt}:wf:g1`)) as Record<string, string>)
          .filter(([f]) => f !== "meta" && !f.startsWith("ea:"))
          .map(([f, v]) => [f, v.replaceAll(`redisq:${nt}:`, `redisq:${ng}:`)]),
      )
      assert.ok(want["t:a"]!.includes("\\u0026\\u003cb\\u003e"), "Go escapes HTML in the key")
      assert.ok(want["t:c"]!.endsWith('"item":' + envelope("g1", "c", true, '{"big":12345678901234567890}') + "}}"))
      assert.deepEqual(got, want)
    } finally {
      await qs.close()
    }
  })

  for (const mode of ["ok", "fail"] as const) {
    test(`D: Go submits; TS runs t1, Go ${mode === "ok" ? "completes" : "fails"} t2${mode === "fail" ? ", TS runs the undo" : ""}; records agree`, async () => {
      const n = ns()
      const id = "d" + randText().slice(0, 6)
      const qs = await RedisQueues.connect(url, { namespace: n })
      const ran: string[] = []
      const tasks = new ResultWorker<{ n: number }, { ts: number }>((job) => {
        ran.push(job.id)
        return { ts: job.data.n }
      }, 2)
      const undos = new Worker<unknown>(async (job) => void ran.push(job.id), 1)
      try {
        const store = await qs.workflowStore()
        tasks.withQueue(await qs.queue("d1"))
        const du = await qs.queue("du")
        undos.withQueue(du)
        const g = goStream("wfd", n, id, mode)
        assert.deepEqual(JSON.parse(await g.line()), { submitted: true })
        const fin = JSON.parse(await g.line())
        await g.exited
        assert.deepEqual(fin, { runnable: true, pushed: mode === "ok" ? null : [du.queueId()], ok: true })
        const want = mode === "ok" ? "completed" : "compensated"
        const r = await until(async () => {
          const r = await store.record(id)
          return r.state === want ? r : null
        })
        assert.deepEqual(ran, mode === "ok" ? [`wf:${id}:t1`] : [`wf:${id}:t1`, `wf:${id}:t1:undo`])
        assert.equal(r.tasks[0]!.resultSize, Buffer.byteLength('{"ts":1}'))
        if (mode === "fail") assert.equal(r.tasks[1]!.reason, "go boom")
        assert.deepEqual(wire(r), JSON.parse(await go("wfrecord", n, id)))
      } finally {
        await tasks.stopAndWait()
        await undos.stopAndWait()
        await qs.close()
      }
    })
  }

  test("E: TS submits a plan, Go re-submits the same id and plan with map data: same hash", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const store = await qs.workflowStore()
      const a = new ProducerQueue<unknown>(await qs.queue("ea"))
      const b = new ProducerPriorityQueue<unknown>(await qs.priorityQueue("eb"))
      const A = { z: 1, a: [1, "x", null, true], m: { k: "v<&>\u2028", "é": 2.5 } }
      const B = "two"
      const U = { undo: { n: -3 } }
      const wf = new Workflow(store, { id: "e1" })
      const ta = wf.add("a", a, A)
      wf.add("b", b, B).after(ta).priority(2).undo(a, U)
      await wf.submit()
      const j = (v: unknown) => JSON.stringify(v)
      assert.deepEqual(JSON.parse(await go("wfe", n, "e1", j(A), j(B), j(U))), { err: "", exists: false })
      const other = JSON.parse(await go("wfe", n, "e1", j({ ...A, z: 2 }), j(B), j(U)))
      assert.equal(other.exists, true, "other data: another plan")
    } finally {
      await qs.close()
    }
  })

  // Known plan-hash gaps (design D9.2, spec 6.9): Go hashes json.Marshal(data).
  test.skip("E xfail: Go struct data hashes in field declaration order, TS sorts keys", () => {})
  test.skip("E xfail: -0 (Go writes -0, JSON.stringify writes 0)", () => {})
  test.skip("E xfail: integers past 2^53 (a JS number rounds them)", () => {})
})

// Spec drift (design 6.6): spec/ is varmq's spec/redis-storage.md at the
// commit spec/version.json pins. Needs a varmq checkout holding that commit:
// VARMQ_DIR, else <repo>/.varmq; skipped without one, but REQUIRE_SPEC_CHECK=1
// makes that absence a failure (release CI setup, so the check cannot silently
// not run).
describe("vendored spec", () => {
  const spec = fileURLToPath(new URL("../../spec/", import.meta.url))
  const { varmq_commit: commit } = JSON.parse(readFileSync(spec + "version.json", "utf8")) as { varmq_commit: string }
  const dir = resolve(root, process.env.VARMQ_DIR ?? ".varmq")
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 })
  let has = false
  try {
    has = existsSync(dir) && git("cat-file", "-t", commit).toString().trim() === "commit"
  } catch {
    // not a git checkout, or commit absent (shallow clone, unpushed)
  }

  const requireSpec = process.env.REQUIRE_SPEC_CHECK === "1"
  test(
    "spec/redis-storage.md equals varmq's at the pinned commit",
    { skip: has || requireSpec ? false : `no varmq checkout with ${commit} (VARMQ_DIR)` },
    () => {
      assert.ok(has, `REQUIRE_SPEC_CHECK=1: no varmq checkout with ${commit} at ${dir}`)
      assert.ok(git("show", `${commit}:spec/redis-storage.md`).equals(readFileSync(spec + "redis-storage.md")), "vendored spec drifted: re-copy it")
    },
  )
})
