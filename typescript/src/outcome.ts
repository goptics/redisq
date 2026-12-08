import type { JobOutcome, OutcomeState } from "@goptics/varmq"
import { isObject } from "./inspect.ts"
import type { Listener, QueueHost } from "./queue.ts"

// Job outcome (Go outcome.go, spec 6.13): settle scripts publish a finished
// job's outcome on <base>:done:<job id>. A watch subscribes that channel on
// the RedisQueues subscriber (first watcher of an id only), then reads the
// Job Record once the SUBSCRIBE is in, and again each sweep, for a job that
// ended before the subscribe or whose message was lost (a reconnect).

/** Go maxCatchUp: watched ids one sweep reads. */
const maxCatchUp = 500

interface Watch {
  fn: (outcome: JobOutcome) => void
  done: boolean // called or cancelled
  // a subscribeOutcome before its catchUp: takes only published outcomes, as a
  // record read then may be the id's earlier run, which the push has yet to clear
  early: boolean
}

const final = (s: unknown): s is OutcomeState => s === "completed" || s === "failed" || s === "cancelled"

/** One queue object's outcome watches by job id. */
export class Outcomes {
  private readonly host: QueueHost
  private readonly jobs: string
  private readonly prefix: string // <base>:done:
  private readonly listener: Listener
  private readonly byId = new Map<string, Set<Watch>>()
  private catching = new Set<string>() // ids the next flush reads
  private waits: Array<Promise<void>> = [] // their SUBSCRIBEs, which the read waits for
  private flushing = false
  private sweeping = false
  private closed = false

  constructor(host: QueueHost, jobs: string, prefix: string, listener: Listener) {
    this.host = host
    this.jobs = jobs
    this.prefix = prefix
    this.listener = listener
  }

  /** Adds fn as a watcher of id; early, see Watch. Empty id or closed: watches nothing. */
  watch(id: string, fn: (outcome: JobOutcome) => void, early: boolean): { catchUp: () => void; cancel: () => void } {
    if (id === "" || this.closed) return { catchUp: () => {}, cancel: () => {} }
    const w: Watch = { fn, done: false, early }
    let set = this.byId.get(id)
    if (!set) this.byId.set(id, (set = new Set()))
    set.add(w)
    // written in this tick, before a caller's enqueue that follows; a second
    // watcher gets the first one's SUBSCRIBE, still in flight or done
    // ponytail: one SUBSCRIBE per newly watched id (N commands, pipelined); Go coalesces concurrent watches into one
    const ready = this.host.listen([this.prefix + id], this.listener).catch((error: unknown) => this.fail(error)) // the sweep catches up
    if (!early) this.queueCatch(id, ready)
    return {
      catchUp: () => {
        if (!w.early || w.done) return
        w.early = false
        this.queueCatch(id, ready)
      },
      cancel: () => {
        if (w.done) return
        w.done = true
        this.unwatch(id, w)
      },
    }
  }

  /**
   * A message on <base>:done:<id>. One that isn't a final outcome is dropped;
   * the sweep reads the record instead.
   */
  message(id: string, payload: string): void {
    let o: unknown
    try {
      o = JSON.parse(payload)
    } catch {
      return
    }
    if (!isObject(o) || !final(o.state)) return
    const out: JobOutcome = { id, state: o.state }
    if (typeof o.error === "string" && o.error !== "") out.error = o.error
    if ("result" in o) out.result = o.result // decoded once; null is a real result
    this.deliver(id, out, null)
  }

  /** @internal Go sweepOutcomes: reads up to 500 watched ids' records, taking turns when there are more. */
  async sweep(): Promise<void> {
    if (this.sweeping || this.closed || this.byId.size === 0) return
    this.sweeping = true
    try {
      const ids = [...this.byId.keys()].slice(0, maxCatchUp)
      for (const id of ids) {
        // to the back: Go's random map order rotates a larger set, a Map's insertion order would not
        const set = this.byId.get(id)!
        this.byId.delete(id)
        this.byId.set(id, set)
      }
      await this.catchUp(ids)
    } finally {
      this.sweeping = false
    }
  }

