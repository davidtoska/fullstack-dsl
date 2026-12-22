package main

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// The actor: who is making the request, and what they hold
// ---------------------------------------------------------------------------

type Actor struct {
	ID           string
	Name         string
	Email        string
	TenantID     string
	TenantName   string
	Plan         string
	TeamID       string
	DepartmentID string
	Roles        []string
	RoleLabels   []string
	Admin        bool

	grants   map[string][]string // permission -> scopes held through any role
	features map[string]bool
}

func (a *Actor) hasRole(name string) bool { return a != nil && slices.Contains(a.Roles, name) }

func (a *Actor) hasPermission(name string) bool {
	if name == "" {
		return true
	}
	return a != nil && len(a.grants[name]) > 0
}

// sees reports whether the actor may see a field of the records they may read.
func (a *Actor) sees(f *Field) bool { return a.hasPermission(f.Read) }

// sets reports whether the actor may give a field a value. Nobody sets what they cannot see.
func (a *Actor) sets(f *Field) bool { return a.sees(f) && a.hasPermission(f.Write) }

func (s *Server) loadActor(ctx context.Context, sessionID string) (*Actor, error) {
	t := s.m.Identity.Tables
	a := &Actor{grants: map[string][]string{}, features: map[string]bool{}}
	var team, dept, plan sql.NullString
	err := s.db.QueryRowContext(ctx, `
		SELECT u."id", u."display_name", u."email", u."tenant_id", n."name", n."plan", u."team_id", u."department_id"
		FROM `+quote(t["sessions"])+` AS s
		JOIN `+quote(t["users"])+` AS u ON u."id" = s."user_id"
		JOIN `+quote(t["tenants"])+` AS n ON n."id" = u."tenant_id"
		WHERE s."id" = ? AND s."expires_at" > `+sqlNow+` AND u."disabled_at" IS NULL`, sessionID,
	).Scan(&a.ID, &a.Name, &a.Email, &a.TenantID, &a.TenantName, &plan, &team, &dept)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	a.TeamID, a.DepartmentID, a.Plan = team.String, dept.String, plan.String

	rows, err := s.db.QueryContext(ctx, `SELECT "role" FROM `+quote(t["userRoles"])+` WHERE "user_id" = ? ORDER BY "role"`, a.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		role := s.m.roles[name]
		if role == nil {
			continue // a role the specification no longer has grants nothing
		}
		a.Roles = append(a.Roles, name)
		a.RoleLabels = append(a.RoleLabels, role.Label)
		a.Admin = a.Admin || role.IsAdmin
		for permission, scope := range role.Grants {
			if !slices.Contains(a.grants[permission], scope) {
				a.grants[permission] = append(a.grants[permission], scope)
			}
		}
	}
	if p := s.m.plan(a.Plan); p != nil {
		for _, f := range p.Features {
			a.features[f] = true
		}
	}
	return a, rows.Err()
}

// contextValue is what a compiled expression sees of the request.
func (s *Server) contextValue(a *Actor, param string) (any, bool) {
	p, ok := s.m.Params[param]
	if !ok {
		return nil, false
	}
	text := func(v string) any {
		if v == "" {
			return nil
		}
		return v
	}
	switch p.Kind {
	case "role":
		return a.hasRole(p.Name), true
	case "permission":
		return a != nil && len(a.grants[p.Name]) > 0, true
	case "context":
		if p.Name == "locale" {
			return s.m.App.Locale, true
		}
		if p.Name == "actor.isAuthenticated" {
			return a != nil, true
		}
		if a == nil {
			return nil, true
		}
		switch p.Name {
		case "actor.id":
			return a.ID, true
		case "actor.tenantId":
			return a.TenantID, true
		case "actor.teamId":
			return text(a.TeamID), true
		case "actor.departmentId":
			return text(a.DepartmentID), true
		case "actor.isTenantAdmin":
			return a.Admin, true
		}
	}
	return nil, false
}

// allow decides whether the actor may perform an action at all, and if so how
// widely: the scopes they hold for it. Which rows that covers is rowFilter's job.
func (s *Server) allow(ctx context.Context, a *Actor, auth Auth) ([]string, bool) {
	switch auth.Kind {
	case "public":
		return []string{"all"}, true
	case "authenticated":
		return []string{"all"}, a != nil
	case "permission":
		if a == nil || (auth.Feature != "" && !a.features[auth.Feature]) {
			return nil, false
		}
		scopes := a.grants[auth.Permission]
		return scopes, len(scopes) > 0
	case "expression":
		ok, err := s.truth(ctx, a, auth.Rule, nil)
		return []string{"all"}, err == nil && ok
	}
	return nil, false
}

// rowFilter is the predicate that keeps a statement inside what the actor may
// touch: their tenant, the scopes they hold, and the entity's own rules.
// The tenant bound is unconditional; nothing below can widen it.
func (s *Server) rowFilter(q *query, a *Actor, ent *Entity, op string, scopes []string) string {
	var parts []string
	if ent.Tenant != "" {
		parts = append(parts, "t."+quote(ent.Tenant)+" = "+q.bind(a.TenantID))
	}
	access := ent.Access[op]
	parts = append(parts, scopePredicate(q, a, access, scopes))
	for _, rule := range access.Rules {
		parts = append(parts, "COALESCE(("+rule+"), 0)")
	}
	return strings.Join(parts, " AND ")
}

