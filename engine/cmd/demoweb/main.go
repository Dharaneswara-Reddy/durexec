// Command demoweb serves the demonstration website on the host: the static
// pages, a proxy to whichever engine node is answering, and the buttons that
// crash and freeze node containers.
package main

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// Loopback only: anyone who can reach this server can kill containers.
	listenAddr = "127.0.0.1:8090"

	nodeTimeout   = 3 * time.Second
	dockerTimeout = 15 * time.Second
	maxBodyBytes  = 1 << 20
)

//go:embed static
var assets embed.FS

// node is one engine node; name is also its container name.
type node struct{ name, url string }

type dockerFunc func(ctx context.Context, args ...string) ([]byte, error)

type server struct {
	nodes  []node
	docker dockerFunc
	client *http.Client

	// preferred is the node that answered last, so a frozen one costs one
	// timeout rather than one per request.
	preferred atomic.Int32
}

func main() {
	nodes := []node{
		{"node-a", "http://localhost:8081"},
		{"node-b", "http://localhost:8082"},
		{"node-c", "http://localhost:8083"},
	}
	docker := func(ctx context.Context, args ...string) ([]byte, error) {
		return exec.CommandContext(ctx, "docker", args...).CombinedOutput()
	}
	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           newHandler(nodes, docker, nodeTimeout),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("demo site on http://%s/", listenAddr)
	log.Fatal(srv.ListenAndServe())
}

func newHandler(nodes []node, docker dockerFunc, timeout time.Duration) http.Handler {
	s := &server{nodes: nodes, docker: docker, client: &http.Client{Timeout: timeout}}
	site, err := fs.Sub(assets, "static")
	if err != nil {
		panic(err)
	}
	files := http.FileServerFS(site)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/", s.proxy)
	mux.HandleFunc("GET /control/nodes", s.listNodes)
	mux.HandleFunc("POST /control/nodes/{node}/{action}", s.control)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		files.ServeHTTP(w, r)
	})
	return mux
}

func (s *server) proxy(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		writeError(w, http.StatusRequestEntityTooLarge, err.Error())
		return
	}
	path := strings.TrimPrefix(r.URL.RequestURI(), "/api")
	safe := r.Method == http.MethodGet || r.Method == http.MethodHead

	lastErr := errors.New("no healthy node")
	first := int(s.preferred.Load())
	for i := range s.nodes {
		at := (first + i) % len(s.nodes)
		url := s.nodes[at].url
		// A write cannot be retried once sent, so a frozen node has to be
		// ruled out before sending rather than after.
		if !safe {
			if _, ok := s.health(r.Context(), url); !ok {
				continue
			}
		}
		status, header, reply, err := s.send(r, url+path, body)
		if err == nil {
			s.preferred.Store(int32(at))
			for k, v := range header {
				w.Header()[k] = v
			}
			w.WriteHeader(status)
			_, _ = w.Write(reply)
			return
		}
		lastErr = err
		var op *net.OpError
		if !safe && !(errors.As(err, &op) && op.Op == "dial") {
			break
		}
	}
	writeError(w, http.StatusBadGateway, "engine unreachable: "+lastErr.Error())
}

// send reads the whole reply, so a node that stalls halfway counts as failed
// while another can still be tried.
func (s *server) send(r *http.Request, url string, body []byte) (int, http.Header, []byte, error) {
	req, err := http.NewRequestWithContext(r.Context(), r.Method, url, bytes.NewReader(body))
	if err != nil {
		return 0, nil, nil, err
	}
	req.Header = r.Header.Clone()
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	reply, err := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, reply, err
}

// health reports whether a node answers /healthz, and how many shards it owns.
func (s *server) health(ctx context.Context, url string) (int, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/healthz", nil)
	if err != nil {
		return 0, false
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, false
	}
	defer resp.Body.Close()
	var h struct {
		Shards int `json:"owned_shards"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&h) != nil {
		return 0, false
	}
	return h.Shards, true
}

type nodeStatus struct {
	Name    string `json:"name"`
	State   string `json:"state"`
	Healthy bool   `json:"healthy"`
	Shards  int    `json:"shards"`
}

func (s *server) listNodes(w http.ResponseWriter, r *http.Request) {
	out := make([]nodeStatus, len(s.nodes))
	var wg sync.WaitGroup
	for i, n := range s.nodes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st := nodeStatus{Name: n.name, State: "stopped"}
			ctx, cancel := context.WithTimeout(r.Context(), dockerTimeout)
			defer cancel()
			raw, err := s.docker(ctx, "inspect", "-f", "{{.State.Status}}", n.name)
			if state := strings.TrimSpace(string(raw)); err == nil && (state == "running" || state == "paused") {
				st.State = state
			}
			st.Shards, st.Healthy = s.health(r.Context(), n.url)
			out[i] = st
		}()
	}
	wg.Wait()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"nodes": out})
}

func (s *server) control(w http.ResponseWriter, r *http.Request) {
	// A custom header cannot be sent cross-origin without a preflight, which
	// this server never grants.
	if r.Header.Get("X-Demo") != "1" {
		writeError(w, http.StatusForbidden, "missing X-Demo header")
		return
	}
	name, action := r.PathValue("node"), r.PathValue("action")
	known := slices.ContainsFunc(s.nodes, func(n node) bool { return n.name == name })
	if !known || !slices.Contains([]string{"kill", "start", "pause", "unpause"}, action) {
		writeError(w, http.StatusNotFound, "unknown node or action")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), dockerTimeout)
	defer cancel()
	if out, err := s.docker(ctx, action, name); err != nil {
		writeError(w, http.StatusInternalServerError,
			fmt.Sprintf("docker %s %s: %v: %s", action, name, err, bytes.TrimSpace(out)))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
