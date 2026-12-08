import {
  DepFailedError,
  NoResultError,
  ResultTooLargeError,
  ScopeMismatchError,
  WorkflowExistsError,
  WorkflowNotFoundError,
  lookupWorkflowStore,
  registerWorkflowStore,
  unregisterWorkflowStore,
} from "@goptics/varmq"
import type {
  JobState,
  TaskEnd,
  TaskRecord,
  WorkflowCounter,
  WorkflowInspector,
  WorkflowKey,
  WorkflowKeyLister,
  WorkflowPlan,
  WorkflowRecord,
  WorkflowState,
  WorkflowStore,
} from "@goptics/varmq"
import { validJSON } from "./inspect.ts"
import { defaultCompletedRetention, defaultFailedRetention, type Retention, type RedisQueue } from "./queue.ts"
import type { Report } from "./queues.ts"
import { multi, run, type Client } from "./script.ts"

// Workflows (spec redis-storage.md 6.9 to 6.12, 7.3), Go workflow.go. One
// hash redisq:[<ns>:]wf:<id> per workflow, an entry in wf:index and one in
// wf:index:states. Every script is Go's (scripts.gen.ts); this file is the
// caller glue: KEYS/ARGV, t:<task> bytes, reread loop, listing, heal, trim.

export interface WorkflowStoreOptions {
  /** Caps a task result at n UTF-8 bytes (default 64 KiB); bigger fails the task. Go WithWorkflowResultLimit. */
  resultLimit?: number
  /** How long an ended workflow is kept, ms (default 7 days). Go WithWorkflowRetention. */
  retention?: number
}

// Go workflow.go constants
/** @internal Go defaultWFRetention, 7 days in ms. Own literal: queue.ts import cycle, no value read at load. */
export const defaultWFRetention = 7 * 24 * 3_600_000
const defaultResultLimit = 64 << 10
const maxWorkflowsScan = 10_000
const listChunk = 200
/** @internal Go wfTries: reads of a workflow's push targets before giving up. */
export const wfTries = 3
const healGap = 30_000
const trimGap = 50_000
const trimMost = 1000

/** Workflow states in score order: the states ZSET score is index + 1 (Go wfStates). */
const wfStates: WorkflowState[] = ["running", "completed", "failed", "compensating", "compensated", "compensation_failed", "cancelled"]

const validName = (s: string, n: number): boolean => s.length >= 1 && s.length <= n && /^[A-Za-z0-9_.-]+$/.test(s)
const validWorkflowId = (id: string): boolean => validName(id, 128) && id !== "index"
const validTaskName = (n: string): boolean => validName(n, 64)

/** JSON.stringify of a string as Go encoding/json writes it: <, >, &, U+2028/9 escaped. */
function goStr(s: string): string {
  return JSON.stringify(s).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
}

const goStrs = (a: readonly string[]): string => `[${a.map(goStr).join(",")}]`

/**
 * t:<task> bytes, Go taskDef + undoDef splice (spec 1.2, 1.10.1): Go key
 * order, no whitespace, arrays never null, the undo envelope spliced raw
 * last. wfFinish cuts the envelope by offset: never JSON.stringify it.
 */
export function taskDef(
  t: { queue: string; kind: string; priority: number; deps: readonly string[]; dependents: readonly string[]; always: boolean; jobId: string },
  undo?: { queue: string; kind: string; jobId: string; item: string },
): string {
  const def =
    `{"queue":${goStr(t.queue)},"kind":${goStr(t.kind)},"priority":${JSON.stringify(t.priority)},` +
    `"deps":${goStrs(t.deps)},"dependents":${goStrs(t.dependents)},"always":${t.always},"job_id":${goStr(t.jobId)}`
  if (!undo) return def + "}"
  return def + `,"undo":{"queue":${goStr(undo.queue)},"kind":${goStr(undo.kind)},"job_id":${goStr(undo.jobId)},"item":${undo.item}}}`
}

// ---- live queue objects (Go liveQueues): a store settles with the retention of this process's open object

const live = new Map<string, Set<RedisQueue>>()
const liveKey = (scope: string, base: string) => scope + "\n" + base

/** @internal adds q (open) to the live map until untrack. */
export function track(q: RedisQueue): void {
  const k = liveKey(q.scopeId(), q.queueId())
  let s = live.get(k)
  if (!s) live.set(k, (s = new Set()))
  s.add(q)
}

