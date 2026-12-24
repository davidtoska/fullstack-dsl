package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"html/template"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
)

// Server serves one client. The clients of a system share the database, the
// sessions and the guard; each has its own pages and paths.
type Server struct {
	m     *Model
	sites []*Server // every client on this server, this one included
	db    *sql.DB
	pages map[string]*template.Template
	cfg   *Config
	guard *guard
}

type pageFunc func(w http.ResponseWriter, r *http.Request, a *Actor)

// newServers opens the database, after creating it or, with migrate, bringing
// it to this version's schema.
func newServers(ctx context.Context, cfg *Config, migrate bool) ([]*Server, error) {
	models, err := loadModels()
	if err != nil {
		return nil, err
	}
	if !cfg.timezoneSet && models[0].Timezone != "" {
		if cfg.Timezone, err = time.LoadLocation(models[0].Timezone); err != nil {
			return nil, fmt.Errorf("the time zone of the specification: %w", err)
		}
	}
	if err := prepareDatabase(ctx, cfg.DB, models[0], migrate); err != nil {
		return nil, err
	}
	db, err := openDB(cfg.DB)
	if err != nil {
		return nil, err
	}
	guard := newGuard(models[0].RateLimit)
	sites := make([]*Server, len(models))
	for i, m := range models {
		sites[i] = &Server{m: m, sites: sites, db: db, cfg: cfg, guard: guard}
		if err := sites[i].loadTemplates(); err != nil {
			db.Close()
			return nil, err
		}
	}
	return sites, nil
}

// loadTemplates gives every page its own template set: the shared layout and
// partials, plus the page's own definitions.
func (s *Server) loadTemplates() error {
	const shared = "templates/layout.html"
	s.pages = map[string]*template.Template{}
	files, err := fs.Glob(templateFS, "templates/*.html")
	if err != nil {
		return err
	}
	if s.m.Client.Name != "" {
		own, err := fs.Glob(templateFS, "templates/"+s.m.Client.Name+"/*.html")
		if err != nil {
			return err
		}
		files = append(files, own...)
	}
	for _, file := range files {
		if file == shared {
			continue
		}
		tmpl, err := template.New("").Funcs(s.templateFuncs()).ParseFS(templateFS, shared, file)
		if err != nil {
			return err
		}
		s.pages[strings.TrimSuffix(path.Base(file), ".html")] = tmpl
	}
	return nil
}

// signedIn runs a page for the signed-in actor, and sends everyone else to sign in.
func (s *Server) signedIn(permission string, h pageFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		a, err := s.currentActor(r)
		if err != nil {
			s.fail(w, r, nil, http.StatusInternalServerError, err)
			return
		}
		if a == nil {
			target := s.path("/login")
			if r.Method == http.MethodGet {
				target += "?next=" + url.QueryEscape(r.URL.RequestURI())
			}
			http.Redirect(w, r, target, http.StatusSeeOther)
			return
		}
		if tooMany(w, s.guard.pace.take(a.ID)) {
			s.failSaying(w, r, a, http.StatusTooManyRequests, "error.rateLimited")
			return
		}
		if !s.admits(a) {
			s.failSaying(w, r, a, http.StatusForbidden, "error.wrongClient")
			return
		}
		if account := s.path("/settings/account"); a.MustChange && r.URL.Path != account {
			http.Redirect(w, r, account, http.StatusSeeOther)
			return
		}
		if !a.hasPermission(permission) {
			s.fail(w, r, a, http.StatusForbidden, nil)
			return
		}
		h(w, r, a)
	}
}

// path is an address of this client's own.
func (s *Server) path(p string) string { return s.m.Client.Base + p }

// admits reports whether the client is made for one of the actor's roles. It
// decides which pages are offered, not what the actor may do: that is the
// same whichever client they come through.
func (s *Server) admits(a *Actor) bool {
	return len(s.m.Client.Roles) == 0 || slices.ContainsFunc(s.m.Client.Roles, a.hasRole)
}

