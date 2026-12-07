# @goptics/redisq

Redis storage for [`@goptics/varmq`](https://github.com/goptics/varmq/tree/main/typescript) (TypeScript). FIFO and priority queues shared across processes and across languages: same keys, scripts and ack IDs as Go [redisq](https://github.com/goptics/redisq), so Go and TS processes produce and consume one queue.

```
@goptics/redisq 0.1.x ↔ @goptics/varmq ^0.1 ↔ redis-storage 1.10.1 (pending varmq merge) ↔ redisq Go v1.6.x ↔ Redis 7.2+
```

Unpublished: `@goptics/varmq` is not on npm yet (goptics/varmq#213), so neither package installs from npm today. Build varmq from source (CI: `.github/workflows/typescript-ci.yml`).

Node 22+ and Bun. One Redis server (no Cluster). Client: [node-redis](https://github.com/redis/node-redis) (`@redis/client`).

## Install

```sh
npm install @goptics/redisq @goptics/varmq
```

## Use

```ts
import { Worker } from "@goptics/varmq"
import { RedisQueues } from "@goptics/redisq"

// async: bad URL or unreachable Redis fails here
const qs = await RedisQueues.connect("redis://localhost:6379", { namespace: "shop" })
// or: RedisQueues.connect({ client: myNodeRedisClient, namespace: "shop" }); never closed by redisq

// resolves once the queue's wake channel is subscribed
const emails = await qs.queue("emails", { visibilityTimeout: 300_000 })
const alerts = await qs.priorityQueue("alerts")

const worker = new Worker<{ to: string }>(async (job) => send(job.data))
const queue = worker.withQueue(emails)
await queue.add({ to: "a@example.com" }) // resolves the job handle once stored; null if refused
await queue.add({ to: "b@example.com" }, { jobId: "welcome-b" }) // stored once per id (dedupe window)

await worker.stopAndWait()
await qs.close() // stops the sweep, hands back unacked jobs, removes the instance record, closes connections
```

Queue options (ms, Go defaults): `visibilityTimeout` 300 000, `heartbeatTimeout` 30 000 (min 5 000, 0 off), `dedupWindow` 300 000, `completedRetention` unset (no completed records), `failedRetention` 10 000 for 7 days.

`RedisQueues.connect` options: `namespace`; `instanceReports` (ms, 1 000 to 60 000: core `reportInstances` on this storage, record removed on close; call `setInstanceId` first, one per namespace and process); `onError` (every background error: sweep, wake, subscribe, hooks; default `console.error`).

## Results, outcomes, cancel, pause, inspection

The core finds these by method name; a Worker or `Producer*Queue` over the queue uses them. Same as Go redisq.

- `acknowledgeResult(ackId, json)`: result stored raw in record and outcome; not JSON → `false`. `acknowledgeCancelled(ackId, reason)`: counted failed, state `cancelled`.
- `watchOutcome(id, fn)` → cancel function; `subscribeOutcome(id, fn)` → `{ catchUp, cancel }`. Both sync. `fn` gets `{ id, state, error?, result? }`, `result` decoded. Message on `<base>:done:<id>`, then the Job Record (catch-up and each sweep). A job that ended before the watch is reported only while its record is kept: set `completedRetention` for that.
- `cancelJob(id)`: waiting job dropped at pop (outcome `cancelled`), running one announced to `onCancel(fn)` (stale marks dropped); `JobEndedError` once its record shows it ended. Cooperative: watch `job.signal`.
- `pause()`, `resume()`, `paused()` (local, no I/O), `onPauseChange(fn)`: every process, every consumer. Messages on `<base>:control`; the 1 s sweep re-reads `:paused`.
- `queueStats()`, `jobs(state, offset, limit)` (`QueueInspector`): `waiting` → empty page; `cancelled` → failed records with state `cancelled`.
- `RedisQueues` is an `InstanceRegistry`: `reportInstance`, `removeInstance`, `instances()` (Redis clock: `beatAt`, `lost` past 3 intervals). Records snake_case, Go key order: Go and TS read each other's.

## Workflows

```ts
import { Workflow } from "@goptics/varmq"

// Go NewWorkflowStore: registered by scope (address, db, namespace), so workers find it
const store = await qs.workflowStore({ resultLimit: 64 * 1024, retention: 7 * 24 * 3_600_000 })
const wf = new Workflow(store, { id: "order-42" })
const pay = wf.add("pay", queue, { to: "a@example.com" }).undo(queue, { to: "refund@example.com" })
wf.add("ship", queue, { to: "ship@example.com" }).after(pay)
await wf.submit()
await wf.wait()
```

- Same keys, scripts and `t:<task>` bytes as Go `WorkflowStore` (spec 1.10.1): a workflow Go submits runs on TS workers and the reverse; `record` reads the same from both sides.
- One store per scope per process (`ScopeRegisteredError`); make it in every process that runs, submits or lists workflows of the scope. `qs.close()` unregisters it; `store.close()` alone does too.
- `resultLimit` (UTF-8 bytes, default 64 KiB): a bigger result fails the task. `retention` (ms, default 7 days): how long an ended workflow is kept. Both whole numbers above 0, else `workflowStore` rejects. Purge on any queue of the scope uses this retention.
- `WorkflowInspector`, `WorkflowKeyLister`, `WorkflowCounter`: `workflows`, `workflowKeys`, `workflowCounts` (heals the states index at most once per 30 s). Each queue's sweep trims old index entries (at most once per 50 s per store).
- A consumer with no registered store for a task's scope holds the task unrun and unacked: the visibility timeout hands it back.
- Plan hash across languages: equal only for data both encoders write the same (sorted object keys, no `-0`, integers within 2^53). Go structs marshal in field order: a resubmit of such a workflow from TS is `WorkflowExistsError`.

## Go interop

Keys, Lua scripts (generated from Go: `src/scripts.gen.ts`), ack IDs, queue ID and scope ID match Go redisq. `tests/interop.test.ts` checks it against Go on every CI run.

- Payloads are JSON envelopes, bytes kept as written. Binary: base64 by hand (Go `[]byte` marshals base64). Integers > 2^53: send as string.
- Enqueue with an id is Go `EnqueueOnce`: a repeat within the window stores nothing and resolves `true`.
- Every process on a queue runs the same storage spec version.
- Handlers async; CPU work in `worker_threads`. A blocked event loop misses heartbeats, and another process runs the job again. A stall over half the shortest effective `heartbeatTimeout` (min 5 000 ms; none when heartbeat is off; only queues where this process holds a heartbeat (it popped) or unsettled jobs count) goes to `onError` (once per stall, at most once a minute).

Capacity is not supported (as Go). `JobReader` (`job(id)`) not implemented (as Go).

## Performance

Group commit, as Go: overlapping FIFO `enqueue` calls of one queue object go as one script call (in call order with `cancelJob`), and so do overlapping finishes (`acknowledge`, `acknowledgeResult`, `reject`, `acknowledgeCancelled`). A lone call goes at once, no timer; one call in flight for pushes and one for finishes, up to 256 items or 4 MiB. A Redis error rejects every call of that batch. Priority pushes: one call each (as Go).

`npm run bench`, `npm run bench:bun`, `npm run bench:go` (Go redisq counterpart): jobs/s for enqueue and a Worker at concurrency 1, 8, 64 against one Redis. Results and caveats: `docs/typescript-port.md`, Deviations (phase 4). Caveats: the concurrency 8 drop after group commit is inside run-to-run noise (±20–30 %); the TS worker clock polls `HGET :stats` every 1 ms, which adds load and up to ~1 ms per round.
