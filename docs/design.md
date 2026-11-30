# redisq design

How redisq stores queues, hands jobs out and gets them back, and runs workflows. For the API, see [godoc](https://pkg.go.dev/github.com/goptics/redisq). The key layout follows VarMQ's [`spec/redis-storage.md`](https://github.com/goptics/varmq/blob/main/spec/redis-storage.md) 1.10.0.

## Keys

Every key and channel starts with `redisq:`, so `SCAN redisq:*` finds all of redisq's data. A namespace goes after it:

```go
qs := redisq.New(url)
qs.NewQueue("orders")         // redisq:fifo:{orders}, redisq:fifo:{orders}:idle, ...
qs.NewPriorityQueue("orders") // redisq:prio:{orders}, ... (a separate queue)

qs = redisq.New(url, redisq.WithNamespace("app"))
qs.NewQueue("orders")         // redisq:app:fifo:{orders}, ...
```

A queue's keys share one hash slot. Workflow keys (`redisq:[ns:]wf:...`) carry no hashtag, and wakes count pub/sub subscribers on one node, so redisq needs one Redis server. `{` and `}` are reserved: `New` panics on a namespace containing them, and a constructor on an empty queue key or one containing them.

## Acknowledgments and the visibility timeout

`DequeueWithAckId` runs one Redis script: it takes the job from the head of the list, stores it in the pending
hash `<key>:nacked` and its deadline (Redis time plus the visibility timeout) in `<key>:timeouts`, and returns it.
`Acknowledge` deletes both. Each queue object sweeps once a second, and a job whose deadline passed goes back to
the front of the list (a priority queue re-adds it at its priority, behind the jobs already waiting there). A job
is always in the queue or pending, never only in a client.

![redisq acknowledgments and the visibility timeout](../assets/diagrams/redisq-ack.svg)

VarMQ acknowledges or rejects every job it finishes: `Reject` on an error or a panic, so a failed job does not come
back. With VarMQ, a job comes back this way only when it runs past the visibility timeout or its `Acknowledge` or
`Reject` fails (Redis unreachable). Keep the timeout above your slowest job.

Overlapping `Acknowledge`, `AcknowledgeResult`, `Reject` and `AcknowledgeCancelled` calls of one queue object run as one script, and so do overlapping FIFO `Enqueue` and `EnqueueOnce` calls (group commit, up to 256 per call). A lone call runs at once. A failed call fails its whole batch.

`PrepareForFutureAck` tracks an item under your own ack ID. Such items get no heartbeat and `Close` does not hand them back: they wait for the visibility timeout.

## Waking idle consumers

A consumer (one that called `Subscribe`) that finds the queue empty joins the idle set `<key>:idle`. An enqueue pushes the job and,
in the same script, wakes up to one idle consumer per waiting job, each on its own pub/sub channel. A consumer
that took a job stays out of the idle set until its own `Len()` or dequeue finds the queue empty again, so wakes
go to free consumers; a busy one pulls the next job itself when one finishes (VarMQ does). Every consumer also
runs a nudge once a second: with jobs waiting it pulls, and with the queue empty it puts an idle consumer back in
the idle set, in case a wake was lost.

![redisq waking idle consumers](../assets/diagrams/redisq-wake.svg)

A wake can be lost in a pub/sub reconnect, or reach a consumer that can't take the job (paused, or marked idle by a `Len()` call from elsewhere while busy). The nudge bounds the delay to about a second, at the cost of one script per consumer per second. A consumer that stops pulling before the queue is empty isn't woken again, only nudged.

## When a consumer closes

`Close` moves every job the consumer took and did not acknowledge back to the front of the queue in one script;
the queue first leaves the idle set, then wakes idle consumers for the jobs. The handover takes no
timer. An `Acknowledge` after `Close` fails, so a job still running on the closing
consumer runs again on the next one: stop or drain workers before `Close` (with VarMQ, `w.StopAndWait()`).

![redisq Close hands unacknowledged jobs back](../assets/diagrams/redisq-close.svg)

## When a consumer dies

A consumer killed without `Close` (kill -9, OOM, a crash) can't hand anything back, so the other processes find
out. Every ack pop that hands out a job sets the queue object's heartbeat in `<key>:heartbeats`, and its sweep
renews it every second. Every queue object is also subscribed to its own wake channel, and Redis drops that
subscription as soon as the process exits. Any process's sweep, including the first one of a restarted process,
then requeues the dead consumer's jobs and wakes up to one idle consumer per job. A
process that is still sweeping is never taken for gone, so a second process on the key (a rolling deploy) keeps
its running jobs:

| Consumer 2 holds unacknowledged jobs and… | They are back in the queue after |
|---|---|
| calls `Close` on shutdown (trap SIGINT/SIGTERM, e.g. with `Listen()`) | at once |
| dies (kill -9, OOM, a crash) | about 3-4 s (no subscriber for 2.5 s) |
| dies within ~1 s of its first pop | the heartbeat timeout (30 s) + ~1 s |
| loses Redis, or its host goes down (Redis keeps the socket) | the heartbeat timeout (30 s) + ~1 s |
| stays alive but a job hangs | the visibility timeout (5 min) |

A process restarted alone after a crash gets its old jobs back about 3 s after it starts: its first sweep runs at
once.

![redisq detecting a dead consumer](../assets/diagrams/redisq-dead.svg)

A shorter heartbeat timeout (at least 5 s) recovers a lost host sooner, but a process frozen or cut off from Redis for longer loses its running jobs to other consumers, and their later `Acknowledge` still returns `true`. A stall of Redis itself (failover, restart, pause) does not count: when no process could sweep, every heartbeat moves on by the gap. Visibility deadlines don't: keep the visibility timeout above your slowest job and the client's re-send window (about 4 minutes, longer if the URL sets longer timeouts or Redis Cloud/Software maintenance relaxes them to 10s). A pop that reaches Redis only after its items were requeued (a stall longer than the visibility or heartbeat timeout) can still lose a job.

## Delivery guarantees

go-redis re-sends a command whose reply was lost, so:

| Call | Guarantee | On a lost reply |
|---|---|---|
| `DequeueWithAckId`, `DequeueBatchWithAckIds` | At least once | Items come back on retry, the next call, or after a timeout |
| `Enqueue` | At least once | May store the job twice; `false` is not proof |
| `EnqueueOnce` | Once per ID | Stored once within the dedup window |
| `Acknowledge`, `AcknowledgeResult`, `Reject`, `AcknowledgeCancelled` | Once | The re-send finds the job finished: no second record or outcome |
| `CancelJob` | At least once | May announce the cancel twice; may return `ErrJobEnded` after it marked the job |
| `Dequeue` | At most once | Item is gone |
| `Remove` | – | May remove a second identical item |

- A job runs again when its consumer dies mid-job, when it outlives its visibility timeout, when its process goes without Redis for longer than the heartbeat timeout, when its `Acknowledge` fails, or when its consumer closes before it finishes. A late `Acknowledge` after a timeout still returns `true`. Make handlers idempotent.
- Use globally unique IDs with `EnqueueOnce` (UUID or nanoid, never a per-process counter).
- Use `DequeueWithAckId` for jobs you can't lose.
- A job whose outcome message is lost (a reconnect) and whose record retention keeps none is never reported to its watchers: pair a watch with a timeout of your own.
- A job that crashes every consumer that takes it keeps coming back after each crash, about 3-4 s later: there is no retry limit or dead-letter queue.

## Batch dequeue

`DequeueBatchWithAckIds` takes up to `len(items)` items (max 1000) in one round trip, sized by recent calls. Keep calling while
`remaining > 0`, and size the buffers to work you can start now: taken items stay invisible to other consumers
until they are acknowledged or come back. After a call fails, the next call with at least as many slots gets its
items back; a smaller call, or a second call failing at the same time, leaves them pending until they come back.

## Dedup

`EnqueueOnce` keeps each ID for the dedup window (about 100 bytes of Redis memory per ID), even after its job is handled, removed or purged, so producers that reuse an ID drop each other's jobs. A push of an ID after its window drops that ID's old job record and cancel mark, so a watch of the new run never sees the old outcome. `SetDedupWindow(0)` turns off only the dedup.

## Job records and stats

`Acknowledge` marks a job completed and `Reject` marks it failed for good. Each, in one atomic script, counts the job in `<key>:stats`, keeps its record (item verbatim, start and finish times, attempts, and `Reject`'s reason as its `errors` entry) in `<key>:jobs` and `<key>:completed` / `<key>:failed`, and trims old records. Every enqueue counts as submitted, except an `EnqueueOnce` repeat.

Completed records are off by default: the record write is the largest cost of a finish. A completed job is still counted, and its outcome is still published to live watchers. Retention is set per queue object, so give every instance of a queue the same values. Records hold a copy of each payload, so retention bounds Redis memory.

Both queue types implement `contract.QueueInspector`, which VarMQ's `Handler` serves as `GET /queues` and `GET /queues/{id}/jobs`. `GET /queues/{id}/jobs/{jobId}` returns 501: redisq does not implement `contract.JobReader` yet.

`Purge` deletes all of a queue's jobs, records and counters; consumer state, `EnqueueOnce` IDs and the pause flag stay. A purged workflow task ends `cancelled`, so its workflow goes on. Purge decodes every queued and processing item inside Redis to find workflow tasks, so a queue of millions blocks Redis while it runs.

## Outcomes

`Acknowledge`, `AcknowledgeResult`, `Reject` and `AcknowledgeCancelled` publish the outcome on `<key>:done:<job id>`
in the same script, kept record or not. So does a pop that drops a cancelled job. A watch
subscribes that channel on the queue object's one pub/sub connection, reads the job record right after, and again
each sweep (1 s), so a job that ended before the watch, or a message lost in a reconnect, is still reported while
its record is kept. Without completed records a watch must be live when its job completes. VarMQ does this for a job added with an ID: it subscribes before the push (`SubscribeOutcome`), so its `Wait` returns. `varmq.OpenJob` on a job that already completed, or a message lost in a reconnect, still waits for good without records. `AcknowledgeResult` stores the result raw, big integers intact. `Close` drops watchers without calling them.

## Pause

`Pause` sets `<key>:paused` to the pause time. The flag has no expiry, so it survives restarts, and `Purge` keeps it.
While the flag exists, every pop hands out nothing: plain or acknowledged, one item or a batch.
Enqueue, `Acknowledge`, `Reject` and requeues go on as before. `Resume` deletes the flag and wakes idle consumers.

Each queue object caches the flag for `Paused` and `OnPauseChange`. Its own calls, pop replies, the `<key>:control`
channel and the 1 s sweep update the cache, so a lost message costs at most a second. `QueueStats` reports `paused`
and `paused_at`. Upgrade every consumer before you pause a queue: an older version ignores the flag.

## Cancel

A waiting job is dropped by the pop that would hand it out. Its record and outcome are `cancelled`, and it never runs.
A waiting workflow task is the exception: it is handed out and runs unless its workflow is cancelled, so cancel it
with the workflow.

A running job is announced on `<key>:control` to `OnCancel` callbacks. VarMQ then cancels the job's context. If the
handler returns an error or panics, VarMQ finishes the job with `AcknowledgeCancelled`: as `Reject`, but with state
`cancelled`. If the handler finishes anyway, the job completes as usual. Storage never stops a running job itself.

Each mark lives 24 hours in the sorted set `<key>:cancelled`, with its expiry as the score. With no marks, a pop costs
one more `EXISTS`. `Purge` deletes the marks. Any ID without an ended record can be marked, even one not pushed yet.
A later plain `Enqueue` of that ID is dropped if it is popped before the mark expires (`EnqueueOnce` clears the mark). Use job IDs that others cannot guess, and authorize and rate-limit untrusted callers of `CancelJob`.

## Instance reports

With `WithInstanceReports(d)`, each report overwrites one field of `redisq:[ns:]{instances}` and its time in `redisq:[ns:]{instances}:beats`, from the Redis clock. A worker's start, stop, pause, resume or concurrency change is reported at once; load and counts follow the interval. A process that stops without `Close` shows as lost after 3 intervals; its record is pruned after 5 minutes, and both keys expire when no process reports.

`varmq.InstanceID` names the process (default hostname; read once, so set it first). An empty one means no reports. Turn reports on for one client per namespace: `Close` removes the process's shared record.

## Cost

Every queue object, producers included, runs one sweep script a second and holds one pub/sub connection; about once a second per key it also counts subscribers (`PUBSUB NUMSUB`) for the consumers holding jobs. Each pop that hands out jobs also writes the heartbeat. A dead consumer or a `Close` reads every pending ack ID once.

## Workflow store

A VarMQ workflow is a DAG of jobs across queues. Its state lives in a workflow store, separate from the queues. `NewWorkflowStore(qs)` makes one for the scope of `qs`: the Redis address, the database and the namespace. Every queue of that scope reports it with `ScopeID()`. When a worker takes a task, VarMQ finds the store by that scope, so a process that runs workflow tasks must make a store for the scope, or VarMQ does not run those tasks and reports an error. A process has one store per scope; a second returns `contract.ErrScopeRegistered` until you close the first. The store settles the tasks of every client of the scope with its own connection, so use one Redis credential (ACL user and TLS settings) per scope in a process.

**Finishing a task.** One script settles the task's job and pushes the tasks it releases, so a crash never leaves a workflow between the two. VarMQ calls `store.FinishTask(queueID, ackID, end)`. The store finds the queue from its key, so the queue can come from any client of the scope. A task's job record uses the retention set on the queue object in the same process, whichever client made it, else the defaults.

**Keys.** `redisq:[ns:]wf:<id>`, `redisq:[ns:]wf:index` and `redisq:[ns:]wf:index:states`. A workflow record shows, for each task and each undo, the time of its push, its start and its end, on the Redis clock.

**Counts.** `WorkflowCounts` (VarMQ's `GET /workflow-counts`) reads `wf:index:states`. If its size differs from `wf:index`, it is rebuilt from the workflow hashes, at most once per 30 s per process. A workflow whose hash expired counts until the trim drops it.

**Limits.**

- Every consumer of a queue that carries workflow tasks must run a redisq with workflows.
- Anyone who can push to a task's queue can push a copy of that task: treat push access as trusted.
- Do not use `SetExpiration` on a queue that carries workflow tasks: workflow pushes do not renew it, and Submit refuses such a queue object.
- A `Purge` in a process with no store uses the default workflow retention.

## Diagrams

The four SVGs above come from `assets/diagrams/gen` (`make diagrams`); each generator asserts the behaviour it draws. Their facts, with code citations, are in [`assets/diagrams/gen/STORYBOARD.md`](../assets/diagrams/gen/STORYBOARD.md).
