package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
)

func main() {
	name := os.Getenv("SERVICE_NAME")
	port := os.Getenv("SERVICE_PORT")
	if name == "" || port == "" {
		log.Fatal("SERVICE_NAME and SERVICE_PORT are required")
	}

	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"status":"ok","service":"%s"}`, name)
	})

	log.Printf("[demo] %s listening on :%s", name, port)
	log.Fatal(http.ListenAndServe(":"+port, nil))
}
