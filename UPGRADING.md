# Upgrading

## From 1.5.x

- Keys moved: every key and channel is `redisq:[ns:]fifo:{key}` or `redisq:[ns:]prio:{key}` plus its suffix. This version does not read the old keys (`orders`, `orders:idle`, ...), so drain old queues, or move their items, before you switch.
- Queue keys must be non-empty and free of `{` and `}`; a constructor panics otherwise.
- `NewDistributedQueue`, `NewDistributedPriorityQueue`, the `DistributedQueue` and `DistributedPriorityQueue` aliases and `SetAckTimeout` are gone. Use `NewQueue`, `NewPriorityQueue`, `Queue`, `PriorityQueue` and `SetVisibilityTimeout`: every queue now does what the distributed ones did.
- Completed job records are off by default. Call `SetCompletedRetention` to list completed jobs, or to let a watch that starts after its job ended still get the outcome.
- Before you pause a queue, every consumer must run this version: an older one ignores the pause. Every consumer of a queue that carries workflow tasks must run this version too.
- With VarMQ, use a VarMQ newer than v1.10.0. An older one acknowledges a failed job instead of rejecting it, and has no queue pause or job cancel.
- Workflow counts: while a process on an older redisq (no `wf:index:states`) still writes workflows, `WorkflowCounts` can be off. After the last old process stops, run `DEL redisq:[ns:]wf:index:states` once; the next `WorkflowCounts` rebuilds it.
- ACL users: the new keys all start `redisq:`. `WorkflowCounts` and the pre-run check (`Runnable`) need extra commands; see [CHANGELOG.md](CHANGELOG.md).
