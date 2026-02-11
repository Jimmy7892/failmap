package main

import (
	"context"
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"

	"github.com/Jimmy7892/failmap/internal/api"
	"github.com/Jimmy7892/failmap/internal/checker"
	"github.com/Jimmy7892/failmap/internal/config"
	"github.com/Jimmy7892/failmap/internal/hub"
)

//go:embed all:web
var webFS embed.FS

func main() {
	configPath := flag.String("config", "failmap.yaml", "path to config file")
	flag.Parse()

	cfg, err := config.Load(*configPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}

	log.Printf("[failmap] loaded %d services", len(cfg.Services))

	h := hub.New()
	go h.Run()

	c := checker.New(cfg.Services, func(snapshots map[string]*checker.Snapshot, event *checker.Event) {
		h.Broadcast(snapshots, event)
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go c.Run(ctx)

	webContent, _ := fs.Sub(webFS, "web")
	fileServer := http.FileServer(http.FS(webContent))

	mux := http.NewServeMux()
	mux.Handle("/api/services", api.ServicesHandler(c))
	mux.Handle("/ws", api.WebSocketHandler(h))
	mux.Handle("/", fileServer)

	addr := fmt.Sprintf(":%d", cfg.Server.Port)
	server := &http.Server{Addr: addr, Handler: mux}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
		<-sigCh
		log.Println("[failmap] shutting down...")
		cancel()
		server.Close()
	}()

	log.Printf("[failmap] dashboard at http://localhost%s", addr)
	if err := server.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatalf("[failmap] server error: %v", err)
	}
}