func scopePredicate(q *query, a *Actor, access RowAccess, scopes []string) string {
	var any []string
	for _, scope := range scopes {
		value := ""
		switch scope {
		case "all", "tenant":
			return "1 = 1"
		case "own":
			value = a.ID
		case "team":
			value = a.TeamID
		case "department":
			value = a.DepartmentID
		}
		// Without a deciding column, or without a team to compare with, the scope matches nothing.
		if column := access.Scope[scope]; column != "" && value != "" {
			any = append(any, "t."+quote(column)+" = "+q.bind(value))
		}
	}
	if len(any) == 0 {
		return "1 = 0"
	}
	return "(" + strings.Join(any, " OR ") + ")"
}

// canCreate reports whether a record stamped with the actor's own identity
// would fall inside one of the scopes they hold.
func canCreate(a *Actor, scopes []string) bool {
	for _, scope := range scopes {
		switch scope {
		case "all", "tenant", "own":
			return true
		case "team":
			if a.TeamID != "" {
				return true
			}
		case "department":
			if a.DepartmentID != "" {
				return true
			}
		}
	}
	return false
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

const pbkdf2Iterations = 600_000

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, pbkdf2Iterations, 32)
	if err != nil {
		return "", err
	}
	enc := base64.RawStdEncoding
	return fmt.Sprintf("pbkdf2-sha256$%d$%s$%s", pbkdf2Iterations, enc.EncodeToString(salt), enc.EncodeToString(key)), nil
}

func verifyPassword(stored, password string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2-sha256" {
		return false
	}
	iterations, err := strconv.Atoi(parts[1])
	if err != nil || iterations < 1 {
		return false
	}
	enc := base64.RawStdEncoding
	salt, err1 := enc.DecodeString(parts[2])
	want, err2 := enc.DecodeString(parts[3])
	if err1 != nil || err2 != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, salt, iterations, len(want))
	return err == nil && subtle.ConstantTimeCompare(got, want) == 1
}

// A hash to verify against when the email is unknown, so that a wrong email
// and a wrong password take the same time.
var decoyHash, _ = hashPassword("decoy-password-never-matches")

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

func sessionKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *Server) startSession(ctx context.Context, w http.ResponseWriter, userID string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	ttl := time.Duration(s.m.Session.TTLMinutes) * time.Minute
	expires := time.Now().UTC().Add(ttl)
	sessions := quote(s.m.Identity.Tables["sessions"])
	if _, err := s.db.ExecContext(ctx, `DELETE FROM `+sessions+` WHERE "expires_at" <= `+sqlNow); err != nil {
		return "", err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO `+sessions+` ("id", "user_id", "expires_at") VALUES (?, ?, ?)`,
		sessionKey(token), userID, expires.Format(timeLayout)); err != nil {
		return "", err
	}
	http.SetCookie(w, s.cookie(s.m.Session.CookieName, token, int(ttl.Seconds())))
	return token, nil
}

func (s *Server) cookie(name, value string, maxAge int) *http.Cookie {
	sameSite := http.SameSiteLaxMode
	if s.m.Session.SameSite == "strict" {
		sameSite = http.SameSiteStrictMode
	}
	return &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: maxAge, HttpOnly: true, Secure: s.secure, SameSite: sameSite}
}

func (s *Server) endSession(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(s.m.Session.CookieName); err == nil {
		s.db.ExecContext(ctx, `DELETE FROM `+quote(s.m.Identity.Tables["sessions"])+` WHERE "id" = ?`, sessionKey(c.Value))
	}
	http.SetCookie(w, s.cookie(s.m.Session.CookieName, "", -1))
}

func (s *Server) currentActor(r *http.Request) (*Actor, error) {
	c, err := r.Cookie(s.m.Session.CookieName)
	if err != nil || c.Value == "" {
		return nil, nil
	}
	return s.loadActor(r.Context(), sessionKey(c.Value))
}

// ---------------------------------------------------------------------------
// Failed sign-ins are counted per address and email, in memory
// ---------------------------------------------------------------------------

type limiter struct {
	mu     sync.Mutex
	window time.Duration
	max    int
	hits   map[string][]time.Time
}

func newLimiter(max int, window time.Duration) *limiter {
	return &limiter{max: max, window: window, hits: map[string][]time.Time{}}
}

func (l *limiter) blocked(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.recent(key)) >= l.max
}

func (l *limiter) fail(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.hits[key] = append(l.recent(key), time.Now())
	if len(l.hits) > 10_000 { // a bound on memory, not a policy
		for k := range l.hits {
			if len(l.recent(k)) == 0 {
				delete(l.hits, k)
			}
		}
	}
}

func (l *limiter) recent(key string) []time.Time {
	cutoff := time.Now().Add(-l.window)
	kept := l.hits[key][:0]
	for _, t := range l.hits[key] {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	l.hits[key] = kept
	return kept
}
