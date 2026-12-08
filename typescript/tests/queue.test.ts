import { createHash } from "node:crypto"
import { after, describe, mock, test } from "node:test"
import { strict as assert } from "node:assert"
import { createClient } from "@redis/client"
import {
  DepFailedError,
  JobCancelledError,
  JobEndedError,
  NoResultError,
  ProducerErrQueue,
  ProducerPriorityQueue,
  ProducerQueue,
  ProducerResultQueue,
  ResultWorker,
  Worker,
  getInstanceId,
  openResultJob,
  serializeJob,
  ScopeRegisteredError,
  TaskContext,
  Workflow,
  WorkflowExistsError,
  WorkflowNotFoundError,
  ScopeMismatchError,
  setInstanceId,
  type IPersistentQueue,
  type JobOutcome,
  type JobState,
  type WorkflowPlan,
} from "@goptics/varmq"
import { persistentContract } from "@goptics/varmq/testing"
import { RedisQueues, type RedisQueue } from "../src/index.ts"
import { run, type Client } from "../src/script.ts"
import { luaDecodable, randText } from "../src/queue.ts"
import { scripts } from "../src/scripts.gen.ts"

const url = process.env.REDIS_URL
if (!url) throw new Error("REDIS_URL not set: run through npm test (tests/with-redis.mjs)")

const raw: Client = createClient({ url })
raw.on("error", () => {})
await raw.connect()
after(() => raw.close())

const ns = () => "t" + randText().slice(0, 10)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until<T>(fn: () => Promise<T | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v !== null) return v
    if (Date.now() > end) throw new Error("timed out")
    await sleep(50)
  }
}

/** Subscribers of channel (PUBSUB NUMSUB; RESP3 map or RESP2 pairs). */
async function numsub(channel: string): Promise<number> {
  const r = (await raw.sendCommand(["PUBSUB", "NUMSUB", channel])) as unknown
  return Number(Array.isArray(r) ? r[1] : (r as Record<string, unknown>)[channel])
}

/** Resolves the first outcome of id. */
function outcome(q: RedisQueue, id: string): Promise<JobOutcome> {
  return new Promise((resolve) => q.watchOutcome(id, resolve))
}

const keep = { completedRetention: { most: 100, age: 3_600_000 } }

/** Requeues every pending item, as a lapsed visibility timeout does (Go RequeueNackedItems with vt 0). */
async function redeliver(q: RedisQueue, ackId: string): Promise<boolean> {
  const base = q.queueId()
  if ((await raw.sendCommand(["HEXISTS", base + ":nacked", ackId])) !== (1 as unknown)) return false
  const prio = base.includes(":prio:{")
  const keys = [base, base + ":nacked", base + ":timeouts", base + ":started", base + ":attempts"]
  if (prio) keys.push(base + ":seq", base + ":prio")
  return ((await run(raw, prio ? "zsetRequeue" : "listRequeue", keys, [0])) as number) > 0
}

for (const kind of ["fifo", "prio"] as const) {
  persistentContract(`redisq ${kind}`, async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    const p = kind === "prio" ? await qs.priorityQueue("c") : null
    const q = p ?? (await qs.queue("c"))
    let refuseAcks = false
    let refuseRejects = false
    const queue: IPersistentQueue = {
      enqueue: (p, id) => q.enqueue(p, id),
      dequeue: () => q.dequeue(),
      acknowledge: (a) => (refuseAcks ? Promise.resolve(false) : q.acknowledge(a)),
      reject: (a, r) => (refuseRejects ? Promise.resolve(false) : q.reject(a, r)),
      acknowledgeResult: (a, r) => (refuseAcks ? Promise.resolve(false) : q.acknowledgeResult(a, r)),
      acknowledgeCancelled: (a, r) => (refuseRejects ? Promise.resolve(false) : q.acknowledgeCancelled(a, r)),
      len: () => q.len(),
      purge: () => q.purge(),
      close: () => q.close(),
    }
    return {
      queue,
      store: (payload, id) => (p ? p.enqueueWithPriority(payload, 0, id) : q.enqueue(payload, id)),
      redeliver: (ackId) => redeliver(q, ackId),
      refuseAcks: (v) => void (refuseAcks = v),
      refuseRejects: (v) => void (refuseRejects = v),
      cleanup: () => qs.close(),
    }
  })
}

