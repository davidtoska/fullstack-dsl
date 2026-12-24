package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"unicode/utf8"
)

// Signing in, creating a workspace, and managing its members. These pages are
// the same for every application; the specification only decides the roles,
// the plans, and whether anyone may sign up.

type AccountPage struct {
	Page
	F      map[string]*FieldVM
	Errors []string
	Next   string
	Forced bool // the account page: nothing else opens until the password is changed
}

func textField(name, label, kind, value string, required bool) *FieldVM {
	return &FieldVM{Name: name, Label: label, Widget: "input", Type: kind, Value: value, Required: required}
}

func normalizeEmail(raw string) (string, bool) {
	email := strings.ToLower(strings.TrimSpace(raw))
	addr, err := mail.ParseAddress(email)
	return email, err == nil && addr.Address == email && len(email) <= 254
}

var errCredentials = errors.New("wrong email or password")

// login is a password that was right: whose it is, and the hash it was checked against.
type login struct {
	UserID string
	Hash   string
	Failed int // attempts that failed shortly before
}

// authenticate finds the user an email and password belong to. The attempt is
// counted before the password is looked at, and taken back when it was right.
func (s *Server) authenticate(r *http.Request, email, password string) (*login, error) {
	address, ok := normalizeEmail(email)
	if !ok {
		return nil, errCredentials // nobody has such an address, and it is not worth remembering
	}
	from, shared := s.origin(r)
	key := from + "|" + address
	attempt, err := s.guard.accounts.take(key)
	if err != nil {
		return nil, err
	}
	addresses, door := s.guard.addresses, from
	if shared {
		addresses, door = s.guard.crowds, "sign-in|"+from
	}
	release := func() {
		s.guard.accounts.release(key)
		addresses.release(door)
	}
	if _, err := addresses.take(door); err != nil {
		s.guard.accounts.release(key)
		return nil, err
	}

	var userID, tenant, hash string
	var disabled sql.NullString
	err = s.db.QueryRowContext(r.Context(), `SELECT "id", "tenant_id", "password_hash", "disabled_at" FROM `+quote(s.m.Identity.Tables["users"])+` WHERE "email" = ?`, address).Scan(&userID, &tenant, &hash, &disabled)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		release()
		return nil, err
	}
	known := err == nil && !disabled.Valid
	if !known {
		hash = decoyHash
	}
	right, err := s.guard.verify(r.Context(), hash, password)
	if err != nil {
		release()
		return nil, err
	}
	if !right || !known {
		slog.Warn("sign-in failed", "email", address, "address", s.clientIP(r).String(), "attempt", attempt)
		// Once per account and address until the window has passed, however many follow.
		if userID != "" && attempt == s.guard.accounts.max {
			if err := s.record(r.Context(), s.db, r, securityEvent{Tenant: tenant, Target: userID, Event: "throttled"}); err != nil {
				return nil, err
			}
		}
		return nil, errCredentials
	}
	release()
	return &login{UserID: userID, Hash: hash, Failed: attempt - 1}, nil
}

func (s *Server) loginPage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if a, _ := s.currentActor(r); a != nil && r.Method == http.MethodGet {
		http.Redirect(w, r, s.m.HomePath, http.StatusSeeOther)
		return
	}
	page := AccountPage{Next: localPath(r.FormValue("next"), "")}
	page.Page = s.base(w, r, nil, s.m.msg("login.title"))
	page.Signup = s.signupOpen(ctx, s.db)
	email := textField("email", s.m.msg("account.email"), "email", "", true)
	password := textField("password", s.m.msg("account.password"), "password", "", true)
	email.Autocomplete, password.Autocomplete = "username", "current-password"
	page.F = map[string]*FieldVM{"email": email, "password": password}
	if r.Method != http.MethodPost {
		s.render(w, http.StatusOK, "login", page)
		return
	}

	address, _ := normalizeEmail(r.PostFormValue("email"))
	email.Value = address
	in, err := s.authenticate(r, address, r.PostFormValue("password"))
	if err == nil {
		_, err = s.startSession(ctx, w, r, in)
	}
	switch {
	case err == nil:
	case tooMany(w, err):
		page.Errors = []string{s.m.msg("login.throttled")}
		s.render(w, http.StatusTooManyRequests, "login", page)
		return
	case errors.Is(err, errCredentials):
		page.Errors = []string{s.m.msg("login.failed")}
		s.render(w, http.StatusUnauthorized, "login", page)
		return
	default:
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	http.Redirect(w, r, firstOf(page.Next, s.m.HomePath), http.StatusSeeOther)
}

