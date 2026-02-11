package checker

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/Jimmy7892/failmap/internal/config"
)

type Status string

const (
	StatusHealthy   Status = "healthy"
	StatusUnhealthy Status = "unhealthy"
	StatusDegraded  Status = "degraded"
	StatusPending   Status = "pending"

	maxHistory = 30
)

type ServiceState struct {
	Name           string        `json:"-"`
	Type           string        `json:"-"`
	Status         Status        `json:"-"`
	Latency        time.Duration `json:"-"`
	LastCheck      time.Time     `json:"-"`
	Dependencies   []string      `json:"-"`
	TotalChecks    int64         `json:"-"`
	FailedChecks   int64         `json:"-"`
	LatencyHistory []float64     `json:"-"`
	LastError      string        `json:"-"`
}

func (s *ServiceState) UptimePct() float64 {
	if s.TotalChecks == 0 {
		return 0
	}
	return float64(s.TotalChecks-s.FailedChecks) / float64(s.TotalChecks) * 100
}

// Snapshot returns a JSON-friendly representation.
type Snapshot struct {
	Name           string    `json:"name"`
	Type           string    `json:"type"`
	Status         string    `json:"status"`
	LatencyMs      float64   `json:"latency_ms"`
	LastCheck      string    `json:"last_check"`
	UptimePct      float64   `json:"uptime_pct"`
	Dependencies   []string  `json:"dependencies"`
	TotalChecks    int64     `json:"total_checks"`
	FailedChecks   int64     `json:"failed_checks"`
	LatencyHistory []float64 `json:"latency_history"`
	LastError      string    `json:"last_error,omitempty"`
}

func (s *ServiceState) ToSnapshot() *Snapshot {
	lastCheck := ""
	if !s.LastCheck.IsZero() {
		lastCheck = s.LastCheck.Format(time.RFC3339)
	}
	hist := make([]float64, len(s.LatencyHistory))
	copy(hist, s.LatencyHistory)
	deps := s.Dependencies
	if deps == nil {
		deps = []string{}
	}
	return &Snapshot{
		Name:           s.Name,
		Type:           s.Type,
		Status:         string(s.Status),
		LatencyMs:      float64(s.Latency) / float64(time.Millisecond),
		LastCheck:      lastCheck,
		UptimePct:      s.UptimePct(),
		Dependencies:   deps,
		TotalChecks:    s.TotalChecks,
		FailedChecks:   s.FailedChecks,
		LatencyHistory: hist,
		LastError:      s.LastError,
	}
}

type Event struct {
	Service   string `json:"service"`
	From      string `json:"from"`
	To        string `json:"to"`
	Timestamp string `json:"timestamp"`
	LatencyMs float64 `json:"latency_ms"`
}

type UpdateFunc func(snapshots map[string]*Snapshot, event *Event)

type Checker struct {
	mu       sync.RWMutex
	states   map[string]*ServiceState
	services []config.Service
	onUpdate UpdateFunc
	client   *http.Client
}

func New(services []config.Service, onUpdate UpdateFunc) *Checker {
	states := make(map[string]*ServiceState, len(services))
	for _, svc := range services {
		states[svc.Name] = &ServiceState{
			Name:         svc.Name,
			Type:         svc.Type,
			Status:       StatusPending,
			Dependencies: svc.Dependencies,
		}
	}
	return &Checker{
		states:   states,
		services: services,
		onUpdate: onUpdate,
		client: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

func (c *Checker) Snapshots() map[string]*Snapshot {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make(map[string]*Snapshot, len(c.states))
	for k, v := range c.states {
		out[k] = v.ToSnapshot()
	}
	return out
}

func (c *Checker) Run(ctx context.Context) {
	var wg sync.WaitGroup
	for _, svc := range c.services {
		wg.Add(1)
		go func(svc config.Service) {
			defer wg.Done()
			c.runService(ctx, svc)
		}(svc)
	}
	wg.Wait()
}

func (c *Checker) runService(ctx context.Context, svc config.Service) {
	ticker := time.NewTicker(svc.Interval)
	defer ticker.Stop()

	c.check(svc)

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.check(svc)
		}
	}
}

func (c *Checker) check(svc config.Service) {
	var latency time.Duration
	var err error

	start := time.Now()
	switch svc.Type {
	case "http":
		err = c.checkHTTP(svc.URL)
	case "tcp":
		err = c.checkTCP(svc.Host)
	}
	latency = time.Since(start)

	c.mu.Lock()
	state := c.states[svc.Name]
	state.TotalChecks++
	state.LastCheck = time.Now()
	state.Latency = latency

	latMs := float64(latency) / float64(time.Millisecond)
	state.LatencyHistory = append(state.LatencyHistory, latMs)
	if len(state.LatencyHistory) > maxHistory {
		state.LatencyHistory = state.LatencyHistory[1:]
	}

	prevStatus := state.Status
	if err != nil {
		state.FailedChecks++
		state.Status = StatusUnhealthy
		state.LastError = err.Error()
	} else if latency > 2*time.Second {
		state.Status = StatusDegraded
		state.LastError = ""
	} else {
		state.Status = StatusHealthy
		state.LastError = ""
	}

	var event *Event
	if prevStatus != state.Status {
		event = &Event{
			Service:   svc.Name,
			From:      string(prevStatus),
			To:        string(state.Status),
			Timestamp: time.Now().Format(time.RFC3339),
			LatencyMs: latMs,
		}
	}
	c.mu.Unlock()

	if c.onUpdate != nil {
		c.onUpdate(c.Snapshots(), event)
	}
}

func (c *Checker) checkHTTP(url string) error {
	resp, err := c.client.Get(url)
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return nil
}

func (c *Checker) checkTCP(host string) error {
	conn, err := net.DialTimeout("tcp", host, 5*time.Second)
	if err != nil {
		return err
	}
	conn.Close()
	return nil
}
