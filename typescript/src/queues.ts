import { createClient } from "@redis/client"
import { decodeInstanceRecord, encodeInstanceRecord, reportInstances } from "@goptics/varmq"
import type { InstanceRecord, InstanceRegistry } from "@goptics/varmq"
import { RedisPriorityQueue, RedisQueue, type Kind, type Listener, type QueueHost, type QueueOptions } from "./queue.ts"
import { loadScripts, multi, run, type Client } from "./script.ts"
import { RedisWorkflowStore, fields, scored, track, type WorkflowStoreOptions } from "./workflow.ts"

export interface ConnectOptions {
  /** Scopes every key and channel: redisq:<ns>:fifo:{key}. Go WithNamespace. No '{' or '}'. */
  namespace?: string
  /**
   * Reports this process's Instance Record every this many ms (1_000 to
   * 60_000) through core reportInstances; close removes it. Go
   * WithInstanceReports. Call core setInstanceId first: read once, here.
   * One RedisQueues per namespace and process.
   */
  instanceReports?: number
  /** Gets every background error (sweep, wake, subscribe, client, hooks). Default console.error. */
  onError?: (error: Error) => void
}

/** An error sink: RedisQueues `onError`. */
export type Report = (error: unknown) => void

export interface ClientOptions extends ConnectOptions {
  /** A connected node-redis client. Used, never closed here; its subscriber is a duplicate we own. */
  client: Client
}

const offlineQueue = 10_000 // commands held while reconnecting; more reject
const closeBound = 3_000
const connectBound = 10_000
const pruneAfter = 300_000 // Go pruneAfterMS (spec 8.3)
const lagWarnGap = 60_000 // at most one event-loop lag warning a minute

interface Route {
  fns: Set<Listener>
  ready: Promise<void> // the channel's last SUBSCRIBE
  // off: not subscribed (new, or its SUBSCRIBE failed: node-redis then keeps
  // no record to resubscribe); resubscribe retries it each second
  state: "off" | "pending" | "on"
}

/**
 * Redis storage of one server and namespace (Go redisq.New). Owns one
 * command client and one subscriber; runs every queue's sweep and nudge
 * on one 1 s timer.
 */
export class RedisQueues implements InstanceRegistry {
  private readonly client: Client
  private readonly sub: Client
  private readonly own: boolean
  private readonly prefix: string
  private readonly scope: string
  private readonly queues = new Set<RedisQueue>()
  private readonly host: QueueHost
  private readonly report: Report
  private readonly routes = new Map<string, Route>() // subscribed channel -> its queue objects' listeners
  private timer: ReturnType<typeof setInterval> | null = null
  private closing: Promise<void> | null = null
  private reports: { stop: AbortController; done: Promise<void> } | null = null
  private wfStore: RedisWorkflowStore | null = null
  private lastRun = 0 // Date.now() at the last timer run
  private lagging = false
  private lagWarned = -Infinity

  private constructor(client: Client, sub: Client, own: boolean, namespace: string, addr: string, db: number, report: Report) {
    this.client = client
    this.sub = sub
    this.own = own
    this.report = report
    sub.on("ready", () => this.resubscribe())
    this.prefix = namespace === "" ? "redisq:" : `redisq:${namespace}:`
    this.scope = `redisq:${addr}/${db}/${this.prefix}`
    this.host = {
      client,
      scope: this.scope,
      report,
      listen: (channels, fn) => this.listen(channels, fn),
      unlisten: (channels, fn) => this.unlisten(channels, fn),
      forget: (q) => this.queues.delete(q),
    }
  }