func (s *Server) logoutPost(w http.ResponseWriter, r *http.Request) {
	if err := s.endSession(r.Context(), w, r); err != nil {
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	http.Redirect(w, r, s.path("/login"), http.StatusSeeOther)
}

func (s *Server) checkPassword(password string) string {
	if utf8.RuneCountInString(password) < s.m.Identity.PasswordMinLength {
		return s.m.msg("error.minLength", s.m.Identity.PasswordMinLength)
	}
	if len(password) > 1024 {
		return s.m.msg("error.maxLength", 1024)
	}
	return ""
}

// A newUser is someone to add. The password is hashed before the transaction:
// it takes long, and nobody else can write in the meantime.
type newUser struct {
	Tenant, Name, Email, Hash, Role, Team string
	MustChange                            bool
}

// createUser inserts a user with one role. The email must be free across all workspaces.
func (s *Server) createUser(ctx context.Context, tx *sql.Tx, u newUser) (string, error) {
	id := newID()
	t := s.m.Identity.Tables
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(t["users"])+` ("id", "tenant_id", "email", "display_name", "password_hash", "team_id", "must_change_password") VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id, u.Tenant, u.Email, u.Name, u.Hash, optional(u.Team), u.MustChange); err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			return "", &writeError{Field: "email", Message: s.m.msg("error.emailTaken")}
		}
		if strings.Contains(err.Error(), "FOREIGN KEY constraint failed") {
			return "", &writeError{Field: "team", Message: s.m.msg("error.choice")}
		}
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(t["userRoles"])+` ("user_id", "role") VALUES (?, ?)`, id, u.Role); err != nil {
		return "", err
	}
	return id, nil
}

// signupOpen reports whether whoever asks may create a workspace: when the
// specification allows signing up, and otherwise only while there are no users
// at all, so that a fresh installation can be claimed by its first visitor.
func (s *Server) signupOpen(ctx context.Context, db execer) bool {
	if s.m.Identity.AdminRole == "" {
		return false
	}
	// Whoever creates a workspace administers it, so it is offered only where an administrator is let in.
	if !s.admits(&Actor{Roles: []string{s.m.Identity.AdminRole}}) {
		return false
	}
	if s.m.Identity.Signup {
		return true
	}
	return s.unclaimed(ctx, db)
}

// unclaimed reports whether nobody has an account yet.
func (s *Server) unclaimed(ctx context.Context, db execer) bool {
	var users int
	err := db.QueryRowContext(ctx, `SELECT count(*) FROM `+quote(s.m.Identity.Tables["users"])).Scan(&users)
	return err == nil && users == 0
}

// prepareSetup decides how a fresh installation is claimed, and returns the
// path to do it at, or empty when there is nothing to claim. Where anyone may
// sign up there is no installation to win. Otherwise the first visitor becomes
// its administrator, so a visitor from elsewhere must show the setup code,
// which only whoever can read the server's log or its settings has. There is
// always one, since a proxy the server was not told about may stand in front;
// signupPage does without it only for a visitor on this machine.
func (s *Server) prepareSetup(ctx context.Context) (string, error) {
	if s.m.Identity.Signup && s.cfg.SetupToken != "" {
		slog.Warn("-setup-token has no effect: this application lets anyone create a workspace")
	}
	if s.m.Identity.Signup || !s.unclaimed(ctx, s.db) {
		return "", nil
	}
	for _, site := range s.sites {
		if !site.signupOpen(ctx, s.db) {
			continue
		}
		code := firstOf(s.cfg.SetupToken, rand.Text())
		// With a public address, cookies for HTTPS or a proxy, a loopback listener is only the back of something.
		s.guard.localOnly = s.cfg.SetupToken == "" && s.cfg.loopback() && s.cfg.PublicURL == "" && !s.cfg.SecureCookies && len(s.cfg.TrustedProxies) == 0
		s.guard.setupCode = code
		return site.path("/signup?code=") + url.QueryEscape(code), nil
	}
	return "", nil
}

func (s *Server) signupPage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if !s.signupOpen(ctx, s.db) {
		s.fail(w, r, nil, http.StatusNotFound, nil)
		return
	}
	page := AccountPage{}
	page.Page = s.base(w, r, nil, s.m.msg("signup.title"))
	workspace := textField("workspace", s.m.msg("signup.workspace"), "text", strings.TrimSpace(r.PostFormValue("workspace")), true)
	name := textField("name", s.m.msg("account.name"), "text", strings.TrimSpace(r.PostFormValue("name")), true)
	email := textField("email", s.m.msg("account.email"), "email", "", true)
	password := textField("password", s.m.msg("account.password"), "password", "", true)
	password.MinLength, password.Hint = s.m.Identity.PasswordMinLength, s.m.msg("account.passwordHint", s.m.Identity.PasswordMinLength)
	workspace.MaxLength, name.MaxLength = 120, 120
	email.Autocomplete, password.Autocomplete = "username", "new-password"
	page.F = map[string]*FieldVM{"workspace": workspace, "name": name, "email": email, "password": password}
	var code *FieldVM
	if !s.m.Identity.Signup && s.guard.setupCode != "" && !(s.guard.localOnly && direct(r)) {
		code = textField("code", s.m.msg("signup.code"), "text", strings.TrimSpace(r.FormValue("code")), true)
		code.Hint = s.m.msg("signup.codeHint")
		page.F["code"] = code
	}
	if r.Method != http.MethodPost {
		s.render(w, http.StatusOK, "signup", page)
		return
	}

	address, emailOK := normalizeEmail(r.PostFormValue("email"))
	email.Value = address
	valid := true
	reject := func(vm *FieldVM, message string) { vm.Error, valid = message, false }
	for _, vm := range []*FieldVM{workspace, name} {
		if vm.Value == "" {
			reject(vm, s.m.msg("error.required"))
		} else if utf8.RuneCountInString(vm.Value) > 120 {
			reject(vm, s.m.msg("error.maxLength", 120))
		}
	}
	if !emailOK {
		reject(email, s.m.msg("error.email"))
	}
	if message := s.checkPassword(r.PostFormValue("password")); message != "" {
		reject(password, message)
	}
	if !valid {
		s.render(w, http.StatusUnprocessableEntity, "signup", page)
		return
	}
	from, shared := s.origin(r)
	signups := s.guard.signups
	if shared {
		signups, from = s.guard.crowds, "sign-up|"+from
	}
	if _, err := signups.take(from); tooMany(w, err) {
		page.Errors = []string{s.m.msg("login.throttled")}
		s.render(w, http.StatusTooManyRequests, "signup", page)
		return
	}
	if code != nil && subtle.ConstantTimeCompare([]byte(code.Value), []byte(s.guard.setupCode)) != 1 {
		reject(code, s.m.msg("signup.codeWrong"))
		s.render(w, http.StatusUnprocessableEntity, "signup", page)
		return
	}

	hash, err := s.guard.hash(ctx, r.PostFormValue("password"))
	if err != nil {
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	userID, err := func() (string, error) {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return "", err
		}
		defer tx.Rollback()
		// Decided again inside the transaction: of two first visitors, one gets the installation.
		if !s.signupOpen(ctx, tx) {
			return "", errForbidden
		}
		tenantID := newID()
		var plan any
		if len(s.m.Plans) > 0 {
			plan = s.m.Plans[0].Key
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(s.m.Identity.Tables["tenants"])+` ("id", "name", "plan") VALUES (?, ?, ?)`, tenantID, workspace.Value, plan); err != nil {
			return "", err
		}
		id, err := s.createUser(ctx, tx, newUser{Tenant: tenantID, Name: name.Value, Email: address, Hash: hash, Role: s.m.Identity.AdminRole})
		if err != nil {
			return "", err
		}
		if err := s.record(ctx, tx, r, securityEvent{Tenant: tenantID, Actor: id, Target: id, Event: "workspaceCreated"}); err != nil {
			return "", err
		}
		return id, tx.Commit()
	}()
	var rejected *writeError
	if errors.As(err, &rejected) {
		reject(email, rejected.Message)
		s.render(w, http.StatusUnprocessableEntity, "signup", page)
		return
	}
	if errors.Is(err, errForbidden) {
		s.fail(w, r, nil, http.StatusNotFound, nil)
		return
	}
	if err != nil {
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	if _, err := s.startSession(ctx, w, r, &login{UserID: userID, Hash: hash}); err != nil {
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	s.flash(w, "ok", s.m.msg("signup.welcome", workspace.Value))
	http.Redirect(w, r, s.m.HomePath, http.StatusSeeOther)
}

// ---------------------------------------------------------------------------
// Members of a workspace
// ---------------------------------------------------------------------------

type MembersPage struct {
	Page
	Members  []MemberVM
	F        map[string]*FieldVM
	Errors   []string
	HasTeams bool
	Plan     string
	Limit    int
	Count    int
	Full     bool
}

type MemberVM struct {
	Member
	Roles []Option
	Teams []Option
	Self  bool
	Post  string
}

// A Member is one user of a workspace, as its administrator sees them.
type Member struct {
	ID         string
	Name       string
	Email      string
	Role       string
	Team       string
	Disabled   bool
	MustChange bool
}

func (s *Server) members(ctx context.Context, tenantID string) ([]Member, error) {
	t := s.m.Identity.Tables
	rows, err := s.db.QueryContext(ctx, `
		SELECT u."id", u."display_name", u."email", COALESCE(u."team_id", ''), u."disabled_at" IS NOT NULL, u."must_change_password",
		       COALESCE((SELECT r."role" FROM `+quote(t["userRoles"])+` AS r WHERE r."user_id" = u."id" ORDER BY r."role" LIMIT 1), '')
		FROM `+quote(t["users"])+` AS u WHERE u."tenant_id" = ? ORDER BY u."display_name" COLLATE NOCASE, u."id"`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Member
	for rows.Next() {
		var m Member
		if err := rows.Scan(&m.ID, &m.Name, &m.Email, &m.Team, &m.Disabled, &m.MustChange, &m.Role); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// checkSeats refuses one more member who can sign in than the plan has seats for.
func (s *Server) checkSeats(ctx context.Context, db execer, a *Actor) error {
	plan := s.m.plan(a.Plan)
	if plan == nil || s.m.seats(plan) <= 0 {
		return nil
	}
	var active int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM `+quote(s.m.Identity.Tables["users"])+` WHERE "tenant_id" = ? AND "disabled_at" IS NULL`, a.TenantID).Scan(&active); err != nil {
		return err
	}
	if limit := s.m.seats(plan); active >= limit {
		return &writeError{Message: s.m.msg("members.full", limit, plan.Label), Code: "limit_reached"}
	}
	return nil
}

