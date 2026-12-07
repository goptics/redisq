// Command tsinterop drives Go redisq for the TypeScript interop test
// (typescript/tests/interop.test.ts). Not a public tool.
//
//	tsinterop ids <ns> <fifo|prio> <name>      print QueueID, ScopeID
//	tsinterop ops <ns>                         scenario K op sequence, then close
//	tsinterop dump <ns>                        normalized key dump of redisq:<ns>:*
//	tsinterop enqueue <ns> <name> <b64 item>   Go Enqueue
//	tsinterop pop <ns> <name>                  DequeueWithAckId + Acknowledge, print item
//	tsinterop hold <ns> <name> <close|die>     pop without ack, then Close or exit
//	tsinterop stats <ns> <name>                QueueStats + completed and failed Jobs
//	tsinterop pause|resume <ns> <name>         Pause or Resume
//	tsinterop cancel <ns> <name> <id>          CancelJob, print whether it had ended
//	tsinterop result <ns> <name> <b64 result>  pop one item, AcknowledgeResult
//	tsinterop watch <ns> <name> <id>           WatchOutcome, print a ready line, then the outcome
//	tsinterop instances <ns> <id> <queue id>   report instance id (worker go-w on queue id)
//	                                           every 1s until Instances() lists 2 live, print them, exit without Close
//	tsinterop wfgolden <ns>                    submit the golden plan g1, print wf:g1 fields but meta and ea:
//	tsinterop wfd <ns> <id> <ok|fail>          submit plan D, print a line; then take t2 from d2,
//	                                           Runnable, FinishTask (completed or failed), print it
//	tsinterop wfrecord <ns> <id>               Record
//	tsinterop wfe <ns> <id> <a> <b> <undo>     submit plan E (JSON data a, b, undo decoded to any), print the error
//	tsinterop bench <ns> [n] [rounds]          throughput bench in namespace <ns><8 random chars>, typescript/bench/throughput.bench.ts's Go
//	                                           counterpart (plain goroutines, no varmq core); prints a table
//
// REDIS_URL picks the server. Output: one JSON document on stdout.
package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/goptics/redisq"
	"github.com/goptics/varmq/contract"
	"github.com/redis/go-redis/v9"
)

