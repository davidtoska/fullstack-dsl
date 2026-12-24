package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// How the program is run and stopped. tests/go-inside.test.ts copies this file
// into a generated application.

func TestSettings(t *testing.T) {
	t.Setenv("APP_PUBLIC_URL", "https://desk.example.com/")
	t.Setenv("APP_TRUSTED_PROXIES", "127.0.0.1, 10.1.2.3/8, ::1")
	t.Setenv("APP_ADDR", "0.0.0.0:1")
	t.Setenv("APP_TIMEZONE", "America/New_York")
	cfg, rest, err := parseConfig([]string{"-addr", "localhost:2", "migrate", "-dry-run"}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "localhost:2" || !cfg.loopback() {
		t.Errorf("a flag wins over the environment: %s", cfg.Addr)
	}
	if cfg.PublicURL != "https://desk.example.com" || !cfg.SecureCookies {
		t.Errorf("https makes cookies secure: %+v", cfg)
	}
	if len(cfg.TrustedProxies) != 3 || cfg.TrustedProxies[1].String() != "10.0.0.0/8" || cfg.TrustedProxies[0].String() != "127.0.0.1/32" {
		t.Errorf("proxies: %v", cfg.TrustedProxies)
	}
	if cfg.Timezone.String() != "America/New_York" || cfg.ShutdownTimeout != 8*time.Second {
		t.Errorf("zone and patience: %+v", cfg)
	}
	if strings.Join(rest, " ") != "migrate -dry-run" {
		t.Errorf("the command: %v", rest)
	}
	for _, args := range [][]string{{"-public-url", "desk.example.com"}, {"-public-url", "https://a.example/app"}, {"-timezone", "Nowhere/Land"}, {"-trusted-proxies", "proxy"}, {"-log-format", "xml"}, {"-api-origins", "a.example"}, {"-shutdown-timeout", "0s"}} {
		if _, _, err := parseConfig(args, io.Discard); err == nil || !strings.Contains(err.Error(), args[0][1:]) {
			t.Errorf("%v: %v", args, err)
		}
	}
	t.Setenv("APP_SHUTDOWN_TIMEOUT", "soon")
	if _, _, err := parseConfig(nil, io.Discard); err == nil || !strings.Contains(err.Error(), "APP_SHUTDOWN_TIMEOUT") {
		t.Errorf("a wrong value in the environment: %v", err)
	}
}

func TestTimesAreInTheChosenZone(t *testing.T) {
	zone, err := time.LoadLocation("Asia/Kolkata")
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{m: &Model{App: AppInfo{Locale: "en"}}, cfg: &Config{Timezone: zone}}
	if got := s.formatTime("2026-07-01T12:00:00.000Z"); got != "1 Jul 2026 17:30" {
		t.Errorf("shown: %s", got)
	}
	f := &Field{Name: "at", Kind: "datetime"}
	stored, problem := s.parseField(f, true, url.Values{"at": {"2026-07-01T17:30"}})
	if stored != "2026-07-01T12:00:00.000Z" || problem != "" {
		t.Errorf("read: %v %s", stored, problem)
	}
	vm := s.fieldVM(f, "input", true)
	vm.fill(f, stored)
	if vm.Value != "2026-07-01T17:30" || vm.Zone != "Asia/Kolkata" {
		t.Errorf("filled in: %s (%s)", vm.Value, vm.Zone)
	}
	if got := s.formatDate("2026-07-01"); got != "1 Jul 2026" {
		t.Errorf("a date has no zone: %s", got)
	}
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	return listener
}

func TestStoppingLetsRequestsFinish(t *testing.T) {
	listener := listen(t)
	ctx, stop := context.WithCancel(context.Background())
	started := make(chan struct{})
	slow := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		time.Sleep(300 * time.Millisecond)
		io.WriteString(w, "all of it")
	})
	ended := make(chan error, 1)
	go func() { ended <- serve(ctx, slow, listener, &health{}, 5*time.Second) }()
	answer := make(chan string, 1)
	go func() {
		res, err := http.Get("http://" + listener.Addr().String())
		if err != nil {
			answer <- err.Error()
			return
		}
		body, _ := io.ReadAll(res.Body)
		answer <- string(body)
	}()
	<-started
	stop()
	if got := <-answer; got != "all of it" {
		t.Errorf("the request in progress got %q", got)
	}
	if err := <-ended; err != nil {
		t.Error(err)
	}
	if _, err := http.Get("http://" + listener.Addr().String()); err == nil {
		t.Error("new requests are still taken")
	}
}

func TestStoppingDoesNotWaitForever(t *testing.T) {
	listener := listen(t)
	ctx, stop := context.WithCancel(context.Background())
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	stuck := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(started); <-release })
	ended := make(chan error, 1)
	go func() { ended <- serve(ctx, stuck, listener, &health{}, 100*time.Millisecond) }()
	go http.Get("http://" + listener.Addr().String())
	<-started
	stop()
	select {
	case err := <-ended:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("it should say that requests were cut off: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it is still waiting")
	}
}

func TestHealth(t *testing.T) {
	path := filepath.Join(t.TempDir(), "app.db")
	cfg, _, err := parseConfig([]string{"-db", path}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	sites, err := newServers(context.Background(), cfg, true)
	if err != nil {
		t.Fatal(err)
	}
	state := &health{s: sites[0]}
	handler, err := newHandler(sites, state)
	if err != nil {
		t.Fatal(err)
	}
	status := func(path string) int {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w.Code
	}
	if a, b := status("/healthz"), status("/readyz"); a != 200 || b != 200 {
		t.Errorf("running: %d %d", a, b)
	}
	state.stopping.Store(true)
	if a, b := status("/healthz"), status("/readyz"); a != 200 || b != 503 {
		t.Errorf("stopping: %d %d", a, b)
	}
	state.stopping.Store(false)
	sites[0].db.Close()
	if a, b := status("/healthz"), status("/readyz"); a != 200 || b != 503 {
		t.Errorf("without a database: %d %d", a, b)
	}
}

func TestAPanicIsAnsweredAndLogged(t *testing.T) {
	var log bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&log, nil)))
	defer slog.SetDefault(old)
	handler := observed(&Config{}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/half" {
			io.WriteString(w, "half")
		}
		panic("oh no")
	}))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest("GET", "/?q=secret", nil))
	id := w.Header().Get("X-Request-Id")
	if w.Code != 500 || id == "" || !strings.Contains(w.Body.String(), id) || strings.Contains(w.Body.String(), "oh no") {
		t.Errorf("%d %q %q", w.Code, id, w.Body)
	}
	if text := log.String(); strings.Count(text, id) != 2 || !strings.Contains(text, "oh no") || strings.Contains(text, "secret") {
		t.Error(text)
	}
	defer func() {
		if recover() != http.ErrAbortHandler {
			t.Error("half an answer should end the connection")
		}
	}()
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/half", nil))
}