/** @internal */
export function untrack(q: RedisQueue): void {
  const k = liveKey(q.scopeId(), q.queueId())
  const s = live.get(k)
  if (s?.delete(q) && s.size === 0) live.delete(k)
}

/** Drops ackId, settled by a store, from the claims of the live objects of base (its owner holds it; Set.delete elsewhere is a no-op). */
function unclaim(scope: string, base: string, ackId: string): void {
  for (const q of live.get(liveKey(scope, base)) ?? []) q.unclaim(ackId)
}

function liveQueue(scope: string, base: string): RedisQueue | undefined {
  for (const q of live.get(liveKey(scope, base)) ?? []) return q
  return undefined
}

/** @internal the redisq store registered for scope in this process (Go Queue.store). */
export function storeOf(scope: string): RedisWorkflowStore | undefined {
  const s = lookupWorkflowStore(scope)
  return s instanceof RedisWorkflowStore ? s : undefined
}

// ---- push targets (Go wfTargetsEach, mergeTargets, targetKeys)

type Target = [base: string, kind: string]

/** @internal push-target queues of each workflow hash, one round trip (node-redis pipelines one tick). */
export async function targetsEach(c: Client, keys: readonly string[]): Promise<Target[][]> {
  const each = (await Promise.all(keys.map((k) => run(c, "wfTargets", [k], [])))) as string[][]
  return each.map((r) => {
    const ts: Target[] = []
    for (let i = 0; i + 1 < r.length; i += 2) ts.push([r[i]!, r[i + 1]!])
    return ts
  })
}

/** @internal merged targets' keys (base, :stats, :idle, prio :seq) and kind letters. */
export function targetKeys(each: readonly Target[][]): { keys: string[]; kinds: string } {
  const seen = new Set<string>()
  const keys: string[] = []
  let kinds = ""
  for (const ts of each) {
    for (const [b, kind] of ts) {
      if (seen.has(b)) continue
      seen.add(b)
      keys.push(b, b + ":stats", b + ":idle")
      if (kind === "prio") keys.push(b + ":seq")
      kinds += kind[0]
    }
  }
  return { keys, kinds }
}

const reread = new Error("redisq: workflow changed while reading its queues")

/** Runs fn up to wfTries times while it returns the reread marker (Go reread). */
async function retry<T>(fn: () => Promise<T | typeof reread>): Promise<T> {
  for (let i = 0; i < wfTries; i++) {
    const v = await fn()
    if (v !== reread) return v as T
  }
  throw reread
}

interface Meta {
  state?: WorkflowState
  created_at?: number
  finished_at?: number
  undo_on_cancel?: boolean
  tasks?: string[]
}

/**
 * Workflow store of one Redis and namespace (a scope): every queue of the
 * scope shares it (Go WorkflowStore). Make it with RedisQueues.workflowStore;
 * it registers itself by scope, so workers find it.
 */
export class RedisWorkflowStore implements WorkflowStore, WorkflowInspector, WorkflowKeyLister, WorkflowCounter {
  readonly resultLimit: number
  readonly retention: number
  private readonly client: Client
  private readonly scope: string
  private readonly prefix: string
  private readonly report: Report
  private trimFrom = 0 // trimIndex's offset past old entries still live
  private trimming = false
  private trimmedAt = 0
  private healing = false
  private healedAt = 0

  /** @internal use RedisQueues.workflowStore */
  constructor(client: Client, scope: string, prefix: string, report: Report, opts: WorkflowStoreOptions = {}) {
    const limit = opts.resultLimit ?? defaultResultLimit
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error(`redisq: workflow result limit ${limit} must be a whole number of bytes above 0`)
    const ret = opts.retention ?? defaultWFRetention
    if (!Number.isSafeInteger(ret) || ret <= 0) throw new Error(`redisq: workflow retention ${ret} must be a whole number of ms above 0`)
    this.client = client
    this.scope = scope
    this.prefix = prefix
    this.report = report
    this.resultLimit = limit
    this.retention = ret
  }

  /** @internal registers (ScopeRegisteredError when the scope has another store). */
  register(): void {
    registerWorkflowStore(this)
  }

  /** Unregisters the store; its scope can take another. RedisQueues.close calls it. */
  close(): void {
    unregisterWorkflowStore(this)
  }