func main() {
	if len(os.Args) < 3 {
		fail(fmt.Errorf("usage: tsinterop <cmd> <ns> ..."))
	}
	url := os.Getenv("REDIS_URL")
	cmd, ns, rest := os.Args[1], os.Args[2], os.Args[3:]
	switch cmd {
	case "dump":
		out(dump(url, ns))
		return
	case "instances":
		instances(url, ns, rest[0], rest[1])
		return
	case "bench":
		bench(url, ns, rest)
		return
	}
	qs := redisq.New(url, redisq.WithNamespace(ns))
	defer qs.Close()
	if strings.HasPrefix(cmd, "wf") {
		workflow(url, qs, cmd, ns, rest)
		return
	}
	switch cmd {
	case "ids":
		var q interface {
			QueueID() string
			ScopeID() string
		}
		if rest[0] == "prio" {
			q = qs.NewPriorityQueue(rest[1])
		} else {
			q = qs.NewQueue(rest[1])
		}
		out(map[string]string{"queueId": q.QueueID(), "scopeId": q.ScopeID()})
	case "ops":
		ops(qs)
		out(map[string]bool{"ok": true})
	case "enqueue":
		item, err := base64.StdEncoding.DecodeString(rest[1])
		check(err)
		q := qs.NewQueue(rest[0])
		ok := q.Enqueue(item)
		check(q.Close())
		out(map[string]bool{"ok": ok})
	case "pop":
		q := qs.NewQueue(rest[0])
		item, ok, ack := q.DequeueWithAckId()
		if !ok {
			fail(fmt.Errorf("pop: queue empty"))
		}
		acked := q.Acknowledge(ack)
		check(q.Close())
		out(map[string]any{"item": base64.StdEncoding.EncodeToString(item.([]byte)), "acked": acked})
	case "hold":
		q := qs.NewQueue(rest[0])
		if rest[1] == "die" {
			q.SetVisibilityTimeout(time.Second)
		}
		item, ok, _ := q.DequeueWithAckId()
		if !ok {
			fail(fmt.Errorf("hold: queue empty"))
		}
		fmt.Printf("{%q:%q}\n", "item", base64.StdEncoding.EncodeToString(item.([]byte)))
		if rest[1] == "die" {
			os.Exit(0) // no Close, no release: the item waits for its visibility deadline
		}
		check(q.Close())
	case "stats":
		q := qs.NewQueue(rest[0])
		ctx := context.Background()
		st, err := q.QueueStats(ctx)
		check(err)
		jobs, err := q.Jobs(ctx, contract.JobCompleted, 0, 10)
		check(err)
		failed, err := q.Jobs(ctx, contract.JobFailed, 0, 10)
		check(err)
		check(q.Close())
		out(map[string]any{"stats": st, "completed": jobs, "failed": failed})
	case "pause", "resume":
		q := qs.NewQueue(rest[0])
		if cmd == "pause" {
			check(q.Pause())
		} else {
			check(q.Resume())
		}
		check(q.Close())
		out(map[string]bool{"ok": true})
	case "cancel":
		q := qs.NewQueue(rest[0])
		err := q.CancelJob(rest[1])
		if err != nil && !errors.Is(err, contract.ErrJobEnded) {
			fail(err)
		}
		check(q.Close())
		out(map[string]bool{"ended": err != nil})
	case "result":
		res, err := base64.StdEncoding.DecodeString(rest[1])
		check(err)
		q := qs.NewQueue(rest[0])
		_, ok, ack := q.DequeueWithAckId()
		if !ok {
			fail(fmt.Errorf("result: queue empty"))
		}
		acked := q.AcknowledgeResult(ack, res)
		check(q.Close())
		out(map[string]bool{"acked": acked})
	case "watch":
		q := qs.NewQueue(rest[0])
		got := make(chan contract.JobOutcome, 1)
		q.WatchOutcome(rest[1], func(o contract.JobOutcome) { got <- o })
		out(map[string]bool{"ready": true})
		select {
		case o := <-got:
			var decoded any
			if o.Result != nil {
				check(json.Unmarshal(o.Result, &decoded))
			}
			check(q.Close())
			out(map[string]any{"outcome": o, "decoded": decoded})
		case <-time.After(20 * time.Second):
			fail(fmt.Errorf("watch: no outcome for %q", rest[1]))
		}
	default:
		fail(fmt.Errorf("unknown command %q", cmd))
	}
}

// instances is scenario F's Go side: varmq's instance source stand-in (one
// worker go-w bound to queueID), reports every second, and Instances()
// until it lists two live records. It exits without Close, so the record
// stays live (3 intervals) for the TS side to read.
func instances(url, ns, id, queueID string) {
	started := time.Now().UnixMilli()
	contract.SetInstanceSource(func() contract.InstanceRecord {
		return contract.InstanceRecord{ID: id, Host: "go-host", PID: os.Getpid(), Version: "go", StartedAt: started,
			Workers: []contract.InstanceWorker{{Name: "go-w", Status: "Running", Concurrency: 3, NumIdleWorkers: 3, QueueIDs: []string{queueID}}}}
	})
	qs := redisq.New(url, redisq.WithNamespace(ns), redisq.WithInstanceReports(time.Second))
	reg := qs.(contract.InstanceRegistry)
	for end := time.Now().Add(15 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		recs, err := reg.Instances(context.Background())
		check(err)
		live := 0
		for _, r := range recs {
			if !r.Lost {
				live++
			}
		}
		if live >= 2 {
			out(recs)
			os.Exit(0)
		}
		if time.Now().After(end) {
			fail(fmt.Errorf("instances: %d live after 15s", live))
		}
	}
}

// envelope is the job envelope varmq writes for task (undo: its undo), Go key order.
func envelope(wf, task string, undo bool, data string) []byte {
	id, u := "wf:"+wf+":"+task, ""
	if undo {
		id, u = id+":undo", `,"undo":true`
	}
	return fmt.Appendf(nil, `{"id":%q,"status":"Created","data":%s,"enqueued_at":1765101600000,"wf":%q,"task":%q%s}`, id, data, wf, task, u)
}