// asAdmin runs a change to someone's account in a transaction, for an actor
// who is still an administrator once it has begun. Nobody can change their own
// access, so of two administrators removing each other one remains.
func (s *Server) asAdmin(ctx context.Context, a *Actor, change func(tx *sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	administers, err := s.administers(ctx, tx, a.ID)
	if err != nil {
		return err
	}
	if !administers {
		return errForbidden
	}
	if err := change(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// administers reports whether a user can sign in and holds an administrator's role.
func (s *Server) administers(ctx context.Context, db execer, userID string) (bool, error) {
	t := s.m.Identity.Tables
	rows, err := db.QueryContext(ctx, `SELECT r."role" FROM `+quote(t["users"])+` AS u JOIN `+quote(t["userRoles"])+` AS r ON r."user_id" = u."id" WHERE u."id" = ? AND u."disabled_at" IS NULL`, userID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	found := false
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return false, err
		}
		role := s.m.roles[name]
		found = found || (role != nil && role.IsAdmin)
	}
	return found, rows.Err()
}

func (s *Server) roleLabel(name string) string {
	if role := s.m.roles[name]; role != nil {
		return role.Label
	}
	return name
}

func (s *Server) teamOptions(ctx context.Context, a *Actor, selected string) ([]Option, error) {
	team := s.m.Entities[s.m.Identity.TeamEntity]
	if team == nil {
		return nil, nil
	}
	lookup := Lookup{Entity: team.Name}
	choices, _, err := s.choices(ctx, a, lookup, selected)
	if err != nil {
		return nil, err
	}
	if choices, err = s.withStored(ctx, a, lookup, choices, selected); err != nil {
		return nil, err
	}
	for i := range choices {
		choices[i].Selected = choices[i].Value == selected
	}
	return append([]Option{{Label: s.m.msg("members.noTeam"), Selected: selected == ""}}, choices...), nil
}

func (s *Server) roleOptions(selected string) []Option {
	var out []Option
	for _, role := range s.m.Roles {
		out = append(out, Option{Value: role.Name, Label: role.Label, Selected: role.Name == selected})
	}
	return out
}

func (s *Server) membersPage(w http.ResponseWriter, r *http.Request, a *Actor) {
	ctx := r.Context()
	if !a.Admin {
		s.fail(w, r, a, http.StatusForbidden, nil)
		return
	}
	page := MembersPage{HasTeams: s.m.Identity.TeamEntity != ""}
	page.Page = s.base(w, r, a, s.m.msg("members.title"))
	if plan := s.m.plan(a.Plan); plan != nil {
		page.Plan = plan.Label
		page.Limit = s.m.seats(plan)
	}

	name := textField("name", s.m.msg("account.name"), "text", strings.TrimSpace(r.PostFormValue("name")), true)
	email := textField("email", s.m.msg("account.email"), "email", "", true)
	password := textField("password", s.m.msg("members.password"), "password", "", true)
	password.MinLength, password.Hint = s.m.Identity.PasswordMinLength, s.m.msg("account.passwordHint", s.m.Identity.PasswordMinLength)
	name.MaxLength = 120
	role := &FieldVM{Name: "role", Label: s.m.msg("members.role"), Widget: "select", Required: true, Options: s.roleOptions(r.PostFormValue("role"))}
	teams, err := s.teamOptions(ctx, a, r.PostFormValue("team"))
	if err != nil {
		s.fail(w, r, a, http.StatusInternalServerError, err)
		return
	}
	team := &FieldVM{Name: "team", Label: s.m.msg("members.team"), Widget: "select", Options: teams}
	// The administrator knows this password, so the member is asked for one of their own unless told otherwise.
	mustChange := &FieldVM{Name: "mustChange", Label: s.m.msg("members.mustChange"), Widget: "checkbox", Checked: r.Method != http.MethodPost || r.PostFormValue("mustChange") != ""}
	password.Autocomplete = "new-password"
	page.F = map[string]*FieldVM{"name": name, "email": email, "password": password, "role": role, "team": team, "mustChange": mustChange}

	status := http.StatusOK
	if r.Method == http.MethodPost {
		address, emailOK := normalizeEmail(r.PostFormValue("email"))
		email.Value = address
		valid := true
		reject := func(vm *FieldVM, message string) { vm.Error, valid = message, false }
		if name.Value == "" {
			reject(name, s.m.msg("error.required"))
		} else if utf8.RuneCountInString(name.Value) > 120 {
			reject(name, s.m.msg("error.maxLength", 120))
		}
		if !emailOK {
			reject(email, s.m.msg("error.email"))
		}
		if message := s.checkPassword(r.PostFormValue("password")); message != "" {
			reject(password, message)
		}
		if s.m.roles[r.PostFormValue("role")] == nil {
			reject(role, s.m.msg("error.choice"))
		}
		if valid {
			add := func() error {
				// Asked before hashing as well, so that a full workspace costs nothing.
				if err := s.checkSeats(ctx, s.db, a); err != nil {
					return err
				}
				hash, err := s.guard.hash(ctx, r.PostFormValue("password"))
				if err != nil {
					return err
				}
				return s.asAdmin(ctx, a, func(tx *sql.Tx) error {
					if err := s.checkSeats(ctx, tx, a); err != nil {
						return err
					}
					id, err := s.createUser(ctx, tx, newUser{Tenant: a.TenantID, Name: name.Value, Email: address, Hash: hash, Role: r.PostFormValue("role"), Team: r.PostFormValue("team"), MustChange: mustChange.Checked})
					if err != nil {
						return err
					}
					return s.record(ctx, tx, r, securityEvent{Tenant: a.TenantID, Actor: a.ID, Target: id, Event: "memberAdded", Detail: s.roleLabel(r.PostFormValue("role"))})
				})
			}
			err := add()
			var rejected *writeError
			switch {
			case err == nil:
				s.flash(w, "ok", s.m.msg("members.added", name.Value))
				http.Redirect(w, r, s.path("/settings/members"), http.StatusSeeOther)
				return
			case errors.As(err, &rejected):
				if vm := page.F[rejected.Field]; vm != nil {
					vm.Error = rejected.Message
				} else {
					page.Errors = append(page.Errors, rejected.Message)
				}
			default:
				s.failWith(w, r, a, err)
				return
			}
		}
		status = http.StatusUnprocessableEntity
	}

	members, err := s.members(ctx, a.TenantID)
	if err != nil {
		s.fail(w, r, a, http.StatusInternalServerError, err)
		return
	}
	for _, m := range members {
		vm := MemberVM{Member: m, Roles: s.roleOptions(m.Role), Self: m.ID == a.ID, Post: s.path("/settings/members/") + url.PathEscape(m.ID)}
		if vm.Teams, err = s.teamOptions(ctx, a, m.Team); err != nil {
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		if !m.Disabled {
			page.Count++
		}
		page.Members = append(page.Members, vm)
	}
	page.Full = page.Limit > 0 && page.Count >= page.Limit
	s.render(w, status, "members", page)
}

// memberPost changes one member's role, team, or access. An administrator
// cannot change their own, so a workspace cannot lock itself out.
func (s *Server) memberPost(w http.ResponseWriter, r *http.Request, a *Actor) {
	ctx := r.Context()
	id := r.PathValue("id")
	if !a.Admin || id == a.ID {
		s.fail(w, r, a, http.StatusForbidden, nil)
		return
	}
	role := r.PostFormValue("role")
	if s.m.roles[role] == nil {
		s.fail(w, r, a, http.StatusBadRequest, nil)
		return
	}
	t := s.m.Identity.Tables
	blocked, team := r.PostFormValue("disabled") != "", r.PostFormValue("team")
	err := s.asAdmin(ctx, a, func(tx *sql.Tx) error {
		// Bound to the administrator's own tenant: the id alone never selects a user.
		var wasBlocked bool
		var oldTeam, oldRole string
		err := tx.QueryRowContext(ctx, `SELECT u."disabled_at" IS NOT NULL, COALESCE(u."team_id", ''),
			COALESCE((SELECT r."role" FROM `+quote(t["userRoles"])+` AS r WHERE r."user_id" = u."id" ORDER BY r."role" LIMIT 1), '')
			FROM `+quote(t["users"])+` AS u WHERE u."id" = ? AND u."tenant_id" = ?`, id, a.TenantID).Scan(&wasBlocked, &oldTeam, &oldRole)
		if errors.Is(err, sql.ErrNoRows) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		// Letting someone back in takes a seat, just as adding them does.
		if wasBlocked && !blocked {
			if err := s.checkSeats(ctx, tx, a); err != nil {
				return err
			}
		}
		disabled := "NULL"
		if blocked {
			disabled = `COALESCE("disabled_at", ` + sqlNow + `)`
		}
		if _, err := tx.ExecContext(ctx, `UPDATE `+quote(t["users"])+` SET "team_id" = ?, "disabled_at" = `+disabled+` WHERE "id" = ? AND "tenant_id" = ?`, optional(team), id, a.TenantID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+quote(t["userRoles"])+` WHERE "user_id" = ?`, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(t["userRoles"])+` ("user_id", "role") VALUES (?, ?)`, id, role); err != nil {
			return err
		}
		if blocked {
			if err := s.endSessionsOf(ctx, tx, id, ""); err != nil {
				return err
			}
		}
		var events []securityEvent
		if role != oldRole {
			events = append(events, securityEvent{Event: "roleChanged", Detail: s.roleLabel(oldRole) + " → " + s.roleLabel(role)})
		}
		if team != oldTeam {
			events = append(events, securityEvent{Event: "teamChanged"})
		}
		if blocked && !wasBlocked {
			events = append(events, securityEvent{Event: "memberBlocked"})
		}
		if wasBlocked && !blocked {
			events = append(events, securityEvent{Event: "memberUnblocked"})
		}
		for _, e := range events {
			e.Tenant, e.Actor, e.Target = a.TenantID, a.ID, id
			if err := s.record(ctx, tx, r, e); err != nil {
				return err
			}
		}
		return nil
	})
	var rejected *writeError
	switch {
	case err == nil:
		s.flash(w, "ok", s.m.msg("flash.saved"))
	case errors.As(err, &rejected):
		s.flash(w, "error", rejected.Message)
	case strings.Contains(err.Error(), "FOREIGN KEY constraint failed"):
		s.flash(w, "error", s.m.msg("error.choice"))
	default:
		s.failWith(w, r, a, err)
		return
	}
	http.Redirect(w, r, s.path("/settings/members"), http.StatusSeeOther)
}

// endSessionsOf signs a user out everywhere, except for the session to keep.
func (s *Server) endSessionsOf(ctx context.Context, tx *sql.Tx, userID, keep string) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM `+quote(s.m.Identity.Tables["sessions"])+` WHERE "user_id" = ? AND "id" <> ?`, userID, keep)
	return err
}

// ---------------------------------------------------------------------------
// Passwords: changing one's own, and giving someone a new one
// ---------------------------------------------------------------------------

// changePassword replaces the actor's own password and signs them out
// everywhere else. Whoever finds a screen left open must know the current one,
// and is held back when guessing it.
func (s *Server) changePassword(r *http.Request, a *Actor, current, next string) error {
	ctx := r.Context()
	if message := s.checkPassword(next); message != "" {
		return &writeError{Field: "newPassword", Message: message}
	}
	if next == current {
		return &writeError{Field: "newPassword", Message: s.m.msg("password.same")}
	}
	key := "password|" + a.ID
	if _, err := s.guard.accounts.take(key); err != nil {
		return err
	}
	users := quote(s.m.Identity.Tables["users"])
	var old string
	err := s.db.QueryRowContext(ctx, `SELECT "password_hash" FROM `+users+` WHERE "id" = ?`, a.ID).Scan(&old)
	right := false
	if err == nil {
		right, err = s.guard.verify(ctx, old, current)
	}
	if err != nil {
		s.guard.accounts.release(key)
		return err
	}
	if !right {
		slog.Warn("wrong current password", "user", a.ID, "address", s.clientIP(r).String())
		return &writeError{Field: "currentPassword", Message: s.m.msg("password.wrong")}
	}
	s.guard.accounts.release(key)
	hash, err := s.guard.hash(ctx, next)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `UPDATE `+users+` SET "password_hash" = ?, "must_change_password" = 0 WHERE "id" = ? AND "password_hash" = ? AND "disabled_at" IS NULL`, hash, a.ID, old)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errConflict // an administrator was here in the meantime
	}
	if err := s.endSessionsOf(ctx, tx, a.ID, s.sessionOf(r)); err != nil {
		return err
	}
	if err := s.record(ctx, tx, r, securityEvent{Tenant: a.TenantID, Actor: a.ID, Target: a.ID, Event: "passwordChanged"}); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Server) accountPage(w http.ResponseWriter, r *http.Request, a *Actor) {
	page := AccountPage{Page: s.base(w, r, a, s.m.msg("account.title")), Forced: a.MustChange}
	current := textField("currentPassword", s.m.msg("password.current"), "password", "", true)
	next := textField("newPassword", s.m.msg("password.new"), "password", "", true)
	repeat := textField("repeatPassword", s.m.msg("password.repeat"), "password", "", true)
	next.MinLength, next.Hint = s.m.Identity.PasswordMinLength, s.m.msg("account.passwordHint", s.m.Identity.PasswordMinLength)
	current.Autocomplete, next.Autocomplete, repeat.Autocomplete = "current-password", "new-password", "new-password"
	page.F = map[string]*FieldVM{"currentPassword": current, "newPassword": next, "repeatPassword": repeat}
	if r.Method != http.MethodPost {
		s.render(w, http.StatusOK, "account", page)
		return
	}
	status := http.StatusUnprocessableEntity
	if r.PostFormValue("newPassword") != r.PostFormValue("repeatPassword") {
		repeat.Error = s.m.msg("password.mismatch")
	} else {
		err := s.changePassword(r, a, r.PostFormValue("currentPassword"), r.PostFormValue("newPassword"))
		var rejected *writeError
		switch {
		case err == nil:
			s.flash(w, "ok", s.m.msg("password.changed"))
			target := r.URL.Path
			if a.MustChange {
				target = s.m.HomePath
			}
			http.Redirect(w, r, target, http.StatusSeeOther)
			return
		case tooMany(w, err):
			status = http.StatusTooManyRequests
			page.Errors = []string{s.m.msg("login.throttled")}
		case errors.As(err, &rejected):
			page.F[rejected.Field].Error = rejected.Message
		default:
			s.failWith(w, r, a, err)
			return
		}
	}
	s.render(w, status, "account", page)
}

type ResetPage struct {
	Page
	Name     string
	Email    string
	Password string // shown this once; only its hash is stored
}

// resetMember gives a member of the administrator's workspace a temporary
// password and signs them out. It is made up here and must be replaced at the
// next sign-in, so that nobody but the member knows the one they end up with.
func (s *Server) resetMember(r *http.Request, a *Actor, id string) (password string, err error) {
	if !a.Admin || id == a.ID {
		return "", errForbidden
	}
	ctx := r.Context()
	if password, err = newPassword(s.m.Identity.PasswordMinLength); err != nil {
		return "", err
	}
	hash, err := s.guard.hash(ctx, password)
	if err != nil {
		return "", err
	}
	return password, s.asAdmin(ctx, a, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE `+quote(s.m.Identity.Tables["users"])+` SET "password_hash" = ?, "must_change_password" = 1 WHERE "id" = ? AND "tenant_id" = ?`, hash, id, a.TenantID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNotFound
		}
		if err := s.endSessionsOf(ctx, tx, id, ""); err != nil {
			return err
		}
		return s.record(ctx, tx, r, securityEvent{Tenant: a.TenantID, Actor: a.ID, Target: id, Event: "passwordReset"})
	})
}