  /** Connects to url (redis://host:port/db). Bad URL or unreachable Redis rejects here. */
  static connect(url: string, options?: ConnectOptions): Promise<RedisQueues>
  /** Uses an injected node-redis client. */
  static connect(options: ClientOptions): Promise<RedisQueues>
  static async connect(target: string | ClientOptions, options?: ConnectOptions): Promise<RedisQueues> {
    const opts = typeof target === "string" ? (options ?? {}) : target
    const ns = opts.namespace ?? ""
    if (/[{}]/.test(ns)) throw new Error(`redisq: namespace ${JSON.stringify(ns)} must not contain '{' or '}'`)
    const every = opts.instanceReports
    if (every !== undefined && (!Number.isInteger(every) || !(every >= 1000 && every <= 60_000))) {
      throw new Error(`redisq: instance report interval ${every} ms must be a whole number from 1_000 to 60_000`)
    }
    const onError = opts.onError ?? ((error: Error) => console.error("redisq:", error))
    const report: Report = (error) => {
      const e = error instanceof Error ? error : new Error(String(error))
      try {
        onError(e)
      } catch (thrown) {
        console.error("redisq: onError threw:", thrown, "on", e) // a throwing sink must not kill a timer or the pub/sub reader
      }
    }
    const start = async (qs: RedisQueues): Promise<RedisQueues> => {
      // EVALSHA finds every script from the first call: no NOSCRIPT, no EVAL resend out of call order
      await loadScripts(qs.client).catch(report) // not loaded: EVALSHA falls back to EVAL
      qs.client.on("ready", qs.reload) // a reconnect may be to a restarted Redis, cache empty
      if (every !== undefined) {
        const stop = new AbortController()
        qs.reports = { stop, done: reportInstances(qs, every, { signal: stop.signal }).catch(report) }
      }
      return qs
    }

    if (typeof target !== "string") {
      const client = target.client
      const sub = client.duplicate()
      sub.on("error", report)
      let bound: ReturnType<typeof setTimeout> | undefined
      try {
        // the duplicate keeps the owner's reconnect strategy: bound its first connect
        await Promise.race([
          sub.connect(),
          new Promise((_, reject) => {
            bound = setTimeout(() => reject(new Error("redisq: subscriber connect timed out")), connectBound)
          }),
        ])
      } catch (error) {
        sub.destroy()
        throw error
      } finally {
        clearTimeout(bound)
      }
      const o = client.options ?? {}
      const addr = o.url ? urlAddr(o.url) : socketAddr(o.socket as { host?: string; port?: number; path?: string } | undefined)
      return start(new RedisQueues(client, sub, false, ns, addr.addr, o.database ?? addr.db, report))
    }

    const at = urlAddr(target)
    const client = ownClient(target, report)
    const sub = ownClient(target, report)
    try {
      await client.connect()
      await sub.connect()
    } catch (error) {
      client.destroy()
      sub.destroy()
      throw error
    }
    return start(new RedisQueues(client, sub, true, ns, at.addr, at.db, report))
  }

  private readonly reload = (): void => void loadScripts(this.client).catch(this.report)

  /** FIFO queue `name`. Resolves once its wake channel is subscribed (the sweep then sees this owner present). */
  async queue(name: string, options?: QueueOptions): Promise<RedisQueue> {
    return this.open(new RedisQueue(this.host, this.key("fifo", name), "fifo", options))
  }

  /** Priority queue `name`: lower priority first, FIFO within one. */
  async priorityQueue(name: string, options?: QueueOptions): Promise<RedisPriorityQueue> {
    return this.open(new RedisPriorityQueue(this.host, this.key("prio", name), "prio", options))
  }

  /**
   * The workflow store of this Redis, database and namespace (Go
   * NewWorkflowStore), registered by scope so workers find it. One per scope
   * per process: another rejects with ScopeRegisteredError. Uses this
   * connection; close unregisters it.
   */
  async workflowStore(options?: WorkflowStoreOptions): Promise<RedisWorkflowStore> {
    if (this.closing) throw new Error("redisq: closed")
    const s = new RedisWorkflowStore(this.client, this.scope, this.prefix, this.report, options)
    s.register()
    this.wfStore = s
    return s
  }

  private key(kind: Kind, name: string): string {
    if (name === "" || /[{}]/.test(name)) throw new Error(`redisq: queue key ${JSON.stringify(name)} must be non-empty and free of '{' and '}'`)
    if (this.closing) throw new Error("redisq: closed")
    return `${this.prefix}${kind}:{${name}}`
  }

  private async open<Q extends RedisQueue>(q: Q): Promise<Q> {
    this.queues.add(q)
    try {
      await q.open()
      if (this.closing) throw new Error("redisq: closed")
      track(q)
    } catch (error) {
      await q.close().catch(() => {})
      throw error
    }
    this.timer ??= setInterval(() => {
      this.checkLag()
      this.resubscribe()
      // closed client (e.g. the app called quit first): Go stops on ErrClosed, no error flood
      if (!this.client.isOpen) return
      for (const q of this.queues) {
        q.tick().catch(this.report)
        q.nudge().catch(this.report)
        q.sweepOutcomes().catch(this.report)
      }
    }, 1000)
    return q
  }