// planHash is a copy of varmq's planHash (workflow.go, spec 6.9): this
// module needs only varmq/contract. data and undoData are json.Marshal bytes.
func planHash(p contract.WorkflowPlan, data, undoData [][]byte) string {
	h := sha256.New()
	field := func(b []byte) {
		h.Write(binary.AppendUvarint(nil, uint64(len(b))))
		h.Write(b)
	}
	str := func(s string) { field([]byte(s)) }
	flag := func(b bool) {
		if b {
			h.Write([]byte{1})
		} else {
			h.Write([]byte{0})
		}
	}
	num := func(n int) { h.Write(binary.AppendVarint(nil, int64(n))) }
	num(len(p.Tasks))
	for i, tp := range p.Tasks {
		str(tp.Name)
		str(tp.QueueID)
		flag(tp.HasPriority)
		num(tp.Priority)
		num(len(tp.Deps))
		for _, d := range slices.Sorted(slices.Values(tp.Deps)) {
			str(d)
		}
		flag(tp.Always)
		flag(tp.Undo != nil)
		if tp.Undo != nil {
			str(tp.Undo.QueueID)
			field(undoData[i])
		}
		field(data[i])
	}
	flag(p.FailFast)
	flag(p.UndoOnCancel)
	return hex.EncodeToString(h.Sum(nil))
}

// task is a plan node for the wf commands: data and undo data are JSON.
type task struct {
	name     string
	q        interface{ QueueID() string }
	prio     int
	hasPrio  bool
	deps     []string
	always   bool
	undo     interface{ QueueID() string }
	data     string
	undoData string
}

// plan builds contract.WorkflowPlan with varmq's envelopes and hash.
func plan(id string, failFast, undoOnCancel bool, ts ...task) contract.WorkflowPlan {
	p := contract.WorkflowPlan{ID: id, FailFast: failFast, UndoOnCancel: undoOnCancel}
	data, undoData := make([][]byte, len(ts)), make([][]byte, len(ts))
	for i, t := range ts {
		jid := "wf:" + id + ":" + t.name
		tp := contract.TaskPlan{Name: t.name, JobID: jid, QueueID: t.q.QueueID(), Queue: t.q, Priority: t.prio,
			HasPriority: t.hasPrio, Deps: t.deps, Always: t.always, Item: envelope(id, t.name, false, t.data)}
		data[i] = remarshal(t.data)
		if t.undo != nil {
			tp.Undo = &contract.UndoPlan{JobID: jid + ":undo", QueueID: t.undo.QueueID(), Queue: t.undo, Item: envelope(id, t.name, true, t.undoData)}
			undoData[i] = remarshal(t.undoData)
		}
		p.Tasks = append(p.Tasks, tp)
	}
	p.Hash = planHash(p, data, undoData)
	return p
}

// remarshal is json.Marshal of JSON s decoded to any (objects as maps), as
// varmq hashes a task's data.
func remarshal(s string) []byte {
	var v any
	check(json.Unmarshal([]byte(s), &v))
	b, err := json.Marshal(v)
	check(err)
	return b
}

