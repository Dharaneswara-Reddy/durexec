package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const testTimeout = 200 * time.Millisecond

type fakeDocker struct {
	mu     sync.Mutex
	calls  []string
	states map[string]string
	err    error
}

func (d *fakeDocker) run(_ context.Context, args ...string) ([]byte, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls = append(d.calls, strings.Join(args, " "))
	if args[0] == "inspect" {
		return []byte(d.states[args[len(args)-1]] + "\n"), nil
	}
	if d.err != nil {
		return []byte("Error response from daemon: nope\n"), d.err
	}
	return nil, nil
}

// fakeNode is an engine node that records the non-health requests it receives.
type fakeNode struct {
	*httptest.Server
	mu   sync.Mutex
	seen []string
}

func newFakeNode(t *testing.T, reply string) *fakeNode {
	n := &fakeNode{}
	n.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			io.WriteString(w, `{"status":"ok","owned_shards":4}`)
			return
		}
		body, _ := io.ReadAll(r.Body)
		n.mu.Lock()
		n.seen = append(n.seen, r.Method+" "+r.URL.RequestURI()+" "+string(body))
		n.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		io.WriteString(w, reply)
	}))
	t.Cleanup(n.Close)
	return n
}

func (n *fakeNode) requests() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.seen...)
}

func deadURL() string {
	s := httptest.NewServer(http.NotFoundHandler())
	s.Close()
	return s.URL
}

// frozenURL accepts connections and never answers, like a paused container.
func frozenURL(t *testing.T) string {
	release := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	t.Cleanup(func() { close(release); s.Close() })
	return s.URL
}

func serve(h http.Handler, method, path, body string, header ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	for i := 0; i+1 < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func handlerFor(d *fakeDocker, urls ...string) http.Handler {
	var nodes []node
	for i, u := range urls {
		nodes = append(nodes, node{name: []string{"node-a", "node-b", "node-c"}[i], url: u})
	}
	return newHandler(nodes, d.run, testTimeout)
}

func TestServesEmbeddedSiteUncached(t *testing.T) {
	w := serve(handlerFor(&fakeDocker{}), "GET", "/", "")
	if w.Code != 200 || !strings.Contains(strings.ToLower(w.Body.String()), "<!doctype html") {
		t.Fatalf("GET / = %d %q", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q", got)
	}
}

func TestProxyStripsPrefixAndSkipsDeadAndFrozenNodes(t *testing.T) {
	live := newFakeNode(t, `{"ok":true}`)
	h := handlerFor(&fakeDocker{}, deadURL(), frozenURL(t), live.URL)

	for _, method := range []string{"GET", "POST"} {
		w := serve(h, method, "/api/v1/workflows?limit=2", "payload")
		if w.Code != http.StatusAccepted || w.Body.String() != `{"ok":true}` {
			t.Fatalf("%s = %d %q", method, w.Code, w.Body.String())
		}
		if w.Header().Get("Content-Type") != "application/json" {
			t.Errorf("%s lost the content type", method)
		}
	}
	want := []string{"GET /v1/workflows?limit=2 payload", "POST /v1/workflows?limit=2 payload"}
	if got := live.requests(); !reflect.DeepEqual(got, want) {
		t.Errorf("node saw %q, want %q", got, want)
	}
}

// A POST that reached a node may already have taken effect.
func TestProxyDoesNotResendADeliveredPost(t *testing.T) {
	var mu sync.Mutex
	delivered := 0
	release := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			io.WriteString(w, `{"owned_shards":0}`)
			return
		}
		mu.Lock()
		delivered++
		mu.Unlock()
		<-release
	}))
	t.Cleanup(func() { close(release); slow.Close() })
	other := newFakeNode(t, "{}")

	w := serve(handlerFor(&fakeDocker{}, slow.URL, other.URL), "POST", "/api/v1/workflows", "x")

	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), `"error"`) {
		t.Errorf("got %d %q, want a 502 JSON error", w.Code, w.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if delivered != 1 || len(other.requests()) != 0 {
		t.Errorf("delivered %d to first, %q to second", delivered, other.requests())
	}
}

func TestProxyReportsWhenNoNodeAnswers(t *testing.T) {
	h := handlerFor(&fakeDocker{}, deadURL())
	for _, method := range []string{"GET", "POST"} {
		if w := serve(h, method, "/api/v1/shards", ""); w.Code != http.StatusBadGateway {
			t.Errorf("%s = %d, want 502", method, w.Code)
		}
	}
}

func TestControlNodesReportsStateHealthAndShards(t *testing.T) {
	live := newFakeNode(t, "{}")
	d := &fakeDocker{states: map[string]string{"node-a": "running", "node-b": "paused", "node-c": "exited"}}

	w := serve(handlerFor(d, live.URL, frozenURL(t), deadURL()), "GET", "/control/nodes", "")

	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("%d %q: %v", w.Code, w.Body.String(), err)
	}
	var want map[string]any
	json.Unmarshal([]byte(`{"nodes":[
		{"name":"node-a","state":"running","healthy":true,"shards":4},
		{"name":"node-b","state":"paused","healthy":false,"shards":0},
		{"name":"node-c","state":"stopped","healthy":false,"shards":0}]}`), &want)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %s", w.Body.String())
	}
}

func TestControlActions(t *testing.T) {
	cases := []struct {
		name, path, header string
		dockerErr          error
		status             int
		calls              []string
	}{
		{name: "kill", path: "/control/nodes/node-a/kill", header: "1", status: 204, calls: []string{"kill node-a"}},
		{name: "start", path: "/control/nodes/node-a/start", header: "1", status: 204, calls: []string{"start node-a"}},
		{name: "pause", path: "/control/nodes/node-a/pause", header: "1", status: 204, calls: []string{"pause node-a"}},
		{name: "unpause", path: "/control/nodes/node-a/unpause", header: "1", status: 204, calls: []string{"unpause node-a"}},
		{name: "no header", path: "/control/nodes/node-a/kill", status: 403},
		{name: "unknown node", path: "/control/nodes/postgres-leader/kill", header: "1", status: 404},
		{name: "unknown action", path: "/control/nodes/node-a/rm", header: "1", status: 404},
		{name: "docker fails", path: "/control/nodes/node-a/kill", header: "1", dockerErr: errors.New("exit 1"), status: 500, calls: []string{"kill node-a"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := &fakeDocker{err: tc.dockerErr}
			w := serve(handlerFor(d, deadURL()), "POST", tc.path, "", "X-Demo", tc.header)
			if w.Code != tc.status {
				t.Fatalf("status = %d %q, want %d", w.Code, w.Body.String(), tc.status)
			}
			if !reflect.DeepEqual(d.calls, tc.calls) {
				t.Errorf("docker calls = %q, want %q", d.calls, tc.calls)
			}
			if tc.status >= 400 && !strings.Contains(w.Body.String(), `"error"`) {
				t.Errorf("body = %q, want a JSON error", w.Body.String())
			}
		})
	}
}
