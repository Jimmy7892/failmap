package api

import (
	"encoding/json"
	"log"
	"net/http"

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
	Type     string                       `json:"type"`
	Services map[string]*checker.Snapshot `json:"services"`
}

func ServicesHandler(c *checker.Checker) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		resp := stateResponse{
			Type:     "snapshot",
			Services: c.Snapshots(),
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