  /** Drops every watcher without calling it; returns the channels to unsubscribe. */
  close(): string[] {
    this.closed = true
    const channels: string[] = []
    for (const [id, set] of this.byId) {
      for (const w of set) w.done = true
      channels.push(this.prefix + id)
    }
    this.byId.clear()
    return channels
  }

  private unwatch(id: string, w: Watch): void {
    const set = this.byId.get(id)
    if (!set?.delete(w) || set.size > 0) return
    this.byId.delete(id)
    this.unlisten(id)
  }

  private unlisten(id: string): void {
    this.host.unlisten([this.prefix + id], this.listener).catch((error: unknown) => this.fail(error))
  }

  /**
   * Go syncSub/flushSubs, catch-up half: the record reads of one tick go out
   * as one HMGET, once their SUBSCRIBEs are in.
   */
  private queueCatch(id: string, ready: Promise<void>): void {
    this.catching.add(id)
    this.waits.push(ready)
    if (this.flushing) return
    this.flushing = true
    queueMicrotask(() => {
      const ids = [...this.catching]
      const waits = this.waits
      this.catching = new Set()
      this.waits = []
      this.flushing = false
      Promise.all(waits)
        .then(() => this.catchUp(ids))
        .catch(this.host.report)
    })
  }

  /** Delivers the ids whose Job Record says they ended to the watches that take records when the read starts. */
  private async catchUp(ids: string[]): Promise<void> {
    if (ids.length === 0 || this.closed) return
    const takers = ids.map((id) => [...(this.byId.get(id) ?? [])].filter((w) => !w.early))
    let recs: Array<string | null>
    try {
      recs = (await this.host.client.sendCommand(["HMGET", this.jobs, ...ids])) as Array<string | null>
    } catch (error) {
      this.fail(error)
      return
    }
    recs.forEach((rec, i) => {
      const ws = takers[i]!
      if (typeof rec !== "string" || ws.length === 0) return
      const out = outcomeOf(ids[i]!, rec)
      if (out) this.deliver(ids[i]!, out, ws)
    })
  }

  /**
   * Ends the watches of id with out: all of them for a published outcome
   * (ws null), else those of ws still watching. Each fn runs once.
   */
  private deliver(id: string, out: JobOutcome, ws: Watch[] | null): void {
    const set = this.byId.get(id)
    if (!set) return
    const ended = ws === null ? [...set] : ws.filter((w) => set.has(w))
    for (const w of ended) set.delete(w)
    if (set.size === 0) {
      this.byId.delete(id)
      this.unlisten(id)
    }
    for (const w of ended) {
      if (w.done) continue
      w.done = true
      try {
        w.fn(out)
      } catch (error) {
        this.host.report(error)
      }
    }
  }

  private fail(error: unknown): void {
    if (!this.closed) this.host.report(error)
  }
}

/**
 * Go outcomeOf: Job Record rec of job id as its outcome: the state, the last
 * error's text, the result decoded. A cancelled record without errors
 * (dropped before it ran) gets error "cancelled", as its message.
 */
export function outcomeOf(id: string, rec: string): JobOutcome | null {
  let r: unknown
  try {
    r = JSON.parse(rec)
  } catch {
    return null
  }
  if (!isObject(r) || !final(r.state)) return null
  const out: JobOutcome = { id, state: r.state }
  if ("result" in r) out.result = r.result
  const errors = Array.isArray(r.errors) ? r.errors : []
  const last: unknown = errors[errors.length - 1]
  if (isObject(last) && typeof last.error === "string" && last.error !== "") out.error = last.error
  else if (errors.length === 0 && r.state === "cancelled") out.error = "cancelled"
  return out
}