// workflow runs the wf commands (scenarios D, E, golden t: bytes).
func workflow(url string, qs redisq.Queues, cmd, ns string, rest []string) {
	ctx := context.Background()
	store, err := redisq.NewWorkflowStore(qs)
	check(err)
	defer store.Close()
	switch cmd {
	case "wfgolden":
		a, p, u := qs.NewQueue("ga&<b>"), qs.NewPriorityQueue("gp"), qs.NewPriorityQueue("gu")
		pl := plan("g1", true, false,
			task{name: "a", q: a, undo: u, data: `{"n":1}`, undoData: `"undo-a"`},
			task{name: "b", q: p, prio: 3, hasPrio: true, deps: []string{"a"}, always: true, data: `[1,2]`},
			task{name: "c", q: a, deps: []string{"a", "b"}, data: `"c"`, undo: a, undoData: `{"big":12345678901234567890}`})
		pl.Hash = "golden"
		check(store.Submit(ctx, pl))
		opts, err := redis.ParseURL(url)
		check(err)
		c := redis.NewClient(opts)
		defer c.Close()
		h, err := c.HGetAll(ctx, "redisq:"+ns+":wf:g1").Result()
		check(err)
		for f := range h {
			if f == "meta" || strings.HasPrefix(f, "ea:") {
				delete(h, f)
			}
		}
		out(h)
	case "wfd":
		id := rest[0]
		d1, d2, du := qs.NewQueue("d1"), qs.NewQueue("d2"), qs.NewQueue("du")
		defer d1.Close()
		defer du.Close()
		check(store.Submit(ctx, plan(id, false, true,
			task{name: "t1", q: d1, undo: du, data: `{"n":1}`, undoData: `{"undo":1}`},
			task{name: "t2", q: d2, deps: []string{"t1"}, data: `{"n":2}`})))
		out(map[string]bool{"submitted": true})
		var raw any
		var ack string
		for end := time.Now().Add(20 * time.Second); ; time.Sleep(50 * time.Millisecond) {
			var ok bool
			if raw, ok, ack = d2.DequeueWithAckId(); ok {
				break
			}
			if time.Now().After(end) {
				fail(fmt.Errorf("wfd: no t2 in d2"))
			}
		}
		var e struct {
			Wf, Task string
			Undo     bool
		}
		check(json.Unmarshal(raw.([]byte), &e))
		run, err := store.Runnable(ctx, e.Wf, e.Task, e.Undo)
		check(err)
		end := contract.TaskEnd{Workflow: e.Wf, Task: e.Task, Outcome: contract.OutcomeCompleted, Result: []byte(`{"go":2}`)}
		if rest[1] == "fail" {
			end = contract.TaskEnd{Workflow: e.Wf, Task: e.Task, Outcome: contract.OutcomeFailed, Reason: "go boom"}
		}
		pushed, ok := store.FinishTask(d2.QueueID(), ack, end)
		check(d2.Close())
		out(map[string]any{"runnable": run, "pushed": pushed, "ok": ok})
	case "wfrecord":
		r, err := store.Record(ctx, rest[0])
		check(err)
		out(r)
	case "wfe":
		a, b := qs.NewQueue("ea"), qs.NewPriorityQueue("eb")
		err := store.Submit(ctx, plan(rest[0], false, true,
			task{name: "a", q: a, data: rest[1]},
			task{name: "b", q: b, prio: 2, hasPrio: true, deps: []string{"a"}, undo: a, data: rest[2], undoData: rest[3]}))
		msg := ""
		if err != nil {
			msg = err.Error()
		}
		out(map[string]any{"err": msg, "exists": errors.Is(err, contract.ErrWorkflowExists)})
	default:
		fail(fmt.Errorf("unknown command %q", cmd))
	}
}

// Scenario K items: fixed bytes, the TS side pushes the same.
const (
	e1 = `{"id":"k1","status":"Created","data":{"n":1},"enqueued_at":1765101600000}`
	e2 = `{"id":"k2","status":"Created","data":"two","enqueued_at":1765101600001}`
	e3 = `{"id":"","status":"Created","data":[3],"enqueued_at":1765101600002}`
	e4 = `{"id":"k4","status":"Created","data":null,"enqueued_at":1765101600003}`
	p1 = `{"id":"p1","status":"Created","data":"five","enqueued_at":1765101600010}`
	p2 = `{"id":"","status":"Created","data":"one","enqueued_at":1765101600011}`
	p3 = `{"id":"p3","status":"Created","data":"three","enqueued_at":1765101600012}`
)