describe("redisq adapter", () => {
  test("ack IDs, scope and queue IDs follow Go", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("ids")
      const p = await qs.priorityQueue("ids")
      assert.equal(q.queueId(), `redisq:${n}:fifo:{ids}`)
      assert.equal(p.queueId(), `redisq:${n}:prio:{ids}`)
      const u = new URL(url)
      assert.equal(q.scopeId(), `redisq:${u.hostname}:${u.port || 6379}/0/redisq:${n}:`)
      await q.enqueue(serializeJob("a", 1), "")
      const it = await q.dequeue()
      assert.match(it!.ackId, /^[A-Z2-7]{52}:00000000000000000001:0001$/)
      await assert.rejects(qs.queue("bad{name}"))
      await assert.rejects(RedisQueues.connect(url, { namespace: "x}" }))
    } finally {
      await qs.close()
    }
  })

  test("queue options must be finite; negative is 0 or off, as Go", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      for (const o of [
        { heartbeatTimeout: NaN },
        { visibilityTimeout: Infinity },
        { dedupWindow: NaN },
        { expiration: NaN },
        { expiration: Number.MAX_VALUE },
        { completedRetention: { most: 1, age: NaN } },
      ]) {
        await assert.rejects(qs.queue("badopt", o), /finite number/)
      }
      const q = await qs.queue("badopt", { heartbeatTimeout: -1, dedupWindow: -1, expiration: -1, failedRetention: { most: -1, age: -1 } })
      assert.equal(q.hbt, 0)
      assert.equal(q.expiration, 0)
    } finally {
      await qs.close()
    }
  })

  test("priority order, batch pop, partial ack, purge", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const p = await qs.priorityQueue("p")
      for (const [d, prio] of [["c", 3], ["a", 1], ["b", 2], ["a2", 1]] as const) {
        assert.equal(await p.enqueueWithPriority(serializeJob(d, d), prio, ""), true)
      }
      const b = await p.dequeueBatchWithAckIds(3)
      assert.deepEqual(b.items.map((i) => JSON.parse(i.payload).data), ["a", "a2", "b"])
      assert.equal(b.remaining, 1)
      assert.equal(await p.acknowledge(b.items[0]!.ackId), true)
      assert.equal(await p.len(), 3) // 1 waiting + 2 claimed
      await p.purge()
      assert.equal(await p.len(), 0)
      assert.equal(await p.acknowledge(b.items[1]!.ackId), true, "purged: success, no effect")
      assert.equal(await raw.sendCommand(["EXISTS", p.queueId(), p.queueId() + ":nacked", p.queueId() + ":stats"]), 0)
    } finally {
      await qs.close()
    }
  })

  test("refuses JSON Redis Lua can't decode, as Go", async () => {
    const envelope = (id: string, data: string) => `{"id":${JSON.stringify(id)},"status":"Created","data":${data},"enqueued_at":1762228800000}`
    const deep = (n: number) => `{"id":"d","data":` + "[".repeat(n - 1) + "]".repeat(n - 1) + "}"
    // Go TestLuaDecodable's whole table, same inputs and expectations.
    const cases: Array<[name: string, input: string, want: boolean]> = [
      ["plain", envelope("a", "1"), true],
      ["pair", '{"id":"a","data":"\\ud83d\\ude00"}', true],
      ["upper pair", '{"data":"\\uD83D\\uDE00"}', true],
      ["escaped backslash", '{"data":"\\\\ud800"}', true],
      ["bmp", '{"data":"\\u00e9\\uffff\\"\\n"}', true],
      ["depth 1000", deep(1000), true],
      ["brackets in a string", '{"data":"' + "[".repeat(1001) + '"}', true],
      ["lone high", '{"id":"a","data":"\\ud800"}', false],
      ["lone high, top level", '"\\udbff"', false],
      ["high, then text", '{"data":"\\ud800x"}', false],
      ["high, then bmp", '{"data":"\\ud800\\u0041"}', false],
      ["high, high", '["\\ud800\\ud800"]', false],
      ["lone low", '{"data":"\\udc00"}', false],
      ["upper lone low", '{"data":"\\uDFFF"}', false],
      ["depth 1001", deep(1001), false],
      ["text", "raw bytes", true],
      ["text, deep", "[".repeat(1001), true],
      ["text, lone escape", 'say "\\ud800', true],
      ["wide, shallow", "[" + '{"a":[1]},'.repeat(2000) + "{}]", true],
      ["min pair", '"\\ud800\\udc00"', true],
      ["max pair", '"\\udbff\\udfff"', true],
      ["escaped quote, brackets in a string", '{"data":"\\"' + "[".repeat(1001) + '"}', true],
      ["text, bad hex", '"\\uzz00"', true],
      ["text, cut escape", '"\\u12', true],
    ]
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      for (const [name, input, want] of cases) assert.equal(luaDecodable(input), want, name)
      const q = await qs.queue("lua")
      assert.equal(await q.enqueue("[".repeat(1001) + "]".repeat(1001), ""), false)
      assert.equal(await q.enqueue('{"id":"x","data":"\\ud800"}', ""), false)
      assert.equal(await q.enqueue('{"id":"x","data":"\\ud83d\\ude00"}', ""), true)
      assert.equal(await q.enqueue("plain text, not JSON", ""), true)
    } finally {
      await qs.close()
    }
  })

  test("recovers from a flushed script cache (NOSCRIPT)", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("ns")
      assert.equal(await q.enqueue(serializeJob("a", 1), ""), true)
      await raw.sendCommand(["SCRIPT", "FLUSH"])
      assert.equal(await q.enqueue(serializeJob("b", 2), "b"), true)
      await raw.sendCommand(["SCRIPT", "FLUSH"])
      const it = await q.dequeue()
      await raw.sendCommand(["SCRIPT", "FLUSH"])
      assert.equal(await q.acknowledge(it!.ackId), true)
      assert.equal(await q.len(), 1)
    } finally {
      await qs.close()
    }
  })

  test("scripts are loaded at connect and again after a reconnect", async () => {
    const shas = Object.values(scripts).map((text) => createHash("sha1").update(text).digest("hex"))
    const loaded = async () => ((await raw.sendCommand(["SCRIPT", "EXISTS", ...shas])) as number[]).every((x) => x === 1)
    await raw.sendCommand(["SCRIPT", "FLUSH"])
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: () => {} })
    try {
      assert.equal(await loaded(), true, "at connect")
      await raw.sendCommand(["SCRIPT", "FLUSH"])
      const client = (qs as unknown as { client: Client }).client
      await raw.sendCommand(["CLIENT", "KILL", "ID", String(await client.sendCommand(["CLIENT", "ID"]))])
      await until(async () => ((await loaded()) ? true : null), 5_000)
    } finally {
      await qs.close()
    }
  })

  test("enqueue (plain and with an id) and cancelJob of one object reach Redis in call order", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("order")
      // j1 goes at once, j2 waits for it: the cancel must not pass j2
      const p1 = q.enqueue(serializeJob("j1", 1), "j1")
      const p2 = q.enqueue(serializeJob("j2", 2), "j2")
      await q.cancelJob("j2")
      assert.deepEqual(await Promise.all([p1, p2]), [true, true])
      assert.equal(JSON.parse((await q.dequeue())!.payload).id, "j1")
      assert.equal(await q.dequeue(), null, "j2 dropped at pop")
      // A at once; C (plain) and B (with an id) wait: they go C then B
      assert.ok((await Promise.all([q.enqueue(serializeJob("A", 0), ""), q.enqueue(serializeJob("C", 0), ""), q.enqueue(serializeJob("B", 0), "B")])).every((v) => v))
      const ids = ((await raw.sendCommand(["LRANGE", q.queueId(), "0", "-1"])) as string[]).map((v) => JSON.parse(v).id as string)
      assert.deepEqual(ids, ["A", "C", "B"])
      // priority pushes go direct, so cancels do too: a later push with the id re-adds the job
      const pq = await qs.priorityQueue("order")
      await Promise.all([pq.cancelJob("pa"), pq.cancelJob("pb"), pq.enqueueWithPriority(serializeJob("pb", 1), 0, "pb")])
      assert.equal(JSON.parse((await pq.dequeue())!.payload).id, "pb", "the push after the cancel wins")
    } finally {
      await qs.close()
    }
  })

  test("expiration sets a TTL on each push", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      for (const q of [await qs.queue("exp", { expiration: 60_000 }), await qs.priorityQueue("exp", { expiration: 60_000 })]) {
        assert.equal(await q.enqueue(serializeJob("e", 1), ""), true)
        const pttl = (await raw.sendCommand(["PTTL", q.queueId()])) as number
        assert.ok(pttl > 0 && pttl <= 60_000, `pttl ${pttl}`)
      }
    } finally {
      await qs.close()
    }
  })

  test("a failed SUBSCRIBE stays routed and is retried; the watch gets its outcome", async () => {
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: (e) => errors.push(e) })
    try {
      const q = await qs.queue("subfail") // no completed records: only the message can carry the outcome
      const sub = (qs as unknown as { sub: Client }).sub
      const subscribe = sub.SUBSCRIBE.bind(sub) as (...a: unknown[]) => Promise<void>
      let failed = false
      sub.SUBSCRIBE = ((...a: unknown[]) => {
        if (!failed && (a[0] as string[]).some((ch) => ch.includes(":done:"))) {
          failed = true
          return Promise.reject(new Error("Socket closed unexpectedly (simulated)"))
        }
        return subscribe(...a)
      }) as typeof sub.SUBSCRIBE
      const got = outcome(q, "s1")
      await until(async () => ((await numsub(q.queueId() + ":done:s1")) === 1 ? true : null), 5_000)
      assert.ok(failed && errors.some((e) => /simulated/.test(e.message)))
      assert.equal(await q.enqueue(serializeJob("s1", 1), "s1"), true)
      assert.equal(await q.acknowledge((await q.dequeue())!.ackId), true)
      assert.equal((await got).state, "completed")
    } finally {
      await qs.close()
    }
  })

  test("the subscriber resubscribes after CLIENT KILL TYPE pubsub", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: () => {} })
    try {
      const q = await qs.queue("kill")
      const got = outcome(q, "k1")
      const channels = [q.queueId() + ":done:k1", q.queueId() + ":control", (q as unknown as { wakeChannel: string }).wakeChannel]
      const all = async () => ((await Promise.all(channels.map(numsub))).every((n) => n === 1) ? true : null)
      await until(all)
      let reconnects = 0
      ;(qs as unknown as { sub: Client }).sub.on("ready", () => reconnects++)
      assert.ok(((await raw.sendCommand(["CLIENT", "KILL", "TYPE", "pubsub"])) as number) >= 1)
      await until(async () => (reconnects > 0 ? all() : null), 5_000)
      assert.equal(await q.enqueue(serializeJob("k1", 1), "k1"), true)
      assert.equal(await q.acknowledge((await q.dequeue())!.ackId), true)
      assert.equal((await got).state, "completed")
    } finally {
      await qs.close()
    }
  })

  test("enqueue with an id stores once across two RedisQueues", async () => {
    const n = ns()
    const a = await RedisQueues.connect(url, { namespace: n })
    const b = await RedisQueues.connect(url, { namespace: n })
    try {
      const qa = await a.queue("once")
      const qb = await b.queue("once")
      const job = serializeJob("j1", 1)
      assert.equal(await qa.enqueue(job, "j1"), true)
      assert.equal(await qb.enqueue(job, "j1"), true, "Go EnqueueOnce: a repeat resolves true")
      assert.equal(await qb.len(), 1)
      assert.equal(await raw.sendCommand(["HGET", qa.queueId() + ":stats", "submitted"]), "1")
    } finally {
      await a.close()
      await b.close()
    }
  })

  test("close hands back unacked items at once; double close is safe", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("rel")
      const other = await qs.queue("rel")
      await q.enqueue(serializeJob("a", 1), "")
      await q.enqueue(serializeJob("b", 2), "")
      const got = await q.dequeueBatchWithAckIds(2)
      assert.equal(got.items.length, 2)
      assert.equal(await other.len(), 0)
      await Promise.all([q.close(), q.close()])
      await q.close()
      assert.equal(await other.len(), 2)
      const again = await other.dequeueBatchWithAckIds(2)
      // Go release LPUSHes in pop order: the batch comes back reversed
      assert.deepEqual(again.items.map((i) => i.payload), got.items.map((i) => i.payload).reverse())
      assert.equal(await q.enqueue(serializeJob("c", 3), ""), false, "closed")
    } finally {
      await qs.close()
      await qs.close()
    }
  })

  test("close while queue() is pending leaves no timer", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    const pending = qs.queue("late")
    const closing = qs.close()
    await assert.rejects(pending)
    await closing
    assert.equal((qs as unknown as { timer: unknown }).timer, null)
  })

  test("qs.close waits for a queue close already in flight", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const peer = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("race")
      await q.enqueue(serializeJob("a", 1), "")
      assert.ok(await q.dequeue())
      await Promise.all([q.close(), qs.close()])
      assert.equal(await (await peer.queue("race")).len(), 1, "handed back")
    } finally {
      await peer.close()
    }
  })

  test("a failed idle-set leave does not skip the release", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const peer = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("srem")
      await q.enqueue(serializeJob("a", 1), "")
      assert.ok(await q.dequeue())
      await raw.sendCommand(["SET", q.queueId() + ":idle", "not a set"]) // SREM and the wake fail WRONGTYPE
      await q.close()
      assert.equal(await raw.sendCommand(["LLEN", q.queueId()]), 1, "handed back")
    } finally {
      await qs.close()
      await peer.close()
    }
  })

  test("close is bounded when Redis stalls", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    const q = await qs.queue("stall")
    await q.enqueue(serializeJob("a", 1), "")
    assert.ok(await q.dequeue())
    await raw.sendCommand(["CLIENT", "PAUSE", "4000", "WRITE"]) // scripts and SREM wait, no reply
    try {
      const t0 = Date.now()
      await assert.rejects(qs.close(), /timed out/)
      const took = Date.now() - t0
      assert.ok(took >= 2_900 && took < 3_900, `close took ${took} ms`)
    } finally {
      await raw.sendCommand(["CLIENT", "UNPAUSE"])
    }
  })

  test("close rethrows a connection's close error at once, not as a timeout", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    const sub = (qs as unknown as { sub: Client }).sub
    sub.close = () => Promise.reject(new Error("close boom"))
    const t0 = Date.now()
    await assert.rejects(qs.close(), /close boom/)
    assert.ok(Date.now() - t0 < 2_000)
    assert.equal(sub.isOpen, false, "destroyed")
  })

  test("a bad URL rejects without echoing it (password)", async () => {
    await assert.rejects(RedisQueues.connect("redis://user:s3cret@[::1"), (e: Error) => {
      assert.equal(e.message, "redisq: invalid Redis URL")
      assert.equal(e.cause, undefined)
      assert.ok(!JSON.stringify(e).includes("s3cret") && !String(e.stack).includes("s3cret"))
      return true
    })
  })

  test("an injected client is used and never closed", async () => {
    const n = ns()
    const client: Client = createClient({ url })
    client.on("error", () => {})
    await client.connect()
    const viaUrl = await RedisQueues.connect(url, { namespace: n })
    const qs = await RedisQueues.connect({ client, namespace: n })
    try {
      const q = await qs.queue("inj")
      assert.equal(q.scopeId(), (await viaUrl.queue("inj")).scopeId())
      assert.equal(await q.enqueue(serializeJob("a", 1), ""), true)
      const it = await q.dequeue()
      assert.equal(await q.acknowledge(it!.ackId), true)
      await qs.close()
      assert.equal(client.isOpen, true)
      assert.equal(await client.sendCommand(["HGET", q.queueId() + ":stats", "completed"]), "1")
    } finally {
      await viaUrl.close()
      await client.close()
    }
  })

  test("a dead owner's items go to another consumer", async () => {
    const n = ns()
    const a = await RedisQueues.connect(url, { namespace: n })
    const b = await RedisQueues.connect(url, { namespace: n })
    try {
      const qa = await a.queue("dead")
      const qb = await b.queue("dead")
      await qa.enqueue(serializeJob("x", 1), "")
      const held = await qa.dequeue()
      assert.ok(held)
      // a sweep has seen A subscribed with a live heartbeat: presence 0
      const seen = async () => (await raw.sendCommand(["ZSCORE", qa.queueId() + ":presence", (qa as unknown as { ackPrefix: string }).ackPrefix])) as string | null
      await until(async () => {
        const v = await seen()
        return v !== null && Number(v) === 0 ? true : null
      }, 5_000)
      // kill A: no release, no sweep, subscriber gone (as a crashed process)
      const pa = a as unknown as { timer: ReturnType<typeof setInterval>; client: Client; sub: Client }
      clearInterval(pa.timer)
      pa.client.destroy()
      pa.sub.destroy()
      const t0 = Date.now()
      const got = await until(() => qb.dequeue())
      assert.equal(got.payload, held.payload)
      assert.ok(Date.now() - t0 < 10_000)
      assert.equal(await qb.acknowledge(got.ackId), true)
    } finally {
      await b.close()
    }
  })

  test("a lapsed heartbeat while the subscriber stays up hands items over and reports once", async () => {
    const n = ns()
    const errors: Error[] = []
    const a = await RedisQueues.connect(url, { namespace: n, onError: (e) => errors.push(e) })
    const b = await RedisQueues.connect(url, { namespace: n })
    try {
      const qa = await a.queue("lapse", { heartbeatTimeout: 5_000 })
      const qb = await b.queue("lapse", { heartbeatTimeout: 5_000 })
      const payload = serializeJob("x", 1)
      assert.equal(await qa.enqueue(payload, ""), true)
      assert.ok(await qa.dequeue())
      // the pop sets the heartbeat to Redis's clock plus the timeout
      const [sec, usec] = (await raw.sendCommand(["TIME"])) as [string, string]
      const now = Number(sec) + Number(usec) / 1e6
      const score = Number(await raw.sendCommand(["ZSCORE", qa.queueId() + ":heartbeats", (qa as unknown as { ackPrefix: string }).ackPrefix]))
      assert.ok(score > now + 3 && score < now + 7, `heartbeat ${score} vs now ${now}`)
      // no sweep renews it, but A's subscriber stays open (not a crash)
      clearInterval((a as unknown as { timer: ReturnType<typeof setInterval> }).timer)
      const got = await until(() => qb.dequeue(), 10_000)
      assert.equal(got.payload, payload)
      assert.equal(await qb.acknowledge(got.ackId), true)
      await qa.tick()
      await qa.tick()
      assert.equal(qa.beating, false)
      assert.equal(errors.filter((e) => /taken for dead/.test(e.message)).length, 1)
    } finally {
      await a.close()
      await b.close()
    }
  })

  test("a Worker processes jobs end to end", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const producer = await RedisQueues.connect(url, { namespace: n })
    try {
      const seen: number[] = []
      const worker = new Worker<number>(async (job) => {
        seen.push(job.data)
      }, 4)
      worker.withQueue(await qs.queue("w"))
      const pq = await producer.queue("w")
      for (let i = 0; i < 20; i++) assert.equal(await pq.enqueue(serializeJob(`j${i}`, i), ""), true)
      await until(async () => (seen.length === 20 ? true : null))
      await worker.stopAndWait()
      assert.deepEqual([...seen].sort((x, y) => x - y), [...Array(20).keys()])
      assert.equal(await pq.len(), 0)
      assert.equal(await raw.sendCommand(["HGET", pq.queueId() + ":stats", "completed"]), "20")
    } finally {
      await qs.close()
      await producer.close()
    }
  })
})

