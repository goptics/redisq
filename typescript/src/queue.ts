import { randomBytes } from "node:crypto"
import { ClientClosedError } from "@redis/client"
import type { IDistributedPriorityQueue, IDistributedQueue, PendingItem } from "@goptics/varmq"
import { report, run, type Arg, type Client } from "./script.ts"

/**
 * Per-queue options, all times in ms. Defaults are Go redisq's (queue.go
 * newQueueBase); every instance of a queue should use the same values.
 */
export interface QueueOptions {
  /** Processing time before an unacked item goes back to the queue. Default 300_000; 0 = never. Go SetVisibilityTimeout. */
  visibilityTimeout?: number
  /** Silence before other processes take this owner for dead and requeue its items. Default 30_000, at least 5_000; 0 = off. Go SetHeartbeatTimeout. */
  heartbeatTimeout?: number
  /** How long an enqueue with an id remembers it. Default 300_000; 0 = no dedupe. Go SetDedupWindow. */
  dedupWindow?: number
  /** Completed Job Records kept: most and age (ms). Default unset: none written, none trimmed. Go SetCompletedRetention. */
  completedRetention?: Retention
  /** Failed Job Records kept. Default 10_000 for 7 days. Go SetFailedRetention. */
  failedRetention?: Retention
}

export interface Retention {
  most: number
  age: number
}

/** What a queue needs of its RedisQueues. */
export interface QueueHost {
  readonly client: Client
  readonly sub: Client
  readonly scope: string
  forget(q: RedisQueue): void
}

export type Kind = "fifo" | "prio"

// Go queue.go / notification.go constants
const maxPop = 1000
const minHeartbeat = 5_000
const sweepGap = 2 // s
const presenceGrace = 2.5 // s
const failedAge = 7 * 24 * 3_600_000
const purgeTimeout = 300_000 // Go purgeTimeout, 5 min
const releaseTimeout = 3_000 // Go release
const wfTries = 3
const wfRetention = 7 * 24 * 3_600_000 // Go defaultWFRetention
const cjsonMaxDepth = 1000

const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

/** Go crypto/rand.Text: 26 base32 chars, 130 random bits. */
export function randText(): string {
  let s = ""
  for (const b of randomBytes(26)) s += base32[b & 31]
  return s
}

interface Reservation {
  start: bigint
  want: number
}

const ms = (n: number) => Math.max(0, Math.floor(n))

/**
 * FIFO queue on Redis (Go redisq Queue): acknowledged pops, heartbeats,
 * wakes for idle consumers. Wire-compatible with Go: same keys, scripts,
 * ack IDs. Make it with RedisQueues.queue.
 */
export class RedisQueue implements IDistributedQueue {
  protected readonly host: QueueHost
  protected readonly base: string
  protected readonly kind: Kind
  private readonly ackPrefix = randText() + randText() // Go newOwnerID: 52 chars, ack IDs 78 bytes
  private readonly wakePrefix: string
  private readonly wakeChannel: string
  private readonly vt: number // s
  private readonly hbt: number // s
  protected readonly window: number // ms
  private readonly keepCompleted: Retention
  private readonly keepFailed: Retention
  private readonly listeners: Array<(action: string) => void> = []
  private readonly claims = new Set<string>() // ack IDs popped here, not settled yet
  private ackSeq = 0n
  private retryPop: Reservation | null = null
  private popLen = maxPop
  private popRun = 0
  private consumer = false
  private idle = false
  private paused = false // ponytail: pop/sweep view only; pause API is phase 2
  private beating = false
  private ticking = false
  private ticks = 0
  protected closed = false
  private closing: Promise<void> | null = null