// ops is scenario K: the same calls as the TS side, in the same order.
func ops(qs redisq.Queues) {
	q := qs.NewQueue("k")
	q.SetCompletedRetention(100, time.Hour)
	must(q.Enqueue([]byte(e1)))
	must(q.EnqueueOnce([]byte(e2), "k2"))
	must(q.EnqueueOnce([]byte(e2), "k2")) // dedupe repeat
	must(q.Enqueue([]byte(e3)))
	must(q.Enqueue([]byte(e4)))
	_, ok, ack := q.DequeueWithAckId()
	must(ok)
	must(q.Acknowledge(ack))
	items, acks := make([]any, 2), make([]string, 2)
	n, _, err := q.DequeueBatchWithAckIds(items, acks)
	check(err)
	must(n == 2)
	must(q.Reject(acks[0], "boom"))
	must(q.Acknowledge(acks[1]))
	_, ok, _ = q.DequeueWithAckId() // e4, left unacked: Close hands it back
	must(ok)

	pq := qs.NewPriorityQueue("kp")
	pq.SetCompletedRetention(100, time.Hour)
	must(pq.Enqueue([]byte(p1), 5))
	must(pq.Enqueue([]byte(p2), 1))
	must(pq.EnqueueOnce([]byte(p3), 3, "p3"))
	_, ok, ack = pq.DequeueWithAckId()
	must(ok)
	must(pq.Acknowledge(ack))
	n, _, err = pq.DequeueBatchWithAckIds(items, acks)
	check(err)
	must(n == 2)
	must(pq.Reject(acks[0], "bad"))
	// acks[1] left unacked: Close hands it back at its priority

	check(q.Close())
	check(pq.Close())
}

var (
	owner = regexp.MustCompile(`[A-Z2-7]{52}:(\d{20})`)
	nonce = regexp.MustCompile(`:purge:[A-Z2-7]{26}$`)
	stamp = regexp.MustCompile(`\b1\d{9}(\d{3})?(\.\d+)?\b`) // Unix s or ms, s with fraction
)

// norm drops what differs between two runs of the same ops: owner IDs
// (random) and times. The reservation stays.
func norm(s string) string {
	s = owner.ReplaceAllString(s, "<owner>:r$1")
	return stamp.ReplaceAllString(s, "<t>")
}

type entry struct {
	Key   string     `json:"key"`
	Type  string     `json:"type"`
	Value [][]string `json:"value"` // rows; strings quoted Go-style, so bytes are exact
}

// dump reads every key of redisq:<ns>: with the namespace stripped, its
// type and value, normalized. Byte-exact (strconv.Quote).
func dump(url, ns string) []entry {
	opts, err := redis.ParseURL(url)
	check(err)
	c := redis.NewClient(opts)
	defer c.Close()
	ctx := context.Background()
	pre := "redisq:" + ns + ":"
	var keys []string
	iter := c.Scan(ctx, 0, pre+"*", 1000).Iterator()
	for iter.Next(ctx) {
		keys = append(keys, iter.Val())
	}
	check(iter.Err())
	es := []entry{}
	for _, k := range keys {
		e := entry{Key: nonce.ReplaceAllString(strings.TrimPrefix(k, pre), ":purge:<nonce>")}
		e.Type = c.Type(ctx, k).Val()
		q := func(s ...string) []string {
			r := make([]string, len(s))
			for i, v := range s {
				r[i] = strconv.Quote(norm(v))
			}
			return r
		}
		switch e.Type {
		case "string":
			e.Value = [][]string{q(c.Get(ctx, k).Val())}
		case "list":
			for _, v := range c.LRange(ctx, k, 0, -1).Val() {
				e.Value = append(e.Value, q(v))
			}
		case "set":
			for _, v := range c.SMembers(ctx, k).Val() {
				e.Value = append(e.Value, q(v))
			}
		case "hash":
			for f, v := range c.HGetAll(ctx, k).Val() {
				e.Value = append(e.Value, q(f, v))
			}
		case "zset":
			for _, z := range c.ZRangeWithScores(ctx, k, 0, -1).Val() {
				e.Value = append(e.Value, q(z.Member.(string), strconv.FormatFloat(z.Score, 'f', -1, 64)))
			}
		}
		// sets and hashes have no order; a zset scored by time orders by the clock, which differs per run
		if e.Type == "set" || e.Type == "hash" || (e.Type == "zset" && len(e.Value) > 0 && strings.Contains(e.Value[0][1], "<t>")) {
			slices.SortFunc(e.Value, func(a, b []string) int { return strings.Compare(strings.Join(a, "\x00"), strings.Join(b, "\x00")) })
		}
		es = append(es, e)
	}
	slices.SortFunc(es, func(a, b entry) int { return cmp.Compare(a.Key, b.Key) })
	return es
}

