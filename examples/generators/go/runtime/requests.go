package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"regexp"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// What happens around every request, whichever page or operation it is for:
// an id, a line in the log, limits on what is read, and the health checks.

// setupLog sends everything that is logged to stderr, one record on each line.
func setupLog(cfg *Config) {
	var handler slog.Handler = slog.NewTextHandler(os.Stderr, nil)
	if cfg.LogFormat == "json" {
		handler = slog.NewJSONHandler(os.Stderr, nil)
	}
	slog.SetDefault(slog.New(handler))
}

// requestInfo is what the log says about a request. It travels in the context,
// and is filled in by whoever finds out: the route by the API, the user by the
// session. It never holds an address, a search text or a value.
type requestInfo struct {
	ID     string
	Route  string // the API's; pages get theirs from the mux
	User   string
	Tenant string
}

type requestInfoKey struct{}

// infoOf never returns nil, so nobody has to ask whether a request is being logged.
func infoOf(ctx context.Context) *requestInfo {
	if info, ok := ctx.Value(requestInfoKey{}).(*requestInfo); ok {
		return info
	}
	return &requestInfo{}
}

// logError records why a request failed, under the id the user is shown.
func logError(r *http.Request, err error) {
	slog.Error("request failed", "request", infoOf(r.Context()).ID, "method", r.Method, "route", routeOf(r), "error", err)
}

// routeOf is the pattern a request matched. The path itself may name a person.
func routeOf(r *http.Request) string {
	if route := infoOf(r.Context()).Route; route != "" {
		return route
	}
	if _, path, ok := strings.Cut(r.Pattern, " "); ok {
		return path
	}
	return r.Pattern
}

type statusWriter struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (w *statusWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(b)
	w.bytes += int64(n)
	return n, err
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

var requestIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// observed gives every request an id, logs how it went, and answers for a
// handler that panics.
func observed(cfg *Config, next http.Handler) http.Handler {
	var warnInsecure sync.Once
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// An id from a proxy is kept, so that its log and this one can be read together.
		id := r.Header.Get("X-Request-Id")
		if !requestIDPattern.MatchString(id) {
			id = rand.Text()
		}
		info := &requestInfo{ID: id}
		r = r.WithContext(context.WithValue(r.Context(), requestInfoKey{}, info))
		w.Header().Set("X-Request-Id", id)
		if !cfg.SecureCookies && r.Header.Get("X-Forwarded-Proto") == "https" {
			warnInsecure.Do(func() {
				slog.Warn("requests arrive over HTTPS, but cookies are not marked Secure; set -public-url to the https address people use")
			})
		}

		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		defer func() {
			cause := recover()
			if cause != nil && cause != http.ErrAbortHandler {
				logError(r, fmt.Errorf("panic: %v\n%s", cause, debug.Stack()))
				if sw.status == 0 {
					http.Error(sw, http.StatusText(http.StatusInternalServerError)+" ("+id+")", http.StatusInternalServerError)
					cause = nil
				}
			}
			level := slog.LevelInfo
			if sw.status >= 500 {
				level = slog.LevelError
			}
			attrs := []slog.Attr{
				slog.String("request", id), slog.String("method", r.Method), slog.String("route", routeOf(r)),
				slog.Int("status", sw.status), slog.Int64("bytes", sw.bytes), slog.Int64("ms", time.Since(start).Milliseconds()),
			}
			if info.User != "" {
				attrs = append(attrs, slog.String("user", info.User), slog.String("tenant", info.Tenant))
			}
			slog.LogAttrs(r.Context(), level, "request", attrs...)
			if cause != nil {
				panic(http.ErrAbortHandler) // half an answer has been sent: cut the connection, so it is not taken for a whole one
			}
		}()
		next.ServeHTTP(sw, r)
	})
}

// health answers what a load balancer asks, without a session and without a line in the log.
type health struct {
	s        *Server
	stopping atomic.Bool
}

func (h *health) handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		switch r.URL.Path {
		case "/healthz": // the program runs
			http.Error(w, "ok", http.StatusOK)
		case "/readyz": // it can take requests: the database answers a read, and it is not on its way out
			ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
			defer cancel()
			if h.stopping.Load() {
				http.Error(w, "stopping", http.StatusServiceUnavailable)
			} else if _, err := count(ctx, h.s.db, `SELECT count(*) FROM (SELECT 1 FROM `+quote(h.s.m.Identity.Tables["schemaInfo"])+` LIMIT 1)`); err != nil {
				slog.Error("not ready", "error", err)
				http.Error(w, "the database does not answer", http.StatusServiceUnavailable)
			} else {
				http.Error(w, "ok", http.StatusOK)
			}
		default:
			next.ServeHTTP(w, r)
		}
	})
}

// limited reads the forms sent to the pages, once and within bounds. Reading
// them later, field by field, would turn a failure into an empty form.
func limited(sites []*Server, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		site := sites[0]
		for _, s := range sites {
			if strings.HasPrefix(r.URL.Path, s.m.Client.Base+"/") {
				site = s
			}
		}
		refuse := func(status int, key string) {
			w.Header().Set("Connection", "close") // what is left of the body is not worth reading
			site.failSaying(w, r, nil, status, key)
		}
		if r.ContentLength != 0 {
			// Nothing here takes files, so the only bodies are ordinary forms.
			if kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); kind != "application/x-www-form-urlencoded" {
				refuse(http.StatusUnsupportedMediaType, "error.mediaType")
				return
			}
		}
		if r.ContentLength > maxBody {
			refuse(http.StatusRequestEntityTooLarge, "error.tooLarge")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		if err := r.ParseForm(); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				refuse(http.StatusRequestEntityTooLarge, "error.tooLarge")
			} else {
				refuse(http.StatusBadRequest, "error.malformedForm")
			}
			return
		}
		next.ServeHTTP(w, r)
	})
}
