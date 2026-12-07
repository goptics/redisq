<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/text-logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/text-logo.svg">
  <img alt="redisq" width="320px" src="./assets/text-logo.svg">
</picture>

<p>Distributed job queues for Go, stored in Redis.</p>

<p>
  <a href="https://pkg.go.dev/github.com/goptics/redisq"><img src="https://img.shields.io/badge/go-reference-00ADD8?style=flat-square&logo=go" alt="Go Reference"></a>
  <a href="https://github.com/goptics/redisq/actions/workflows/redisq.yml"><img src="https://img.shields.io/github/actions/workflow/status/goptics/redisq/redisq.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="https://codecov.io/gh/goptics/redisq"><img src="https://img.shields.io/codecov/c/github/goptics/redisq?style=flat-square" alt="Codecov"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT"></a>
</p>
</div>

redisq gives you FIFO and priority queues on Redis that many processes share: an enqueue wakes an idle consumer, and a consumer that closes or dies hands its jobs back. It is also the Redis storage adapter for [VarMQ](https://github.com/goptics/varmq).

## Features

- FIFO and priority queues; an enqueue wakes idle consumers
- Acknowledge and reject; jobs of a closed consumer return at once, of a dead one in seconds
- Enqueue once per job ID
- Batch claims of up to 1000 jobs per round trip
- Job outcome, cancel and pause, across processes
- VarMQ workflows, and instance reports for dashboards

## Install

```bash
go get github.com/goptics/redisq
```

Needs Go 1.26+ and Redis 6.0+.

## Quick start

```go
package main

import (
	"fmt"

	"github.com/goptics/redisq"
)

func main() {
	qs := redisq.New("redis://localhost:6379") // panics on an invalid URL
	defer qs.Close()

	q := qs.NewQueue("jobs")
	defer q.Close()

	q.Enqueue("hello") // string or []byte

	if item, ok := q.Dequeue(); ok {
		fmt.Println(string(item.([]byte)))
	}
}
```

## Usage

### Priority

Lower number first.

```go
pq := qs.NewPriorityQueue("emails")
pq.Enqueue("newsletter", 3)
pq.Enqueue("password reset", 1)

item, _ := pq.Dequeue() // "password reset"
```

### Acknowledge

A job you don't acknowledge returns to the queue after the visibility timeout, or sooner if its consumer closes or dies.

```go
item, ok, ackID := q.DequeueWithAckId()
if ok {
	if err := process(item); err != nil {
		q.Reject(ackID, err.Error()) // failed for good, not requeued
	} else {
		q.Acknowledge(ackID)
	}
}
```

Batch: `q.DequeueBatchWithAckIds(items, ackIDs)` claims as many as both slices hold, in one round trip.

`Close` hands back every job the queue object took and did not acknowledge, so stop your workers first.

### Enqueue once

```go
q.EnqueueOnce("send invoice 42", "invoice-42") // stored
q.EnqueueOnce("send invoice 42", "invoice-42") // true, nothing stored
```

An ID stays taken for the dedup window (5 minutes), even after its job ends.

### With VarMQ

```go
q := qs.NewQueue("jobs")

worker := varmq.NewWorker(func(j varmq.Job[string]) {
	fmt.Println(j.Data())
})
defer worker.WaitAndStop()

worker.WithQueue(q).Add("hello")
```

Outcome, cancel, pause and inspection then work through VarMQ and its REST API, in any process. Needs VarMQ newer than v1.10.0 (unreleased; use VarMQ `main` until the next release) and Go 1.27+. Full producer and consumer: [examples/varmq](examples/varmq).

### Workflows

```go
store, _ := redisq.NewWorkflowStore(qs) // in every process that runs workflow tasks
defer store.Close()                     // before qs.Close

worker := varmq.NewErrWorker(func(j varmq.Job[string]) error { return nil })
defer worker.WaitAndStop()

wf := varmq.NewWorkflow(store)
a := wf.Add("resize", worker.WithQueue(qs.NewQueue("resize")), "photo.jpg")
wf.Add("publish", worker.WithQueue(qs.NewQueue("publish")), "photo.jpg").After(a)

wf.Submit(ctx)
record, _ := wf.Wait()
```

Full program: [examples/workflow](examples/workflow).

## Options

| Option | On | Default | Effect |
|---|---|---|---|
| `WithNamespace(ns)` | `New` | none | Keys start `redisq:<ns>:` instead of `redisq:` |
| `WithInstanceReports(d)` | `New` | off | Report this process's VarMQ workers to Redis every `d` (1s to 60s), for dashboards such as vartop |
| `SetVisibilityTimeout(d)` | queue | `5m` | How long a taken job may run before it returns; keep it above your slowest job |
| `SetHeartbeatTimeout(d)` | queue | `30s` | How long a frozen or cut-off process keeps its jobs; min `5s`, `0` off |
| `SetDedupWindow(d)` | queue | `5m` | How long an `EnqueueOnce` ID stays taken |
| `SetCompletedRetention(n, age)` | queue | off | Keep completed job records, for inspection and late watches |
| `SetFailedRetention(n, age)` | queue | `10000`, `7d` | Keep failed job records |
| `SetExpiration(d)` | queue | none | TTL on the queue, renewed on every enqueue; not on workflow queues |
| `WithWorkflowResultLimit(n)` | `NewWorkflowStore` | `64 KiB` | Largest task result |
| `WithWorkflowRetention(d)` | `NewWorkflowStore` | `7d` | How long an ended workflow stays |

## Guarantees

go-redis re-sends a command whose reply was lost, so:

| Call | Guarantee | On a lost reply |
|---|---|---|
| `DequeueWithAckId`, `DequeueBatchWithAckIds` | At least once | Items come back on retry, the next call, or after a timeout |
| `Enqueue` | At least once | May store the job twice; `false` is not proof |
| `EnqueueOnce` | Once per ID | Stored once within the dedup window |
| `Acknowledge`, `AcknowledgeResult`, `Reject`, `AcknowledgeCancelled` | Once | The re-send finds the job finished: no second record or outcome |
| `CancelJob` | At least once | May announce the cancel twice |
| `Dequeue` | At most once | Item is gone |

Use `DequeueWithAckId` for jobs you can't lose. Keep the visibility timeout and dedup window above the re-send window: about 4 minutes with the timeouts `New` sets. Full table: [docs/design.md](docs/design.md#delivery-guarantees).

## Limits

- At least once, not exactly once: make handlers idempotent.
- No retry limit or dead-letter queue.
- One Redis server; no Redis Cluster.
- Wakes are best effort; a lost wake costs up to about a second.
- Each queue object runs one script a second and holds one pub/sub connection; count them against `maxclients`.
- Completed records are off by default: a watch that starts after its job completed waits for good, unless you call `SetCompletedRetention`. Pair a watch with a timeout of your own.
- `Purge` on a queue of millions blocks Redis while it runs.
- Before you pause a queue, upgrade every consumer of it to this version; so too for a queue that carries workflow tasks.

## Security

- VarMQ's `Handler` has no auth, and it can pause, stop and cancel. Put auth in front of it.
- Authorize callers of `Pause`, `Resume` and `CancelJob`, and rate-limit `CancelJob`; any ID can be marked cancelled.
- Use job IDs that others cannot guess.
- Anyone who can push to a workflow task's queue can push a copy of that task.

## TypeScript

[`@goptics/redisq`](typescript/README.md) is the same storage for the [VarMQ TypeScript port](https://github.com/goptics/varmq/tree/main/typescript), on Node 22+ and Bun. It uses the same keys, Lua scripts and ack IDs, so Go and TypeScript processes share one queue: either side produces, either side consumes. Workflows run across both too. Not on npm yet: it waits for `@goptics/varmq`.

```bash
npm install @goptics/redisq @goptics/varmq
```

```ts
import { Worker } from "@goptics/varmq"
import { RedisQueues } from "@goptics/redisq"

const qs = await RedisQueues.connect("redis://localhost:6379")
const emails = await qs.queue("emails") // the Go side: qs.NewQueue("emails")

const worker = new Worker<{ to: string }>(async (job) => send(job.data))
await worker.withQueue(emails).add({ to: "a@example.com" })

await worker.stopAndWait()
await qs.close()
```

Needs Redis 7.2+. See [typescript/README.md](typescript/README.md).

## Docs

- [API reference](https://pkg.go.dev/github.com/goptics/redisq): every method, keys, job records, outcomes, pause and cancel
- [Design](docs/design.md): how acks, wakes and handover work, with diagrams; workflow store internals
- [VarMQ Redis guide](https://varmq.goptics.org/persistence/redis/)
- [Upgrading](UPGRADING.md) from 1.5.x
- [Changelog](CHANGELOG.md)

## Contributing

Issues and pull requests are welcome. Tests start Redis in Docker through [dockertest](https://github.com/ory/dockertest), so Docker must be running.

```bash
make test                    # race detector and coverage
REDIS_TAG=6.0 make test      # oldest supported Redis
make format                  # gofmt
make diagrams                # regenerate docs/design.md diagrams (Python 3)
make release VERSION=v1.0.0  # tag and push a signed release
make release-ts VERSION=typescript/v0.1.0  # check a TypeScript release (no tag, no push)
```

## License

[MIT](LICENSE)