  /** @internal use RedisQueues.queue */
  constructor(host: QueueHost, base: string, kind: Kind, opts: QueueOptions = {}) {
    this.host = host
    this.base = base
    this.kind = kind
    this.wakePrefix = base + ":wake:"
    this.wakeChannel = this.wakePrefix + this.ackPrefix
    this.vt = ms(opts.visibilityTimeout ?? 300_000) / 1000
    const hb = opts.heartbeatTimeout ?? 30_000
    this.hbt = hb > 0 ? Math.max(hb, minHeartbeat) / 1000 : 0
    const dw = opts.dedupWindow ?? 300_000
    this.window = dw > 0 ? Math.max(1, Math.floor(dw)) : 0
    this.keepCompleted = opts.completedRetention
      ? { most: ms(opts.completedRetention.most), age: ms(opts.completedRetention.age) }
      : { most: -1, age: 0 }
    this.keepFailed = opts.failedRetention
      ? { most: ms(opts.failedRetention.most), age: ms(opts.failedRetention.age) }
      : { most: 10_000, age: failedAge }
  }

  /** @internal subscribes the wake channel (presence), then sweeps once, as Go start(). */
  async open(): Promise<void> {
    await this.host.sub.SUBSCRIBE(this.wakeChannel, (message: string) => this.broadcast(message))
    await this.tick()
  }

  protected k(suffix: string): string {
    return this.base + ":" + suffix
  }

  private get lenCmd(): string {
    return this.kind === "prio" ? "ZCARD" : "LLEN"
  }

  /** Queue ID: the base key, redisq:[ns:]fifo|prio:{key}, same on every instance. */
  queueId(): string {
    return this.base
  }

  /** Workflow scope: redisq:<addr>/<db>/redisq:[ns:], same string as Go ScopeID. */
  scopeId(): string {
    return this.host.scope
  }

  // ---- enqueue (Go Enqueue, EnqueueOnce; pushbatch.go, priority.go)

  /**
   * Stores payload and wakes idle consumers. A non-empty id is Go EnqueueOnce:
   * a repeat within the dedupe window stores nothing and still resolves true
   * (the script reply can't tell a repeat from a push that woke no one).
   * false: closed, or JSON Redis Lua can't decode (Go luaDecodable).
   */
  async enqueue(payload: string, id: string): Promise<boolean> {
    if (this.closed || !luaDecodable(payload)) return false
    const c = this.host.client
    if (id === "") {
      // ponytail: one item per call; Go group-commits overlapping pushes (phase 4)
      await run(c, "listPushWakeN", [this.base, this.k("idle"), this.k("stats")], [0, this.wakePrefix, payload])
    } else {
      const keys = [this.base, this.k("idle"), this.k("stats"), this.k("cancelled"), this.k("jobs"), this.k("completed"), this.k("failed"), this.k("dedup:" + id)]
      await run(c, "listPushOnceN", keys, [0, this.wakePrefix, this.window, id, payload])
    }
    return true
  }

  // ---- pop (Go dequeueOne, dequeueBatch)

  private popKeys(): string[] {
    const extra = this.kind === "prio" ? [this.k("prio")] : []
    return [
      this.base, this.k("nacked"), this.k("timeouts"), this.k("idle"), ...extra,
      this.k("cancelled"), this.k("jobs"), this.k("completed"), this.k("failed"), this.k("attempts"),
      this.k("paused"), this.k("started"), this.k("heartbeats"),
    ]
  }

  private cancelArgs(): Arg[] {
    return [this.keepFailed.most, this.keepFailed.age, this.k("done:")]
  }

  private consumerId(): string {
    return this.consumer ? this.ackPrefix : ""
  }

  /** Go reserve: ack IDs of one pop call; a failed call's are reused by the next with room. */
  private reserve(limit: number, want: number): Reservation {
    let r = this.retryPop
    this.retryPop = null
    if (r !== null && r.want > limit) {
      this.retryPop = r
      r = null
    }
    return r ?? { start: ++this.ackSeq, want }
  }

  private ackIdOf(resv: string, i: number): string {
    return `${this.ackPrefix}:${resv}:${String(i).padStart(4, "0")}`
  }

