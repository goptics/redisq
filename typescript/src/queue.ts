import { randomBytes } from "node:crypto"
import { ClientClosedError } from "@redis/client"
import { JobEndedError } from "@goptics/varmq"
import type {
  CancelAcknowledgeable,
  CancelNotifier,
  IDistributedPriorityQueue,
  IDistributedQueue,
  JobCanceller,
  JobOutcome,
  JobRecord,
  JobState,
  OutcomeSubscriber,
  PauseNotifier,
  PendingItem,
  QueueInspector,
  QueuePauser,
  QueueStats,
  ResultAcknowledgeable,
} from "@goptics/varmq"
import { Group } from "./group.ts"
import { recordJob, rowJob, validJSON } from "./inspect.ts"
import { Outcomes } from "./outcome.ts"
import type { Report } from "./queues.ts"
import { multi, run, type Arg, type Client } from "./script.ts"
import { defaultWFRetention, storeOf, targetKeys, targetsEach, untrack, wfTries } from "./workflow.ts"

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
  /** TTL a push sets on the queue key (ms), 0 = none. Go SetExpiration. */
  expiration?: number
}

export interface Retention {
  most: number
  age: number
}

/** A pub/sub message handler: (message, channel). */
export type Listener = (message: string, channel: string) => void

/** What a queue needs of its RedisQueues. */
export interface QueueHost {
  readonly client: Client
  readonly scope: string
  /** The RedisQueues error sink. */
  readonly report: Report
  /** Routes channels to fn on the one subscriber; resolves once subscribed. */
  listen(channels: readonly string[], fn: Listener): Promise<void>
  /** Stops routing channels to fn. */
  unlisten(channels: readonly string[], fn: Listener): Promise<void>
  forget(q: RedisQueue): void
}

export type Kind = "fifo" | "prio"

// Go queue.go / notification.go constants
const maxPop = 1000
const minHeartbeat = 5_000
const sweepGap = 2 // s
const presenceGrace = 2.5 // s
const purgeTimeout = 300_000 // Go purgeTimeout, 5 min
const releaseTimeout = 3_000 // Go release
const cjsonMaxDepth = 1000
const cancelTTL = 24 * 3_600_000 // Go cancelTTL: a cancel mark lasts a day
const cancelScan = 50_000 // failed records one jobs("cancelled") call reads at most

const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

const week = 7 * 24 * 3_600_000 // ms

/** Go newQueueBase retentions; workflow.ts uses them for a queue with no live object. */
export const defaultCompletedRetention: Retention = { most: -1, age: 0 }
export const defaultFailedRetention: Retention = { most: 10_000, age: week }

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

type FinishState = "completed" | "failed" | "cancelled"

/** One call of the push chain: a push, a push with an id, a cancel (alone). */
type Op = { op: "push"; data: string } | { op: "once"; id: string; data: string } | { op: "cancel"; id: string }

/** One finish waiting for a settle call (Go finishReq). */
interface Finish {
  ackId: string
  state: FinishState
  reason: string
  result: string
}

const bytes = (s: string) => Buffer.byteLength(s)
const refused = (batch: unknown[]) => Promise.resolve(batch.map(() => false))

const ms = (n: number) => Math.max(0, Math.floor(n))

/** An option given must be a finite number of ms at least 0. */
function checkMs(name: string, v: number | undefined): void {
  if (v !== undefined && !(Number.isFinite(v) && v >= 0)) {
    throw new Error(`redisq: ${name} ${v} must be a finite number of ms at least 0`)
  }
}

/**
 * FIFO queue on Redis (Go redisq Queue): acknowledged pops, heartbeats,
 * wakes for idle consumers, results and outcomes, cancel, pause,
 * inspection. Wire-compatible with Go: same keys, scripts, ack IDs. Make it
 * with RedisQueues.queue.
 */