  scopeId(): string {
    return this.scope
  }

  private key(id: string): string {
    return this.prefix + "wf:" + id
  }

  private get indexKey(): string {
    return this.prefix + "wf:index"
  }

  private get statesKey(): string {
    return this.prefix + "wf:index:states"
  }

  // ---- submit (spec 6.9)

  /** Stores plan p and pushes its roots. Same id and hash: success; another hash: WorkflowExistsError. */
  async submit(p: WorkflowPlan, signal?: AbortSignal): Promise<void> {
    if (p.tasks.length === 0) throw new Error(`varmq: workflow ${p.id} has no tasks`)
    if (!validWorkflowId(p.id)) throw new Error(`varmq: invalid workflow id ${JSON.stringify(p.id)}`)
    const dependents = new Map<string, string[]>()
    for (const tp of p.tasks) {
      if (!validTaskName(tp.name)) throw new Error(`varmq: invalid task name ${JSON.stringify(tp.name)}`)
      for (const d of tp.deps) {
        let a = dependents.get(d)
        if (!a) dependents.set(d, (a = []))
        a.push(tp.name)
      }
    }

    const fields: Array<string | number> = []
    const pushes: Array<string | number> = []
    const keys: string[] = []
    let kinds = ""
    const roots = new Set<string>()
    for (const tp of p.tasks) {
      const q = this.planQueue(tp.name, tp.queueId, tp.queue, tp.item)
      let u: { queue: string; kind: string; jobId: string; item: string } | undefined
      if (tp.undo) {
        const uq = this.planQueue(tp.name + " undo", tp.undo.queueId, tp.undo.queue, tp.undo.item)
        u = { queue: uq.base, kind: uq.kind, jobId: tp.undo.jobId, item: uq.item }
      }
      const def = taskDef(
        { queue: q.base, kind: q.kind, priority: tp.priority, deps: tp.deps, dependents: dependents.get(tp.name) ?? [], always: tp.always, jobId: tp.jobId },
        u,
      )
      fields.push("t:" + tp.name, def)
      if (tp.deps.length > 0) {
        fields.push("s:" + tp.name, "waiting", "n:" + tp.name, tp.deps.length, "i:" + tp.name, q.item)
        continue
      }
      fields.push("s:" + tp.name, "pending")
      pushes.push(q.base, tp.priority, q.item)
      if (!roots.has(q.base)) {
        roots.add(q.base)
        keys.push(q.base, q.base + ":stats", q.base + ":idle")
        if (q.kind === "prio") keys.push(q.base + ":seq")
        kinds += q.kind[0]
      }
    }

    const names = goStrs(p.tasks.map((t) => t.name))
    const args = [kinds, p.id, p.hash, String(p.failFast), String(p.undoOnCancel), names, fields.length / 2, ...fields, ...pushes]
    const n = await run(this.client, "wfSubmit", [this.key(p.id), this.indexKey, this.statesKey, ...keys], args, { abortSignal: signal })
    if (n === 0) throw new WorkflowExistsError(p.id)
    if (n === 2) throw new Error(`varmq: workflow ${p.id}: an item Redis's cjson can't decode (nesting over 1000 or a lone surrogate escape)`)
  }