  /** Moves one item to processing under a new ack ID; null when empty or paused. */
  async dequeue(): Promise<PendingItem | null> {
    if (this.closed) return null
    const consumer = this.consumerId()
    const r = this.reserve(1, 1)
    const ackId = this.ackIdOf(resv(r.start), 1)
    const args = [this.vt, ackId, consumer, ...this.cancelArgs(), this.hbt, this.ackPrefix]
    const script = this.kind === "prio" ? "zsetAckPopOne" : "listAckPopOne"
    let reply: unknown
    try {
      do reply = await run(this.host.client, script, this.popKeys(), args)
      while (reply === -1) // drop budget spent, nothing handed out: ackId still free
    } catch (error) {
      if (this.retryPop === null) this.retryPop = r
      this.idle = !this.paused
      throw error
    }
    if (typeof reply !== "string") {
      // 0: paused (pausedOne); nil: empty, so not paused (the script joined :idle)
      this.paused = reply === 0
      this.idle = !this.paused
      return null
    }
    this.paused = false
    this.idle = false
    this.beating = this.hbt > 0
    this.claims.add(ackId)
    return { payload: reply, ackId }
  }

  /**
   * Moves up to max items (cap 1000) to processing in one step. Sized like Go:
   * what the last call left, or the run since the queue was last empty.
   */
  async dequeueBatchWithAckIds(max: number): Promise<{ items: PendingItem[]; remaining: number }> {
    const slots = Math.max(0, Math.floor(max))
    const limit = Math.min(slots, maxPop)
    if (limit === 0) return { items: [], remaining: 0 }
    if (this.closed) throw new Error("redisq: queue closed")
    const consumer = this.consumerId()
    const r = this.reserve(limit, Math.min(limit, Math.max(1, this.popLen)))
    const rs = resv(r.start)
    const tail = [...this.cancelArgs(), this.hbt, this.ackPrefix]
    let script: "listAckPop" | "zsetAckPop" | "listAckPopOneLen" | "zsetAckPopOneLen"
    let args: Arg[]
    if (r.want === 1) {
      script = this.kind === "prio" ? "zsetAckPopOneLen" : "listAckPopOneLen"
      args = [this.vt, this.ackIdOf(rs, 1), consumer, slots, ...tail]
    } else {
      script = this.kind === "prio" ? "zsetAckPop" : "listAckPop"
      args = [r.want, this.vt, this.ackPrefix, rs, consumer, slots, ...tail]
    }
    let popped: string[] = []
    let remaining = 0
    for (let last = -1; ; last = remaining) {
      let reply: unknown[]
      try {
        reply = (await run(this.host.client, script, this.popKeys(), args)) as unknown[]
      } catch (error) {
        if (this.retryPop === null) this.retryPop = r
        throw error
      }
      if (reply.length > 2) {
        // {0, {}, 1}: paused (pausedBatch); popLen stays for the resume
        this.paused = true
        this.idle = false
        return { items: [], remaining: 0 }
      }
      this.paused = false // the pause gate let it through
      popped = reply[1] as string[]
      remaining = reply[0] as number
      // nothing handed out with items left: drop budget ran out; pop again while the queue shrinks
      if (popped.length > 0 || remaining === 0 || (last >= 0 && remaining >= last)) break
    }
    if (popped.length > 0) this.beating = this.hbt > 0
    const items = popped.map((payload, i) => {
      const ackId = this.ackIdOf(rs, i + 1)
      this.claims.add(ackId)
      return { payload, ackId }
    })
    if (remaining > 0) {
      this.popRun += popped.length
      this.popLen = remaining
    } else {
      const run = this.popRun + popped.length
      this.popRun = 0
      if (run > 0) this.popLen = run
    }
    this.idle = remaining === 0 && popped.length < slots && !this.paused
    return { items, remaining }
  }

  // ---- settle (Go settleLone: settleOne script)

  /** Settles completed. Already settled, requeued or purged: true, no change (spec 6.3). */
  acknowledge(ackId: string): Promise<boolean> {
    return this.finish(ackId, "completed", "")
  }

  /** Settles failed for good with reason; never requeues. */
  reject(ackId: string, reason: string): Promise<boolean> {
    return this.finish(ackId, "failed", reason)
  }

