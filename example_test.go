package redisq_test

import (
	"errors"
	"fmt"

	"github.com/goptics/redisq"
	"github.com/goptics/varmq/contract"
)

// Claim jobs in batches; keep calling while remaining > 0.
func ExampleQueue_DequeueBatchWithAckIds() {
	qs := redisq.New("redis://localhost:6379")
	defer qs.Close()
	q := qs.NewQueue("jobs")
	defer q.Close()

	items := make([]any, 8)
	ackIDs := make([]string, 8)
	for {
		n, remaining, err := q.DequeueBatchWithAckIds(items, ackIDs)
		for i := range n {
			fmt.Println(string(items[i].([]byte)))
			q.Acknowledge(ackIDs[i])
		}
		if err != nil || remaining == 0 {
			break
		}
	}
}

// Wait for a job that any process runs. Jobs are VarMQ envelopes; "id" is the job ID.
func ExampleQueue_WatchOutcome() {
	qs := redisq.New("redis://localhost:6379")
	defer qs.Close()
	q := qs.NewQueue("jobs")
	defer q.Close()

	done := make(chan contract.JobOutcome, 1)
	cancel := q.WatchOutcome("job-42", func(o contract.JobOutcome) { done <- o })
	defer cancel() // early stop only; after fn the watch ends by itself

	q.Enqueue(`{"id":"job-42","data":"resize photo.jpg"}`)

	// a worker, in this or any other process
	if _, ok, ackID := q.DequeueWithAckId(); ok {
		q.AcknowledgeResult(ackID, []byte(`{"total":42}`))
	}

	o := <-done // completed  {"total":42}
	fmt.Println(o.State, o.Error, string(o.Result))
}

// Cancel a job from any process; the process running it hears it on OnCancel.
func ExampleQueue_CancelJob() {
	qs := redisq.New("redis://localhost:6379")
	defer qs.Close()
	q := qs.NewQueue("jobs")
	defer q.Close()

	stop := q.OnCancel(func(jobID string) { fmt.Println("stop", jobID) })
	defer stop()

	if err := q.CancelJob("job-42"); errors.Is(err, contract.ErrJobEnded) {
		fmt.Println("already ended")
	}
}