  /** Go planQueue: the redisq queue of a task or undo, in this scope, and its envelope. */
  private planQueue(name: string, queueId: string, queue: unknown, item: unknown): { base: string; kind: string; item: string } {
    const q = queue as Partial<RedisQueue> | undefined
    if (typeof q?.queueId !== "function" || typeof q.scopeId !== "function" || typeof q.kindOf !== "function" || q.scopeId() !== this.scope) {
      throw new ScopeMismatchError(`task ${JSON.stringify(name)} queue ${queueId} is not in redisq scope ${this.scope}`)
    }
    const base = q.queueId()
    if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(base)) {
      throw new Error(`varmq: task ${JSON.stringify(name)}: queue key ${JSON.stringify(base)} is not valid UTF-8`)
    }
    if ((q.expiration ?? 0) > 0) {
      // pushes don't renew it: an expired task strands its workflow
      throw new Error(`varmq: task ${JSON.stringify(name)}: queue ${queueId} has an expiration (SetExpiration)`)
    }
    if (typeof item !== "string" || item[0] !== "{" || !validJSON(item)) {
      throw new Error(`varmq: task ${JSON.stringify(name)}: item is not a JSON envelope`)
    }
    return { base, kind: q.kindOf(), item }
  }

  // ---- finishTask (spec 6.10)

  /**
   * Settles ackId on queueId and applies the end to its workflow in one step;
   * pushed are the queue IDs it pushed into, or every push-target queue when
   * the item had ended already. A gone workflow, or an end that does not name
   * this queue's task, settles the item: ok, no IDs. A completed result over
   * resultLimit fails the task; one that is not JSON is dropped. Errors go to
   * onError and return ok false (Go logs).
   */
  async finishTask(queueId: string, ackId: string, e: TaskEnd): Promise<{ pushed: string[]; ok: boolean }> {
    const where = `${e.workflow}/${e.task}`
    const q = this.queueOf(queueId)
    if (typeof q === "string") {
      this.report(new Error(`redisq: finish task ${where}: ${q}`))
      return { pushed: [], ok: false }
    }
    let outcome = e.outcome
    let state = "completed"
    let reason = e.reason ?? ""
    let result = e.result ?? ""
    switch (outcome) {
      case "completed":
        reason = ""
        if (e.undo) result = ""
        else if (Buffer.byteLength(result) > this.resultLimit) {
          outcome = "failed"
          state = "failed"
          reason = new ResultTooLargeError().message
          result = ""
        } else if (result !== "" && !validJSON(result)) result = ""
        break
      case "failed":
      case "cancelled":
        state = "failed"
        result = ""
        break
      default:
        this.report(new Error(`redisq: task ${where}: unknown outcome ${JSON.stringify(outcome)}`))
        return { pushed: [], ok: false }
    }

    // ponytail: settles on the store's connection; Go uses the live queue object's (same Redis, same scope)
    // Go finishArgs: settleFn's KEYS[1..10], ARGV[1..7]
    const done = state === "completed"
    const keep = q.keep(done)
    const k = (s: string) => q.base + ":" + s
    const [mine, other] = done ? ["completed", "failed"] : ["failed", "completed"]
    const settle = [k("nacked"), k("timeouts"), k("started"), k("attempts"), k("stats"), k("jobs"), k(mine!), k(other!), k("prio"), k("cancelled")]
    const args = [ackId, state, reason, keep.most, keep.age, result, k("done:")]
    try {
      if (!validWorkflowId(e.workflow) || !validTaskName(e.task)) {
        // settled as a plain job (Go q.finish)
        const ok = ((await run(this.client, "finish", settle, args)) as number) >= 0
        if (ok) unclaim(this.scope, q.base, ackId)
        return { pushed: [], ok }
      }
      const wfKey = this.key(e.workflow)
      const pushed = await retry(async () => {
        const t = targetKeys(await targetsEach(this.client, [wfKey]))
        const r = (await run(this.client, "wfFinish", [...settle, wfKey, this.statesKey, ...t.keys], [
          ...args, t.kinds, e.task, e.undo ? "1" : "0", outcome, this.retention, q.base, e.workflow,
        ])) as Array<number | string>
        return r[0] === 2 ? reread : (r.slice(1) as string[])
      })
      unclaim(this.scope, q.base, ackId)
      return { pushed, ok: true }
    } catch (error) {
      this.report(new Error(`redisq: finishing workflow ${e.workflow} task ${e.task}: ${(error as Error).message}`, { cause: error }))
      return { pushed: [], ok: false }
    }
  }

  /** Go WorkflowStore.queue: queueId's base key and retention (the live object's, else Go defaults); a string is the error. */
  private queueOf(id: string): { base: string; keep: (done: boolean) => Retention } | string {
    const lq = liveQueue(this.scope, id)
    if (lq) return { base: id, keep: (done) => lq.retention(done) }
    const kind = id.startsWith(this.prefix) ? id.slice(this.prefix.length) : ""
    if (
      kind.length < 8 || kind[4] !== ":" || kind[5] !== "{" || !kind.endsWith("}") ||
      /[{}]/.test(kind.slice(6, -1)) || (kind.slice(0, 4) !== "fifo" && kind.slice(0, 4) !== "prio")
    ) {
      return `queue ${JSON.stringify(id)} is not a queue of scope ${this.scope}`
    }
    return { base: id, keep: (done) => (done ? defaultCompletedRetention : defaultFailedRetention) }
  }

  // ---- cancel, runnable, results (spec 6.11, 6.12)

  /** Cancels workflow id: waiting tasks now, queued ones at their pre-run check. undo undefined keeps the plan's. */
  async cancel(id: string, undo?: boolean, signal?: AbortSignal): Promise<void> {
    if (!validWorkflowId(id)) throw new WorkflowNotFoundError(id)
    const u = undo === undefined ? "" : undo ? "1" : "0"
    const key = this.key(id)
    await retry(async () => {
      const t = targetKeys(await targetsEach(this.client, [key]))
      const r = (await run(this.client, "wfCancel", [key, this.statesKey, ...t.keys], [t.kinds, u, this.retention, id], { abortSignal: signal })) as number[]
      if (r[0] === 0) throw new WorkflowNotFoundError(id)
      if (r[0] === 2) return reread
      if (r[0] === 3) throw new Error(`redisq: workflow ${id} is unreadable (a field cjson can't decode)`)
      return true
    })
  }

  /** The pre-run check; a yes stamps the task's (undo: the undo's) start. */
  async runnable(workflowId: string, task: string, undo: boolean): Promise<boolean> {
    if (!validWorkflowId(workflowId)) throw new WorkflowNotFoundError(workflowId)
    if (!validTaskName(task)) task = "" // no such field: not runnable, after the not-found check
    const n = await run(this.client, "wfRunnable", [this.key(workflowId)], [task, undo ? "1" : "0"])
    if (n === 0) throw new WorkflowNotFoundError(workflowId)
    if (n === 3) throw new Error(`redisq: workflow ${workflowId} is unreadable (a field cjson can't decode)`)
    return n === 2
  }

  /** task's stored result JSON: DepFailedError when it failed or was cancelled, NoResultError when none or not ended. */
  async depResult(workflowId: string, task: string): Promise<string> {
    if (!validWorkflowId(workflowId)) throw new WorkflowNotFoundError(workflowId)
    const [meta, s, r] = (await this.client.sendCommand(["HMGET", this.key(workflowId), "meta", "s:" + task, "r:" + task])) as Array<string | null>
    if (meta == null) throw new WorkflowNotFoundError(workflowId)
    JSON.parse(meta) // Go: an unreadable meta is an error
    if (s === "failed" || s === "cancelled") throw new DepFailedError()
    if (s === "completed" && r) return r
    throw new NoResultError()
  }

  // ---- reading (spec 7.3)

  /** Workflow id (HGETALL). */
  async record(id: string, signal?: AbortSignal): Promise<WorkflowRecord> {
    if (!validWorkflowId(id)) throw new WorkflowNotFoundError(id)
    return recordOf(id, fields(await this.client.sendCommand(["HGETALL", this.key(id)], { abortSignal: signal })))
  }

  /** Up to limit workflows in state ("" any), newest first then by id, skipping offset. */
  async workflows(state: WorkflowState | "", offset: number, limit: number): Promise<WorkflowRecord[]> {
    const keys = await this.workflowKeys(state, offset, limit)
    const hs = await Promise.all(keys.map((k) => this.client.sendCommand(["HGETALL", this.key(k.id)])))
    const out: WorkflowRecord[] = []
    keys.forEach((k, i) => {
      try {
        out.push(recordOf(k.id, fields(hs[i])))
      } catch {
        // expired or broken since the listing
      }
    })
    return out
  }

  /**
   * workflows without the records: pages wf:index from the client by score
   * cursor, 200 a round trip, then their meta. A state filter reads at most
   * 10_000 + limit entries. Ties of the last created_at are read too, so they
   * sort by id (Go WorkflowKeys).
   */
  async workflowKeys(state: WorkflowState | "", offset: number, limit: number): Promise<WorkflowKey[]> {
    offset = Math.max(0, Math.floor(offset) || 0)
    limit = Math.max(0, Math.floor(limit) || 0)
    const want = offset + limit
    const out: WorkflowKey[] = []
    const seen = new Set<string>()
    let top = "+inf"
    let ties = 0
    let scanned = 0
    for (;;) {
      const zs = scored(await this.client.sendCommand(["ZREVRANGEBYSCORE", this.indexKey, top, "-inf", "WITHSCORES", "LIMIT", String(ties), String(listChunk)]))
      const metas = (await Promise.all(zs.map(([id]) => this.client.sendCommand(["HGET", this.key(id), "meta"])))) as unknown as Array<string | null>
      for (let i = 0; i < zs.length; i++) {
        if (state !== "" && scanned - limit >= maxWorkflowsScan) return page(out, offset, want)
        scanned++
        const [id, score] = zs[i]!
        if (seen.has(id)) continue
        seen.add(id)
        const k: WorkflowKey = { id, createdAt: Math.trunc(score) }
        if (out.length >= want && (want === 0 || k.createdAt !== out[out.length - 1]!.createdAt)) return page(out, offset, want)
        let m: Meta
        try {
          m = JSON.parse(metas[i] ?? "") as Meta
        } catch {
          continue // expired before a trim
        }
        if (state === "" || m?.state === state) out.push(k)
      }
      if (zs.length < listChunk) return page(out, offset, want)
      const last = zs[zs.length - 1]![1]
      let n = 0
      for (let i = zs.length - 1; i >= 0 && zs[i]![1] === last; i--) n++
      const next = String(last)
      if (next === top) ties += n
      else {
        top = next
        ties = n
      }
    }
  }

  /**
   * Workflows per state, every state present: ZCOUNT of the states ZSET. When
   * its size differs from wf:index's, heals it first (at most once per 30 s
   * per store); a gated call answers what it read (Go WorkflowCounts).
   */
  async workflowCounts(): Promise<Partial<Record<WorkflowState, number>>> {
    for (let heal = true; ; heal = false) {
      const cmds = [["ZCARD", this.indexKey], ["ZCARD", this.statesKey], ...wfStates.map((_, i) => ["ZCOUNT", this.statesKey, String(i + 1), String(i + 1)])]
      const r = (await multi(this.client, cmds)) as number[]
      if (heal && r[0] !== r[1] && (await this.healStates())) continue
      const out: Partial<Record<WorkflowState, number>> = {}
      wfStates.forEach((st, i) => (out[st] = r[i + 2]!))
      return out
    }
  }

  /**
   * Go healStates: every wf:index entry gets its hash's state, then states
   * entries without an index entry go; chunked by ZSCAN, each chunk one
   * script. Gated: one at a time, at most one per 30 s; a gated call heals
   * nothing and returns false.
   * ponytail: walks both ZSETs per heal (fine to ~1e5 workflows); gate per
   * process (Go same).
   */
  private async healStates(): Promise<boolean> {
    if (this.healing) return false
    const now = Date.now()
    if (now - this.healedAt < healGap) return false
    this.healing = true
    this.healedAt = now
    try {
      for (const zset of [this.indexKey, this.statesKey]) {
        let cursor = "0"
        do {
          const [next, flat] = (await this.client.sendCommand(["ZSCAN", zset, cursor, "COUNT", String(listChunk)])) as [string, string[]]
          cursor = String(next)
          const keys = [this.indexKey, this.statesKey]
          const ids: string[] = []
          const bad: string[] = []
          for (let i = 0; i < flat.length; i += 2) {
            const id = String(flat[i])
            if (!validWorkflowId(id)) bad.push(id)
            else {
              keys.push(this.key(id))
              ids.push(id)
            }
          }
          if (bad.length > 0 && zset === this.statesKey) await this.client.sendCommand(["ZREM", zset, ...bad])
          if (ids.length > 0) await run(this.client, "wfHeal", keys, ids)
        } while (cursor !== "0")
      }
      return true
    } finally {
      this.healing = false
    }
  }

  /**
   * @internal Go trimIndex: drops index entries older than the retention
   * whose hash is gone, up to 1000 per call, at most once per 50 s; old
   * entries still live are stepped over. Every queue's sweep calls it each
   * minute. Errors go to onError; never rejects.
   */
  async trimIndex(): Promise<void> {
    const now = Date.now()
    if (now - this.trimmedAt < trimGap || this.trimming) return
    this.trimming = true
    this.trimmedAt = now
    try {
      const cut = String(now - this.retention)
      const from = this.trimFrom
      const old = (await this.client.sendCommand(["ZRANGEBYSCORE", this.indexKey, "-inf", cut, "LIMIT", String(from), String(trimMost)])) as string[]
      let n = 0
      if (old.length > 0) {
        n = (await run(this.client, "wfTrim", [this.indexKey, this.statesKey, ...old.map((id) => this.key(id))], [...old, cut])) as number
      }
      this.trimFrom = old.length < trimMost ? 0 : from + old.length - n // reached the end: start over next time
    } catch (error) {
      this.report(new Error(`redisq: trimming workflow index: ${(error as Error).message}`, { cause: error }))
    } finally {
      this.trimming = false
    }
  }
}

