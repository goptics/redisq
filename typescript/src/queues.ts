import { createClient } from "@redis/client"
import { RedisPriorityQueue, RedisQueue, type Kind, type QueueHost, type QueueOptions } from "./queue.ts"
import { report, type Client } from "./script.ts"

export interface ConnectOptions {
  /** Scopes every key and channel: redisq:<ns>:fifo:{key}. Go WithNamespace. No '{' or '}'. */
  namespace?: string
}

export interface ClientOptions extends ConnectOptions {
  /** A connected node-redis client. Used, never closed here; its subscriber is a duplicate we own. */
  client: Client
}

const offlineQueue = 10_000 // commands held while reconnecting; more reject
const closeBound = 3_000
const connectBound = 10_000

/**
 * Redis storage of one server and namespace (Go redisq.New). Owns one
 * command client and one subscriber; runs every queue's sweep and nudge
 * on one 1 s timer.
 */
export class RedisQueues {
  private readonly client: Client
  private readonly sub: Client
  private readonly own: boolean
  private readonly prefix: string
  private readonly scope: string
  private readonly queues = new Set<RedisQueue>()
  private readonly host: QueueHost
  private timer: ReturnType<typeof setInterval> | null = null
  private closing: Promise<void> | null = null

  private constructor(client: Client, sub: Client, own: boolean, namespace: string, addr: string, db: number) {
    this.client = client
    this.sub = sub
    this.own = own
    this.prefix = namespace === "" ? "redisq:" : `redisq:${namespace}:`
    this.scope = `redisq:${addr}/${db}/${this.prefix}`
    this.host = { client, sub, scope: this.scope, forget: (q) => this.queues.delete(q) }
  }

  /** Connects to url (redis://host:port/db). Bad URL or unreachable Redis rejects here. */
  static connect(url: string, options?: ConnectOptions): Promise<RedisQueues>
  /** Uses an injected node-redis client. */
  static connect(options: ClientOptions): Promise<RedisQueues>
  static async connect(target: string | ClientOptions, options?: ConnectOptions): Promise<RedisQueues> {
    const opts = typeof target === "string" ? (options ?? {}) : target
    const ns = opts.namespace ?? ""
    if (/[{}]/.test(ns)) throw new Error(`redisq: namespace ${JSON.stringify(ns)} must not contain '{' or '}'`)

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
      return new RedisQueues(client, sub, false, ns, addr.addr, o.database ?? addr.db)
    }

    const at = urlAddr(target)
    const client = ownClient(target)
    const sub = ownClient(target)
    try {
      await client.connect()
      await sub.connect()
    } catch (error) {
      client.destroy()
      sub.destroy()
      throw error
    }
    return new RedisQueues(client, sub, true, ns, at.addr, at.db)
  }

  /** FIFO queue `name`. Resolves once its wake channel is subscribed (the sweep then sees this owner present). */
  async queue(name: string, options?: QueueOptions): Promise<RedisQueue> {
    return this.open(new RedisQueue(this.host, this.key("fifo", name), "fifo", options))
  }

  /** Priority queue `name`: lower priority first, FIFO within one. */
  async priorityQueue(name: string, options?: QueueOptions): Promise<RedisPriorityQueue> {
    return this.open(new RedisPriorityQueue(this.host, this.key("prio", name), "prio", options))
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
    } catch (error) {
      await q.close().catch(() => {})
      throw error
    }
    this.timer ??= setInterval(() => {
      for (const q of this.queues) {
        q.tick().catch(report)
        q.nudge().catch(report)
      }
    }, 1000)
    return q
  }

  /**
   * Stops the timer, closes every open queue (hands back its unacked items),
   * then closes the subscriber and, if ours, the client. Bounded: past 3 s
   * the connections are destroyed and it rejects. Idempotent. Rejects with a
   * queue's Redis error after the connections are closed.
   */
  close(): Promise<void> {
    this.closing ??= this.shut()
    return this.closing
  }

  private async shut(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const conns = this.own ? [this.sub, this.client] : [this.sub]
    const work = (async () => {
      const results = await Promise.allSettled([...this.queues].map((q) => q.close()))
      await Promise.all(conns.map((c) => c.close()))
      return results
    })()
    let bound: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      bound = setTimeout(() => resolve(null), closeBound)
    })
    const results = await Promise.race([work.catch(() => null), timeout])
    clearTimeout(bound)
    if (results === null) {
      // stalled or unreachable Redis: drop the connections; unacked items come back by heartbeat
      for (const c of conns) c.destroy()
      work.catch(() => {})
      throw new Error("redisq: close timed out; connections destroyed")
    }
    const failed = results.find((r) => r.status === "rejected")
    if (failed) throw (failed as PromiseRejectedResult).reason
  }
}

/** A client of ours: a failed first connect rejects (Go: one dial), later drops reconnect with backoff up to 512 ms. */
function ownClient(url: string): Client {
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
  const u = new URL(url)
  const db = Number(u.pathname.replace(/^\//, "") || "0")
  return { addr: `${u.hostname || "localhost"}:${u.port || "6379"}`, db: Number.isInteger(db) ? db : 0 }
}

/** Go Options.Addr: the socket path for a unix socket, else host:port. */
function socketAddr(s: { host?: string; port?: number; path?: string } | undefined): { addr: string; db: number } {
  return { addr: s?.path ?? `${s?.host ?? "localhost"}:${s?.port ?? 6379}`, db: 0 }
}