describe("redisq results, outcomes, cancel, pause, inspection, instances", () => {
  test("acknowledgeResult keeps the result raw; outcomes and records carry it decoded", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("res", keep)
      const got: JobOutcome[] = []
      q.watchOutcome("r1", (o) => got.push(o))
      assert.equal(await q.enqueue(serializeJob("r1", 1), "r1"), true)
      const it = await q.dequeue()
      assert.equal(await q.acknowledgeResult(it!.ackId, "not json"), false)
      const big = '{"n":9007199254740993,"s":"<&>"}'
      assert.equal(await q.acknowledgeResult(it!.ackId, big), true)
      await until(async () => (got.length > 0 ? true : null))
      assert.deepEqual(got, [{ id: "r1", state: "completed", result: JSON.parse(big) }])
      const rec = (await raw.sendCommand(["HGET", q.queueId() + ":jobs", "r1"])) as string
      assert.ok(rec.includes(',"result":' + big), rec) // bytes as given, never re-encoded
      assert.deepEqual((await outcome(q, "r1")).result, JSON.parse(big), "a watch after the end reads the record")

      await q.enqueue(serializeJob("r2", 2), "r2")
      const it2 = await q.dequeue()
      assert.equal(await q.acknowledgeResult(it2!.ackId, "null"), true)
      const o2 = await outcome(q, "r2")
      assert.ok("result" in o2 && o2.result === null, "null is a real result")
      const done = await q.jobs("completed", 0, 10)
      assert.deepEqual(done.map((j) => [j.id, j.payload, j.result]), [["r2", 2, null], ["r1", 1, JSON.parse(big)]])
      assert.equal(done[1]!.resultSize, JSON.stringify(JSON.parse(big)).length)
      assert.equal(done[1]!.attempts, 1)
      assert.ok(done[1]!.finishedAt! > 0 && done[1]!.enqueuedAt! > 0)
    } finally {
      await qs.close()
    }
  })

  test("subscribeOutcome takes only published outcomes until catchUp; cancel unsubscribes", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("sub", keep)
      await q.enqueue(serializeJob("s1", 1), "s1")
      assert.equal(await q.acknowledge((await q.dequeue())!.ackId), true)
      const seen: JobOutcome[] = []
      const s = q.subscribeOutcome("s1", (o) => seen.push(o))
      await sleep(1_300) // a sweep passes: an early watch takes no record
      assert.equal(seen.length, 0)
      s.catchUp()
      await until(async () => (seen.length > 0 ? true : null))
      assert.deepEqual(seen, [{ id: "s1", state: "completed" }])

      const failed: JobOutcome[] = []
      q.subscribeOutcome("s2", (o) => failed.push(o)) // no catchUp: the message still reaches it
      await q.enqueue(serializeJob("s2", 2), "s2")
      assert.equal(await q.reject((await q.dequeue())!.ackId, "boom"), true)
      await until(async () => (failed.length > 0 ? true : null))
      assert.deepEqual(failed, [{ id: "s2", state: "failed", error: "boom" }])

      const ch = q.queueId() + ":done:s3"
      let called = false
      const stop = q.watchOutcome("s3", () => {
        called = true
      })
      await until(async () => ((await numsub(ch)) === 1 ? true : null))
      stop()
      await until(async () => ((await numsub(ch)) === 0 ? true : null))
      await q.enqueue(serializeJob("s3", 3), "s3")
      assert.equal(await q.acknowledge((await q.dequeue())!.ackId), true)
      await sleep(1_300) // a sweep past the end: a cancelled watch stays uncalled
      assert.equal(called, false)
    } finally {
      await qs.close()
    }
  })

  test("the sweep catches up an outcome whose message was lost", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("lost")
      const got = outcome(q, "l1")
      await until(async () => ((await numsub(q.queueId() + ":done:l1")) === 1 ? true : null))
      // each sweep reads the one watched id once
      const client = (qs as unknown as { client: Client }).client
      const send = client.sendCommand.bind(client)
      const reads: number[] = []
      client.sendCommand = ((args: string[], ...rest: unknown[]) => {
        if (args[0] === "HMGET" && args[1] === q.queueId() + ":jobs") reads.push(args.length - 2)
        return (send as (...a: unknown[]) => unknown)(args, ...rest)
      }) as typeof client.sendCommand
      await until(async () => (reads.length > 0 ? true : null), 2_500)
      assert.deepEqual(reads, [1])
      // a record with no message, as after a reconnect
      await raw.sendCommand(["HSET", q.queueId() + ":jobs", "l1", '{"id":"l1","state":"failed","item":null,"attempts":1,"errors":[{"attempt":1,"at":1,"error":"lost"}]}'])
      assert.deepEqual(await got, { id: "l1", state: "failed", error: "lost" })
    } finally {
      await qs.close()
    }
  })

  test("cancelJob drops a waiting job at pop; an ended one rejects JobEndedError; listing", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("cx")
      for (const id of ["w1", "w2", "w3", "w4"]) assert.equal(await q.enqueue(serializeJob(id, id), id), true)
      const dropped = outcome(q, "w1")
      for (const id of ["w1", "w3", "w4"]) await q.cancelJob(id)
      const it = await q.dequeue()
      assert.equal(JSON.parse(it!.payload).id, "w2")
      assert.deepEqual(await dropped, { id: "w1", state: "cancelled", error: "cancelled" })
      assert.equal(await q.reject(it!.ackId, "bad"), true)
      await assert.rejects(q.cancelJob("w2"), JobEndedError)
      await assert.rejects(q.cancelJob(""))
      assert.equal(await q.dequeue(), null, "w3, w4 dropped too")

      const cancelled = await q.jobs("cancelled", 0, 10)
      assert.deepEqual(cancelled.map((j) => [j.id, j.state, j.payload, j.errors]), [["w4", "cancelled", "w4", undefined], ["w3", "cancelled", "w3", undefined], ["w1", "cancelled", "w1", undefined]])
      assert.deepEqual((await q.jobs("cancelled", 1, 1)).map((j) => j.id), ["w3"], "the page is taken after the filter")
      assert.deepEqual((await q.jobs("failed", 0, 10)).map((j) => j.id), ["w4", "w3", "w2", "w1"])
      assert.deepEqual(await q.jobs("waiting", 0, 10), [])
      await assert.rejects(q.jobs("bogus" as JobState, 0, 1))
      const st = await q.queueStats()
      assert.deepEqual(st, { counts: { pending: 0, processing: 0, completed: 0, failed: 4 }, totals: { submitted: 4, completed: 0, failed: 1 }, paused: false })
    } finally {
      await qs.close()
    }
  })

  for (const kind of ["fifo", "prio"] as const) {
    test(`${kind}: a cancel backlog costs at most one drop budget per pop, then hands out the live item`, async () => {
      const qs = await RedisQueues.connect(url, { namespace: ns() })
      try {
        const q = kind === "prio" ? await qs.priorityQueue("budget") : await qs.queue("budget")
        const base = q.queueId()
        const fill = async () => {
          await Promise.all(Array.from({ length: 1_500 }, (_, i) => q.enqueue(serializeJob(`c${i}`, i), "")))
          assert.equal(await q.enqueue(serializeJob("live", 1), ""), true)
          const [sec, usec] = (await raw.sendCommand(["TIME"])) as [string, string]
          const exp = Number(sec) * 1000 + Math.floor(Number(usec) / 1000) + 3_600_000
          const m = raw.multi()
          for (let i = 0; i < 1_500; i++) m.addCommand(["ZADD", base + ":cancelled", String(exp), `c${i}`])
          await m.exec()
        }
        await fill()
        const one = await q.dequeue()
        assert.equal(JSON.parse(one!.payload).id, "live")
        assert.equal(await q.acknowledge(one!.ackId), true)

        await fill()
        const batch = await q.dequeueBatchWithAckIds(2)
        assert.equal(batch.items.length, 1)
        assert.equal(JSON.parse(batch.items[0]!.payload).id, "live")
        assert.equal(batch.remaining, 0)
        assert.equal(await q.acknowledge(batch.items[0]!.ackId), true)
      } finally {
        await qs.close()
      }
    })
  }

  test("jobs: page bounds are clamped to whole numbers within 2^53 (Infinity: the rest)", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("inf", keep)
      for (const id of ["a", "b", "c", "d"]) assert.equal(await q.enqueue(serializeJob(id, 1), id), true)
      assert.equal(await q.acknowledge((await q.dequeue())!.ackId), true)
      assert.equal(await q.reject((await q.dequeue())!.ackId, "bad"), true)
      assert.ok(await q.dequeue())
      const want = { pending: ["d"], processing: ["c"], completed: ["a"], failed: ["b"], cancelled: [] as string[] }
      for (const [st, ids] of Object.entries(want)) {
        assert.deepEqual((await q.jobs(st as JobState, 0, Infinity)).map((j) => j.id), ids, st)
        assert.deepEqual((await q.jobs(st as JobState, -Infinity, Number.MAX_VALUE)).map((j) => j.id), ids, st)
        assert.deepEqual(await q.jobs(st as JobState, Infinity, Infinity), [], st)
        assert.deepEqual(await q.jobs(st as JobState, 0, NaN), [], st)
      }
    } finally {
      await qs.close()
    }
  })

  test("jobs keeps a record without id or state, zero values, as Go; a wrong type is skipped", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const q = await qs.queue("zero")
      const base = q.queueId()
      await raw.sendCommand(["HSET", base + ":jobs", "r1", '{"state":"failed","item":null}', "r2", '{"id":5,"state":"failed"}', "r3", "null", "r4", '{"id":"r4","state":"failed","attempts":2}'])
      await raw.sendCommand(["ZADD", base + ":failed", "4", "r1", "3", "r2", "2", "r3", "1", "r4"])
      assert.deepEqual(await q.jobs("failed", 0, 10), [
        { id: "", state: "failed", payload: null, attempts: 0 },
        { id: "", state: "", payload: "", attempts: 0 },
        { id: "r4", state: "failed", payload: "", attempts: 2 },
      ])
    } finally {
      await qs.close()
    }
  })

  test("pending and processing pages, as Go Jobs", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      const p = await qs.priorityQueue("pp")
      await p.enqueueWithPriority(serializeJob("a", { x: 1 }), 2, "")
      await p.enqueueWithPriority(serializeJob("b", "two"), 1, "")
      await p.enqueueWithPriority("plain text", 3, "")
      const pend = await p.jobs("pending", 0, 10)
      assert.deepEqual(pend.map((j) => [j.id, j.state, j.payload, j.attempts, j.startedAt]), [["b", "pending", "two", 0, undefined], ["a", "pending", { x: 1 }, 0, undefined], ["", "pending", "plain text", 0, undefined]])
      assert.ok(pend[0]!.enqueuedAt! > 0)
      const it = await p.dequeue()
      const proc = await p.jobs("processing", 0, 10)
      assert.equal(proc.length, 1)
      assert.deepEqual([proc[0]!.id, proc[0]!.payload, proc[0]!.attempts], ["b", "two", 1])
      assert.ok(proc[0]!.startedAt! > 0)
      assert.equal(await p.acknowledge(it!.ackId), true)
      assert.deepEqual(await p.jobs("pending", 0, 0), [])
    } finally {
      await qs.close()
    }
  })

  test("onCancel: live marks reach it, stale messages do not; acknowledgeCancelled settles cancelled", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const peer = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("oc")
      const pq = await peer.queue("oc")
      const heard: string[] = []
      const stop = q.onCancel((id) => heard.push(id))
      await raw.sendCommand(["PUBLISH", q.queueId() + ":control", "cancel:nomark"]) // no mark: stale
      await pq.enqueue(serializeJob("j1", 1), "j1")
      const it = await q.dequeue()
      const ended = outcome(pq, "j1")
      await pq.cancelJob("j1")
      await until(async () => (heard.length > 0 ? true : null))
      await sleep(100)
      assert.deepEqual(heard, ["j1"])
      assert.equal(await q.acknowledgeCancelled(it!.ackId, "stopped"), true)
      assert.deepEqual(await ended, { id: "j1", state: "cancelled", error: "stopped" })
      const [j] = await pq.jobs("cancelled", 0, 1)
      assert.deepEqual([j!.id, j!.errors![0]!.error], ["j1", "stopped"])
      assert.deepEqual((await pq.queueStats()).totals, { submitted: 1, completed: 0, failed: 1 })
      assert.equal(await raw.sendCommand(["ZSCORE", q.queueId() + ":cancelled", "j1"]), null, "the finish drops the mark")
      stop()
      await pq.cancelJob("other")
      await sleep(200)
      assert.deepEqual(heard, ["j1"])
    } finally {
      await qs.close()
      await peer.close()
    }
  })

  test("pause and resume reach every consumer; the sweep catches a lost message", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const peer = await RedisQueues.connect(url, { namespace: n })
    try {
      const a = await qs.queue("pz")
      const b = await peer.queue("pz")
      const seen: boolean[] = []
      b.onPauseChange((p) => seen.push(p))
      await a.pause()
      await a.pause()
      assert.equal(a.paused(), true)
      await until(async () => (b.paused() ? true : null), 2_500)
      await a.enqueue(serializeJob("x", 1), "")
      assert.equal(await b.dequeue(), null)
      assert.deepEqual(await b.dequeueBatchWithAckIds(4), { items: [], remaining: 0 })
      const st = await b.queueStats()
      assert.equal(st.paused, true)
      assert.ok(st.pausedAt! > 0)
      await a.resume()
      await until(async () => (b.paused() ? null : true), 2_500)
      await until(async () => (seen.length === 2 ? true : null))
      assert.deepEqual(seen, [true, false])
      assert.ok(await b.dequeue())

      // no message: the once-a-second sweep reads :paused
      await raw.sendCommand(["SET", a.queueId() + ":paused", "x"])
      await until(async () => (b.paused() ? true : null), 2_500)
      assert.equal((await b.queueStats()).pausedAt, undefined, "not an integer: no pausedAt")
      await raw.sendCommand(["DEL", a.queueId() + ":paused"])
      await until(async () => (b.paused() ? null : true), 2_500)
      // a forged paused: message only re-reads the key
      await raw.sendCommand(["PUBLISH", a.queueId() + ":control", "paused:1"])
      await sleep(200)
      assert.equal(b.paused(), false)
    } finally {
      await qs.close()
      await peer.close()
    }
  })

  test("two objects of one queue: closing one keeps the other's pause, cancel and outcome", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const peer = await RedisQueues.connect(url, { namespace: n })
    try {
      const a = await qs.queue("two")
      const b = await qs.queue("two")
      const outs: JobOutcome[] = []
      a.watchOutcome("t1", () => {})
      b.watchOutcome("t1", (o) => outs.push(o))
      const cancels: string[] = []
      a.onCancel(() => {})
      b.onCancel((id) => cancels.push(id))
      await a.close()
      const pq = await peer.queue("two")
      await pq.pause()
      await until(async () => (b.paused() ? true : null), 2_500)
      await pq.enqueue(serializeJob("t1", 1), "t1")
      await pq.cancelJob("t1")
      await until(async () => (cancels.length > 0 ? true : null))
      await pq.resume()
      await until(async () => (b.paused() ? null : true), 2_500)
      assert.equal(await pq.dequeue(), null, "dropped at pop")
      await until(async () => (outs.length > 0 ? true : null))
      assert.deepEqual(outs, [{ id: "t1", state: "cancelled", error: "cancelled" }])
    } finally {
      await qs.close()
      await peer.close()
    }
  })

  test("a ResultWorker's result reaches a RemoteJob and openResultJob through Redis", async () => {
    const n = ns()
    const consumer = await RedisQueues.connect(url, { namespace: n })
    const producer = await RedisQueues.connect(url, { namespace: n })
    const worker = new ResultWorker<number, { doubled: number }>((job) => ({ doubled: job.data * 2 }), 2)
    try {
      worker.withQueue(await consumer.queue("rw", keep))
      const pq = await producer.queue("rw", keep)
      const job = await new ProducerResultQueue<number, { doubled: number }>(pq).add(21, { jobId: "r1" })
      assert.deepEqual(await job!.result(), { doubled: 42 })
      const again = openResultJob<{ doubled: number }>(pq, "r1")
      assert.deepEqual(await again.result(), { doubled: 42 }, "read from the record")
    } finally {
      await worker.stopAndWait()
      await consumer.close()
      await producer.close()
    }
  })

  test("a running job is cancelled through job.signal", async () => {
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
      worker.withQueue(await consumer.queue("cz"))
      const pq = await producer.queue("cz")
      const job = await new ProducerErrQueue<string>(pq).add("work", { jobId: "c1" })
      await running
      await job!.cancel()
      assert.ok((await job!.err()) instanceof JobCancelledError)
      const [rec] = await pq.jobs("cancelled", 0, 1)
      assert.equal(rec!.id, "c1")
      assert.deepEqual((await pq.queueStats()).totals, { submitted: 1, completed: 0, failed: 1 })
    } finally {
      await worker.stopAndWait()
      await consumer.close()
      await producer.close()
    }
  })

  test("pause and resume through the core facade; no pops while paused", async () => {
    const n = ns()
    const consumer = await RedisQueues.connect(url, { namespace: n })
    const producer = await RedisQueues.connect(url, { namespace: n })
    const seen: number[] = []
    const worker = new Worker<number>(async (job) => {
      seen.push(job.data)
    }, 2)
    try {
      const cq = await consumer.queue("pf")
      let pops = 0
      const pop1 = cq.dequeue.bind(cq)
      const popN = cq.dequeueBatchWithAckIds.bind(cq)
      cq.dequeue = () => (pops++, pop1())
      cq.dequeueBatchWithAckIds = (max) => (pops++, popN(max))
      const facade = worker.withQueue(cq)
      await facade.pause()
      const pq = await producer.queue("pf")
      await until(async () => (pq.paused() ? true : null), 2_000)
      for (let i = 0; i < 3; i++) await pq.enqueue(serializeJob(`p${i}`, i), "")
      await sleep(300)
      const before = pops
      await sleep(1_500)
      assert.ok(pops - before <= 1, `${pops - before} pops while paused`)
      assert.deepEqual(seen, [])
      await pq.resume() // another process's resume wakes this worker
      await until(async () => (seen.length === 3 ? true : null), 5_000)

      // own pause and resume through the facade
      await facade.pause()
      for (let i = 3; i < 5; i++) await pq.enqueue(serializeJob(`p${i}`, i), "")
      await sleep(1_300)
      assert.equal(seen.length, 3)
      await facade.resume()
      await until(async () => (seen.length === 5 ? true : null), 5_000)
    } finally {
      await worker.stopAndWait()
      await consumer.close()
      await producer.close()
    }
  })

  test("instance records: report, list (Redis clock), remove on close", async () => {
    const n = ns()
    const prev = getInstanceId()
    const id = "ts-" + randText().slice(0, 8)
    const name = "inst-" + randText().slice(0, 8)
    setInstanceId(id)
    let qs!: RedisQueues
    try {
      await assert.rejects(RedisQueues.connect(url, { namespace: n, instanceReports: 500 }))
      await assert.rejects(RedisQueues.connect(url, { namespace: n, instanceReports: 1500.5 }))
      qs = await RedisQueues.connect(url, { namespace: n, instanceReports: 1_000 })
    } finally {
      setInstanceId(prev)
    }
    const peer = await RedisQueues.connect(url, { namespace: n })
    const worker = new Worker<number>(() => {}, { name, concurrency: 3 })
    try {
      const q = await qs.queue("iq")
      worker.withQueue(q)
      const r = await until(async () => (await peer.instances()).find((r) => r.id === id && r.workers.some((w) => w.name === name && w.queueIds.length > 0)) ?? null)
      assert.equal(r.lost, false)
      assert.equal(r.intervalMs, 1_000)
      assert.ok(r.beatAt! > 0)
      const w = r.workers.find((w) => w.name === name)!
      assert.equal(w.concurrency, 3)
      assert.deepEqual(w.queueIds, [q.queueId()])
      const k = `redisq:${n}:{instances}`
      const stored = (await raw.sendCommand(["HGET", k, id])) as string
      assert.ok(stored.startsWith(`{"id":"${id}","host":`) && stored.includes('"interval_ms":1000') && !stored.includes("beat_at"), stored)
      await assert.rejects(peer.reportInstance({ ...r, id: "" }))

      // lost after 3 intervals; skipped past the 5 min prune age
      const [sec] = (await raw.sendCommand(["TIME"])) as [string]
      const now = Number(sec) * 1000
      await raw.sendCommand(["HSET", k, "ghost", stored.replace(id, "ghost"), "old", stored.replace(id, "old")])
      await raw.sendCommand(["ZADD", k + ":beats", String(now - 10_000), "ghost", String(now - 400_000), "old"])
      const all = await peer.instances()
      assert.equal(all.find((r) => r.id === "ghost")?.lost, true)
      assert.equal(all.find((r) => r.id === "old"), undefined)

      await worker.stopAndWait()
      await qs.close()
      assert.equal((await peer.instances()).find((r) => r.id === id), undefined, "close removes the record")
      await peer.removeInstance("ghost")
      assert.equal((await peer.instances()).find((r) => r.id === "ghost"), undefined)
    } finally {
      await worker.stopAndWait()
      await qs.close()
      await peer.close()
    }
  })

  test("onError gets background errors", async () => {
    const n = ns()
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: n, onError: (e) => errors.push(e) })
    const peer = await RedisQueues.connect(url, { namespace: n })
    try {
      const q = await qs.queue("err")
      q.subscribe(() => {
        throw new Error("listener boom")
      })
      q.watchOutcome("e1", () => {
        throw new Error("watch boom")
      })
      const pq = await peer.queue("err")
      await pq.enqueue(serializeJob("e1", 1), "e1")
      assert.equal(await pq.acknowledge((await pq.dequeue())!.ackId), true)
      await until(async () => (errors.some((e) => e.message === "watch boom") && errors.some((e) => e.message === "listener boom") ? true : null))
    } finally {
      await qs.close()
      await peer.close()
    }
  })

  test("an onError that throws falls back to console.error", async () => {
    const logged: unknown[][] = []
    const log = console.error
    console.error = (...a: unknown[]) => void logged.push(a)
    const qs = await RedisQueues.connect(url, {
      namespace: ns(),
      onError: () => {
        throw new Error("sink boom")
      },
    })
    try {
      const q = await qs.queue("sink")
      q.subscribe(() => {
        throw new Error("listener boom")
      })
      await q.enqueue(serializeJob("a", 1), "")
      await until(async () => (logged.some((a) => a.some((v) => v instanceof Error && v.message === "sink boom")) ? true : null), 5_000)
    } finally {
      console.error = log
      await qs.close()
    }
  })
})

