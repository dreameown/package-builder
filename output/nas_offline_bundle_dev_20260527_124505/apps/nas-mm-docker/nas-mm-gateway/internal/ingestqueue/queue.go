package ingestqueue

import (
	"context"
	"fmt"
	"sync"
	"time"

	"nas-mm-gateway/internal/events"
	"nas-mm-gateway/internal/observability"
	"nas-mm-gateway/internal/scheduler"
)

type item struct {
	event events.IngestEvent
}

type Queue struct {
	ch         chan item
	scheduler  *scheduler.Engine
	pipelineID string
	workers    int
	mu         sync.RWMutex
	enqueued   int64
	processed  int64
	failed     int64
}

func New(capacity int, workers int, pipelineID string, sch *scheduler.Engine) *Queue {
	if capacity <= 0 {
		capacity = 2048
	}
	if workers <= 0 {
		workers = 2
	}
	return &Queue{
		ch:         make(chan item, capacity),
		scheduler:  sch,
		pipelineID: pipelineID,
		workers:    workers,
	}
}

func (q *Queue) Start(stop <-chan struct{}) {
	for i := 0; i < q.workers; i++ {
		go q.worker(stop)
	}
}

func (q *Queue) Enqueue(ev events.IngestEvent) error {
	select {
	case q.ch <- item{event: ev}:
		q.mu.Lock()
		q.enqueued++
		q.mu.Unlock()
		return nil
	default:
		return fmt.Errorf("queue is full")
	}
}

func (q *Queue) Depth() int {
	return len(q.ch)
}

func (q *Queue) Stats() map[string]any {
	q.mu.RLock()
	defer q.mu.RUnlock()
	return map[string]any{
		"depth":     len(q.ch),
		"capacity":  cap(q.ch),
		"workers":   q.workers,
		"enqueued":  q.enqueued,
		"processed": q.processed,
		"failed":    q.failed,
	}
}

func (q *Queue) worker(stop <-chan struct{}) {
	for {
		select {
		case <-stop:
			return
		case it := <-q.ch:
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			_, err := q.scheduler.Submit(q.pipelineID, events.BuildSchedulerRunInput(it.event), 0)
			cancel()
			q.mu.Lock()
			if err != nil || ctx.Err() != nil {
				q.failed++
				observability.Warnf("events.queue submit failed pipeline=%s path=%s err=%v", q.pipelineID, it.event.Path, err)
			} else {
				q.processed++
				observability.Debugf("events.queue submit ok pipeline=%s path=%s", q.pipelineID, it.event.Path)
			}
			q.mu.Unlock()
		}
	}
}