/** Go recordOf: the WorkflowRecord of hash h (spec 7.3); absent fields stay absent. */
function recordOf(id: string, h: Map<string, string>): WorkflowRecord {
  const raw = h.get("meta")
  if (!raw) throw new WorkflowNotFoundError(id)
  const m = JSON.parse(raw) as Meta
  const r: WorkflowRecord = { id, state: m.state!, createdAt: m.created_at ?? 0, undoOnCancel: m.undo_on_cancel === true, tasks: [] }
  if (m.finished_at) r.finishedAt = m.finished_at
  for (const name of m.tasks ?? []) {
    let t: { queue?: string; job_id?: string; deps?: string[]; always?: boolean; undo?: { queue?: string; job_id?: string } | null } = {}
    try {
      t = JSON.parse(h.get("t:" + name) ?? "") ?? {}
    } catch {
      // Go ignores it: an empty task definition
    }
    const tr: TaskRecord = { name, state: (h.get("s:" + name) ?? "") as JobState, queueId: t.queue ?? "", jobId: t.job_id ?? "" }
    if (t.deps?.length) tr.deps = t.deps
    if (t.always) tr.always = true
    const reason = h.get("e:" + name)
    if (reason) tr.reason = reason
    const res = h.get("r:" + name)
    if (res) tr.resultSize = Buffer.byteLength(res)
    times(tr, h.get("ea:" + name), h.get("sa:" + name), h.get("fa:" + name))
    if (t.undo) {
      let u: { state?: JobState; reason?: string; enqueued_at?: number; started_at?: number; finished_at?: number } = { state: "waiting" }
      const v = h.get("u:" + name)
      if (v !== undefined) {
        try {
          u = { ...u, ...JSON.parse(v) }
        } catch {
          // Go ignores it: waiting
        }
      }
      const ur: TaskRecord = { name, state: u.state!, queueId: t.undo.queue ?? "", jobId: t.undo.job_id ?? "" }
      if (u.reason) ur.reason = u.reason
      times(ur, u.enqueued_at, u.started_at, u.finished_at)
      tr.undo = ur
    }
    r.tasks.push(tr)
  }
  return r
}