  private async finish(ackId: string, state: "completed" | "failed", reason: string): Promise<boolean> {
    if (this.closed) return false
    const done = state === "completed"
    const keep = done ? this.keepCompleted : this.keepFailed
    const other = done ? "failed" : "completed"
    const keys = [
      this.k("nacked"), this.k("timeouts"), this.k("started"), this.k("attempts"), this.k("stats"),
      this.k("jobs"), this.k(state), this.k(other), this.k("cancelled"),
    ]
    if (this.kind === "prio") keys.push(this.k("prio"))
    // ponytail: hint "" (Lua decodes the item); Go passes the envelope id it read (itemHint), same outcome
    const res = (await run(this.host.client, "settleOne", keys, [ackId, state, reason, "", "", keep.most, keep.age, this.k("done:")])) as number
    if (res < 0) return false // -1: result not JSON
    this.claims.delete(ackId)
    return true
  }

  // ---- len, wakes (Go notification.go)

  /**
   * Waiting items plus this object's unsettled claims (popped, still
   * processing). A consumer that finds the queue empty joins the idle set.
   */
  async len(): Promise<number> {
    const id = this.consumerId()
    const held = [...this.claims]
    const [n, there] = await Promise.all([
      run(this.host.client, "lenIdle", [this.base, this.k("idle")], [this.lenCmd, id]) as Promise<number>,
      held.length > 0 ? (this.host.client.sendCommand(["HMGET", this.k("nacked"), ...held]) as Promise<Array<string | null>>) : [],
    ])
    if (n === 0 && id !== "") this.idle = true
    // a claim gone from :nacked was requeued, purged or settled elsewhere
    held.forEach((ackId, i) => {
      if (there[i] == null) this.claims.delete(ackId)
    })
    return n + this.claims.size
  }

  /**
   * Calls listener with "enqueued" on wakes (this and other processes' pushes,
   * requeues) and on the 1 s nudge while items wait. Makes this object a
   * consumer: it joins the idle set.
   */
  subscribe(listener: (action: string) => void): void {
    this.listeners.push(listener)
    this.consumer = true
    this.markIdle()
  }

  private broadcast(action: string): void {
    for (const fn of this.listeners) {
      try {
        fn(action)
      } catch (error) {
        report(error) // a throwing listener must not kill the pub/sub reader
      }
    }
  }

  private markIdle(): void {
    if (!this.consumer) return
    this.idle = true
    this.host.client.sendCommand(["SADD", this.k("idle"), this.ackPrefix]).catch(report)
  }

  private async wake(n: number): Promise<void> {
    await run(this.host.client, "wakeIdle", [this.k("idle")], [this.wakePrefix, n])
  }

  // ---- background (Go sweep, tick, nudgeLoop); RedisQueues calls these every second

  private requeueKeys(): string[] {
    const keys = [this.base, this.k("nacked"), this.k("timeouts"), this.k("started"), this.k("attempts")]
    if (this.kind === "prio") keys.push(this.k("seq"), this.k("prio"))
    return keys
  }

  /**
   * @internal one sweep (Go tick): renew the heartbeat, requeue items past
   * their deadline or of dead/gone owners, wake for them; trims records once a minute.
   */
  async tick(): Promise<void> {
    if (this.closed || this.ticking) return
    this.ticking = true
    try {
      const keys = [...this.requeueKeys(), this.k("heartbeats"), this.k("heartbeats:clock"), this.k("presence"), this.k("paused"), this.k("cancelled")]
      const script = this.kind === "prio" ? "zsetTick" : "listTick"
      const r = (await run(this.host.client, script, keys, [this.ackPrefix, this.hbt, sweepGap, this.wakePrefix, presenceGrace])) as number[]
      if (r[1] === 1 && this.hbt > 0 && this.beating) {
        this.beating = false
        report(`queue ${this.base}: taken for dead (heartbeat ran out, or pub/sub connection and sweep gone); its unacknowledged items may have been requeued to other consumers`)
      }
      this.paused = r[2] === 1
      if (r[0]! > 0) await this.wake(r[0]!)
      if (++this.ticks % 60 === 0) {
        // ponytail: a minute is fine against hour-long ages (Go same)
        await run(this.host.client, "trim", [this.k("jobs"), this.k("completed"), this.k("failed")], [
          this.keepCompleted.most, this.keepCompleted.age, this.keepFailed.most, this.keepFailed.age,
        ])
      }
    } finally {
      this.ticking = false
    }
  }