  /**
   * The 1 s timer renews every heartbeat: a run late by over half the
   * shortest heartbeat timeout means the event loop stalls near the point
   * where other processes take this one for dead and run its jobs again.
   * Reports once per stall, at most once a minute. Date.now(): a wall-clock
   * step can warn once falsely; fake timers can drive it. Queues that hold no
   * heartbeat and no unsettled job (producer only) are ignored: nothing of
   * theirs can be taken.
   * @internal
   */
  checkLag(): void {
    const now = Date.now()
    const lag = this.lastRun === 0 ? 0 : now - this.lastRun - 1000
    this.lastRun = now
    let hb = Infinity
    for (const q of this.queues) if (q.holdsHeartbeat) hb = Math.min(hb, q.hbt * 1000)
    if (lag <= hb / 2) {
      this.lagging = false
      return
    }
    if (this.lagging || now - this.lagWarned < lagWarnGap) return
    this.lagging = true
    this.lagWarned = now
    this.report(
      new Error(
        `redisq: event loop blocked ${lag} ms, over half the heartbeat timeout (${hb} ms): other processes may take this one for dead and run its jobs again; move CPU work to worker_threads or raise heartbeatTimeout`,
      ),
    )
  }

  /**
   * Routes channels to fn on the one subscriber: SUBSCRIBE (literal, never
   * PSUBSCRIBE) for a channel no queue object listens to yet. Resolves once
   * every channel is subscribed.
   */
  private listen(channels: readonly string[], fn: Listener): Promise<void> {
    const routes: Route[] = []
    const off: string[] = []
    for (const ch of channels) {
      let r = this.routes.get(ch)
      if (!r) this.routes.set(ch, (r = { fns: new Set(), ready: Promise.resolve(), state: "off" }))
      r.fns.add(fn)
      routes.push(r)
      if (r.state === "off") off.push(ch) // new, or failed before: try now
    }
    if (off.length > 0) this.subscribe(off)
    return Promise.all(routes.map((r) => r.ready)).then(() => {})
  }

  /**
   * SUBSCRIBEs channels (routes off). One that fails stays routed and off:
   * resubscribe tries again (Go: go-redis keeps a failed channel and
   * resubscribes it). Rejections are the listen callers' to report.
   */
  private subscribe(channels: string[]): Promise<void> {
    const ready = this.sub.SUBSCRIBE(channels, this.dispatch)
    for (const ch of channels) {
      const r = this.routes.get(ch)!
      r.state = "pending"
      r.ready = ready
    }
    const settle = (state: Route["state"]) => () => {
      for (const ch of channels) {
        const r = this.routes.get(ch)
        if (r?.ready === ready) r.state = state
      }
    }
    ready.then(settle("on"), settle("off"))
    return ready
  }

  /** Retries the SUBSCRIBE of every route off: each second and on each subscriber (re)connect. */
  private resubscribe(): void {
    if (this.closing) return
    const off = [...this.routes].filter(([, r]) => r.state === "off").map(([ch]) => ch)
    if (off.length > 0) this.subscribe(off).catch(this.report)
  }

  /**
   * Stops routing channels to fn; UNSUBSCRIBEs a channel left with no
   * listener, unless never subscribed. One still pending goes too: the
   * UNSUBSCRIBE follows its SUBSCRIBE on the one connection.
   */
  private unlisten(channels: readonly string[], fn: Listener): Promise<void> {
    const gone: string[] = []
    for (const ch of channels) {
      const r = this.routes.get(ch)
      if (!r?.fns.delete(fn) || r.fns.size > 0) continue
      this.routes.delete(ch)
      if (r.state !== "off") gone.push(ch)
    }
    return gone.length > 0 ? this.sub.UNSUBSCRIBE(gone, this.dispatch) : Promise.resolve()
  }

  private readonly dispatch = (message: string, channel: string): void => {
    for (const fn of [...(this.routes.get(channel)?.fns ?? [])]) {
      try {
        fn(message, channel)
      } catch (error) {
        this.report(error) // a throwing listener must not kill the pub/sub reader
      }
    }
  }

  // ---- Instance Records (Go instances.go, spec 8)

  private instancesKey(): string {
    return this.prefix + "{instances}"
  }

  /** Writes r (snake_case, Go key order) and its report time from the Redis clock; prunes stale records. */
  async reportInstance(r: InstanceRecord, signal?: AbortSignal): Promise<void> {
    if (r.id === "") throw new Error("redisq: instance record needs a non-empty ID")
    const k = this.instancesKey()
    await run(this.client, "reportInstance", [k, k + ":beats"], [r.id, encodeInstanceRecord(r)], { abortSignal: signal })
  }