/** Sets the non-zero times (Go wfTime: an integer, else 0, and 0 is omitted). */
function times(tr: TaskRecord, ea: unknown, sa: unknown, fa: unknown): void {
  const ms = (v: unknown) => (typeof v === "number" ? Math.trunc(v) : typeof v === "string" && /^[+-]?\d+$/.test(v) ? Number(v) : 0)
  const [e, s, f] = [ms(ea), ms(sa), ms(fa)]
  if (e) tr.enqueuedAt = e
  if (s) tr.startedAt = s
  if (f) tr.finishedAt = f
}

/** Go page: newest first, then by id; [offset, want). */
function page(keys: WorkflowKey[], offset: number, want: number): WorkflowKey[] {
  keys.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return keys.slice(Math.min(offset, keys.length), Math.min(want, keys.length))
}

/** ZRANGE WITHSCORES reply as [member, score]: RESP3 pairs or RESP2 flat. */
export function scored(reply: unknown): Array<[string, number]> {
  const a = reply as unknown[]
  if (Array.isArray(a[0])) return (a as Array<[unknown, unknown]>).map(([m, s]) => [String(m), Number(s)])
  const out: Array<[string, number]> = []
  for (let i = 0; i + 1 < a.length; i += 2) out.push([String(a[i]), Number(a[i + 1])])
  return out
}

/** HGETALL reply as a Map: RESP3 map (object or Map) or RESP2 flat array. */
export function fields(reply: unknown): Map<string, string> {
  if (reply instanceof Map) return new Map([...reply].map(([k, v]) => [String(k), String(v)]))
  if (!Array.isArray(reply)) return new Map(Object.entries(reply as object).map(([k, v]) => [k, String(v)]))
  const out = new Map<string, string>()
  for (let i = 0; i + 1 < reply.length; i += 2) out.set(String(reply[i]), String(reply[i + 1]))
  return out
}
