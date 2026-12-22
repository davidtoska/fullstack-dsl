package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"html/template"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"slices"
	"strings"
	"time"
)

// Server serves one client. The clients of a system share the database, the
// sessions and the count of failed sign-ins; each has its own pages and paths.
type Server struct {
	m      *Model
	sites  []*Server // every client on this server, this one included
	db     *sql.DB
	pages  map[string]*template.Template
	secure bool
	logins *limiter
}

type pageFunc func(w http.ResponseWriter, r *http.Request, a *Actor)

func newServers(dbPath string, secure bool) ([]*Server, error) {
	models, err := loadModels()
	if err != nil {
		return nil, err
	}
	db, err := openDB(dbPath)
	if err != nil {
		return nil, err
	}
	if err := initSchema(context.Background(), db, models[0]); err != nil {
		db.Close()
		return nil, err
	}
	logins := newLimiter(8, 10*time.Minute)
	sites := make([]*Server, len(models))
	for i, m := range models {
		sites[i] = &Server{m: m, sites: sites, db: db, secure: secure, logins: logins}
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
		if !s.admits(a) {
			s.failSaying(w, r, a, http.StatusForbidden, "error.wrongClient")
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
func newHandler(sites []*Server, apiOrigins []string) http.Handler {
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
	return securityHeaders(newAPI(sites[0], apiOrigins).handler(protection.Handler(mux)))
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

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "address to listen on")
	dbPath := flag.String("db", "app.db", "path of the SQLite database file (created if missing)")
	secure := flag.Bool("secure-cookies", false, "only send cookies over HTTPS; set this in production")
	origins := flag.String("api-origins", "", "comma-separated origins, such as https://app.example.com, whose pages may call the JSON API")
	flag.Parse()
	var apiOrigins []string
	for _, origin := range strings.Split(*origins, ",") {
		if origin = strings.TrimSpace(origin); origin != "" {
			apiOrigins = append(apiOrigins, origin)
		}
	}

	sites, err := newServers(*dbPath, *secure)
	if err != nil {
		log.Fatal(err)
	}
	s := sites[0]
	defer s.db.Close()

	// Listening before announcing: the address printed is the one in use, also for port 0.
	listener, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{
		Handler:           newHandler(sites, apiOrigins),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		MaxHeaderBytes:    1 << 16,
	}
	go func() {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, os.Interrupt)
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		server.Shutdown(ctx)
	}()
	log.Printf("%s %s listening on http://%s (database: %s)", s.m.system, s.m.App.Version, listener.Addr(), *dbPath)
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
