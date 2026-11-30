// Package redisq provides Redis-backed FIFO and priority queues that many
// processes share, and the storage adapter for VarMQ
// (github.com/goptics/varmq).
//
// # Keys
//
// Every key and channel starts with redisq: and then the namespace, if any
// (WithNamespace). A FIFO queue named orders lives under
// redisq:fifo:{orders}, a priority queue of the same name under
// redisq:prio:{orders}; they are separate queues. A queue's keys share one
// hash slot, but redisq needs one Redis server: Redis Cluster is not
// supported. Queue keys and namespaces must not contain { or }, and a queue
// key must not be empty; New and the constructors panic otherwise.
//
// # Items
//
// An item is a string or a []byte; Enqueue returns false for others, and for
// JSON that Redis's Lua cannot decode (nested deeper than 1000). Items come
// back as []byte. A job has an ID when its item is a JSON object with an "id"
// field, as VarMQ jobs with an ID are. Only a job with an ID gets an outcome
// or can be cancelled.
//
// # Acknowledgments and recovery
//
// DequeueWithAckId and DequeueBatchWithAckIds move items to pending in one
// script, with a deadline on Redis's clock (SetVisibilityTimeout, 5 minutes by
// default). Acknowledge completes a job, Reject fails it for good. A pending
// item returns to the queue when its deadline passes, when its queue object
// closes (at once), when its process dies (about 3-4s later), or when its
// process goes without Redis for the heartbeat timeout (SetHeartbeatTimeout,
// 30s by default). An Acknowledge after Close fails, so stop workers before
// Close. Delivery is at least once.
//
// # Wakes
//
// A queue object that called Subscribe is a consumer. When it finds the queue
// empty it joins the queue's idle set, and an enqueue wakes up to one idle
// consumer per waiting job. A once-a-second nudge covers a lost wake.
//
// # Enqueue once
//
// EnqueueOnce stores a job once per ID within the dedup window
// (SetDedupWindow, 5 minutes by default). The ID stays taken for the whole
// window, even after its job ends. Use globally unique IDs (UUID, nanoid),
// never a per-process counter.
//
// # Job records
//
// Each finish counts the job and, by retention, keeps its record: failed
// records 10000 / 7 days by default (SetFailedRetention), completed records
// off by default (SetCompletedRetention). QueueStats and Jobs read them; both
// queue types implement contract.QueueInspector for VarMQ's REST API.
//
// # Outcomes, pause and cancel
//
// Every finish publishes the job's outcome. WatchOutcome reports it to any
// process, also from the record if the job ended before the watch and its
// record is kept. Pause stops every consumer of a queue in every process until
// Resume. CancelJob drops a waiting job when a pop meets it and announces a
// running one to OnCancel callbacks; a mark lasts 24 hours. Authorize callers
// of Pause, Resume and CancelJob, and use job IDs others cannot guess.
//
// # Workflows
//
// NewWorkflowStore makes the VarMQ workflow store for the Redis address,
// database and namespace of a Queues client. Every process that runs workflow
// tasks needs one.
//
// docs/design.md in the repository covers how acks, wakes, handover, pause,
// cancel and the workflow store work, with diagrams.
package redisq
