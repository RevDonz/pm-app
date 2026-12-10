package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"time"
)

// healthcheckCmd backs the container HEALTHCHECK: the distroless image has no
// shell or curl, so the binary probes itself on HTTP_ADDR.
func healthcheckCmd() error {
	addr := os.Getenv("HTTP_ADDR")
	if addr == "" {
		addr = ":8781"
	}
	return checkHealth(healthcheckURL(addr))
}

// healthcheckURL turns a listen address (":8781", "0.0.0.0:8781") into a loopback URL.
func healthcheckURL(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "http://127.0.0.1:8781/api/healthz"
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port) + "/api/healthz"
}

func checkHealth(url string) error {
	c := http.Client{Timeout: 3 * time.Second}
	resp, err := c.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthz returned status %d", resp.StatusCode)
	}
	return nil
}