describe("redisq event-loop lag", () => {
  const lagged = (errors: Error[]) => errors.filter((e) => e.message.includes("event loop blocked"))

  test("a blocked event loop reports once through onError (duplicate-run risk)", async () => {
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: (e) => errors.push(e) })
    try {
      const q = await qs.queue("lag", { heartbeatTimeout: 5_000 }) // warns past 2.5 s
      await q.enqueue(serializeJob("a", 1), "")
      await q.dequeue() // beats: this process holds a claim
      await sleep(1_200) // one timer run: the base the next is measured from
      const end = Date.now() + 3_700 // late by at least 3.7 s - 1 s period
      while (Date.now() < end) {
        // busy-wait: a CPU-bound handler
      }
      await until(async () => (lagged(errors).length > 0 ? true : null), 5_000)
      await sleep(1_100)
      assert.equal(lagged(errors).length, 1)
      assert.match(lagged(errors)[0]!.message, /half the heartbeat timeout \(5000 ms\)/)
    } finally {
      await qs.close()
    }
  })

  // Heartbeat and visibility deadlines run on Redis TIME inside Lua: no
  // client timer to fake. The client-side deadline is the 1 s timer's lag.
  test("fake timers: lag past half the heartbeat timeout warns, under it not; one report a minute", async () => {
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: (e) => errors.push(e) })
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() })
    try {
      const q = await qs.queue("lagfake", { heartbeatTimeout: 10_000 }) // timer made here, mocked; warns past 5 s
      await q.enqueue(serializeJob("a", 1), "")
      await q.dequeue() // beats: this process holds a claim
      const stall = (ms: number) => {
        mock.timers.setTime(Date.now() + ms)
        mock.timers.tick(1_000) // the late run, then catch-up runs 0 ms apart
      }
      mock.timers.tick(1_000) // base run
      stall(4_000)
      assert.equal(lagged(errors).length, 0, "4 s late: under 5 s")
      stall(6_000)
      assert.equal(lagged(errors).length, 1, "6 s late: once, catch-up runs on time")
      assert.match(lagged(errors)[0]!.message, /blocked 6000 ms/)
      stall(6_000)
      assert.equal(lagged(errors).length, 1, "a second stall within a minute: rate-limited")
      stall(61_000)
      assert.equal(lagged(errors).length, 2, "a minute on: reported again")
      await qs.close() // mocked clearInterval clears the mocked timer
    } finally {
      mock.timers.reset()
      await qs.close()
    }
  })

  // A producer-only process sends no heartbeat, so nothing of its can be
  // taken for dead: a stall is not its problem.
  test("fake timers: a producer-only queue never warns", async () => {
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: (e) => errors.push(e) })
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() })
    try {
      await qs.queue("lagprod", { heartbeatTimeout: 5_000 }) // no dequeue: never beats
      qs.checkLag() // base run
      mock.timers.setTime(Date.now() + 6_000)
      qs.checkLag() // late by 5 s, over half of 5 000 ms: no heartbeat to miss
      assert.equal(lagged(errors).length, 0)
    } finally {
      mock.timers.reset()
      await qs.close()
    }
  })

  // The flag clears only on an on-time run: two late runs in a row are one
  // stall, even more than the 60 s rate-limit gap apart.
  test("fake timers: two late runs in a row are one stall, not one a minute", async () => {
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: (e) => errors.push(e) })
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() })
    try {
      const q = await qs.queue("lagstall", { heartbeatTimeout: 5_000 })
      await q.enqueue(serializeJob("a", 1), "")
      await q.dequeue() // beats: this process holds a claim
      qs.checkLag() // base run
      mock.timers.setTime(Date.now() + 61_000)
      qs.checkLag() // late 1: warns
      mock.timers.setTime(Date.now() + 61_000)
      qs.checkLag() // late 2, no on-time run between: same stall
      assert.equal(lagged(errors).length, 1)
    } finally {
      mock.timers.reset()
      await qs.close()
    }
  })

  // The sweep takes a queue for dead (beating false) while its held jobs keep
  // it alive: it must still count, or a stall goes unreported.
  test("fake timers: a queue taken for dead while it holds a claim still warns", async () => {
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: (e) => errors.push(e) })
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() })
    try {
      const q = await qs.queue("lagdead", { heartbeatTimeout: 5_000 })
      await q.enqueue(serializeJob("a", 1), "")
      await q.dequeue() // beats: this process holds a claim
      q.beating = false // as tick does once its heartbeat lapsed
      qs.checkLag() // base run
      mock.timers.setTime(Date.now() + 6_000)
      qs.checkLag() // late by 5 s, over half of 5 000 ms: the held claim still counts
      assert.equal(lagged(errors).length, 1)
    } finally {
      mock.timers.reset()
      await qs.close()
    }
  })
})

