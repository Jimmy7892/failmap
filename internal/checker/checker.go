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
)

type ServiceState struct {
	Name         string        `json:"name"`
	Type         string        `json:"type"`
	Status       Status        `json:"status"`
	Latency      time.Duration `json:"latency"`
	LastCheck    time.Time     `json:"last_check"`
	Dependencies []string      `json:"dependencies"`
	TotalChecks  int64         `json:"total_checks"`
	FailedChecks int64         `json:"failed_checks"`
}

func (s *ServiceState) UptimePct() float64 {
	if s.TotalChecks == 0 {
		return 0
	}
	return float64(s.TotalChecks-s.FailedChecks) / float64(s.TotalChecks) * 100
}

type UpdateFunc func(states map[string]*ServiceState)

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

func (c *Checker) States() map[string]*ServiceState {
	c.mu.RLock()
	defer c.mu.RUnlock()
	cp := make(map[string]*ServiceState, len(c.states))
	for k, v := range c.states {
		clone := *v
		cp[k] = &clone
	}
	return cp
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

	// Run immediately on start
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

	if err != nil {
		state.FailedChecks++
		state.Status = StatusUnhealthy
	} else if latency > 2*time.Second {
		state.Status = StatusDegraded
	} else {
		state.Status = StatusHealthy
	}
	c.mu.Unlock()

	if c.onUpdate != nil {
		c.onUpdate(c.States())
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
