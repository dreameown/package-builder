package jetstream

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/nats-io/nats.go"
	"nas-mm-gateway/internal/observability"
	"nas-mm-gateway/internal/scheduler"
)

type CompletionEvent struct {
	RunID   string         `json:"run_id"`
	NodeID  string         `json:"node_id"`
	Success bool           `json:"success"`
	Output  map[string]any `json:"output,omitempty"`
	Error   string         `json:"error,omitempty"`
}

type CompletionConsumer struct {
	sub         *nats.Subscription
	scheduler   *scheduler.Engine
	pullBatch   int
	pullTimeout time.Duration
	stream      string
	subject     string
	durable     string
}

func NewCompletionConsumer(js *Client, sch *scheduler.Engine) (*CompletionConsumer, error) {
	sub, err := js.PullSubscribe()
	if err != nil {
		return nil, err
	}
	pt := time.Duration(js.cfg.PullTimeoutSec) * time.Second
	if pt <= 0 {
		pt = 20 * time.Second
	}
	batch := js.cfg.PullBatch
	if batch <= 0 {
		batch = 32
	}
	return &CompletionConsumer{
		sub: sub, scheduler: sch,
		pullBatch: batch, pullTimeout: pt,
		stream: js.cfg.Stream, subject: js.cfg.Subject, durable: js.cfg.Durable,
	}, nil
}

func (c *CompletionConsumer) Start(ctx context.Context) {
	observability.Infof("completion.consumer[v2] start stream=%s subject=%s durable=%s pull_batch=%d fetch_mode=maxwait_only pull_timeout=%s",
		c.stream, c.subject, c.durable, c.pullBatch, c.pullTimeout)
	go c.loop(ctx)
}

func (c *CompletionConsumer) loop(ctx context.Context) {
	for ctx.Err() == nil {
		msgs, err := c.sub.Fetch(c.pullBatch, nats.MaxWait(c.pullTimeout))
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if err != nats.ErrTimeout {
				observability.Warnf("completion.consume[v2] fetch failed stream=%s subject=%s durable=%s batch=%d max_wait=%s err=%T %v",
					c.stream, c.subject, c.durable, c.pullBatch, c.pullTimeout, err, err)
				time.Sleep(500 * time.Millisecond)
			}
			continue
		}
		for _, msg := range msgs {
			var ev CompletionEvent
			if err := json.Unmarshal(msg.Data, &ev); err != nil {
				_ = msg.Ack()
				continue
			}
			if ev.RunID == "" || ev.NodeID == "" {
				_ = msg.Ack()
				continue
			}
			if err := c.scheduler.CompleteEnqueuedTask(ev.RunID, ev.NodeID, ev.Success, ev.Output, ev.Error); err != nil {
				observability.Warnf("completion.consume apply failed run=%s node=%s err=%v", ev.RunID, ev.NodeID, err)
				if errors.Is(err, scheduler.ErrRunNotFound) ||
					errors.Is(err, scheduler.ErrTaskNotFound) ||
					errors.Is(err, scheduler.ErrTaskStatusConflict) {
					// Treat missing/stale completion as terminal to avoid poison-message redelivery loops.
					_ = msg.Ack()
					continue
				}
				// Retry transient failures.
				_ = msg.Nak()
				continue
			}
			_ = msg.Ack()
			observability.Infof("completion.consume applied run=%s node=%s success=%v", ev.RunID, ev.NodeID, ev.Success)
		}
	}
}