// benchItem: same bytes as typescript/bench/throughput.bench.ts.
const benchItem = `{"id":"","status":"Created","data":{"n":1},"enqueued_at":1765101600000}`

// bench is the TS bench's scenarios on Go redisq: enqueue sequential and
// from 64 goroutines; c goroutines each popping one item and acking it
// until the queue is empty (the TS side runs a varmq Worker, which pops in
// batches). jobs/s, median of rounds.
func bench(url, ns string, rest []string) {
	// own namespace per run (TS bench same): the cleanup below deletes only what this run wrote
	ns += rand.Text()[:8]
	n, rounds := 10000, 3
	if len(rest) > 0 {
		n, _ = strconv.Atoi(rest[0])
	}
	if len(rest) > 1 {
		rounds, _ = strconv.Atoi(rest[1])
	}
	const inFlight = 64
	item := []byte(benchItem)
	pool := func(total, workers int, fn func()) {
		var next atomic.Int64
		var wg sync.WaitGroup
		for range workers {
			wg.Go(func() {
				for next.Add(1) <= int64(total) {
					fn()
				}
			})
		}
		wg.Wait()
	}
	fill := func(q *redisq.Queue) { pool(n, inFlight, func() { must(q.Enqueue(item)) }) }
	qs := redisq.New(url, redisq.WithNamespace(ns))
	seq := 0
	round := func(body func(q *redisq.Queue) time.Duration) float64 {
		q := qs.NewQueue("q" + strconv.Itoa(seq))
		seq++
		took := body(q)
		q.Purge()
		check(q.Close())
		return float64(n) / took.Seconds()
	}
	type scenario struct {
		name string
		body func(q *redisq.Queue) time.Duration
	}
	scenarios := []scenario{
		{"enqueue, sequential", func(q *redisq.Queue) time.Duration {
			t := time.Now()
			for range n {
				must(q.Enqueue(item))
			}
			return time.Since(t)
		}},
		{fmt.Sprintf("enqueue, %d in flight", inFlight), func(q *redisq.Queue) time.Duration {
			t := time.Now()
			fill(q)
			return time.Since(t)
		}},
	}
	for _, c := range []int{1, 8, 64} {
		scenarios = append(scenarios, scenario{fmt.Sprintf("worker, concurrency %d", c), func(q *redisq.Queue) time.Duration {
			fill(q)
			var ran atomic.Int64
			t := time.Now()
			var wg sync.WaitGroup
			for range c {
				wg.Go(func() {
					for {
						_, ok, ack := q.DequeueWithAckId()
						if !ok {
							return
						}
						ran.Add(1)
						must(q.Acknowledge(ack))
					}
				})
			}
			wg.Wait()
			took := time.Since(t)
			if ran.Load() != int64(n) {
				fail(fmt.Errorf("ran %d of %d", ran.Load(), n))
			}
			return took
		}})
	}
	fmt.Printf("# go %s, n=%d, median of %d\n", runtime.Version(), n, rounds)
	for _, s := range scenarios {
		rs := make([]float64, rounds)
		for i := range rs {
			rs[i] = round(s.body)
		}
		slices.Sort(rs)
		fmt.Printf("%-26s %8.0f jobs/s\n", s.name, rs[rounds/2])
	}
	check(qs.Close())
	// leftovers of closed queues (idle sets, heartbeats)
	opts, err := redis.ParseURL(url)
	check(err)
	c := redis.NewClient(opts)
	defer c.Close()
	ctx := context.Background()
	iter := c.Scan(ctx, 0, "redisq:"+ns+":*", 1000).Iterator()
	for iter.Next(ctx) {
		check(c.Del(ctx, iter.Val()).Err())
	}
	check(iter.Err())
}

func must(ok bool) {
	if !ok {
		fail(fmt.Errorf("operation refused"))
	}
}

func check(err error) {
	if err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "tsinterop:", err)
	os.Exit(1)
}

func out(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	check(enc.Encode(v))
}