  /** @internal Go nudge: pokes this consumer while items wait; rejoins idle when empty. */
  async nudge(): Promise<void> {
    if (this.closed || !this.consumer) return
    const n = (await run(this.host.client, "nudge", [this.base, this.k("idle")], [this.lenCmd, this.ackPrefix, this.idle ? "1" : "0"])) as number
    if (n > 0) this.broadcast("enqueued")
  }

  // ---- purge (Go workflow.go purge, spec 6.6)

  /**
   * Deletes every job and job datum of the queue in one script. Workflow items
   * among them end cancelled, so their workflows go on (spec 6.6).
   */
  async purge(): Promise<void> {
    const c = this.host.client
    const del = [...this.requeueKeys(), this.k("jobs"), this.k("completed"), this.k("failed"), this.k("stats"), this.k("cancelled")]
    const wfPrefix = queuePrefix(this.base)
    if (this.host.scope === "" || wfPrefix === "") {
      await c.sendCommand(["DEL", ...del])
      return
    }
    // ponytail: no workflow store in phase 1: Go's default retention
    const ret = wfRetention
    let ids: string[] = []
    // push targets per workflow ID, kept across tries: t: never changes
    const known = new Map<string, Array<[string, string]>>()
    for (let i = 0; i < wfTries + 1; i++) {
      const fresh = ids.filter((id) => (known.get(id)?.length ?? 0) === 0)
      const each = await Promise.all(fresh.map((id) => run(c, "wfTargets", [wfPrefix + "wf:" + id], []) as Promise<string[]>))
      fresh.forEach((id, j) => {
        const r = each[j]!
        const ts: Array<[string, string]> = []
        for (let x = 0; x + 1 < r.length; x += 2) ts.push([r[x]!, r[x + 1]!])
        known.set(id, ts)
      })
      // mergeTargets + targetKeys
      const seen = new Set<string>()
      const qkeys: string[] = []
      let kinds = ""
      for (const id of ids) {
        for (const [b, kind] of known.get(id) ?? []) {
          if (seen.has(b)) continue
          seen.add(b)
          qkeys.push(b, b + ":stats", b + ":idle")
          if (kind === "prio") qkeys.push(b + ":seq")
          kinds += kind[0]
        }
      }
      const keys = [...del, ...ids.map((id) => wfPrefix + "wf:" + id), wfPrefix + "wf:index:states", ...qkeys, this.k("purge:" + randText())]
      // a purge scans every item in one script: long timeout, as Go's 5 min
      // ponytail: node-redis `timeout` bounds the wait to send only; an in-flight reply waits for the socket
      const r = (await run(c, "wfPurge", keys, [del.length, ids.length, kinds, this.kind, ret, ...ids], { timeout: purgeTimeout })) as Array<number | string>
      if (r[0] === 1) return
      ids = r.slice(1) as string[]
    }
    throw new Error("redisq: workflow changed while reading its queues")
  }

  // ---- close

  /**
   * Leaves the idle set, hands back this object's unacked items at once (Go
   * release), wakes another consumer for them, unsubscribes. Idempotent.
   * Stop or drain workers first: jobs still running here run again elsewhere.
   */
  close(): Promise<void> {
    this.closing ??= this.shut()
    return this.closing
  }

