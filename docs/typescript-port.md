# redisq → TypeScript: design

Date: 2026-12-07. Status: phases 1-4 built; draft PR goptics/redisq#46. Source: redisq main @ `6fa4e41` (v1.6.0, spec `redis-storage.md` 1.10.0). Target: adapter for `@goptics/varmq` TS port (goptics/varmq#213, open).

Spec 1.10.1 (`t:<task>` bytes, D9.1; plan hash note): varmq branch `feat/spec-1.10.1`, commit `d4c60a02` (also section 3 envelope key rules), unmerged (local only, not on GitHub yet).

Evidence tags:
- **[code]** checked in source for this doc.
- **[docs]** library docs via context7, not source.
- **[research]** sub-agent report, not re-checked. R1 adapter surface, R2 Redis ops + Lua, R3 client + runtime, R4 Go↔TS interop, R5 packaging. Reports: `goptics/research_notes/redisq-ts-2026-12-07/` (outside the repo).
- **[estimate]** author's guess.

## 0. Verdict

Viable. Spec `redis-storage.md` already says a TS implementation that follows it can share a queue with redisq. No blocker. Effort sits in five places, not in Lua text:

1. **Go logic outside Lua**: background loops (sweep, nudge, pause loop, cancel check, outcome catch-up, subscribe flush), workflow-aware Purge, `finishTask` caller checks, `wftag` client rule. Hand port (§4).
2. **Bytes Go writes by `encoding/json`**: workflow `t:<task>`, Instance Records. Match by hand.
3. **Contract gaps TS core vs Go/spec**: ack of unknown ID, `len()`, outcome `result` type, camelCase instance records, capacity, I/O errors. Cheapest fix: in varmq#213 while open.
4. **Single event loop**: CPU-bound handler stalls heartbeat → other process requeues → job runs twice.
5. **Mixed fleets**: no spec-version marker in Redis; old consumers break features silently.

Lua: reuse Go's exact script text through a generated file (D3). No hand port.

Size: Go non-test 5 654 lines [code], of which ~1 060 Lua inside raw strings [code: line count between backticks] and ~4 600 Go incl. comments. Biggest: `queue.go` 1 691 (334 Lua), `workflow.go` 1 546 (440 Lua), `outcome.go` 408, `finishbatch.go` 370 (117 Lua). TS ~2 500–3 500 [estimate: Lua generated, no goroutine plumbing].

Compatibility line (README):

```
@goptics/redisq 0.1.x ↔ @goptics/varmq ^0.1 ↔ redis-storage 1.10.1 (pending varmq merge) ↔ redisq Go v1.6.x ↔ Redis 7.2+
```

## 1. Goals / non-goals

Goals:
- `@goptics/redisq`: Redis storage for `@goptics/varmq` TS, Node 22+ and Bun.
- One queue shared by Go and TS processes: Go produces, TS consumes, and reverse. Same for workflows.
- Feature parity with Go redisq 1.6: FIFO, priority, enqueue-once, batch pop, ack/reject/result, outcomes, cancel, pause, inspection, instance records, workflow store.

Non-goals (v1):
- Redis Cluster. Go: "One Redis server; no Redis Cluster" [code: README:173]. Workflow keys carry no hash tag, `PUBSUB NUMSUB` node-local [research, R2].
- Clients other than node-redis.
- Queue capacity (D8g). `JobReader` (D8i).
- Go-only extras: `Values`, `Remove`, `Listen`, `GetNackedItemsCount`, `RequeueNackedItems`, `PrepareForFutureAck`, `PauseRefusals`, at-most-once `Dequeue` [research, R1 §3.5]. Add on request.

## 2. Decisions

One recommendation each. Owner overrides in §9.

### D1. Home, name, tags

`redisq/typescript/`, npm `@goptics/redisq`, git tags `typescript/vX.Y.Z` [research, R5].