// newHandler serves the JSON API and every client from one address space.
func newHandler(sites []*Server, state *health) (http.Handler, error) {
	cfg := sites[0].cfg
	mux := http.NewServeMux()
	mux.Handle("GET /static/", http.FileServerFS(staticFS))
	for _, s := range sites {
		s.register(mux)
	}
	if first := sites[0]; first.m.Client.Base != "" {
		mux.HandleFunc("GET /{$}", first.clientsPage)
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			first.fail(w, r, nil, http.StatusNotFound, nil)
		})
	}

	// Rejects state-changing requests that another site made the browser send.
	protection := http.NewCrossOriginProtection()
	if cfg.PublicURL != "" { // a proxy may not pass on the host name people use
		if err := protection.AddTrustedOrigin(cfg.PublicURL); err != nil {
			return nil, err
		}
	}
	pages := protection.Handler(limited(sites, mux))
	return state.handler(observed(cfg, securityHeaders(cfg, newAPI(sites[0], cfg.APIOrigins).handler(pages)))), nil
}

func (s *Server) register(mux *http.ServeMux) {
	base := s.m.Client.Base
	mux.HandleFunc("GET "+base+"/login", s.loginPage)
	mux.HandleFunc("POST "+base+"/login", s.loginPage)
	mux.HandleFunc("POST "+base+"/logout", s.logoutPost)
	mux.HandleFunc("GET "+base+"/signup", s.signupPage)
	mux.HandleFunc("POST "+base+"/signup", s.signupPage)
	mux.HandleFunc("GET "+base+"/settings/members", s.signedIn("", s.membersPage))
	mux.HandleFunc("POST "+base+"/settings/members", s.signedIn("", s.membersPage))
	mux.HandleFunc("POST "+base+"/settings/members/{id}", s.signedIn("", s.memberPost))
	mux.HandleFunc("GET "+base+"/settings/members/{id}/password", s.signedIn("", s.resetPage))
	mux.HandleFunc("POST "+base+"/settings/members/{id}/password", s.signedIn("", s.resetPage))
	mux.HandleFunc("GET "+base+"/settings/security", s.signedIn("", s.securityPage))
	mux.HandleFunc("GET "+base+"/settings/account", s.signedIn("", s.accountPage))
	mux.HandleFunc("POST "+base+"/settings/account", s.signedIn("", s.accountPage))

	hasRoot := false
	for _, route := range s.m.Routes {
		view := s.m.Views[route.View]
		if view == nil {
			continue
		}
		pattern := route.Path
		if pattern == base+"/" { // that page alone, not everything below it
			pattern, hasRoot = pattern+"{$}", true
		}
		switch view.Kind {
		case "list":
			mux.HandleFunc("GET "+pattern, s.signedIn(route.Permission, s.listPage(view)))
		case "detail":
			mux.HandleFunc("GET "+pattern, s.signedIn(route.Permission, s.detailPage(view)))
		case "form":
			mux.HandleFunc("GET "+pattern, s.signedIn(route.Permission, s.formPage(view)))
			mux.HandleFunc("POST "+pattern, s.signedIn(route.Permission, s.formPage(view)))
		}
	}
	mux.HandleFunc("POST "+base+"/_/{view}/{id}/transition/{action}", s.signedIn("", s.transitionPost))
	mux.HandleFunc("POST "+base+"/_/{view}/{id}/{verb}", s.signedIn("", s.recordPost))

	if !hasRoot {
		mux.HandleFunc("GET "+base+"/{$}", s.signedIn("", func(w http.ResponseWriter, r *http.Request, a *Actor) {
			http.Redirect(w, r, s.m.HomePath, http.StatusSeeOther)
		}))
	}
	mux.HandleFunc(base+"/", func(w http.ResponseWriter, r *http.Request) {
		a, _ := s.currentActor(r)
		s.fail(w, r, a, http.StatusNotFound, nil)
	})
}