describe("redisq workflow store", () => {
  /** Task (and undo) states by name. */
  const states = (r: { tasks: Array<{ name: string; state: string; undo?: { state: string } }> }) =>
    Object.fromEntries(r.tasks.flatMap((t) => [[t.name, t.state], ...(t.undo ? [[t.name + ":undo", t.undo.state]] : [])]))

  test("DAG across fifo and prio queues with Workers: results pass, record, counts, listing", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const store = await qs.workflowStore()
    const a = new ResultWorker<number, { n: number }>((job) => ({ n: job.data * 10 }), 2)
    const b = new ResultWorker<string, string>(async (job) => {
      const ctx = TaskContext.from(job)!
      const got = await ctx.result<{ n: number }>("a")
      return `${job.data}:${got.n}`
    }, 2)
    try {
      await assert.rejects(qs.workflowStore(), ScopeRegisteredError, "one store per scope")
      const sa = await qs.queue("a")
      const qa = a.withQueue(sa)
      const qb = b.withPriorityQueue(await qs.priorityQueue("b"))
      const wf = new Workflow(store, { id: "dag" })
      const ta = wf.add("a", qa, 4)
      const tb = wf.add("b", qb, "b").after(ta).priority(1)
      wf.add("c", qa, 5).after(ta, tb)
      await wf.submit()
      const r = await wf.wait()
      assert.equal(r.state, "completed")
      assert.deepEqual(states(r), { a: "completed", b: "completed", c: "completed" })
      const [ra, rb, rc] = r.tasks
      assert.deepEqual([ra!.queueId, ra!.jobId, ra!.deps, rb!.deps, rc!.deps], [sa.queueId(), "wf:dag:a", undefined, ["a"], ["a", "b"]])
      assert.equal(rb!.resultSize, Buffer.byteLength(JSON.stringify("b:40")))
      for (const t of r.tasks) assert.ok(t.enqueuedAt! > 0 && t.startedAt! >= t.enqueuedAt! && t.finishedAt! >= t.startedAt!, t.name)
      assert.ok(r.finishedAt! >= r.createdAt)
      assert.equal(await store.depResult("dag", "b"), JSON.stringify("b:40"))
      await assert.rejects(store.depResult("nope", "b"), WorkflowNotFoundError)

      // same id and plan: success; another plan: WorkflowExistsError
      const again = new Workflow(store, { id: "dag" })
      const ta2 = again.add("a", qa, 4)
      const tb2 = again.add("b", qb, "b").after(ta2).priority(1)
      again.add("c", qa, 5).after(ta2, tb2)
      await again.submit()
      const other = new Workflow(store, { id: "dag" })
      other.add("a", qa, 5)
      await assert.rejects(other.submit(), WorkflowExistsError)

      const counts = await store.workflowCounts()
      assert.deepEqual(counts, { running: 0, completed: 1, failed: 0, compensating: 0, compensated: 0, compensation_failed: 0, cancelled: 0 })
      // a states ZSET that lost its entry heals on the next count
      await raw.sendCommand(["ZREM", `redisq:${n}:wf:index:states`, "dag"])
      assert.equal((await store.workflowCounts()).completed, 1)
      assert.deepEqual((await store.workflows("", 0, 10)).map((w) => w.id), ["dag"])
      assert.deepEqual((await store.workflows("failed", 0, 10)).length, 0)
      assert.deepEqual((await store.workflowKeys("completed", 0, 10)).map((k) => [k.id, k.createdAt]), [["dag", r.createdAt]])
      // the index trim drops an old entry whose hash is gone
      await raw.sendCommand(["ZADD", `redisq:${n}:wf:index`, "1", "gone"])
      await store.trimIndex()
      assert.equal(await raw.sendCommand(["ZSCORE", `redisq:${n}:wf:index`, "gone"]), null)
    } finally {
      await a.stopAndWait()
      await b.stopAndWait()
      await qs.close()
    }
    // close unregistered it: the scope takes another
    const qs2 = await RedisQueues.connect(url, { namespace: n })
    await qs2.workflowStore()
    await qs2.close()
  })

  test("failure with fail_fast compensates through undos; always tasks still run", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const store = await qs.workflowStore()
    const ran: string[] = []
    const w = new Worker<string>(async (job) => {
      ran.push(job.id)
      if (job.data === "fail") throw new Error("boom")
    }, 4)
    try {
      const q = w.withQueue(await qs.queue("f"))
      const wf = new Workflow(store, { id: "ff", failFast: true })
      const a = wf.add("a", q, "ok").undo(q, "undo-a")
      const b = wf.add("b", q, "fail").after(a)
      wf.add("c", q, "ok").after(b) // cancelled: b failed
      wf.add("d", q, "ok").after(b).always()
      await wf.submit()
      const r = await wf.wait()
      assert.equal(r.state, "compensated")
      assert.deepEqual(states(r), { a: "completed", "a:undo": "completed", b: "failed", c: "cancelled", d: "completed" })
      assert.equal(r.tasks[1]!.reason, "boom")
      assert.ok(ran.includes("wf:ff:a:undo") && !ran.includes("wf:ff:c"))
      await assert.rejects(store.depResult("ff", "b"), DepFailedError)
      await assert.rejects(store.depResult("ff", "a"), NoResultError, "a Worker leaves no result")
    } finally {
      await w.stopAndWait()
      await qs.close()
    }
  })

  test("cancel: a queued task is stopped at its pre-run check, undo_on_cancel runs the undo", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const store = await qs.workflowStore()
    const ran: string[] = []
    const w = new Worker<string>(async (job) => void ran.push(job.id), 2)
    const late = new Worker<string>(async (job) => void ran.push(job.id), 2)
    try {
      const q = w.withQueue(await qs.queue("c"))
      const held = await qs.queue("held") // no worker yet
      const wf = new Workflow(store, { id: "cx" })
      const a = wf.add("a", q, "a").undo(q, "undo-a")
      wf.add("b", new ProducerQueue<string>(held), "b").after(a)
      wf.add("c", q, "c").after(a)
      await wf.submit()
      await until(async () => ((await store.record("cx")).tasks[1]!.state === "pending" ? true : null))
      assert.equal(await store.runnable("cx", "nope", false), false, "unknown task")
      await wf.cancel()
      assert.equal(await store.runnable("cx", "b", false), false, "cancelled")
      late.withQueue(held)
      const r = await wf.wait()
      assert.equal(r.state, "compensated")
      assert.equal(r.undoOnCancel, true)
      assert.deepEqual(states(r), { a: "completed", "a:undo": "completed", b: "cancelled", c: "completed" })
      assert.ok(!ran.includes("wf:cx:b"), "b never ran")
      await assert.rejects(store.runnable("nope", "a", false), WorkflowNotFoundError)
      await assert.rejects(store.cancel("nope"), WorkflowNotFoundError)
    } finally {
      await w.stopAndWait()
      await late.stopAndWait()
      await qs.close()
    }
  })

  test("finishTask: result limit, re-finish returns every target, gone workflow settles", async () => {
    const n = ns()
    const errors: Error[] = []
    const qs = await RedisQueues.connect(url, { namespace: n, onError: (e) => errors.push(e) })
    const store = await qs.workflowStore({ resultLimit: 8 })
    try {
      const qa = await qs.queue("a")
      const qp = await qs.priorityQueue("p")
      const wf = new Workflow(store, { id: "fin" })
      const a = wf.add("a", new ProducerQueue<number>(qa), 1).undo(new ProducerPriorityQueue<number>(qp), 2)
      wf.add("b", new ProducerPriorityQueue<number>(qp), 3).after(a)
      await wf.submit()
      const it = (await qa.dequeue())!
      // 6 UTF-16 units, 10 UTF-8 bytes: over the 8-byte limit only in bytes
      const end = { workflow: "fin", task: "a", outcome: "completed" as const, result: JSON.stringify("éééé") }
      assert.deepEqual(await store.finishTask(qa.queueId(), it.ackId, end), { pushed: [], ok: true })
      let r = await store.record("fin")
      assert.deepEqual([r.state, r.tasks[0]!.state, r.tasks[0]!.reason], ["failed", "failed", "varmq: task result too large"])
      assert.deepEqual(await store.finishTask(qa.queueId(), it.ackId, end), { pushed: [qa.queueId(), qp.queueId()], ok: true }, "re-finish")
      assert.deepEqual(await store.finishTask("redisq:other:fifo:{x}", it.ackId, end), { pushed: [], ok: false }, "queue of another scope")
      assert.match(errors[0]!.message, /is not a queue of scope/)

      // an item in a queue its t: does not name: settled, no workflow step
      const wf2 = new Workflow(store, { id: "gone" })
      wf2.add("a", new ProducerQueue<number>(qa), 1)
      await wf2.submit()
      assert.equal(await qp.enqueue(serializeJob("wf:gone:a", 1, { wf: "gone", task: "a" }), ""), true)
      const stray = (await qp.dequeue())!
      const fin = { workflow: "gone", task: "a", outcome: "completed" as const }
      assert.deepEqual(await store.finishTask(qp.queueId(), stray.ackId, fin), { pushed: [], ok: true })
      assert.equal((await store.record("gone")).tasks[0]!.state, "pending", "no step from another queue")
      // gone workflow: settles, ok, no ids
      const it2 = (await qa.dequeue())!
      await raw.sendCommand(["DEL", `redisq:${n}:wf:gone`])
      assert.deepEqual(await store.finishTask(qa.queueId(), it2.ackId, fin), { pushed: [], ok: true })
      assert.equal(await raw.sendCommand(["HLEN", qa.queueId() + ":nacked"]), 0)
      assert.equal(await raw.sendCommand(["HLEN", qp.queueId() + ":nacked"]), 0)
    } finally {
      await qs.close()
    }
  })

  test("finishTask drops the settled ack IDs from the live object's claims", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns(), onError: () => {} })
    const store = await qs.workflowStore()
    try {
      const q = await qs.queue("claims")
      for (let i = 0; i < 50; i++) assert.equal(await q.enqueue(serializeJob("j" + i, i), ""), true)
      const { items } = await q.dequeueBatchWithAckIds(50)
      assert.equal(items.length, 50)
      for (const [i, it] of items.entries()) {
        // half through wfFinish (workflow gone), half settled as plain jobs (not a workflow id)
        const end = { workflow: i % 2 === 0 ? "wf1" : "", task: "t1", outcome: "completed" as const, result: "1" }
        assert.equal((await store.finishTask(q.queueId(), it.ackId, end)).ok, true)
      }
      assert.equal((q as unknown as { claims: Set<string> }).claims.size, 0)
      assert.equal(await raw.sendCommand(["HLEN", q.queueId() + ":nacked"]), 0)
    } finally {
      await qs.close()
    }
  })

  test("submit rejects an invalid id, task name, empty plan, foreign queue and non-envelope item", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const other = await RedisQueues.connect(url, { namespace: ns() })
    const store = await qs.workflowStore()
    try {
      const q = await qs.queue("s")
      const o = await other.queue("s")
      const item = '{"id":"wf:x:a","status":"Created","data":1,"enqueued_at":1765101600000,"wf":"x","task":"a"}'
      const tp = (over: Partial<WorkflowPlan["tasks"][number]> = {}): WorkflowPlan["tasks"][number] => ({
        name: "a", jobId: "wf:x:a", queueId: q.queueId(), queue: q, priority: 0, hasPriority: false, deps: [], always: false, item, ...over,
      })
      const plan = (over: Partial<WorkflowPlan> = {}): WorkflowPlan => ({ id: "x", failFast: false, undoOnCancel: false, hash: "h", tasks: [tp()], ...over })
      const cases: Array<[string, WorkflowPlan, RegExp | typeof ScopeMismatchError]> = [
        ["id index", plan({ id: "index" }), /invalid workflow id/],
        ["id over 128 chars", plan({ id: "a".repeat(129) }), /invalid workflow id/],
        ["task name with :", plan({ tasks: [tp({ name: "a:b" })] }), /invalid task name/],
        ["no tasks", plan({ tasks: [] }), /has no tasks/],
        ["queue of another namespace", plan({ tasks: [tp({ queueId: o.queueId(), queue: o })] }), ScopeMismatchError],
        ["item is not an envelope", plan({ tasks: [tp({ item: "not an envelope" })] }), /item is not a JSON envelope/],
        ["queue with an expiration", plan({ tasks: [tp({ queue: await qs.queue("e", { expiration: 1 }) })] }), /has an expiration/],
      ]
      for (const [name, p, want] of cases) {
        await assert.rejects(store.submit(p), want, name)
        assert.equal(await raw.sendCommand(["EXISTS", `redisq:${n}:wf:${p.id}`]), 0, name)
      }
    } finally {
      await qs.close()
      await other.close()
    }
  })

  test("workflowStore rejects a retention or result limit that is not a whole number above 0", async () => {
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
      for (const o of [{ retention: Infinity }, { retention: 0 }, { retention: 1.5 }, { resultLimit: Infinity }, { resultLimit: -1 }, { resultLimit: NaN }]) {
        await assert.rejects(qs.workflowStore(o), /must be a whole number/, JSON.stringify(o))
      }
      assert.equal((await qs.workflowStore({ retention: 1, resultLimit: 1 })).retention, 1)
    } finally {
      await qs.close()
    }
  })

  test("a task whose scope has no store is held unrun, then runs once a store is registered", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const ran: string[] = []
    const w = new Worker<string>(async (job) => void ran.push(job.id), 1)
    try {
      const q = await qs.queue("m", { visibilityTimeout: 1_000 })
      const first = await qs.workflowStore()
      const wf = new Workflow(first, { id: "ms" })
      wf.add("a", new ProducerQueue<string>(q), "a")
      await wf.submit()
      first.close() // unregistered: workers find no store for the scope
      w.withQueue(q)
      await until(async () => ((await raw.sendCommand(["HLEN", q.queueId() + ":nacked"])) === (1 as unknown) ? true : null))
      await sleep(300)
      assert.deepEqual(ran, [], "held, not run")
      assert.equal((await first.record("ms")).tasks[0]!.state, "pending")
      await qs.workflowStore() // the visibility requeue hands it to the worker again
      const r = await Workflow.open(first, "ms").wait()
      assert.equal(r.state, "completed")
      assert.deepEqual(ran, ["wf:ms:a"])
    } finally {
      await w.stopAndWait()
      await qs.close()
    }
  })

  test("listing pages wf:index by score cursor across chunks and ties", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    try {
      const store = await qs.workflowStore()
      // 250 entries, 210 sharing one created_at: ties cross the 200-entry chunk
      const ids = Array.from({ length: 250 }, (_, i) => `w${String(i).padStart(3, "0")}`)
      const at = (i: number) => (i < 210 ? 1000 : 2000 + i)
      const m = raw.multi()
      ids.forEach((id, i) => {
        m.addCommand(["ZADD", `redisq:${n}:wf:index`, String(at(i)), id])
        m.addCommand(["HSET", `redisq:${n}:wf:${id}`, "meta", JSON.stringify({ state: i % 2 ? "failed" : "completed", created_at: at(i), tasks: [] })])
      })
      await m.exec()
      const all = ids.map((id, i) => ({ id, createdAt: at(i) })).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
      assert.deepEqual(await store.workflowKeys("", 0, 300), all)
      assert.deepEqual(await store.workflowKeys("", 35, 10), all.slice(35, 45))
      assert.deepEqual(await store.workflowKeys("failed", 0, 300), all.filter((k) => Number(k.id.slice(1)) % 2))
      assert.deepEqual((await store.workflows("completed", 0, 3)).map((w) => w.id), all.filter((k) => !(Number(k.id.slice(1)) % 2)).slice(0, 3).map((k) => k.id))
    } finally {
      await qs.close()
    }
  })

  test("purge cancels the workflow items it removes; the store's retention applies", async () => {
    const n = ns()
    const qs = await RedisQueues.connect(url, { namespace: n })
    const store = await qs.workflowStore({ retention: 60_000 })
    try {
      const qa = await qs.queue("pa")
      const qb = await qs.priorityQueue("pb")
      const wf = new Workflow(store, { id: "pg" })
      const a = wf.add("a", new ProducerQueue<number>(qa), 1)
      wf.add("b", new ProducerPriorityQueue<number>(qb), 2).after(a)
      wf.add("c", new ProducerPriorityQueue<number>(qb), 3).after(a).always()
      await wf.submit()
      const lone = new Workflow(store, { id: "lone" }) // ended by the purge itself
      lone.add("a", new ProducerQueue<number>(qa), 1)
      await lone.submit()
      assert.equal(await qa.enqueue(serializeJob("plain", 0), ""), true)
      await qa.purge()
      assert.equal((await store.record("lone")).state, "failed")
      const pttl = (await raw.sendCommand(["PTTL", `redisq:${n}:wf:lone`])) as number
      assert.ok(pttl > 0 && pttl <= 60_000, `purge used the store's retention: pttl ${pttl}`)
      const r = await store.record("pg")
      assert.deepEqual(states(r), { a: "cancelled", b: "cancelled", c: "pending" })
      assert.equal(r.tasks[0]!.reason, "queue purged")
      assert.equal(await qa.len(), 0)
      assert.equal(await qb.len(), 1, "c released by its always policy")
      const it = (await qb.dequeue())!
      assert.ok((await store.finishTask(qb.queueId(), it.ackId, { workflow: "pg", task: "c", outcome: "completed" })).ok)
      assert.equal((await store.record("pg")).state, "failed")
      const ttl = (await raw.sendCommand(["PTTL", `redisq:${n}:wf:pg`])) as number
      assert.ok(ttl > 0 && ttl <= 60_000, `ttl ${ttl}`)
    } finally {
      await qs.close()
    }
  })
})