export class RedisQueue
  implements
    IDistributedQueue,
    ResultAcknowledgeable,
    OutcomeSubscriber,
    JobCanceller,
    CancelNotifier,
    CancelAcknowledgeable,
    QueuePauser,
    PauseNotifier,
    QueueInspector
{
  protected readonly host: QueueHost
  protected readonly base: string
  protected readonly kind: Kind
  private readonly ackPrefix = randText() + randText() // Go newOwnerID: 52 chars, ack IDs 78 bytes
  protected readonly wakePrefix: string // <base>:wake:
  private readonly wakeChannel: string
  private readonly donePrefix: string // <base>:done:, outcome channels
  private readonly control: string // <base>:control: pause, resume, cancel messages
  private readonly outcomes: Outcomes
  private readonly vt: number // s
  /** @internal heartbeat timeout, s; 0 = off */
  readonly hbt: number
  protected readonly window: number // ms
  protected readonly expiration: number // ms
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
  // pause as this object last saw it (Go pause.go): set by its own pause and
  // resume, pops, the sweep, control messages. pauseGen moves on at each
  // pause, resume and control message; a pop or sweep reply sets the flag
  // only if it did not move since its call went out (observe).
  private pausedNow = false
  private pauseGen = 0
  private pauseTold = false // what the hooks last heard
  private pauseKicked = false
  private readonly pauseHooks = new Set<(paused: boolean) => void>()
  private readonly cancelHooks = new Set<(jobId: string) => void>()
  // group commits (Go pushes, oncePushes, finishes; group.ts). A batch that
  // starts after close fails, as Go's (Close cancels the context it runs on).
  // Pushes, pushes with an id and cancels share one chain: they reach Redis
  // in call order (Go: two groups, so a plain push can pass one with an id).
  private readonly chain = new Group<Op>((batch) => this.runChain(batch), (o) => (o.op === "cancel" ? null : o.op))
  private readonly finishes = new Group<Finish>((batch) => (this.closed ? refused(batch) : this.settle(batch)))
  /** @internal true once this process pops with heartbeats on (it holds a heartbeat) */
  beating = false
  /** @internal counts for the event-loop lag check: it holds a heartbeat or unsettled jobs */
  get holdsHeartbeat(): boolean {
    return this.hbt > 0 && (this.beating || this.claims.size > 0)
  }
  private ticking = false
  private nudging = false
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
    this.donePrefix = base + ":done:"
    this.control = base + ":control"
    this.outcomes = new Outcomes(host, base + ":jobs", this.donePrefix, this.onMessage)
    checkMs("visibilityTimeout", opts.visibilityTimeout)
    checkMs("heartbeatTimeout", opts.heartbeatTimeout)
    checkMs("dedupWindow", opts.dedupWindow)
    checkMs("expiration", opts.expiration)
    checkMs("completedRetention.most", opts.completedRetention?.most)
    checkMs("completedRetention.age", opts.completedRetention?.age)
    checkMs("failedRetention.most", opts.failedRetention?.most)
    checkMs("failedRetention.age", opts.failedRetention?.age)
    this.vt = ms(opts.visibilityTimeout ?? 300_000) / 1000
    const hb = opts.heartbeatTimeout ?? 30_000
    this.hbt = hb > 0 ? Math.max(hb, minHeartbeat) / 1000 : 0
    const dw = opts.dedupWindow ?? 300_000
    this.window = dw > 0 ? Math.max(1, Math.floor(dw)) : 0
    this.expiration = ms(opts.expiration ?? 0)
    this.keepCompleted = opts.completedRetention
      ? { most: ms(opts.completedRetention.most), age: ms(opts.completedRetention.age) }
      : defaultCompletedRetention
    this.keepFailed = opts.failedRetention
      ? { most: ms(opts.failedRetention.most), age: ms(opts.failedRetention.age) }
      : defaultFailedRetention
  }

  /** @internal subscribes the wake channel (presence) and :control, then sweeps once, as Go start(). */
  async open(): Promise<void> {
    await this.host.listen([this.wakeChannel, this.control], this.onMessage)
    await this.tick()
  }

  /** Go handle: control and outcome messages, else a wake. */
  private readonly onMessage: Listener = (message, channel) => {
    if (channel === this.control) this.controlMessage(message)
    else if (channel.startsWith(this.donePrefix)) this.outcomes.message(channel.slice(this.donePrefix.length), message)
    else this.broadcast(message)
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

  /** @internal "fifo" or "prio": the kind t:<task> names. */
  kindOf(): Kind {
    return this.kind
  }

  /** @internal the record retention a finish of a completed (done) or failed job uses. */
  retention(done: boolean): Retention {
    return done ? this.keepCompleted : this.keepFailed
  }

  // ---- enqueue (Go Enqueue, EnqueueOnce; pushbatch.go, priority.go)

  /**
   * Stores payload and wakes idle consumers. A non-empty id is Go EnqueueOnce:
   * a repeat within the dedupe window stores nothing and still resolves true
   * (the script reply can't tell a repeat from a push that woke no one).
   * false: closed, or JSON Redis Lua can't decode (Go luaDecodable).
   * Overlapping calls of one object go as one script call (group commit),
   * in call order with cancelJob; a Redis error rejects every call of it.
   */
  enqueue(payload: string, id: string): Promise<boolean> {
    if (this.closed || !luaDecodable(payload)) return Promise.resolve(false)
    const op: Op = id === "" ? { op: "push", data: payload } : { op: "once", id, data: payload }
    return this.chain.do(op, bytes(payload))
  }

  /** Runs one chain batch: neighbours of one kind (group.ts). */
  private async runChain(batch: Op[]): Promise<boolean[]> {
    const pushes: string[] = []
    const once: Array<[string, string]> = []
    for (const o of batch) {
      if (o.op === "cancel") {
        if (this.closed) throw new Error("redisq: queue closed")
        return [await this.cancelNow(o.id)]
      }
      if (o.op === "push") pushes.push(o.data)
      else once.push([o.id, o.data])
    }
    if (this.closed) return refused(batch)
    return pushes.length > 0 ? this.pushBatch(pushes) : this.pushOnceBatch(once)
  }

  /** Go pushBatch: listPushWakeN for items, pushed in order. */
  private async pushBatch(items: string[]): Promise<boolean[]> {
    await run(this.host.client, "listPushWakeN", [this.base, this.k("idle"), this.k("stats")], [this.expiration, this.wakePrefix, ...items])
    return items.map(() => true)
  }

  /** Go pushOnceBatch: listPushOnceN for items, same outcome as one by one in order. */
  private async pushOnceBatch(items: Array<[string, string]>): Promise<boolean[]> {
    const keys = [this.base, this.k("idle"), this.k("stats"), this.k("cancelled"), this.k("jobs"), this.k("completed"), this.k("failed")]
    const args: Arg[] = [this.expiration, this.wakePrefix, this.window]
    for (const [id, data] of items) {
      keys.push(this.k("dedup:" + id))
      args.push(id, data)
    }
    await run(this.host.client, "listPushOnceN", keys, args)
    return items.map(() => true)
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
    return [this.keepFailed.most, this.keepFailed.age, this.donePrefix]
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
    const g = this.pauseGen
    let reply: unknown
    try {
      do reply = await run(this.host.client, script, this.popKeys(), args)
      while (reply === -1) // drop budget spent, nothing handed out: ackId still free
    } catch (error) {
      if (this.retryPop === null) this.retryPop = r
      this.idle = !this.pausedNow
      throw error
    }
    if (typeof reply !== "string") {
      // 0: paused (pausedOne); nil: empty, so not paused (the script joined :idle)
      this.observe(g, reply === 0)
      this.idle = !this.pausedNow
      return null
    }
    this.observe(g, false)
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
    const g = this.pauseGen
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
        this.observe(g, true)
        this.idle = false
        return { items: [], remaining: 0 }
      }
      this.observe(g, false) // the pause gate let it through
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
    this.idle = remaining === 0 && popped.length < slots && !this.pausedNow
    return { items, remaining }
  }

  // ---- settle (Go finishbatch.go: settleBatch, settleOne for a lone finish)

  /** Settles completed. Already settled, requeued or purged: true, no change (spec 6.3). */
  acknowledge(ackId: string): Promise<boolean> {
    return this.finish(ackId, "completed", "", "")
  }

  /**
   * acknowledge that keeps resultJson in the record ("result") and outcome,
   * bytes as given (Lua splices them raw). Not JSON: false, no change (Go
   * AcknowledgeResult).
   */
  acknowledgeResult(ackId: string, resultJson: string): Promise<boolean> {
    if (!validJSON(resultJson)) return Promise.resolve(false)
    return this.finish(ackId, "completed", "", resultJson)
  }

  /** Settles failed for good with reason; never requeues. */
  reject(ackId: string, reason: string): Promise<boolean> {
    return this.finish(ackId, "failed", reason, "")
  }

  /**
   * A job that stopped because it was cancelled: as reject (counted failed,
   * failed retention, never requeued), record and outcome state cancelled
   * with reason as the error (spec 6.14).
   */
  acknowledgeCancelled(ackId: string, reason: string): Promise<boolean> {
    return this.finish(ackId, "cancelled", reason, "")
  }

  /**
   * Go finish: overlapping finishes of one object go as one settleBatch call
   * (group commit); a Redis error rejects every finish of it.
   */
  private async finish(ackId: string, state: FinishState, reason: string, result: string): Promise<boolean> {
    if (this.closed) return false
    if (!(await this.finishes.do({ ackId, state, reason, result }, bytes(reason) + bytes(result)))) return false // -1: result not JSON
    this.claims.delete(ackId)
    return true
  }

  // ponytail: item hint "" everywhere (Lua decodes the item, cjson); Go passes
  // the envelope id it read at pop (itemHint), same records. Ceiling: one
  // cjson decode per finish on Redis, the JS side would parse each item twice.

  /** Go settle: settleBatch for batch, settleOne for a lone finish. Ok per finish: script code >= 0. */
  private async settle(batch: Finish[]): Promise<boolean[]> {
    if (batch.length === 1) return [await this.settleLone(batch[0]!)]
    const kc = this.keepCompleted
    const kf = this.keepFailed
    const args: Arg[] = [kc.most, kc.age, kf.most, kf.age, this.donePrefix]
    for (const f of batch) args.push(f.ackId, f.state, f.reason, f.result, "")
    const keys = [
      this.k("nacked"), this.k("timeouts"), this.k("started"), this.k("attempts"), this.k("stats"),
      this.k("jobs"), this.k("completed"), this.k("failed"), this.k("prio"), this.k("cancelled"),
    ]
    const res = (await run(this.host.client, "settleBatch", keys, args)) as number[]
    return batch.map((_, i) => (res[i] ?? -1) >= 0)
  }

  /** Go settleLone: settleOne, the trickle path. */
  private async settleLone(f: Finish): Promise<boolean> {
    const done = f.state === "completed"
    // a cancelled job is indexed, kept and counted as failed
    const keep = done ? this.keepCompleted : this.keepFailed
    const [mine, other] = done ? ["completed", "failed"] : ["failed", "completed"]
    const keys = [
      this.k("nacked"), this.k("timeouts"), this.k("started"), this.k("attempts"), this.k("stats"),
      this.k("jobs"), this.k(mine!), this.k(other!), this.k("cancelled"),
    ]
    if (this.kind === "prio") keys.push(this.k("prio"))
    const res = (await run(this.host.client, "settleOne", keys, [f.ackId, f.state, f.reason, f.result, "", keep.most, keep.age, this.donePrefix])) as number
    return res >= 0
  }

  /** @internal a store settled ackId (finishTask): no longer this object's claim. */
  unclaim(ackId: string): void {
    this.claims.delete(ackId)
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
        this.host.report(error) // a throwing listener must not kill the pub/sub reader
      }
    }
  }

  private markIdle(): void {
    if (!this.consumer) return
    this.idle = true
    this.host.client.sendCommand(["SADD", this.k("idle"), this.ackPrefix]).catch(this.host.report)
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
      const g = this.pauseGen
      const r = (await run(this.host.client, script, keys, [this.ackPrefix, this.hbt, sweepGap, this.wakePrefix, presenceGrace])) as number[]
      if (r[1] === 1 && this.hbt > 0 && this.beating) {
        this.beating = false
        this.host.report(new Error(`queue ${this.base}: taken for dead (heartbeat ran out, or pub/sub connection and sweep gone); its unacknowledged items may have been requeued to other consumers`))
      }
      // the sweep reads :paused each second: a lost control message costs at most that (spec 6.8)
      this.observe(g, r[2] === 1)
      if (r[0]! > 0) await this.wake(r[0]!)
      if (++this.ticks % 60 === 0) {
        void storeOf(this.host.scope)?.trimIndex() // gated to one per store per 50 s; reports its own errors
        // ponytail: a minute is fine against hour-long ages (Go same)
        await run(this.host.client, "trim", [this.k("jobs"), this.k("completed"), this.k("failed")], [
          this.keepCompleted.most, this.keepCompleted.age, this.keepFailed.most, this.keepFailed.age,
        ])
      }
    } finally {
      this.ticking = false
    }
  }

  /** @internal Go sweepOutcomes: re-reads watched jobs' records (lost messages). */
  sweepOutcomes(): Promise<void> {
    return this.closed ? Promise.resolve() : this.outcomes.sweep()
  }

  /** @internal Go nudge: pokes this consumer while items wait; rejoins idle when empty. */
  async nudge(): Promise<void> {
    if (this.closed || !this.consumer || this.nudging) return
    this.nudging = true
    try {
      const n = (await run(this.host.client, "nudge", [this.base, this.k("idle")], [this.lenCmd, this.ackPrefix, this.idle ? "1" : "0"])) as number
      if (n > 0) this.broadcast("enqueued")
    } finally {
      this.nudging = false
    }
  }

  // ---- outcomes (Go outcome.go, spec 6.13)

  /**
   * Calls fn once when job id completes, fails or is cancelled in any
   * process; a job whose record is still kept is reported even if it ended
   * before the call. The watch then ends by itself; cancel stops it early.
   * Empty id or closed queue: watches nothing. close drops watchers uncalled.
   */
  watchOutcome(id: string, fn: (outcome: JobOutcome) => void): () => void {
    return this.outcomes.watch(id, fn, false).cancel
  }

  /**
   * watchOutcome in two steps: fn hears only published outcomes until
   * catchUp, which reads the record as watchOutcome does. The core
   * subscribes before an enqueue with an id and catches up after it.
   */
  subscribeOutcome(id: string, fn: (outcome: JobOutcome) => void): { catchUp: () => void; cancel: () => void } {
    return this.outcomes.watch(id, fn, true)
  }

  // ---- cancel (Go cancel.go, spec 6.14)

  /**
   * Asks every process to cancel job id: a waiting job is dropped by the pop
   * that would hand it out (record and outcome cancelled), a running one is
   * announced to onCancel. JobEndedError when its record shows it ended. An
   * unknown id is marked too (24 h). FIFO: goes after this object's
   * earlier enqueue calls, still queued or in flight (one chain). Priority:
   * sent at once, as its pushes are.
   */
  async cancelJob(id: string): Promise<void> {
    if (id === "") throw new Error("redisq: empty job id")
    if (this.closed) throw new Error("redisq: queue closed")
    const live = this.kind === "prio" ? await this.cancelNow(id) : await this.chain.do({ op: "cancel", id }, 0)
    if (!live) throw new JobEndedError()
  }

  /** The cancelJob script; false: the job had ended. */
  private async cancelNow(id: string): Promise<boolean> {
    return (await run(this.host.client, "cancelJob", [this.k("jobs"), this.k("cancelled"), this.control], [id, cancelTTL])) !== 0
  }

  /**
   * Calls fn with the job ID of each cancel request on the queue, from any
   * process, until stop. A request whose mark is gone by the time it arrives
   * (the job finished or was re-added) is dropped; a lost message is not repeated.
   */
  onCancel(fn: (jobId: string) => void): () => void {
    this.cancelHooks.add(fn)
    return () => void this.cancelHooks.delete(fn)
  }

  /** Go cancelRequested: checks id's mark (stale message), then the hooks; a failed check calls them anyway. */
  private cancelRequested(id: string): void {
    if (id === "" || this.cancelHooks.size === 0) return
    run(this.host.client, "cancelLive", [this.k("cancelled")], [id]).then(
      (live) => live !== 0 && this.callCancel(id),
      (error: unknown) => {
        if (this.closed) return
        this.host.report(error)
        this.callCancel(id)
      },
    )
  }

  private callCancel(id: string): void {
    for (const fn of [...this.cancelHooks]) {
      try {
        fn(id)
      } catch (error) {
        this.host.report(error)
      }
    }
  }

  // ---- pause (Go pause.go, spec 6.7, 6.8)

  /**
   * Stops every consumer of the queue, in every process, taking items until
   * resume. Enqueue, ack, reject, requeues work as before. Idempotent: the
   * first pause time is kept.
   */
  async pause(): Promise<void> {
    if (this.closed) throw new Error("redisq: queue closed")
    await run(this.host.client, "pause", [this.k("paused"), this.control], [])
    this.pauseGen++
    this.setPaused(true)
  }

  /** Undoes pause and wakes idle consumers, as an enqueue does. Idempotent. */
  async resume(): Promise<void> {
    if (this.closed) throw new Error("redisq: queue closed")
    await run(this.host.client, "resume", [this.k("paused"), this.base, this.k("idle"), this.control], [this.wakePrefix, this.lenCmd])
    this.pauseGen++
    this.setPaused(false)
  }

  /** The pause as this object last saw it. No I/O. */
  paused(): boolean {
    return this.pausedNow
  }

  /**
   * Calls fn with the state each time this object sees it change (own pause
   * or resume, a pop or sweep, a control message), in order, until cancel.
   */
  onPauseChange(fn: (paused: boolean) => void): () => void {
    this.pauseHooks.add(fn)
    return () => void this.pauseHooks.delete(fn)
  }

  /**
   * Go control: messages are hints (spec 6.8). "resumed" is taken as is (a
   * wrong one costs one refused pop); "paused:" only re-reads the key, so a
   * forged one never stops this consumer; "cancel:<id>" goes to onCancel.
   * Unknown ones are ignored.
   */
  private controlMessage(message: string): void {
    if (message === "resumed") {
      this.pauseGen++
      this.setPaused(false)
    } else if (message.startsWith("paused:")) {
      const g = ++this.pauseGen
      this.host.client.sendCommand(["EXISTS", this.k("paused")]).then(
        (n) => this.pauseGen === g && this.setPaused((n as unknown) === 1),
        (error: unknown) => !this.closed && this.host.report(error),
      )
    } else if (message.startsWith("cancel:")) {
      this.cancelRequested(message.slice(7))
    }
  }

  /** Applies p, read by a call that went out at gen g, unless a pause, resume or control message came since. */
  private observe(g: number, p: boolean): void {
    // ponytail: a change landing between the read and the set still loses; the next pop or sweep (<= 1 s) corrects it (Go same)
    if (this.pauseGen === g) this.setPaused(p)
  }

  private setPaused(p: boolean): void {
    if (this.pausedNow === p) return
    this.pausedNow = p
    if (this.pauseKicked) return
    this.pauseKicked = true
    queueMicrotask(() => this.tellPause()) // off the caller: a hook may pop
  }

  /** Go pauseLoop: hooks hear the state when it differs from what they last heard; a resume also wakes this consumer. */
  private tellPause(): void {
    this.pauseKicked = false
    const now = this.pausedNow
    if (now === this.pauseTold || this.closed) return
    this.pauseTold = now
    for (const fn of [...this.pauseHooks]) {
      try {
        fn(now)
      } catch (error) {
        this.host.report(error)
      }
    }
    // a paused consumer is not in :idle, so the resume's wake skips it
    if (!now) this.broadcast("enqueued")
  }

  // ---- inspection (Go inspect.go, spec 7)

  /** Counts, totals and pause, read in one MULTI; the pause from Redis, not this object's view. */
  async queueStats(signal?: AbortSignal): Promise<QueueStats> {
    const r = await multi(this.host.client, [
      [this.lenCmd, this.base],
      ["HLEN", this.k("nacked")],
      ["ZCARD", this.k("completed")],
      ["ZCARD", this.k("failed")],
      ["HMGET", this.k("stats"), "submitted", "completed", "failed"],
      ["GET", this.k("paused")],
    ], signal)
    const [pending, processing, completed, failed] = r as number[]
    const t = (r[4] as Array<string | null>).map((v) => (v != null && /^\d+$/.test(v) ? Number(v) : 0))
    const at = r[5] as string | null
    const s: QueueStats = {
      counts: { pending: pending!, processing: processing!, completed: completed!, failed: failed! },
      totals: { submitted: t[0]!, completed: t[1]!, failed: t[2]! },
      paused: at != null,
    }
    if (at != null && /^-?\d+$/.test(at)) s.pausedAt = Number(at) // not an integer: no pausedAt (spec 7.1)
    return s
  }

  /**
   * Up to limit jobs in state, skipping offset: pending in hand-out order,
   * processing by ack ID, completed, failed and cancelled newest first. A
   * record that doesn't parse is left out. "waiting" (workflow only): an
   * empty page. "cancelled": the failed records with state cancelled (spec 7.2).
   */
  async jobs(state: JobState, offset: number, limit: number, signal?: AbortSignal): Promise<JobRecord[]> {
    switch (state) {
      case "pending":
      case "processing":
      case "completed":
      case "failed":
      case "cancelled":
        break
      case "waiting":
        return []
      default:
        throw new Error(`redisq: unknown job state ${JSON.stringify(state)}`)
    }
    // Go int64 page bounds; here whole numbers clamped to [0, 2^53 - 1] (Infinity: the rest of the list)
    limit = pageInt(limit)
    if (limit === 0) return []
    offset = pageInt(offset)
    if (state === "cancelled") return this.cancelledJobs(offset, limit, signal)
    const rows = await this.jobPage(state, offset, Math.min(offset + limit - 1, Number.MAX_SAFE_INTEGER), signal)
    if (state === "pending" || state === "processing") return rows.map((row) => rowJob(row, state))
    const out: JobRecord[] = []
    for (const rec of rows) {
      const j = typeof rec === "string" ? recordJob(rec) : null // null: trimmed between the two reads
      if (j) out.push(j)
    }
    return out
  }

  private async jobPage(state: JobState, start: number, stop: number, signal?: AbortSignal): Promise<unknown[]> {
    const keys = [this.base, this.k("nacked"), this.k("started"), this.k("attempts"), this.k("jobs"), this.k("completed"), this.k("failed")]
    return (await run(this.host.client, "jobs", keys, [state, start, stop, this.kind === "prio" ? "1" : "0"], { abortSignal: signal })) as unknown[]
  }

  /**
   * The failed records with state cancelled, newest first, the page taken
   * after the filter.
   * ponytail: scans :failed (no cancelled index, spec 7.2), at most 50 000
   * records per call; past that the page ends early.
   */
  private async cancelledJobs(offset: number, limit: number, signal?: AbortSignal): Promise<JobRecord[]> {
    const chunk = 500
    const out: JobRecord[] = []
    let skip = offset
    for (let start = 0; start < cancelScan && out.length < limit; start += chunk) {
      const rows = await this.jobPage("failed", start, start + chunk - 1, signal)
      for (const rec of rows) {
        const j = typeof rec === "string" ? recordJob(rec) : null
        if (j?.state !== "cancelled") continue
        if (skip > 0) skip--
        else if (out.push(j) === limit) break
      }
      if (rows.length < chunk) break
    }
    return out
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
    const ret = storeOf(this.host.scope)?.retention ?? defaultWFRetention // no store in this process: Go's default
    let ids: string[] = []
    // push targets per workflow ID, kept across tries: t: never changes
    const known = new Map<string, Array<[string, string]>>()
    for (let i = 0; i < wfTries + 1; i++) {
      const fresh = ids.filter((id) => (known.get(id)?.length ?? 0) === 0)
      const each = await targetsEach(c, fresh.map((id) => wfPrefix + "wf:" + id))
      fresh.forEach((id, j) => known.set(id, each[j]!))
      const { keys: qkeys, kinds } = targetKeys(ids.map((id) => known.get(id) ?? []))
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
    untrack(this)
    this.consumer = false
    const c = this.host.client
    // Go release: 3 s, reply wait included (node-redis rejectInFlight)
    const bound = { timeout: releaseTimeout, rejectInFlight: true }
    try {
      // Go leave(): best effort; a failure must not skip the release
      await c.sendCommand(["SREM", this.k("idle"), this.ackPrefix], bound).catch(this.host.report)
      if (this.ackSeq > 0n) {
        const script = this.kind === "prio" ? "zsetRelease" : "listRelease"
        const keys = [...this.requeueKeys(), this.k("heartbeats"), this.k("presence")]
        try {
          const n = (await run(c, script, keys, [this.ackPrefix], bound)) as number
          if (n > 0) await run(c, "wakeIdle", [this.k("idle")], [this.wakePrefix, n], bound).catch(this.host.report) // Go logs it
        } catch (error) {
          // client already closed: the heartbeat runs out instead (Go: ErrClosed returns nil)
          if (!(error instanceof ClientClosedError)) throw error
        }
      }
    } finally {
      this.listeners.length = 0
      this.claims.clear()
      this.pauseHooks.clear()
      this.cancelHooks.clear()
      // outcome watchers dropped without a call (Go outcomes.close)
      const channels = [this.wakeChannel, this.control, ...this.outcomes.close()]
      // Go Notification.Stop does not wait: a Redis outage must not hold close
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          this.host.unlisten(channels, this.onMessage).catch(() => {}), // subscriber already gone: nothing to drop
          new Promise((resolve) => {
            timer = setTimeout(resolve, releaseTimeout)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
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
    const c = this.host.client
    if (id === "") {
      await run(c, "zsetPushWake", keys, [payload, this.expiration, priority, this.wakePrefix])
    } else {
      const once = [...keys, this.k("cancelled"), this.k("jobs"), this.k("completed"), this.k("failed"), this.k("dedup:" + id)]
      await run(c, "zsetPushWakeOnce", once, [payload, this.expiration, priority, this.wakePrefix, id, this.window])
    }
    return true
  }
}

/** A jobs page bound: floored, NaN 0, within [0, 2^53 - 1]. */
function pageInt(n: number): number {
  return Number.isNaN(n) ? 0 : Math.min(Math.max(Math.floor(n), 0), Number.MAX_SAFE_INTEGER)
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
