# @goptics/redisq

Redis storage for [`@goptics/varmq`](https://github.com/goptics/varmq/tree/main/typescript) (TypeScript). FIFO and priority queues shared across processes and across languages: same keys, scripts and ack IDs as Go [redisq](https://github.com/goptics/redisq), so Go and TS processes produce and consume one queue.

```
@goptics/redisq 0.1.x ↔ @goptics/varmq ^0.1 ↔ redis-storage 1.10.0 ↔ redisq Go v1.6.x ↔ Redis 7.2+
```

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
await queue.add({ to: "a@example.com" })
await queue.add({ to: "b@example.com" }, { jobId: "welcome-b" }) // stored once per id (dedupe window)

await worker.stopAndWait()
await qs.close() // stops the sweep, hands back unacked jobs, closes connections
```

Queue options (ms, Go defaults): `visibilityTimeout` 300 000, `heartbeatTimeout` 30 000 (min 5 000, 0 off), `dedupWindow` 300 000, `completedRetention` unset (no completed records), `failedRetention` 10 000 for 7 days.

## Go interop

Keys, Lua scripts (generated from Go: `src/scripts.gen.ts`), ack IDs, queue ID and scope ID match Go redisq. `tests/interop.test.ts` checks it against Go on every CI run.

- Payloads are JSON envelopes, bytes kept as written. Binary: base64 by hand (Go `[]byte` marshals base64). Integers > 2^53: send as string.
- Enqueue with an id is Go `EnqueueOnce`: a repeat within the window stores nothing and resolves `true`.
- Every process on a queue runs the same storage spec version.
- Handlers async; CPU work in `worker_threads`. A blocked event loop misses heartbeats, and another process runs the job again.

Phase 1: queues only. Not yet: result ack, outcomes, cancel, pause, inspection, instance records, workflow store. Capacity is not supported (as Go).