describe("redisq group commit", () => {
  const job = (i: number) => `{"id":"","status":"Created","data":${i},"enqueued_at":1765101600000}`
  const shaName = new Map(Object.entries(scripts).map(([name, text]) => [createHash("sha1").update(text).digest("hex"), name]))

  /** RedisQueues on a client that logs each script call (name, item count) and fails the next call of a script in `fail`. */
  async function spied(n: string) {
    for (const text of Object.values(scripts)) await raw.sendCommand(["SCRIPT", "LOAD", text]) // EVALSHA only, no NOSCRIPT retries
    const client: Client = createClient({ url })
    client.on("error", () => {})
    await client.connect()
    const calls: Array<[string, number]> = []
    const fail = new Set<string>()
    const lose = new Set<string>()
    const send = client.sendCommand.bind(client)
    client.sendCommand = ((args: string[], opts?: unknown) => {
      if (args[0] === "EVALSHA") {
        const name = shaName.get(args[1]!)!
        // [fixed ARGV, ARGV per item] of the batch scripts; any other call is one item
        const [fixed, per] = ({ settleBatch: [5, 5], listPushOnceN: [3, 2], listPushWakeN: [2, 1] } as Record<string, [number, number]>)[name] ?? [0, 0]
        calls.push([name, per === 0 ? 1 : (args.length - 3 - Number(args[2]) - fixed) / per])
        if (fail.delete(name)) return Promise.reject(new Error("ERR injected"))
        // run it, then lose the reply: the server did the work
        if (lose.delete(name)) return (send(args as never, opts as never) as Promise<unknown>).then(() => Promise.reject(new Error("ERR lost reply")))
      }
      return send(args as never, opts as never)
    }) as typeof client.sendCommand
    const qs = await RedisQueues.connect({ client, namespace: n })
    const of = (name: string) => calls.filter((c) => c[0] === name).map((c) => c[1])
    return { qs, calls, of, fail, lose, close: async () => (await qs.close(), await client.close()) }
  }

  test("257 overlapping pushes and acks: the leader alone, then one call of 256", async () => {
    const s = await spied(ns())
    try {
      const q = await s.qs.queue("g")
      const pushed = await Promise.all(Array.from({ length: 257 }, (_, i) => q.enqueue(job(i), "")))
      assert.ok(pushed.every((v) => v))
      assert.deepEqual(s.of("listPushWakeN"), [1, 256])
      const items = (await raw.sendCommand(["LRANGE", q.queueId(), "0", "-1"])) as string[]
      assert.deepEqual(items, Array.from({ length: 257 }, (_, i) => job(i)), "pushed in call order")
      const { items: popped } = await q.dequeueBatchWithAckIds(1000)
      assert.equal(popped.length, 257)
      const acked = await Promise.all(popped.map((it) => q.acknowledge(it.ackId)))
      assert.ok(acked.every((v) => v))
      assert.deepEqual(s.of("settleOne"), [1])
      assert.deepEqual(s.of("settleBatch"), [256])
      assert.equal(await raw.sendCommand(["HGET", q.queueId() + ":stats", "completed"]), "257")
      assert.equal(await raw.sendCommand(["HLEN", q.queueId() + ":nacked"]), 0)
      assert.equal(await q.len(), 0)
    } finally {
      await s.close()
    }
  })

  test("4 MiB caps one call's bytes", async () => {
    const s = await spied(ns())
    try {
      const q = await s.qs.queue("g")
      const big = (i: number) => `{"id":"","status":"Created","data":"${String(i).repeat(1 << 20)}","enqueued_at":1}`
      // leader alone, then 3 + 1: 4 of about 1 MiB pass the cap
      assert.ok((await Promise.all(Array.from({ length: 5 }, (_, i) => q.enqueue(big(i), "")))).every((v) => v))
      assert.deepEqual(s.of("listPushWakeN"), [1, 3, 1])
    } finally {
      await s.close()
    }
  })

  test("mixed results in one settleBatch: not-JSON result false, repeat true, others settle", async () => {
    const s = await spied(ns())
    try {
      const q = await s.qs.queue("g", keep)
      for (let i = 0; i < 4; i++) assert.ok(await q.enqueue(job(i), ""))
      const { items } = await q.dequeueBatchWithAckIds(4)
      const [a, b, c, d] = items.map((it) => it.ackId) as [string, string, string, string]
      const r = await Promise.all([
        q.acknowledge(a), // leader: settleOne
        q.acknowledgeResult(b, '"\\ud800"'), // JSON to JS, not to cjson: -1
        q.reject(c, "boom"),
        q.acknowledgeCancelled(d, "stop"),
        q.acknowledge(a), // already settled: 0, true (spec 6.3)
      ])
      assert.deepEqual(r, [true, false, true, true, true])
      assert.deepEqual(s.of("settleBatch"), [4])
      const base = q.queueId()
      assert.equal(await raw.sendCommand(["HEXISTS", base + ":nacked", b]), 1, "a refused finish changes nothing")
      assert.equal(await raw.sendCommand(["HLEN", base + ":nacked"]), 1)
      assert.deepEqual(await raw.sendCommand(["HMGET", base + ":stats", "completed", "failed"]), ["1", "2"])
      assert.equal(await q.len(), 1, "b still claimed")
      assert.equal(await q.acknowledgeResult(b, `{"ok":1}`), true)
    } finally {
      await s.close()
    }
  })

  test("a failed call rejects every caller of its batch; the next batch runs", async () => {
    const s = await spied(ns())
    try {
      const q = await s.qs.queue("g")
      const base = q.queueId()
      // a Redis error: the list key holds a string (WRONGTYPE)
      await raw.sendCommand(["SET", base, "x"])
      const pushes = await Promise.allSettled([1, 2, 3].map((i) => q.enqueue(job(i), "")))
      assert.ok(pushes.every((p) => p.status === "rejected" && /WRONGTYPE/.test(String(p.reason))), JSON.stringify(pushes))
      assert.deepEqual(s.of("listPushWakeN"), [1, 2])
      await raw.sendCommand(["DEL", base])

      for (let i = 0; i < 4; i++) assert.ok(await q.enqueue(job(i), ""))
      const { items } = await q.dequeueBatchWithAckIds(4)
      const lead = q.acknowledge(items[0]!.ackId)
      s.fail.add("settleBatch")
      const rest = await Promise.allSettled(items.slice(1).map((it) => q.acknowledge(it.ackId)))
      assert.equal(await lead, true)
      assert.ok(rest.every((p) => p.status === "rejected" && /injected/.test(String(p.reason))))
      assert.equal(await raw.sendCommand(["HLEN", base + ":nacked"]), 3, "still in flight")
      assert.deepEqual(await Promise.all(items.slice(1).map((it) => q.acknowledge(it.ackId))), [true, true, true])
      assert.equal(await raw.sendCommand(["HGET", base + ":stats", "completed"]), "4")
    } finally {
      await s.close()
    }
  })

  for (const kind of ["fifo", "prio"] as const) {
    test(`${kind}: a lost pop reply returns the same item and ack ID on the next dequeue`, async () => {
      const s = await spied(ns())
      try {
        const q = kind === "prio" ? await s.qs.priorityQueue("g") : await s.qs.queue("g")
        const a = serializeJob("a", 1)
        assert.equal(await q.enqueue(a, ""), true)
        assert.equal(await q.enqueue(serializeJob("b", 2), ""), true)
        s.lose.add(kind === "prio" ? "zsetAckPopOne" : "listAckPopOne")
        await assert.rejects(q.dequeue(), /lost reply/)
        const pending = (await raw.sendCommand(["HKEYS", q.queueId() + ":nacked"])) as string[]
        const it = await q.dequeue()
        assert.equal(it!.payload, a)
        assert.deepEqual(pending, [it!.ackId], "the ack ID the lost call already wrote")
        assert.equal(await raw.sendCommand(["HLEN", q.queueId() + ":nacked"]), 1)
        assert.equal(await raw.sendCommand([kind === "prio" ? "ZCARD" : "LLEN", q.queueId()]), 1, "b still waits")
        assert.equal(await q.acknowledge(it!.ackId), true)
      } finally {
        await s.close()
      }
    })
  }

  test("a batch still queued at close fails, as Go; the release hands its items back", async () => {
    const s = await spied(ns())
    try {
      const q = await s.qs.queue("g")
      for (let i = 0; i < 3; i++) assert.ok(await q.enqueue(job(i), ""))
      const { items } = await q.dequeueBatchWithAckIds(3)
      const acks = items.map((it) => q.acknowledge(it.ackId))
      const pushed = [q.enqueue(job(9), ""), q.enqueue(job(10), "")]
      await q.close()
      assert.deepEqual(await Promise.all(acks), [true, false, false])
      assert.deepEqual(await Promise.all(pushed), [true, false])
      assert.deepEqual(s.of("settleBatch"), [])
      assert.deepEqual(s.of("listPushWakeN"), [1, 1, 1, 1], "the refused batch makes no call")
      assert.equal(await raw.sendCommand(["LLEN", q.queueId()]), 3, "job 9 and the two unsettled items")
    } finally {
      await s.close()
    }
  })

  test("priority pushes are not batched", async () => {
    const s = await spied(ns())
    try {
      const pq = await s.qs.priorityQueue("p")
      assert.ok((await Promise.all([3, 1, 2].map((p) => pq.enqueueWithPriority(job(p), p, "")))).every((v) => v))
      assert.equal(s.of("zsetPushWake").length, 3, "one call per push")
      assert.deepEqual(s.of("listPushWakeN"), [])
      const { items } = await pq.dequeueBatchWithAckIds(3)
      assert.deepEqual(items.map((it) => it.payload), [job(1), job(2), job(3)])
      assert.ok((await Promise.all(items.map((it) => pq.acknowledge(it.ackId)))).every((v) => v))
      assert.deepEqual(s.of("settleBatch"), [2])
      assert.equal(await raw.sendCommand(["HLEN", pq.queueId() + ":prio"]), 0)
    } finally {
      await s.close()
    }
  })

  /** Every key of namespace n, normalised: owner IDs and times out, sets, hashes and zsets sorted. */
  async function dumpNs(n: string): Promise<string[]> {
    const norm = (v: string) => v.replace(/[A-Z2-7]{52}/g, "<owner>").replace(/\b1\d{9}(\d{3})?(\.\d+)?\b/g, "<t>")
    const pairs = (r: unknown): string[] => {
      // RESP2 flat, RESP3 nested pairs or a map
      const a = (r instanceof Map ? [...r] : Array.isArray(r) ? r : Object.entries(r as object)).flat() as unknown[]
      const out: string[] = []
      for (let i = 0; i < a.length; i += 2) out.push(norm(`${a[i]}=${a[i + 1]}`))
      return out.sort()
    }
    const out: string[] = []
    for await (const keys of raw.scanIterator({ MATCH: `redisq:${n}:*`, COUNT: 1000 })) {
      for (const key of keys) {
        const k = String(key)
        const type = String(await raw.sendCommand(["TYPE", k]))
        let v: string[]
        if (type === "string") v = [norm(String(await raw.sendCommand(["GET", k])))]
        else if (type === "list") v = ((await raw.sendCommand(["LRANGE", k, "0", "-1"])) as string[]).map(norm)
        else if (type === "set") v = ((await raw.sendCommand(["SMEMBERS", k])) as string[]).map(norm).sort()
        else if (type === "hash") v = pairs(await raw.sendCommand(["HGETALL", k]))
        else v = pairs(await raw.sendCommand(["ZRANGE", k, "0", "-1", "WITHSCORES"]))
        out.push(`${norm(k.slice(`redisq:${n}:`.length))} ${type} ${JSON.stringify(v)}`)
      }
    }
    return out.sort()
  }

  for (const kind of ["fifo", "prio"] as const) {
    test(`${kind}: batched pushes and finishes write the keys one-by-one calls write`, async () => {
      const ops = async (n: string, batched: boolean) => {
        const qs = await RedisQueues.connect(url, { namespace: n })
        try {
          const q = kind === "prio" ? await qs.priorityQueue("m", keep) : await qs.queue("m", keep)
          const each = async <T>(fns: Array<() => Promise<T>>): Promise<T[]> => {
            if (batched) return Promise.all(fns.map((f) => f()))
            const r: T[] = []
            for (const f of fns) r.push(await f())
            return r
          }
          const e = (id: string, i: number) => `{"id":"${id}","status":"Created","data":${i},"enqueued_at":1765101600000}`
          await each([
            () => q.enqueue(e("a", 1), "a"),
            () => q.enqueue(e("", 2), ""),
            () => q.enqueue(e("b", 3), "b"),
            () => q.enqueue(e("b", 4), "b"), // dedupe repeat within one call
            () => q.enqueue(e("c", 5), "c"),
            () => q.enqueue(e("", 6), ""),
          ])
          const { items } = await q.dequeueBatchWithAckIds(10)
          assert.equal(items.length, 5)
          const [i1, i2, i3, i4, i5] = items.map((it) => it.ackId) as [string, string, string, string, string]
          assert.deepEqual(await each([
            () => q.acknowledge(i1),
            () => q.acknowledgeResult(i2, `{"r":[1,2]}`),
            () => q.reject(i3, "bad"),
            () => q.acknowledgeCancelled(i4, "stop"),
            () => q.acknowledge(i5),
            () => q.acknowledge(i1),
          ]), [true, true, true, true, true, true])
        } finally {
          await qs.close()
        }
      }
      const one = ns()
      const many = ns()
      await ops(one, false)
      await ops(many, true)
      assert.deepEqual(await dumpNs(many), await dumpNs(one))
    })
  }
})