  private async shut(): Promise<void> {
    this.closed = true
    this.consumer = false
    const c = this.host.client
    // Go release: 3 s, reply wait included (node-redis rejectInFlight)
    const bound = { timeout: releaseTimeout, rejectInFlight: true }
    try {
      // Go leave(): best effort; a failure must not skip the release
      await c.sendCommand(["SREM", this.k("idle"), this.ackPrefix], bound).catch(report)
      if (this.ackSeq > 0n) {
        const script = this.kind === "prio" ? "zsetRelease" : "listRelease"
        const keys = [...this.requeueKeys(), this.k("heartbeats"), this.k("presence")]
        try {
          const n = (await run(c, script, keys, [this.ackPrefix], bound)) as number
          if (n > 0) await run(c, "wakeIdle", [this.k("idle")], [this.wakePrefix, n], bound).catch(report) // Go logs it
        } catch (error) {
          // client already closed: the heartbeat runs out instead (Go: ErrClosed returns nil)
          if (!(error instanceof ClientClosedError)) throw error
        }
      }
    } finally {
      this.listeners.length = 0
      this.claims.clear()
      await this.host.sub.UNSUBSCRIBE(this.wakeChannel).catch(() => {}) // subscriber already gone: nothing to drop
      this.host.forget(this) // last: RedisQueues.close waits for this close
    }
  }
}

/** Priority queue on Redis (Go redisq PriorityQueue): lowest score first, FIFO within a score. */
export class RedisPriorityQueue extends RedisQueue implements IDistributedPriorityQueue {
  /** enqueueWithPriority at priority 0. */
  override enqueue(payload: string, id: string): Promise<boolean> {
    return this.enqueueWithPriority(payload, 0, id)
  }

  /** Stores payload at priority (lower first); a non-empty id is Go EnqueueOnce (see RedisQueue.enqueue). */
  async enqueueWithPriority(payload: string, priority: number, id: string): Promise<boolean> {
    if (this.closed || !luaDecodable(payload)) return false
    const keys = [this.base, this.k("seq"), this.k("idle"), this.k("stats")]
    const wake = this.k("wake:")
    const c = this.host.client
    if (id === "") {
      await run(c, "zsetPushWake", keys, [payload, 0, priority, wake])
    } else {
      const once = [...keys, this.k("cancelled"), this.k("jobs"), this.k("completed"), this.k("failed"), this.k("dedup:" + id)]
      await run(c, "zsetPushWakeOnce", once, [payload, 0, priority, wake, id, this.window])
    }
    return true
  }
}

function resv(start: bigint): string {
  return start.toString().padStart(20, "0")
}

/** Go queuePrefix: the redisq:[<ns>:] part of a base key. */
function queuePrefix(key: string): string {
  const i = key.indexOf("{")
  return i < 5 ? "" : key.slice(0, i - 5)
}

/**
 * Go luaDecodable: false for JSON Redis's Lua cjson can't decode though a
 * JSON parser can (nested over 1000, or a lone UTF-16 surrogate escape):
 * the pop's cancel gate could not read its id. Text that isn't JSON passes.
 */
export function luaDecodable(s: string): boolean {
  if (!s.includes("\\") && (s.length <= cjsonMaxDepth || count(s, "{") + count(s, "[") <= cjsonMaxDepth)) return true
  let depth = 0
  let str = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (str && c === '"') str = false
    else if (str && c === "\\") {
      i++
      if (i >= s.length || s[i] !== "u") continue
      const r = hex4(s, i + 1)
      if (r < 0xd800 || r > 0xdfff) {
        i += 4
        continue
      }
      if (r > 0xdbff || i + 10 >= s.length || s[i + 5] !== "\\" || s[i + 6] !== "u") return !validJSON(s)
      const lo = hex4(s, i + 7)
      if (lo < 0xdc00 || lo > 0xdfff) return !validJSON(s)
      i += 10
    } else if (str) {
      // inside a string
    } else if (c === '"') str = true
    else if (c === "{" || c === "[") {
      if (++depth > cjsonMaxDepth) return !validJSON(s)
    } else if (c === "}" || c === "]") depth--
  }
  return true
}

function count(s: string, c: string): number {
  let n = 0
  for (let i = s.indexOf(c); i >= 0; i = s.indexOf(c, i + 1)) n++
  return n
}

function hex4(s: string, i: number): number {
  const h = s.slice(i, i + 4)
  return /^[0-9a-fA-F]{4}$/.test(h) ? parseInt(h, 16) : -1
}

function validJSON(s: string): boolean {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}
