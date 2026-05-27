package jetstream

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"time"

	"github.com/nats-io/nats.go"
)

type IngestConfig struct {
	URL            string
	Stream         string
	Subject        string
	Durable        string
	AckWaitSec     int
	MaxDeliver     int
	MaxAckPending  int
	PullBatch      int
	PullTimeoutSec int
}

type Client struct {
	nc  *nats.Conn
	js  nats.JetStreamContext
	cfg IngestConfig
}

func Connect(cfg IngestConfig) (*Client, error) {
	nc, err := nats.Connect(cfg.URL)
	if err != nil {
		return nil, err
	}
	js, err := nc.JetStream()
	if err != nil {
		_ = nc.Drain()
		return nil, err
	}
	return &Client{nc: nc, js: js, cfg: cfg}, nil
}

func ConnectWithRetry(ctx context.Context, cfg IngestConfig, interval time.Duration) (*Client, error) {
	if interval <= 0 {
		interval = 2 * time.Second
	}

	var lastErr error
	attempt := 0
	for {
		attempt++
		client, err := Connect(cfg)
		if err == nil {
			if attempt > 1 {
				log.Printf("nats/jetstream connected after %d attempt(s)", attempt)
			}
			return client, nil
		}
		lastErr = err
		log.Printf("nats/jetstream connect attempt %d failed: %v", attempt, err)

		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				<-timer.C
			}
			return nil, fmt.Errorf("nats/jetstream connect timed out: %w; last error: %v", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
}

func (c *Client) Close() { _ = c.nc.Drain() }

func (c *Client) Conn() *nats.Conn { return c.nc }

func (c *Client) Ensure(ctx context.Context) error {
	_, err := c.js.StreamInfo(c.cfg.Stream)
	if err != nil {
		_, err2 := c.js.AddStream(&nats.StreamConfig{
			Name:      c.cfg.Stream,
			Subjects:  []string{c.cfg.Subject},
			Retention: nats.LimitsPolicy,
			Storage:   nats.FileStorage,
			MaxMsgs:   -1,
			MaxBytes:  -1,
		})
		if err2 != nil {
			return fmt.Errorf("add stream failed: %w", err2)
		}
	}

	ackWait := time.Duration(c.cfg.AckWaitSec) * time.Second
	if ackWait <= 0 {
		ackWait = 300 * time.Second
	}
	_, err = c.js.ConsumerInfo(c.cfg.Stream, c.cfg.Durable)
	if err != nil {
		_, err2 := c.js.AddConsumer(c.cfg.Stream, &nats.ConsumerConfig{
			Durable:       c.cfg.Durable,
			AckPolicy:     nats.AckExplicitPolicy,
			AckWait:       ackWait,
			MaxDeliver:    c.cfg.MaxDeliver,
			MaxAckPending: c.cfg.MaxAckPending,
		})
		if err2 != nil {
			return fmt.Errorf("add consumer failed: %w", err2)
		}
	}
	return nil
}

func (c *Client) PublishJSON(ctx context.Context, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = c.js.Publish(c.cfg.Subject, raw, nats.Context(ctx))
	return err
}

func (c *Client) PullSubscribe() (*nats.Subscription, error) {
	return c.js.PullSubscribe(c.cfg.Subject, c.cfg.Durable, nats.BindStream(c.cfg.Stream))
}