// resetPage asks before it resets, and then shows the new password once.
func (s *Server) resetPage(w http.ResponseWriter, r *http.Request, a *Actor) {
	id := r.PathValue("id")
	if !a.Admin || id == a.ID {
		s.fail(w, r, a, http.StatusForbidden, nil)
		return
	}
	page := ResetPage{Page: s.base(w, r, a, s.m.msg("password.reset"))}
	err := s.db.QueryRowContext(r.Context(), `SELECT "display_name", "email" FROM `+quote(s.m.Identity.Tables["users"])+` WHERE "id" = ? AND "tenant_id" = ?`, id, a.TenantID).Scan(&page.Name, &page.Email)
	if errors.Is(err, sql.ErrNoRows) {
		err = errNotFound
	}
	if err == nil && r.Method == http.MethodPost {
		page.Password, err = s.resetMember(r, a, id)
	}
	if err != nil {
		s.failWith(w, r, a, err)
		return
	}
	s.render(w, http.StatusOK, "reset", page)
}

// resetPassword is for whoever runs the server, when nobody can let a person
// back in: it gives them a new password, to be replaced when they sign in. If
// nobody administers the workspace any more, it makes them its administrator,
// because the application itself has no way out of that.
func resetPassword(ctx context.Context, s *Server, email string) (password string, err error) {
	address, ok := normalizeEmail(email)
	if !ok {
		return "", fmt.Errorf("%q is not an email address", email)
	}
	if password, err = newPassword(s.m.Identity.PasswordMinLength); err != nil {
		return "", err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return "", err
	}
	t := s.m.Identity.Tables
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var id, tenant string
	var blocked bool
	err = tx.QueryRowContext(ctx, `SELECT "id", "tenant_id", "disabled_at" IS NOT NULL FROM `+quote(t["users"])+` WHERE "email" = ?`, address).Scan(&id, &tenant, &blocked)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("nobody has the email address %s", address)
	}
	if err != nil {
		return "", err
	}

	rows, err := tx.QueryContext(ctx, `SELECT "id" FROM `+quote(t["users"])+` WHERE "tenant_id" = ? AND "disabled_at" IS NULL`, tenant)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var active []string
	for rows.Next() {
		var other string
		if err := rows.Scan(&other); err != nil {
			return "", err
		}
		active = append(active, other)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	governed := false
	for _, other := range active {
		administers, err := s.administers(ctx, tx, other)
		if err != nil {
			return "", err
		}
		if governed = governed || administers; governed {
			break
		}
	}
	if governed && blocked {
		return "", fmt.Errorf("%s is blocked; an administrator of the workspace can let them back in on the members page", address)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE `+quote(t["users"])+` SET "password_hash" = ?, "must_change_password" = 1, "disabled_at" = NULL WHERE "id" = ?`, hash, id); err != nil {
		return "", err
	}
	if !governed {
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO `+quote(t["userRoles"])+` ("user_id", "role") VALUES (?, ?)`, id, s.m.Identity.AdminRole); err != nil {
			return "", err
		}
		slog.Warn("nobody administered the workspace, so the member was made its administrator", "email", address)
	}
	if err := s.endSessionsOf(ctx, tx, id, ""); err != nil {
		return "", err
	}
	if err := s.record(ctx, tx, nil, securityEvent{Tenant: tenant, Target: id, Event: "passwordRecovered"}); err != nil {
		return "", err
	}
	return password, tx.Commit()
}
