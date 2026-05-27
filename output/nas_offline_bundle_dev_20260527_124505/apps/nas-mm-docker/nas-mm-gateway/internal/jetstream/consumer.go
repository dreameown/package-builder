package jetstream

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"nas-mm-gateway/internal/events"
	"nas-mm-gateway/internal/observability"
	"nas-mm-gateway/internal/scheduler"
)

type Consumer struct {
	js                 *Client
	sub                *nats.Subscription
	scheduler          *scheduler.Engine
	pipelineID         string
	metaOnlyPipelineID string
	pullBatch          int
	pullTimeout        time.Duration
}

func NewConsumer(js *Client, sch *scheduler.Engine, pipelineID string, metaOnlyPipelineID string) (*Consumer, error) {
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
	return &Consumer{
		js: js, sub: sub, scheduler: sch, pipelineID: pipelineID, metaOnlyPipelineID: metaOnlyPipelineID,
		pullBatch: batch, pullTimeout: pt,
	}, nil
}

func (c *Consumer) Start(ctx context.Context) {
	observability.Infof("jetstream.consumer start stream=%s subject=%s durable=%s pipeline=%s pull_batch=%d pull_timeout=%s",
		c.js.cfg.Stream, c.js.cfg.Subject, c.js.cfg.Durable, c.pipelineID, c.pullBatch, c.pullTimeout)
	go c.loop(ctx)
}

func (c *Consumer) loop(ctx context.Context) {
	for ctx.Err() == nil {
		msgs, err := c.sub.Fetch(c.pullBatch, nats.MaxWait(c.pullTimeout))
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if err != nats.ErrTimeout {
				observability.Warnf("jetstream.consume[v2] fetch failed stream=%s subject=%s durable=%s batch=%d max_wait=%s err=%T %v",
					c.js.cfg.Stream, c.js.cfg.Subject, c.js.cfg.Durable, c.pullBatch, c.pullTimeout, err, err)
				time.Sleep(500 * time.Millisecond)
			}
			continue
		}
		for _, msg := range msgs {
			var ev events.IngestEvent
			if err := json.Unmarshal(msg.Data, &ev); err != nil {
				_ = msg.Ack()
				continue
			}
			fileID := strings.TrimSpace(events.NormalizeFileID(ev.FileID, ev.Path))
			lagMS := int64(0)
			if ev.TS > 0 {
				lagMS = time.Now().UnixMilli() - ev.TS*1000
			}
			observability.Debugf("ingest_event recv file_id=%s path=%s op=%s source=%s index_mode=%s lag_ms=%d",
				fileID, strings.TrimSpace(ev.Path), ev.Op, ev.Source, strings.TrimSpace(ev.IndexMode), lagMS)
			// Submit run and ack only after submit accepted.
			pipelineID := c.pipelineID
			if ev.IndexMode == "meta_only" && c.metaOnlyPipelineID != "" {
				pipelineID = c.metaOnlyPipelineID
			}
			run, err := c.scheduler.Submit(pipelineID, events.BuildSchedulerRunInput(ev), 0)
			if err != nil {
				observability.Warnf("jetstream.consume submit failed path=%s err=%v", ev.Path, err)
				// Do not ack; let JetStream redeliver.
				continue
			}
			_ = msg.Ack()
			observability.Debugf("ingest_event submit_ok run_id=%s file_id=%s path=%s pipeline=%s index_mode=%s",
				strings.TrimSpace(run.ID), fileID, strings.TrimSpace(ev.Path), pipelineID, strings.TrimSpace(ev.IndexMode))
		}
	}
}
