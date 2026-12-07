import { after, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { createClient } from "@redis/client"
import { Worker, serializeJob, type IPersistentQueue } from "@goptics/varmq"
import { persistentContract } from "@goptics/varmq/testing"
import { RedisQueues, type RedisQueue } from "../src/index.ts"
import { run, type Client } from "../src/script.ts"
import { randText } from "../src/queue.ts"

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
    const qs = await RedisQueues.connect(url, { namespace: ns() })
    try {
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
    const t0 = Date.now()
    await assert.rejects(qs.close(), /timed out/)
    const took = Date.now() - t0
    assert.ok(took >= 2_900 && took < 3_900, `close took ${took} ms`)
    await raw.sendCommand(["CLIENT", "UNPAUSE"])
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
      await sleep(1_300) // a sweep sees A subscribed with a live heartbeat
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