- Same shape as `varmq/typescript` (#213) and unpushed sqliteq branch `feat/typescript-port`.
- Go module tags `vX.Y.Z` untouched; Go proxy ignores prefixed tags. Precedent: varmq `contract/v0.10.0` next to `v1.11.0`.
- One repo = Go and TS impls of one spec in one CI run; interop test needs no extra checkout.
- `@goptics/varmq` as `peerDependencies`: one module instance for `registerWorkflowStore`, error classes, `instanceof`.

Prerequisite: `@goptics/varmq` on npm (404 today [research, R5]). Nothing ships before.

### D2. Client: node-redis (`@redis/client`), adapter owns it

- node-redis: official Redis client; `defineScript` hashes SHA-1, runs EVALSHA, falls back to EVAL on NOSCRIPT [docs]. Runs Node and Bun from one code path [research, R3].
- Not ioredis: best-effort maintenance, README sends new work to node-redis [research, R3].
- Not `Bun.redis`: Bun only [research, R3].
- node-redis 6.4 (`@redis/client`) pinned [code: `package.json`].
- Default: adapter builds its client from a URL, like Go `redisq.New(url)` [code: `queues.go:50`].
- Optional injected client `{ client }`. Adapter never closes an injected client.
- Scripts: own ~15-line runner (local SHA-1, `EVALSHA`, on `NOSCRIPT` → `EVAL`). Not `defineScript`: it is a `createClient` option, so an injected client lacks it.
- Regular `dependencies`, not peer. Zero-dep rule is the core's, not the adapter's.
- No multi-client interface. Add a Bun driver only if Bun CI shows node-redis bugs.

Unverified: node-redis pub/sub + reconnect on Bun beyond module load [research, R3].

### D3. Lua: reuse Go's final script text, generated

Every script builder runs at package init: `rawPopScript`, `popScript`, `popOneLenScript`, `heartbeatScripts`, `cancelFn` called only in package-level `var` blocks [code: `queue.go:226-231,790,899-913,1008,1439`; `priority.go:40,151`]. So each `*redis.Script` value holds one fixed string.

Plan:
- Go test `TestDumpScripts`, appended to an existing test file (`queue_test.go`), no new file.
- For each script **value** (R2 counts 38; grep finds 35 `redis.NewScript` call sites plus builder-returned pairs [code]), call `s.Load(ctx, fake)`. `fake` implements go-redis `Scripter`; `Load` calls `c.ScriptLoad(ctx, s.src)` [code: go-redis v9.23 `script.go:61-62`], so `fake` records the source. No production change.
- `fake.ScriptLoad` must return an **error** cmd: on success `Load` stores `cmd.Val()` as the script's hash [code: `script.go:63-66`], which would corrupt package-level scripts for the rest of the test run.
- Emits `typescript/src/scripts.gen.ts` as a typed `const` object (`name → source`). A renamed or missing script fails the TS build.
- CI regenerates and fails on `git diff`.
- TS hand-ports only glue: KEYS/ARGV assembly, reply parsing, envelope-free bookkeeping.

Why: 35 call sites [code], ~143 `redis.call` in `queue.go` + `workflow.go` [code]. Hand port = biggest bug surface. Generated text = identical Redis effects by construction. Lua-written bytes (Job Records, outcomes, `meta`, `u:`, `%.0f` numbers, cjson escaping) need no TS work.

Spec allows other text ("equivalent forms", §6) [research, R5]; this is a choice, not a rule. Cost: a TS-side script fix lands in Go first. Fine: one spec, one engine.

Risk moves to glue: wrong KEYS/ARGV order that is consistent still passes the core contract suite. Phase 1 therefore gates on Go↔TS key parity (D10, §6.3).

### D4. Redis floor: 7.2+ for the TS package

- node-redis supports Redis 7.2, 7.4, 8.0; older "should work, not fully tested" [docs].
- Scripts need only Redis 6.0 [research, R2]; Go stays 6.0+.
- CI: Redis 7.2 and latest. 6.0 leg on demand.

### D5. Connections: one command client + one subscriber per `RedisQueues`

Go: one pub/sub connection per queue object [research, R2].
TS: one subscriber per process-level `RedisQueues`, dispatch by channel.

Safe: presence is per channel. The sweep runs `PUBSUB NUMSUB` on each owner's own channel (`ARGV[4] .. owner`) [code: `queue.go:1394-1396`]. One connection on N owner channels counts 1 on each.

Cost: one subscriber drop hides every owner of the process at once. Presence grace 2.5 s [research, R2]; node-redis re-subscribes on reconnect [research, R3]. Same failure as Go, per process not per queue.

Must: `error` listener on both clients before connect (unhandled `error` kills the process); bounded offline queue (`commandsQueueMaxLength`) [research, R3].

### D6. No blocking commands

Go uses none: pops are non-blocking Lua; idle consumers woken by `PUBLISH` + 1 s nudge [research, R2]. TS same. Core resyncs a dry durable source every 100 ms [code: `source.ts` `persistentResyncMs = 100`], so a lost wake costs ≤100 ms, never a job.

### D7. Timers

- One ref'd 1 s interval per `RedisQueues` runs every queue's tick script. Deadlines from Redis `TIME` inside Lua: drift moves when the sweep runs, not correctness.
- Every async callback: `void tick().catch(report)`. Errors → varmq error stream. No `process.on` handlers in the library.
- Heartbeat on the user's loop. Docs: async handlers, CPU work in `worker_threads`, heartbeat timeout > worst stall. Event-loop lag is a warning, not a stat: the 1 s timer's own drift over half the shortest heartbeat timeout goes to `onError`, once per stall (D7 said `monitorEventLoopDelay`).
- `ponytail:` heartbeat on main loop; upgrade = sweep + heartbeat in a `worker_thread` with own connection. Same call as sqliteq analysis §6.4.

### D8. Contract gaps

#213 is open: core-side fixes cost less than permanent shims in every adapter (redisq, sqliteq, future Rust).

| # | Gap | Evidence | Resolution |
|---|---|---|---|
| a | `acknowledge`/`reject` of unknown or already-settled ack ID. Spec 6.3 step 1 "report success"; Go returns `true`. TS contract wants `false`. | [code] spec 6.3; `finishbatch.go:184` (`ok = res >= 0`, script returns `0`); `interfaces.ts:81`; `persistent-contract.test.ts:38` | **Ask #213**: `true` when already settled (spec), `false` only for refusal. Why: `false` throws at `job.ts:451-453` and leaves the ack set; a late ack after a 5-min visibility requeue is normal in distributed use. Who catches that throw: not traced, so no adapter-side fallback is endorsed yet. R1 options if #213 says no: (a) adapter tracks ack IDs it handed out, (c) return script `1/0` raw. Note: sqliteq analysis #10 chose "follow TS contract" for a like gap (repeat enqueue). This goes the other way because Redis consumers ack late by design (visibility requeue); a file queue rarely does. |
| b | `len()`: Go = waiting only. Contract wants a refused-ack item still counted. | [code] `persistent-contract.test.ts:61-62` | Adapter: `LLEN`/`ZCARD` + in-memory count of this object's unsettled claims (sqliteq decision #8 (c)). |
| c | Outcome `result`: Lua publishes raw JSON; TS `JobOutcome.result` is a JSON *string*; `RemoteJob` runs `JSON.parse` on it. | [code] `contract-types.ts:40`, `remote.ts:160`, Lua `outcome()` splices `res` raw `cancel.go:150-153` | **Ask #213**: type `result` as decoded value (like `JobRecord.result`), parse once at boundary. Publish side needs nothing: TS passes `resultJson` as ARGV, Lua embeds it raw [code]. Else adapter must cut the raw substring out of each message (no re-encode). |
| d | Instance Record: Go snake_case (`started_at`, `interval_ms`, `num_processing`, …); TS type camelCase. | [code] `contract.go` tags, `inspection/types.ts:98-101` | **Ask #213**: export the snake_case mapper REST already has (`http/json.ts`) for storage. Wrong keys → `interval_ms` 0 → dead TS instance never "lost". Encoding rules in §4. |
| e | `serializeJob` with `data: undefined` omits `data`; Go inspector then shows a non-envelope. | [research, R4] `inspect.go:165-186` | **Ask #213**: write `null` or refuse. |
| f | Contract suite not exported. | [research, R5]; sqliteq decision #9 | **Ask #213**: export test factories. Suite needs a `refuseAcks` hook; Redis harness wraps the adapter. |
| g | Capacity: TS applies `QueueOptions.capacity` only via `setCapacity`; facade never checks; Go has no capacity. | [research, R1 §6.4] | v1 non-goal: no `setCapacity`. README: capacity unsupported on Redis, same as Go. Later: capacity arg in Go push scripts (spec addition) → generated for free. |
| h | `jobs("waiting" \| "cancelled")`: Go errors; TS `JobState` has both; spec 7.2 allows empty page or failed records with `state` `cancelled`. | [research, R1 §6.2] `inspect.go:112-116` | TS glue: `waiting` → empty page; `cancelled` → filter `:failed` records by `state`. |
| i | `JobReader.job(id)`: TS REST uses it; Go lacks it; spec 7.2 allows 501. | [research, R1 §6.6] | v1 non-goal → 501. |
| j | I/O errors: Go logs, returns `false`. TS: `enqueue` rejects on I/O, `false` only for refusal. | [research, R1 §6.5] `queue.go:440-475` | TS glue: reject on Redis error in `enqueue`, `purge`, `close`. |
| k | Dedup lifetime: Go keeps an ID taken for the window (5 min) even after the job ends; TS in-memory frees it. | [research, R1 §6.8] | Follow Go (shared Redis state must agree). Document. |
| l | Instance reports: Go turns on via `WithInstanceReports`; TS app calls core `reportInstances(registry, intervalMs, {signal})`. | [research, R1 §6.7] | `instanceReports` option on `RedisQueues` calls the core helper. |

### D9. Spec changes (varmq, version bump)

1. **Pin `t:<task>` bytes.** Key names and order `queue, kind, priority, deps, dependents, always, job_id`, then `undo{queue, kind, job_id, item}`; `item` = undo envelope spliced raw; ends `}}`; no whitespace; `deps`/`dependents` always arrays, never `null`; `priority`, `always` always present [research, R2 §4.5]. Go Lua cuts the undo envelope by byte offset: `string.sub(tj, p + 7, -3)` after `"item":` [code: `workflow.go:485-488`]. Spec today: prose only [research, R4]. TS must byte-splice, not `JSON.stringify` a parsed object.
2. **Plan hash.** Go hashes `json.Marshal(data)`; TS imitates with sorted keys. Diverges for Go structs (declaration order), `-0`, integers > 2^53 → same workflow re-submitted from other language = `ErrWorkflowExists` [research, R4; parity-matrix "DD"]. v1: document. Later: canonical JSON for `data` in the hash.
3. Optional `spec_version` in Instance Record: skip v1 (YAGNI). Revisit if mixed fleets cost support time.

### D10. Phases (queues first, workflows last)

| # | Scope | Done when |
|---|---|---|
| 0 | #213 asks (D8 a, c, d, e, f); `@goptics/varmq` on npm; `TestDumpScripts` in Go | #213 merged with asks (or each refusal recorded with its fallback); `@goptics/varmq` resolvable on npm; generated file + diff guard green |
| 1 | `RedisQueues`, FIFO + priority: enqueue, enqueue-once, pop, batch pop, ack, reject, len, purge (workflow-aware, below), close; sweep timer; wake `subscribe`; `wftag`; minimal Go interop helper | core contract suite green on Node + Bun vs real Redis **and** key parity (§6.3 K) **and** interop A, B, C green |
| 2 | result ack, outcomes, cancel, pause, `queueStats`/`jobs`, instance reports | remote-job, cancel, pause integration tests; interop F, G |
| 3 | Workflow store (after D9.1) | interop D, E (E xfail for struct/`-0`/>2^53 data) |
| 4 | Perf: group commit (Go `group.go`: leader runs at once, no timer, one call in flight; Go batch scripts already generated) | bench vs Go redisq |

Group commit = optimisation, not contract [research, R2]. Phases 1–3 used single-item push and finish scripts; phase 4 ports Go's group commit.

**Purge in phase 1 is the workflow-aware form**, not a plain `DEL`. Spec 6.6: caller reads queued items + `:nacked`, collects `wf` IDs, passes their hashes and push-target queues in `KEYS`, retries ≤ 3 times when the script reports new IDs. Go does this in `purge()` [code: `workflow.go:1472-1500`]; script text comes from D3, caller loop is hand-ported. A plain `DEL` from TS on a queue Go workflows use leaves those workflows waiting forever. Go falls back to `DEL` only when the queue has no namespace/scope [code: `workflow.go:1487-1488`]; TS copies that rule.

## 3. TS API (product view)

Mirror Go names where TS idiom allows. Go: `redisq.New(url, WithNamespace(..))`, `qs.NewQueue`, `qs.NewPriorityQueue`, `redisq.NewWorkflowStore(qs)` [code: `queues.go:34,50`; `workflow.go:103`]. Core binds storage with `worker.withQueue(storage)` / `withPriorityQueue` [code: `main.ts:56,74`].

```ts
import { Worker } from "@goptics/varmq"
import { RedisQueues } from "@goptics/redisq"

// async: bad URL or unreachable Redis fails here, not on first job
const qs = await RedisQueues.connect("redis://localhost:6379", {
  namespace: "shop",           // Go WithNamespace
  instanceReports: 5_000,      // Go WithInstanceReports, ms; calls core reportInstances
})
// or, own node-redis client (separate overload; used, never closed by the adapter):
// const qs = await RedisQueues.connect({ client: existingClient, namespace: "shop" })

// async: wake channel subscribed before first pop, so the sweep sees this owner present
const emails = await qs.queue("emails", { visibilityTimeout: 300_000 })
const alerts = await qs.priorityQueue("alerts")

const worker = new Worker<Email>(async (job) => send(job.data))
worker.withQueue(emails)

// registers itself by scope (registerWorkflowStore), like Go NewWorkflowStore
await qs.workflowStore({ resultLimit: 64 * 1024, retention: 7 * 24 * 3_600_000 })

await worker.stopAndWait()
await qs.close()               // hands back unacked jobs, removes instance record
```

Go method → TS (full table in R1 §3):

| Go | TS |
|---|---|
| `Enqueue` / `EnqueueOnce(item, id)` | `enqueue(payload, "")` / `enqueue(payload, id)` |
| `PriorityQueue.Enqueue(item, p)` / `EnqueueOnce` | `enqueueWithPriority(payload, p, id)` |
| `DequeueWithAckId` / `DequeueBatchWithAckIds` | `dequeue()` / `dequeueBatchWithAckIds(max)` |
| `Acknowledge` / `AcknowledgeResult` / `Reject` / `AcknowledgeCancelled` | same names, `Promise<boolean>` |
| `Len`, `Purge`, `Close` | `len()`, `purge()`, `close()` (D8 b, j) |
| `CancelJob`, `OnCancel`, `Pause`, `Resume`, `Paused`, `OnPauseChange` | same, camelCase |
| `WatchOutcome`, `SubscribeOutcome`, `Subscribe` | same, sync return |
| `QueueID`, `ScopeID`, `QueueStats`, `Jobs` | `queueId()`, `scopeId()`, `queueStats()`, `jobs()` (D8h) |
| `SetVisibilityTimeout`, `SetHeartbeatTimeout`, `SetDedupWindow`, `Set*Retention` | `qs.queue(name, options)` |
| `SetExpiration` | `qs.queue(name, { expiration })` (ms; 0 = none; negative = 0, as Go). Queue with one takes no workflow tasks, as Go. |
| `WorkflowStore.*` | core `WorkflowStore` interface, camelCase |

Rules for users (README):
- Payload is JSON. Binary: base64 by hand on both sides (Go `[]byte` already marshals base64). Integers > 2^53: send as string.
- Handlers async; CPU work in `worker_threads`. Else duplicate runs (§5 #1).
- Distinct instance ID per process; both languages default to hostname [research, R4].
- Do not mix Go raw `Enqueue` of non-JSON bytes with varmq consumers on one queue (poison item, §5 #10).
- **Mixed fleet: every process on a queue or workflow on the same storage spec version.** With D3 the TS package carries one Go version's scripts. Older spec versions degrade silently: pause (<1.3), workflows (<1.5), outcomes (<1.6), cancel (<1.7), store registration (<1.8), workflow counts (<1.9), completed retention (<1.10) [research, R4 §6.4].
- Redis 7.2+, single server.

## 4. Engineering layout

```
typescript/
  src/
    queues.ts        RedisQueues: connect, clients, subscriber dispatch, 1 s timer, close
    queue.ts         FIFO/priority adapter: KEYS/ARGV glue, reply parse, ack IDs, claim count
    script.ts        runner: sha1, EVALSHA → NOSCRIPT → EVAL
    scripts.gen.ts   generated from Go (D3), never edited
    outcome.ts       done channels, watch/subscribe, catch-up
    inspect.ts       queueStats, jobs
    group.ts         group commit (Go group.go)
    workflow.ts      store; t: bytes per D9.1
    index.ts         package exports
  spec/              vendored redis-storage.md + version.json naming the storage spec version
  tests/
```

Hand-ported Go logic per module (Go source in brackets) [research, R1 §3, R2 §3.3; code where cited]:
- `queues.ts`: client options (Go narrows read timeout 3 s, retry backoff 512 ms, one dial [code: `queues.go:63-75`]), scope ID `redisq:<addr>/<db>/<prefix>` (same string as Go, or workflow store lookup fails) [research, R1 §3.1].
- `queue.ts` [`queue.go`, `priority.go`, `notification.go`, `pushbatch.go`, `finishbatch.go`]: ack-ID allocation, batch pop zip, nudge (1 s: items waiting → local `"enqueued"`; idle → rejoin `:idle`), sweep tick caller, workflow-aware Purge loop (D10), `wftag` (§ wire rules).
- `outcome.ts` [`outcome.go`]: coalesced `SUBSCRIBE`/`UNSUBSCRIBE` flush then catch-up read (`syncSub`, R1: "the algorithm to port"); sweep catch-up ≤ 500 records.
- `control.ts` [`pause.go`, `cancel.go`]: on `paused:` re-read `EXISTS :paused`, fire hooks on change; on `cancel:<id>` run cancel-live script, drop stale marks, call `onCancel`.
- `workflow.ts` [`workflow.go`]: Go-built `t:` bytes (D9.1), `finishTask` caller checks (spec 6.10: `t:<task>` exists, its queue = this base key, else settle only), queue-ID → storage map for retention, heal/trim gates (30 s / 50 s).

Wire rules for hand-written glue [research, R2 §4, §7; R4]:
- Never decode + re-encode an item, result or `data`. Pass strings through.
- Owner ID ≥ 128 bits, no `:`. Copy Go: two 26-char base32 texts → 78-byte ack IDs, keeps hot keys off listpack encoding.
- Ack IDs and priority sequences stay strings (20-digit reservation via `bigint`, never `Number`).
- Times: integer ms stored; float seconds only for ZSET deadlines/heartbeats.
- Every key a script touches goes in `KEYS` (spec §1.1). Base key `redisq:[<ns>:]<fifo|prio>:{<queue key>}`.
- Instance Record (Go writes with `encoding/json`): struct key order `id, host, pid, version, started_at, interval_ms, workers`, then `owners` only if non-empty; `beat_at`, `lost` omitted; `workers` and each `queue_ids` are arrays, never `null`. Worker order `name, status, concurrency, num_processing, num_idle_workers, completed, successful, failed, queue_ids` [research, R2 §4.7].
- Absent vs zero: a time not reached has no field, never `0` (spec 1.2); applies to `meta.finished_at`, `t.undo`, `u:` times, record `started_at`/`errors`/`result` [research, R2 §4.9].
- `wftag` client rule: an item is a workflow item only if `wf`/`task` match `[A-Za-z0-9_.-]` (128/64 max), `id` is `wf:<wf>:<task>[:undo]`, `undo` absent/`null`/boolean, and no key differs from `id`/`wf`/`task`/`undo` only by case or Unicode folding (`ſ`→`s`, `K`→`k`). Go `encoding/json` folds keys, cjson does not; `JSON.parse` does not either, so TS must copy the rejection exactly [research, R2 §4.10, §7 item 7].
- Go HTML-escapes `<`, `>`, `&`, U+2028/9 in Go-marshalled JSON; `JSON.stringify` does not. Bytes differ, meaning same; matters only to byte-compare tests and the plan hash [research, R2 §4.5].
- `close()`: stop timer → release script (requeue own pending) → remove instance record → unsubscribe/quit subscriber → quit own client. Bounded; fall back to `destroy()`.

## 5. Risk register

| # | Risk | Rank | Status | Mitigation |
|---|---|---|---|---|
| 1 | Event-loop stall > heartbeat/presence window → requeue → duplicate run | High | [research, R3; sqliteq §6.4] | D7 docs + lag warning via `onError` (built); worker-thread heartbeat later |
| 2 | Outcome `result` string vs raw JSON → Go waiter hangs to timeout (default keeps no completed records, message is the only carrier) | High | [code] types + Lua; [research, R4] | D8c + interop A/B |
| 3 | Instance Record camelCase or `null` arrays → ghosts; dead instance never "lost" | High | [code] | D8d + §4 rules + interop F |
| 4 | `t:` layout mismatch → Go pushes a corrupt undo envelope | High | [code] `workflow.go:485-488` | D9.1 before phase 3 |
| 5 | KEYS/ARGV glue wrong but self-consistent → TS passes own tests, corrupts shared data | High | [estimate] follows from D3 | phase 1 gate: key parity K + interop A, B, C |
| 6 | Plan hash differs Go vs TS for struct/`-0`/>2^53 data | High (cross-language re-submit only) | [research, R4] | document; canonical JSON later |
| 7 | Script cache flush (restart/failover) without NOSCRIPT fallback → every queue stops | High if missed | [docs] | runner + `SCRIPT FLUSH` test |
| 8 | Ack of unknown ID: TS `false` throws; Go/spec `true` | Medium | [code] | D8a |
| 9 | Mixed spec versions degrade silently; no marker in Redis | Medium | [research, R4] | same-version rule (§3); D9.3 later |
| 10 | Non-JSON item from Go raw `Enqueue` = poison for TS worker (never acked, redelivered forever) | Medium | [research, R4] | README rule |
| 11 | Missing `error` listener / unbounded offline queue | Medium | [research, R3] | D5 |
| 12 | node-redis on Bun only load-checked | Medium | [research, R3] | Bun CI leg; driver swap stays inside `script.ts` + `queues.ts` |
| 13 | `num_idle_workers`: parked goroutines (Go) vs free slots (TS) | Low | [research, R4] | document |
| 14 | Idle polling: core resyncs every 100 ms per durable queue (Go nudge 1 s); 1 000 idle queues ≈ 10k `LLEN`/s | Low | [code] 100 ms; cost [research, R3] | document; core-side batching if needed |
| 15 | Late enqueue replay after long outage → duplicate | Low | [research, R3] | caller job IDs + enqueue-once |
| 16 | Purge scans every item inside one script, blocks Redis; client command timeout fires while the script keeps running server-side | Medium | [code] `workflow.go:1468-1471,1480`; [research, R3] | own long timeout for purge (Go: 5 min); document |
| 17 | TS Purge as plain `DEL` on a queue Go workflows use → workflows wait forever | High if missed | [code] `workflow.go:1472-1500` | workflow-aware Purge in phase 1 (D10) |

Correction to the brief: vartop does not read Redis. `vartop/go.mod` has no Redis client [code]; instances reach vartop over REST/hub. "vartop sees both" = REST parity. Redis Instance Records matter for Go `Instances()` and any later Redis reader.

## 6. Test plan

### 6.1 Contract (every PR)
Core persistent contract suite (exported, D8f) against real Redis, Node + Bun.

### 6.2 Redis-specific
- `SCRIPT FLUSH` then pop/enqueue → NOSCRIPT recovery.
- `CLIENT KILL` subscriber → resubscribe; missed wake ≤ 100 ms.
- Two consumers: one pops, dies (heartbeat/presence gone) → other gets the job.
- Enqueue-once across two `RedisQueues`.
- 64-item batch pop, partial ack.
- `close()` with in-flight jobs requeues; second `close()` safe.
- Deadline math with fake timers, no real 30 s stalls.

### 6.3 Go↔TS (from phase 1; CI job with Go toolchain)
Small Go command (`internal/tsinterop`, `go run`) driven from a Node test, one Redis [research, R4 §7.2, R5 §2].

| | Producer | Consumer | Assert | Phase |
|---|---|---|---|---|
| K | Go script | TS script, same ops | normalised key dump equal: `SCAN` names, `TYPE`, values; ack/owner IDs → placeholders | 1 |
| A | Go | TS | exact `data` (base64 bytes, time string, 2^53 case); Go `QueueStats`/`Jobs` agree | 1 (+ outcome in 2) |
| B | TS | Go | Go parses; record `item` bytes unmodified (+ `Result()` decodes TS result in 2) | 1 |
| C | Go | Go then TS | visibility requeue picked up by other language | 1 |
| F | both | — | Go `Instances()` sees two live instances, right worker counts | 2 |
| G | Go pause/cancel | TS | TS stops within 1 s; cancel reaches running TS job | 2 |
| D | Go submit | TS task 1, Go task 2 | workflow `completed`; undo runs across languages | 3 |
| E | TS plan | Go re-submit same ID | hash agrees (xfail struct/`-0`/>2^53) | 3 |

Every scenario: raw bytes unmodified, outcome `result` raw, records snake_case.

### 6.4 Fixtures (later, spec repo)
`varmq/spec/conformance/`: envelopes, `t:` golden hashes with undo, outcome messages, instance record, Go-generated plan hashes [research, R4 §7.1]. Start when a third implementation (Rust) appears; until then 6.3 covers it.

### 6.5 Redis in tests
`REDIS_URL` if set, else a `docker run` helper (~30 lines). No testcontainers. CI: one Redis service, Go and TS on separate DB numbers. Matrix Redis 7.2 + latest [research, R5].

### 6.6 CI wiring
- `typescript-ci.yml` on `typescript/**`; add `typescript/**` to `redisq.yml` `paths-ignore`.
- Spec drift test (copy from varmq; `VARMQ_DIR=.varmq`, `fetch-depth: 0`).
- `TestDumpScripts` diff guard in Go CI.
- Release: `make release-ts VERSION=typescript/v0.1.0`; tag workflow asserts `package.json` version, `npm publish --provenance`.

## 7. Required changes outside this package

| Where | Change | Phase |
|---|---|---|
| varmq#213 | D8 a, c, d, e, f | 0 |
| npm | publish `@goptics/varmq`; claim `@goptics` scope (unchecked) | 0 |
| redisq Go | `TestDumpScripts` (test only) | 0 |
| varmq spec | D9.1 `t:` bytes | before 3 |
| varmq spec | D9.2 plan-hash note | 3 |

## 8. Why D3 and D8 come first

- Without D3: hand-port ~35 scripts and every Lua-written byte (records, outcomes, `meta`, `u:`, cjson `%.0f`). Each drift = silent cross-language corruption.
- Without D8: permanent shims for result re-encode, instance mapping and ack semantics in every adapter.

## 9. Open owner decisions

| # | Decision | Recommendation |
|---|---|---|
| 1 | Go↔TS queue sharing a hard requirement? | Yes. Cheap for queues with D3; needs D9.1 for workflows. |
| 2 | Script source of truth | Go, generated into TS (D3) |
| 3 | Redis floor for TS | 7.2+ (D4) |
| 4 | #213 asks D8 a, c, d, e, f | Raise on #213 before merge |
| 5 | `t:` layout: pin in spec, or Go stops positional slicing | Pin in spec (no Go change, no data migration) |
| 6 | Heartbeat thread | Main loop v1, documented |
| 7 | Client injection in v1 | Yes, node-redis client only |
| 8 | Capacity, `JobReader` | Not in v1 (D8 g, i) |

## Deviations (phase 2)

Built differently from §4 or Go; behaviour on the wire unchanged.

- Layout: no `control.ts`, `instances.ts`. Pause and cancel live in `queue.ts` (they share the pop's pause gen), instance records in `queues.ts`. `inspect.ts` maps records only.
- Channels: `RedisQueues` routes each subscribed channel to its queue objects (one `SUBSCRIBE` per channel, one node-redis listener), so closing one of two objects of a queue never unsubscribes the other.
- Outcome subscribe: one `SUBSCRIBE` per first watcher of an id, sent in the caller's tick (node-redis pipelines one tick's commands), so it goes out before an `enqueue` that follows a sync `subscribeOutcome`. Go coalesces concurrent callers into one command and returns once it is written. Catch-up reads of one tick are one `HMGET`, sent once the `SUBSCRIBE` reply is in (Go: once written).
- Sweep catch-up: up to 500 ids, swept ids move to the back (Go: random map order).
- Pause: a pop that gets an item sets `paused()` false (Go: sweep and messages only). A local resume (own, message or sweep) also announces `"enqueued"`: a paused consumer is not in `:idle`, so the resume script's wake skips it.
- `jobs("cancelled")`: filters `:failed` records, page after the filter, at most 50 000 records read per call. Completed and failed records carry `result` decoded and `resultSize` (of the re-encoded value); Go `Jobs` leaves `result` out.
- `onError` option on `RedisQueues`: one sink for background errors (Go logs).

## Deviations (phase 3)

- Layout: `workflow.ts` holds the store and the live-queue map (Go `liveQueues`); `scored`/`fields` moved there from `queues.ts`. Purge shares its target reads.
- `qs.workflowStore()` is async (Go `NewWorkflowStore` sync); `store.close()` unregisters (Go `Close`).
- Plan hash: the core computes it (`Workflow.plan`); the store passes `plan.hash` through, as Go.
- Heal: only from `workflowCounts`, 30 s gate (Go same); not on the 1 s timer. Index trim rides each queue's sweep every 60 ticks, 50 s gate per store (Go same).
- `finishTask` settles on the store's connection, not the live queue object's (Go `q.client`); retention still from the live object, else Go defaults. Errors go to `onError` (Go logs).
- Record: zero and empty fields absent (Go `omitempty`), `deps` absent when empty, `resultSize` in UTF-8 bytes.
- `wftag`: Go redisq checks it in Lua only (generated); nothing to port. Core gap: TS `parseStoredJob` (`tagMatches`) skips Go's key folding (`"Undo"`, `ſ`, `K`) and the `undo` type check, so such an item runs as a task in TS while Lua `wfFinish` settles it as a plain job.
- Interop E xfail (skipped tests): Go struct data, `-0`, integers past 2^53.

## Deviations (phase 4)

- `group.ts` = Go `group.go`. Two groups per queue object. Push chain: FIFO `enqueue` → `listPushWakeN`, `enqueue` with id → `listPushOnceN`, a batch split where the kind changes; FIFO `cancelJob` runs alone in the same chain. So calls reach Redis in call order (Go: separate push groups, `CancelJob` direct). Priority queue: pushes and `cancelJob` both direct, in call order. Finishes: `acknowledge`/`acknowledgeResult`/`reject`/`acknowledgeCancelled` → `settleBatch` (`settleOne` for a lone finish). Leader sends in its own tick; callers of that tick after it go in the next call. Caps 256 items, 4 MiB (UTF-8 bytes of item, or reason + result). Priority pushes one call each (Go same).
- Errors: a failed call rejects every caller of its batch (Go: `false` + log). Single calls rejected before too.
- Close: a batch that starts after `close()` resolves `false` with no call (Go: `Close` cancels the context the queued call runs on). A call already in flight completes.
- Item hint: always `""`, no hint map (ponytail). Lua decodes each item (cjson) in `settleBatch`/`settleOne`; Go passes `itemHint` read at pop. Same records. Ceiling: one cjson decode per finish on Redis; a JS hint would parse each item a second time on the event loop (the core already parses it).
- Pop: no change. Phase 1 already ports Go's `popLen` choice (`*AckPopOneLen` for 1, `*AckPop` batch) and the spent-budget retry.

### Bench

`npm run bench` (Node), `bench:bun`, `bench:go` (`internal/tsinterop bench`). jobs/s, n = 10 000, median of 3 interleaved runs each of median of 3. 2026-12-07, i7-13700 (24 threads), Linux, Redis 7.4.12 in Docker on localhost, Node 22.23.2, Bun 1.4.5, Go 1.26.2. Machine under other load (load avg ~8): ±20–30 % run to run.

| scenario | Go | Node before | Node after | Bun before | Bun after |
|---|---|---|---|---|---|
| enqueue, sequential | 30k | 30k | 26k | 32k | 29k |
| enqueue, 64 in flight | 463k | 235k | 430k | 186k | 545k |
| worker, concurrency 1 | 12k | 10k | 9k | 10k | 9k |
| worker, concurrency 8 | 26k | 31k | 25k | 29k | 20k |
| worker, concurrency 64 | 50k | 57k | 81k | 57k | 92k |

- Before = `b67f2fa` (single-item calls), after = group commit. Go code unchanged between them.
- TS worker = varmq `Worker` (batch pops, credit dispatch), no-op handler; clock stops when `:stats` `completed` = n, polled by `HGET` every 1 ms (adds load and up to ~1 ms per round). Go worker = c goroutines, each `DequeueWithAckId` + `Acknowledge` (one-item pops), no varmq core.
- Sequential and concurrency 1 take the lone path: same within noise.
- Concurrency 8 down ~20–30 %: inside the ±20–30 % run-to-run noise. Maybe: before, 8 same-tick `settleOne` went in one pipelined write (one round trip); now leader alone, then 7 in one `settleBatch` (two round trips). Go has the same leader rule. Not confirmed by call counts.
- 64 in flight and concurrency 64 up ~2x: one script call per batch, Redis-bound.
- Tried: leader on a microtask (same-tick callers join it). Enqueue 64 in flight ~800k; concurrency 8 inconclusive (24k Node and Bun). Not built: Go rule kept.

## Deviations (review fixes)

- Scripts: `SCRIPT LOAD` of every script at connect and on each command-client reconnect (`ready`); EVALSHA → EVAL fallback kept. Go: go-redis `Script.Run` (EVALSHA, EVAL on NOSCRIPT), no preload. Ceiling: a flush mid-flight, or commands held offline across a restart, can still reorder by the EVAL resend.
- Pub/sub: a failed `SUBSCRIBE` keeps its route, marked off; retried each 1 s tick, on subscriber `ready` and on the next listen of the channel (Go: go-redis keeps the channel and resubscribes).
- `finishTask` drops the ack ID from the live queue objects' claims (store settles on its own connection).
- `workflowStore`: `retention`, `resultLimit` must be safe integers > 0 (fractions now throw, were floored).
- `jobs`: offset, limit floored and clamped to [0, 2^53 − 1]; `Infinity` limit = rest of the list (Go: int64). A Job Record with `id`/`state` absent or `null` is kept with `""` (Go zero value).
- `onError` that throws: `console.error`. `close`: a connection's close error rethrown at once. Bad URL: `redisq: invalid Redis URL`, no input or cause (password).

## 10. Not verified

- Package sizes [research, R3].
- What catches the throw at `job.ts:451-453`; whether `wait()` hangs after it.
- npm scope ownership.
- GitHub Actions matrix expression in `services.image` (`typescript-ci.yml` uses it; branch pushed as draft PR #46).

Verified since (local runs): node-redis 6.4 (`@redis/client`) on Node and Bun against Redis 7.4, Node against Redis 7.2; pub/sub resubscribe after `CLIENT KILL TYPE pubsub` on Node and Bun.

## Deviations (remaining items)

- Event-loop lag: a warning, not a stat. The 1 s timer that renews every heartbeat measures its own drift (`Date.now()`); a run late by over half the shortest effective heartbeat timeout (5 s floor) of the queues this process consumes from (a producer-only queue sends no heartbeat and is ignored) → `onError` once per stall, at most once a minute (D7 said `monitorEventLoopDelay` stat: works on Bun 1.4.5 too, but drift is the heartbeat gap itself, no histogram). A wall-clock step, or the system suspending and resuming, can warn once falsely.
- Fake-timer deadline test: heartbeat, visibility and presence deadlines run on Redis `TIME` inside Lua, so no client timer drives them. The test fakes the one client-side deadline, the lag check (`node:test` `mock.timers`, `setInterval` + `Date`; same on Node and Bun).
- Spec drift test (`interop.test.ts`): byte-equal to `git show <commit>:spec/redis-storage.md` in `VARMQ_DIR` or `.varmq`. Without that checkout or commit it skips, but on the release workflow `REQUIRE_SPEC_CHECK=1` makes the absence a failure, so the check cannot silently not run.
- Release: `make release-ts VERSION=typescript/vX.Y.Z` checks the VERSION format, needs a clean tree, runs the Go script guard, typecheck, build and Node + Bun tests; it does not tag or push (Go `make release` does both). `typescript-release.yml` on `typescript/v*` is two jobs: `test` (matrix Redis 7.2/7.4; the tag must be on main, match `package.json`; the tarball is packed once, on 7.4) then `publish` (`npm-release` environment: required reviewer, `typescript/v*` tag rule; downloads the tarball; checks the `@goptics/varmq` peer is on npm; `npm publish ./*.tgz --provenance --access public --ignore-scripts`). `bun install --frozen-lockfile`, not `npm ci` (no `package-lock.json`; `bun.lock` is the CI lockfile). varmq is built from source at a pinned commit SHA until `@goptics/varmq` is on npm; then install it from the registry and drop the varmq checkout.

## 11. Not built yet

- `JobReader` (`job(id)`).
- Capacity.

## 12. Won't do

| Item | Why |
|---|---|
| Go-style 3 s read timeout on every command | node-redis 6.4 has no read timeout that fits. `socket.socketTimeout` is an idle timer: it closes the subscriber (quiet between messages) and reconnects it. `commandOptions` `timeout` + `rejectInFlight` drops the reply but keeps the connection, and the command still runs on Redis: a pop moves items to `:nacked` that no one sees (back after visibility or heartbeat), a timed-out enqueue retried runs twice. On the one pipelined command client, a slow script (purge, 5 min bound) times out every command behind it. Go closes the connection on a read timeout; node-redis cannot. Default `commandOptions.timeout` 5 000 ms already bounds commands not yet written (offline queue); the close release sets 3 s with `rejectInFlight`. |
