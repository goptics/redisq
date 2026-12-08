# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `@goptics/redisq` in `typescript/`: the TypeScript port for VarMQ's TypeScript core, Node 22+ and Bun, Redis 7.2+. Same keys, scripts (generated from Go by `TestDumpScripts`), ack IDs and workflow bytes, so Go and TypeScript processes share queues and workflows. Ships VarMQ `spec/redis-storage.md` 1.10.1. Warns through `onError` when the event loop stalls past half the heartbeat timeout. Not on npm yet: waits for `@goptics/varmq`
- `make release-ts` and the `typescript/v*` tag workflow (`npm publish --provenance`)

## [1.6.0] - 2026-12-02

Requires `github.com/goptics/varmq/contract` v0.9.0 and VarMQ ≥ v1.11.0 (#33, #34). Follows VarMQ's `spec/redis-storage.md` 1.10.0

### Added

- `New` takes options; `WithNamespace(ns)` scopes keys under `redisq:ns:` (#27)
- Job Records and stats, as varmq's `spec/redis-storage.md`: `Acknowledge` and the new `Reject(ackID, reason)` count the job in `:stats` and keep its record, trimmed by count and age, in one script (#29)
- `SetCompletedRetention` and `SetFailedRetention`: by default no completed record and the last 10,000 failed jobs for 7 days (#29, #42)
- `Purge` deletes a queue's jobs and job data; consumer state and `EnqueueOnce` ids stay (#29)
- Both queue kinds implement `contract.QueueInspector` (`QueueID`, `QueueStats`, `Jobs`), so VarMQ's REST API and vartop list them (#29, #33)
- `WithInstanceReports(interval)`: reports this process's VarMQ workers to `redisq:[ns:]{instances}` every 1-60s; the value `New` returns implements `contract.InstanceRegistry` (#30)
- Queue pause: `Pause`, `Resume`, `Paused`, `OnPauseChange`, `PauseRefusals`. The `<key>:paused` flag stops every pop in every process; adds, acks and requeues go on; `QueueStats` reports it (#32)
- Job outcome: finishes publish `contract.JobOutcome` on `<key>:done:<job id>` for jobs with an id. `WatchOutcome`, `AcknowledgeResult` (result JSON in outcome and record) and `SubscribeOutcome` (VarMQ subscribes before the push; matches contract v0.10.0 `OutcomeSubscriber` by method set). A watch that starts after its job completed needs a completed record: `SetCompletedRetention(1000, 24*time.Hour)` (#33, #42)
- Job cancel: `CancelJob(id)`, `OnCancel`, `AcknowledgeCancelled`. Every pop drops a waiting job with a live mark (outcome `cancelled`). Unknown ids get marked too: authorize and rate-limit untrusted callers (#33)
- Workflows: `NewWorkflowStore(qs, opts...)` (`contract.WorkflowStore`, `WorkflowInspector`, `WorkflowKeyLister`, `WorkflowCounter`), registered by scope, so VarMQ workers in any process run one DAG across redisq queues. Submit, finish, cancel and purge are one script each; task times in records. `WithWorkflowResultLimit` (64 KiB, `ErrResultTooLarge`), `WithWorkflowRetention` (7 days). Needs one Redis (no Cluster). Anyone who can push to a task's queue can push a copy of the task: treat push access as trusted. `examples/workflow` (#34, #40, #41)
- `ScopeID()` on every queue (#40)
- New keys `<key>:started`, `:attempts`, `:jobs`, `:completed`, `:failed`, `:stats`, `:paused`, `:cancelled`, `redisq:[ns:]{instances}`, `:beats`, `redisq:[ns:]wf:<id>`, `wf:index`, `wf:index:states`; channels `<key>:control`, `<key>:done:<job id>` (#29, #30, #32, #33, #34, #41)

### Changed

- README is a landing page; reference moved to the package doc and `Example` funcs, `docs/design.md` and `UPGRADING.md` (#43)
- **Breaking:** every key and channel is `redisq:[ns:]fifo:{key}` or `redisq:[ns:]prio:{key}` plus its suffix. A FIFO and a priority queue of one name no longer collide, and a queue's keys share a Redis Cluster slot. Keys written by 1.5.x are not read: drain those queues before upgrading (#27)
- **Breaking:** queue keys must be non-empty and free of `{` and `}`; a constructor panics otherwise (#27)
- **Breaking:** `Queue` and `PriorityQueue` do all that `DistributedQueue` / `DistributedPriorityQueue` did: `Subscribe` makes an object a consumer, and every enqueue and requeue wakes idle consumers. Older plain consumers keep polling (#33)
- **Breaking:** `Enqueue` / `EnqueueOnce` refuse (`false`) JSON that Redis Lua cjson can't decode: nesting over 1000, a lone UTF-16 surrogate escape (`\ud800`). 1.5.x stored it (#33)
- `SetDedupWindow(<=0)` turns off only the dedupe: `EnqueueOnce` with an id still drops its old record and cancel mark (was a plain `Enqueue`) (#33)
- `Dequeue` (no ack) is a script on both kinds, to check the pause (#32)
- Group commit: overlapping finishes of one object run as one script, overlapping FIFO pushes as one push script. No timer: a lone call runs at once. Max 256 per call; a failed call fails its whole batch (#42)
- Throughput against 1.5.x: many producers faster, as overlapping pushes and finishes batch; one producer slower, as it has no batch to share and each push also wakes an idle consumer (#33, #42)
- Mixed versions: pause holds only once every consumer runs this version; every consumer of a queue that carries workflow tasks must run it (#32, #34)
- **Upgrade, ACL users:** new scripts need `+evalsha +eval`; `WorkflowCounts` needs `+multi +exec +zcard +zcount +zscan +zrem +zscore +hget +zadd`; `Runnable` writes (`+hget +hmget +hset +time`); `Instances` needs `+time +zrange +hgetall +multi +exec` (#30, #41)

### Removed

- **Breaking:** `NewDistributedQueue`, `NewDistributedPriorityQueue`, the `DistributedQueue` and `DistributedPriorityQueue` aliases, `dq.Queue`, `dpq.PriorityQueue` and `SetAckTimeout`: use `NewQueue`, `NewPriorityQueue`, `Queue`, `PriorityQueue` and `SetVisibilityTimeout` (#40)

## [1.5.1] - 2026-10-31

### Added

- `Queue` and `PriorityQueue` subscribe to their wake channel as distributed queues do, so one whose process exits without `Close` has its items requeued in about 3-4s instead of after the 30s heartbeat timeout, and a restarted process gets back the jobs its crashed run held about 3s after it starts; a live process's jobs stay put, as no blind requeue runs on start (#26)

### Changed

- A queue object counts as gone once its subscription has been missing 2.5s with no sweep of its own, down from 5s: a dead distributed consumer's items come back in about 3-4s instead of 6s (#26)
- A new queue object sweeps once at construction, as well as every second after; this replaces its startup `RequeueNackedItems` (#26)
- Every queue object holds one pub/sub connection; distributed ones share it with their `Notification` instead of opening a second (#26)

## [1.5.0] - 2026-10-24

### Added

- `DequeueBatchWithAckIds` pops up to 1000 items in one retry-safe round trip, on all four queue types (#14)
- `DequeueBatchWithAckIds` sizes each call by recent runs, so it may return fewer items than are queued with `remaining > 0` (#15)
- `EnqueueOnce` stores a job once per id within a dedup window; `SetDedupWindow` sets it, 5m by default (#18)
- `SetHeartbeatTimeout`: how long a consumer may go without reaching Redis before its un-acked items are requeued, 30s by default (#21)
- A distributed consumer that exits without `Close` has its items requeued in about 6s, once its pub/sub subscription has been gone 5s (#21)
- New keys `<key>:idle`, `<key>:seq`, `<key>:prio`, `<key>:dedup:<id>`, `<key>:heartbeats`, `<key>:heartbeats:clock`, `<key>:presence` and pub/sub channels `<key>:wake:<id>` (#5, #8, #11, #18, #21)
- `make diagrams` regenerates the animated README diagrams and checks the behaviour they draw (#22)

### Changed

- **Breaking:** an enqueue wakes up to one idle consumer per waiting item, each on its own channel, instead of broadcasting to all; upgrade consumers before producers (#11)
- **Breaking:** heartbeats are on by default: a consumer frozen or cut off from Redis for over 30s has its running jobs requeued, and its late `Acknowledge` still returns true (#21)
- **Breaking:** `Close` requeues the items the object popped with an ack ID and has not acknowledged, and can return an error; stop workers before `Close` (#21)
- **Breaking:** priority queue members carry a sequence prefix; upgrade every consumer of a priority queue together (#5)
- **Breaking:** Redis must allow Lua scripts (`EVALSHA`); pops, pushes, the sweep and `Close` run as scripts (#3, #5, #7, #21)
- **Breaking:** requires Go 1.26, for go-redis v9.23.0 (#20)
- On a distributed consumer, a `Len()` of 0 or an empty dequeue joins the idle set (#11)
- A busy distributed consumer stays out of the idle set, so wakes go to free ones; one that stops pulling before the queue empties waits for the nudge (#23)
- Each distributed consumer runs a 1s nudge: while items wait, its `Subscribe` handlers get `"enqueued"` even with no new enqueue (#11)
- The sweep and `Close` of a distributed queue wake up to one idle consumer per item they requeue (#7, #11, #21)
- varmq's `Submitted` metric counts wakes, not jobs (#11)
- Ack IDs look like `<prefix>:<reservation>:<index>` instead of a cuid (#14)
- `PriorityQueue.Remove` scans the queue, O(n), to match a member's sequence prefix (#5)
- Queue methods no longer hold a mutex across Redis calls (#13)
- `Notification.Start` does nothing after its first call (#11)
- Upgraded go-redis from v9.7.3 to v9.23.0; `New` keeps 9.7's 3s read timeout and 512ms max retry backoff unless the URL sets them, and dials once (#20)
- go-redis v9.23.0 retries pool and dial timeouts, so a call to a host that drops packets can take about 20s to fail (#20)
- Pipelines use a separate pool of up to 10 connections; `pipeline_pool_size=-1` in the URL turns it off (#20)
- Maintenance notifications are on by default; go-redis relaxes its timeouts to 10s while Redis Cloud or Redis Software signals maintenance (#20)
- A zero duration with a unit in the URL (`read_timeout=0s`) turns that timeout off instead of meaning the default (#20)
- README rewritten, with animated diagrams of acks, wakes, `Close` and crash recovery (#19, #22)
- The varmq consumer example stops its worker and closes the queue on SIGINT/SIGTERM (#21)
- CI also runs the tests on Redis 6.0, the oldest supported version (#16)

### Deprecated

- `SetAckTimeout` is an alias of `SetVisibilityTimeout`, and a value of 0 or less is ignored (#4)

### Removed

- **Breaking:** `Notification.Send`, the `"dequeued"` notification and the shared `<key>:notifications` channel (#11)
- The `github.com/lucsky/cuid` dependency; IDs come from `crypto/rand` (#18)

### Fixed

- A client that dies mid-`DequeueWithAckId` no longer loses the job: pop and pending bookkeeping run in one script (#3)
- A go-redis re-send of `DequeueWithAckId` no longer loses a job, and a failed call's items come back on the next ack pop with room for them (#12)
- `PrepareForFutureAck` runs atomically (#12)
- The ack timeout requeues pending jobs instead of deleting them (#4)
- Expired items are requeued every second while running, not only when a queue is created; each queue object sweeps until `Close` (#7, #21)
- Visibility deadlines keep sub-second precision, so a job is no longer requeued up to 1s early (#7)
- Visibility deadlines come from Redis `TIME` when the pop runs, so a delayed pop or a skewed client clock no longer gets an already-expired item (#16)
- A priority queue keeps identical jobs, and FIFO order within a priority (#5)
- Concurrent requeues move each expired item exactly once (#6)
- Priority jobs are requeued at their original priority (#8)
- A failed priority enqueue no longer publishes `"enqueued"` (#9)
- `Listen` stops signal delivery when it returns (#10)
- Containers started together with the same pid and host can no longer get colliding ack IDs (#18)

## [1.4.0] - 2026-01-29

### Added

- Visibility timeout for reliable message processing
  - `SetVisibilityTimeout` - Configure how long items remain invisible after dequeue
  - Items automatically become visible again if not acknowledged within timeout
  - Time-based requeuing of unacknowledged items using Redis sorted sets
- Dockertest integration for automated Redis container management during tests
- Makefile with `test`, `format`, and `release` targets
- Example docker compose configuration in `examples/varmq/`

### Changed

- Tests no longer require a pre-running Redis server
- Simplified CI workflow by removing Redis service dependency
- Updated README with new testing instructions
- Improved README author section formatting

### Removed

- Removed `godotenv` dependency (no longer needed)
- Removed Redis service configuration from GitHub Actions workflow
- Removed example `.env` file (no longer required)

## [1.3.1] - 2025-05-01

### Changed

- Moved repository from fahimfaisaal to goptics organization

## [1.3.0] - 2025-04-30

### Added

`DequeueWithAckID` - Dequeue items with automatic acknowledgment ID assignment

## [1.2.0] - 2025-04-26

### Changed

- Streamlined notification callback function signature to only include action parameter
- Made notification system more lightweight and easier to use
- Introduced `Remove` method to remove specific items from the queue

## [1.1.0] - 2025-04-24

### Added

- Acknowledgment system for reliable queue processing:
  - `PrepareForFutureAck` - Add items to a separate pending hash with acknowledgment ID
  - `Acknowledge` - Confirm successful processing of items
  - `RequeueNackedItems` - Move unacknowledged items back to front of queue (FIFO)
  - `SetAckTimeout` - Configure timeout for acknowledgment processing
  - `GetNackedItemsCount` - Retrieve count of pending items awaiting acknowledgment
- Updated documentation with acknowledgment feature examples

### Changed

- Made `RequeueNackedItems` method public for manual requeuing of unacknowledged items
- Enhanced queue system attempt to requeue unacknowledged items
- Improved thread safety for high concurrency acknowledgment processing

## [1.0.0] - 2025-03-25

### Added

- Priority Queue implementation with Redis sorted sets
- Distributed Priority Queue with real-time notifications
- Comprehensive test coverage for priority queue operations
- Priority-based message ordering
- Documentation for priority queue usage

### Changed

- Renamed `Clear` method to `Purge` for better semantic clarity
- Improved error handling in queue operations
- Enhanced documentation with more detailed examples
- Updated Go module dependencies to latest versions
- Optimized Redis operations for better performance

## [0.1.0] - 2025-03-24

### Added

- Initial release of Redisq
- Thread-safe queue implementation with Redis backend
- Simple queue operations:
  - `Enqueue` - Add items to queue (supports string and []byte)
  - `Dequeue` - Remove and return items from queue
  - `Len` - Get queue length
  - `Values` - Get all queue values
  - `Clear` - Remove all items from queue
  - `Close` - Gracefully close queue
- Distributed queue with real-time notifications:
  - Pub/Sub notification system
  - Event broadcasting for queue operations
  - Support for multiple subscribers
  - Automatic notification on enqueue/dequeue
- Queue item expiration support
- Graceful shutdown handling
- Environment-based configuration
- Comprehensive test suite with race condition detection
- CI/CD pipeline with GitHub Actions
- Redis connection support:
  - Standard Redis URL format
  - Password authentication
  - Database selection
  - Username support

### Security

- Thread-safe operations with mutex locks
- Graceful handling of Redis connection errors
- Proper cleanup of resources on shutdown

[Unreleased]: https://github.com/goptics/redisq/compare/v1.6.0...HEAD
[1.0.0]: https://github.com/goptics/redisq/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/goptics/redisq/releases/tag/v0.1.0
[1.1.0]: https://github.com/goptics/redisq/compare/v1.0.0...v1.1.0
[1.2.0]: https://github.com/goptics/redisq/compare/v1.1.0...v1.2.0
[1.3.0]: https://github.com/goptics/redisq/compare/v1.2.0...v1.3.0
[1.3.1]: https://github.com/goptics/redisq/compare/v1.3.0...v1.3.1
[1.4.0]: https://github.com/goptics/redisq/compare/v1.3.1...v1.4.0
[1.5.0]: https://github.com/goptics/redisq/compare/v1.4.0...v1.5.0
[1.5.1]: https://github.com/goptics/redisq/compare/v1.5.0...v1.5.1
[1.6.0]: https://github.com/goptics/redisq/compare/v1.5.1...v1.6.0
