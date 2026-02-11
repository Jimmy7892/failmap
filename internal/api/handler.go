package api

import (
	"encoding/json"
	"log"
	"net/http"
	"time"

	"github.com/Jimmy7892/failmap/internal/checker"
	"github.com/Jimmy7892/failmap/internal/hub"
	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

type stateResponse struct {
	Type     string                    `json:"type"`
	Services map[string]*serviceJSON   `json:"services"`
}

type serviceJSON struct {
	Name         string   `json:"name"`
	Type         string   `json:"type"`
	Status       string   `json:"status"`
	LatencyMs    float64  `json:"latency_ms"`
	LastCheck    string   `json:"last_check"`
	UptimePct    float64  `json:"uptime_pct"`
	Dependencies []string `json:"dependencies"`
}

func toJSON(states map[string]*checker.ServiceState) map[string]*serviceJSON {
	out := make(map[string]*serviceJSON, len(states))
	for k, s := range states {
		out[k] = &serviceJSON{
			Name:         s.Name,
			Type:         s.Type,
			Status:       string(s.Status),
			LatencyMs:    float64(s.Latency) / float64(time.Millisecond),
			LastCheck:    s.LastCheck.Format(time.RFC3339),
			UptimePct:    s.UptimePct(),
			Dependencies: s.Dependencies,
		}
	}
	return out
}

func ServicesHandler(c *checker.Checker) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		resp := stateResponse{
			Type:     "snapshot",
			Services: toJSON(c.States()),
		}
		json.NewEncoder(w).Encode(resp)
	}
}

func WebSocketHandler(h *hub.Hub) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Printf("[ws] upgrade error: %v", err)
			return
		}
		h.RegisterClient(conn)
	}
}