  async removeInstance(id: string, signal?: AbortSignal): Promise<void> {
    const k = this.instancesKey()
    await multi(this.client, [["HDEL", k, id], ["ZREM", k + ":beats", id]], signal)
  }

  /**
   * Every record reported in the last 5 minutes, oldest report first, with
   * beatAt and lost from the Redis clock (spec 8.5). Writes nothing.
   */
  async instances(signal?: AbortSignal): Promise<InstanceRecord[]> {
    const k = this.instancesKey()
    const [time, beats, recs] = await multi(this.client, [["TIME"], ["ZRANGE", k + ":beats", "0", "-1", "WITHSCORES"], ["HGETALL", k]], signal)
    const [sec, usec] = time as [string, string]
    const now = Number(sec) * 1000 + Math.floor(Number(usec) / 1000)
    const byId = fields(recs)
    const out: InstanceRecord[] = []
    for (const [id, beat] of scored(beats)) {
      const raw = byId.get(id)
      if (raw === undefined || beat < now - pruneAfter) continue // removed or pruned between writes, or due for pruning
      let r: InstanceRecord
      try {
        r = decodeInstanceRecord(raw)
      } catch {
        continue
      }
      out.push({ ...r, id, beatAt: beat, lost: beat < now - 3 * r.intervalMs })
    }
    return out
  }

  /**
   * Stops the timer, closes every open queue (hands back its unacked items),
   * stops instance reports (removes the record), then closes the subscriber
   * and, if ours, the client. Bounded: past 3 s
   * the connections are destroyed and it rejects. Idempotent. Rejects with a
   * queue's Redis error after the connections are closed.
   */
  close(): Promise<void> {
    this.closing ??= this.shut()
    return this.closing
  }

  private async shut(): Promise<void> {
    this.client.off("ready", this.reload)
    this.wfStore?.close()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const conns = this.own ? [this.sub, this.client] : [this.sub]
    const work = (async () => {
      const results = await Promise.allSettled([...this.queues].map((q) => q.close()))
      if (this.reports) {
        this.reports.stop.abort() // the reporter removes the record
        await this.reports.done
      }
      await Promise.all(conns.map((c) => c.close()))
      return results
    })()
    let bound: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      bound = setTimeout(() => resolve(null), closeBound)
    })
    const destroy = () => {
      for (const c of conns) {
        try {
          c.destroy()
        } catch {
          // closed already
        }
      }
    }
    let results: Awaited<typeof work> | null
    try {
      results = await Promise.race([work, timeout])
    } catch (error) {
      destroy() // a connection's close failed: drop what is left, keep its error
      throw error
    } finally {
      clearTimeout(bound)
    }
    if (results === null) {
      // stalled or unreachable Redis: drop the connections; unacked items come back by heartbeat
      destroy()
      work.catch(() => {})
      throw new Error("redisq: close timed out; connections destroyed")
    }
    const failed = results.find((r) => r.status === "rejected")
    if (failed) throw (failed as PromiseRejectedResult).reason
  }
}

/** A client of ours: a failed first connect rejects (Go: one dial), later drops reconnect with backoff up to 512 ms. */
function ownClient(url: string, report: Report): Client {
  let up = false
  const c: Client = createClient({
    url,
    commandsQueueMaxLength: offlineQueue,
    socket: { reconnectStrategy: (retries: number, cause: Error) => (up ? Math.min(8 * 2 ** retries, 512) : cause) },
  })
  c.on("error", report)
  c.once("ready", () => {
    up = true
  })
  return c
}

/** Go redis.ParseURL Addr and DB: host:port (defaults localhost:6379), db from the path. */
function urlAddr(url: string): { addr: string; db: number } {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error("redisq: invalid Redis URL") // no input, no cause: the URL may hold a password
  }
  const db = Number(u.pathname.replace(/^\//, "") || "0")
  return { addr: `${u.hostname || "localhost"}:${u.port || "6379"}`, db: Number.isInteger(db) ? db : 0 }
}

/** Go Options.Addr: the socket path for a unix socket, else host:port. */
function socketAddr(s: { host?: string; port?: number; path?: string } | undefined): { addr: string; db: number } {
  return { addr: s?.path ?? `${s?.host ?? "localhost"}:${s?.port ?? 6379}`, db: 0 }
}
