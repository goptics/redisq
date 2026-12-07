// Command tsinterop drives Go redisq for the TypeScript interop test
// (typescript/tests/interop.test.ts). Not a public tool.
//
//	tsinterop ids <ns> <fifo|prio> <name>      print QueueID, ScopeID
//	tsinterop ops <ns>                         scenario K op sequence, then close
//	tsinterop dump <ns>                        normalized key dump of redisq:<ns>:*
//	tsinterop enqueue <ns> <name> <b64 item>   Go Enqueue
//	tsinterop pop <ns> <name>                  DequeueWithAckId + Acknowledge, print item
//	tsinterop hold <ns> <name> <close|die>     pop without ack, then Close or exit
//	tsinterop stats <ns> <name>                QueueStats + completed Jobs
//
// REDIS_URL picks the server. Output: one JSON document on stdout.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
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
	if cmd == "dump" {
		out(dump(url, ns))
		return
	}
	qs := redisq.New(url, redisq.WithNamespace(ns))
	defer qs.Close()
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
		check(q.Close())
		out(map[string]any{"stats": st, "completed": jobs})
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
			sort.Slice(e.Value, func(i, j int) bool { return strings.Join(e.Value[i], "\x00") < strings.Join(e.Value[j], "\x00") })
		}
		es = append(es, e)
	}
	sort.Slice(es, func(i, j int) bool { return es[i].Key < es[j].Key })
	return es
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