func securityHeaders(cfg *Config, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		if strings.HasPrefix(cfg.PublicURL, "https:") {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	cfg, args, err := parseConfig(os.Args[1:], os.Stderr)
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err == nil {
		setupLog(cfg)
		err = run(cfg, args)
	}
	if err != nil && !errors.Is(err, flag.ErrHelp) {
		if cfg != nil && cfg.LogFormat == "json" {
			slog.Error("stopped", "error", err)
		} else {
			fmt.Fprintln(os.Stderr, "error:", err) // may be a list, which reads best as it is
		}
		os.Exit(1)
	}
}

func run(cfg *Config, args []string) error {
	// The first interrupt or SIGTERM stops the program in good order; a second one ends it at once.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	context.AfterFunc(ctx, stop)

	if cfg.version {
		models, err := loadModels()
		if err != nil {
			return err
		}
		fmt.Printf("%s %s (schema %s, %s)\n", models[0].system, models[0].App.Version, models[0].SchemaHash[:12], runtime.Version())
		return nil
	}
	if len(args) > 0 {
		return command(ctx, cfg, args[0], args[1:])
	}

	sites, err := newServers(ctx, cfg, true)
	if err != nil {
		return err
	}
	s := sites[0]
	defer s.db.Close()
	state := &health{s: s}
	handler, err := newHandler(sites, state)
	if err != nil {
		return err
	}
	// Listening before announcing: the address printed is the one in use, also for port 0.
	listener, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return err
	}
	if !cfg.SecureCookies && !cfg.loopback() {
		slog.Warn("other machines can reach this address, and cookies are not marked Secure; serve it over HTTPS and set -public-url")
	}
	zone, _ := time.Now().In(cfg.Timezone).Zone()
	setup, err := s.prepareSetup(ctx)
	if err != nil {
		return err
	}
	slog.Info("listening on http://"+listener.Addr().String(), "app", s.m.system, "version", s.m.App.Version, "database", cfg.DB, "timezone", cfg.Timezone.String()+" ("+zone+")")
	if setup != "" {
		slog.Info("nobody has an account yet; whoever opens this address becomes the administrator", "setup", firstOf(cfg.PublicURL, "http://"+listener.Addr().String())+setup)
	}
	return serve(ctx, handler, listener, state, cfg.ShutdownTimeout)
}

// serve answers requests until the context ends, and then lets those in
// progress finish before it returns.
func serve(ctx context.Context, handler http.Handler, listener net.Listener, state *health, patience time.Duration) error {
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		MaxHeaderBytes:    1 << 16,
		ErrorLog:          slog.NewLogLogger(slog.Default().Handler(), slog.LevelWarn),
	}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	slog.Info("stopping")
	state.stopping.Store(true)
	deadline, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	if err := server.Shutdown(deadline); err != nil {
		server.Close()
		return fmt.Errorf("some requests were cut off: %w", err)
	}
	return nil
}

// command does one thing and ends, instead of serving.
func command(ctx context.Context, cfg *Config, name string, args []string) error {
	// A mistyped -db should not leave an empty database behind.
	if _, err := os.Stat(cfg.DB); err != nil {
		return fmt.Errorf("there is no database to work on: %w", err)
	}
	switch name {
	case "backup":
		if len(args) != 1 {
			return errors.New("usage: app -db FILE backup COPY")
		}
		db, err := openForMaintenance(cfg.DB)
		if err != nil {
			return err
		}
		defer db.Close()
		if err := backupInto(ctx, db, args[0]); err != nil {
			return fmt.Errorf("no backup was made: %w", err)
		}
		fmt.Println("The database was copied to " + args[0])
		return nil

	case "migrate":
		var opts migrateOptions
		flags := flag.NewFlagSet("migrate", flag.ContinueOnError)
		flags.BoolVar(&opts.dryRun, "dry-run", false, "only show what would be done")
		flags.BoolVar(&opts.allowLoss, "allow-data-loss", false, "delete what this version has no place for: tables, columns, roles members hold, and values a new type cannot hold, which are rounded or left empty")
		flags.Func("rename", "what became what, and may be repeated: table=new, table.column=new or table.column.value=new", func(text string) error {
			opts.renames = append(opts.renames, text)
			return nil
		})
		if err := flags.Parse(args); err != nil {
			return err
		}
		if flags.NArg() > 0 {
			return fmt.Errorf("migrate takes only flags, not %q", flags.Arg(0))
		}
		models, err := loadModels()
		if err != nil {
			return err
		}
		if err := migrateDatabase(ctx, cfg.DB, models[0], opts, func(step string) { fmt.Println(step) }); err != nil {
			return err
		}
		if opts.dryRun {
			fmt.Println("Nothing has been changed.")
		} else {
			fmt.Println("The database fits this version.")
		}
		return nil

	case "reset-password":
		if len(args) != 1 {
			return errors.New("usage: app -db FILE reset-password EMAIL")
		}
		sites, err := newServers(ctx, cfg, false)
		if err != nil {
			return err
		}
		defer sites[0].db.Close()
		password, err := resetPassword(ctx, sites[0], args[0])
		if err != nil {
			return err
		}
		fmt.Println("New password: " + password)
		return nil
	}
	return fmt.Errorf("there is no command %q; see -h", name)
}
