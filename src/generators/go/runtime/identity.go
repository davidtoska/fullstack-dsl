package main

import (
	"context"
	"database/sql"
	"errors"
	"net"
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
}

func textField(name, label, kind, value string, required bool) *FieldVM {
	return &FieldVM{Name: name, Label: label, Widget: "input", Type: kind, Value: value, Required: required}
}

func clientAddress(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func normalizeEmail(raw string) (string, bool) {
	email := strings.ToLower(strings.TrimSpace(raw))
	addr, err := mail.ParseAddress(email)
	return email, err == nil && addr.Address == email && len(email) <= 254
}

var (
	errThrottled   = errors.New("too many failed sign-ins")
	errCredentials = errors.New("wrong email or password")
)

// authenticate finds the user an email and password belong to. Failures are
// counted per address and email, however they are made.
func (s *Server) authenticate(r *http.Request, email, password string) (string, error) {
	address, _ := normalizeEmail(email)
	key := clientAddress(r) + "|" + address
	if s.logins.blocked(key) {
		return "", errThrottled
	}
	var userID, hash string
	var disabled sql.NullString
	err := s.db.QueryRowContext(r.Context(), `SELECT "id", "password_hash", "disabled_at" FROM `+quote(s.m.Identity.Tables["users"])+` WHERE "email" = ?`, address).Scan(&userID, &hash, &disabled)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	known := err == nil && !disabled.Valid
	if !known {
		hash = decoyHash
	}
	if !verifyPassword(hash, password) || !known {
		s.logins.fail(key)
		return "", errCredentials
	}
	return userID, nil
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
	page.F = map[string]*FieldVM{"email": email, "password": password}
	if r.Method != http.MethodPost {
		s.render(w, http.StatusOK, "login", page)
		return
	}

	address, _ := normalizeEmail(r.PostFormValue("email"))
	email.Value = address
	userID, err := s.authenticate(r, address, r.PostFormValue("password"))
	switch {
	case errors.Is(err, errThrottled):
		page.Errors = []string{s.m.msg("login.throttled")}
		s.render(w, http.StatusTooManyRequests, "login", page)
		return
	case errors.Is(err, errCredentials):
		page.Errors = []string{s.m.msg("login.failed")}
		s.render(w, http.StatusUnauthorized, "login", page)
		return
	case err != nil:
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	if _, err := s.startSession(ctx, w, userID); err != nil {
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	http.Redirect(w, r, firstOf(page.Next, s.m.HomePath), http.StatusSeeOther)
}

func (s *Server) logoutPost(w http.ResponseWriter, r *http.Request) {
	s.endSession(r.Context(), w, r)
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

// createUser inserts a user with one role. The email must be free across all workspaces.
func (s *Server) createUser(ctx context.Context, tx *sql.Tx, tenantID, name, email, password, role, teamID string) (string, error) {
	hash, err := hashPassword(password)
	if err != nil {
		return "", err
	}
	id := newID()
	t := s.m.Identity.Tables
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(t["users"])+` ("id", "tenant_id", "email", "display_name", "password_hash", "team_id") VALUES (?, ?, ?, ?, ?, ?)`,
		id, tenantID, email, name, hash, optional(teamID)); err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			return "", &writeError{Field: "email", Message: s.m.msg("error.emailTaken")}
		}
		if strings.Contains(err.Error(), "FOREIGN KEY constraint failed") {
			return "", &writeError{Field: "team", Message: s.m.msg("error.choice")}
		}
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(t["userRoles"])+` ("user_id", "role") VALUES (?, ?)`, id, role); err != nil {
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
	var users int
	err := db.QueryRowContext(ctx, `SELECT count(*) FROM `+quote(s.m.Identity.Tables["users"])).Scan(&users)
	return err == nil && users == 0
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
	page.F = map[string]*FieldVM{"workspace": workspace, "name": name, "email": email, "password": password}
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
		id, err := s.createUser(ctx, tx, tenantID, name.Value, address, r.PostFormValue("password"), s.m.Identity.AdminRole, "")
		if err != nil {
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
	if _, err := s.startSession(ctx, w, userID); err != nil {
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
	ID       string
	Name     string
	Email    string
	Roles    []Option
	Teams    []Option
	Disabled bool
	Self     bool
	Post     string
}

func (s *Server) teamOptions(ctx context.Context, a *Actor, selected string) ([]Option, error) {
	team := s.m.Entities[s.m.Identity.TeamEntity]
	if team == nil {
		return nil, nil
	}
	choices, err := s.choices(ctx, a, Lookup{Entity: team.Name}, selected)
	if err != nil {
		return nil, err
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
	page.F = map[string]*FieldVM{"name": name, "email": email, "password": password, "role": role, "team": team}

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
			err := func() error {
				tx, err := s.db.BeginTx(ctx, nil)
				if err != nil {
					return err
				}
				defer tx.Rollback()
				// Counted inside the write transaction, so two admins cannot both take the last seat.
				if page.Limit > 0 {
					var active int
					if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM `+quote(s.m.Identity.Tables["users"])+` WHERE "tenant_id" = ? AND "disabled_at" IS NULL`, a.TenantID).Scan(&active); err != nil {
						return err
					}
					if active >= page.Limit {
						return &writeError{Message: s.m.msg("members.full", page.Limit, page.Plan)}
					}
				}
				if _, err := s.createUser(ctx, tx, a.TenantID, name.Value, address, r.PostFormValue("password"), r.PostFormValue("role"), r.PostFormValue("team")); err != nil {
					return err
				}
				return tx.Commit()
			}()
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
				s.fail(w, r, a, http.StatusInternalServerError, err)
				return
			}
		}
		status = http.StatusUnprocessableEntity
	}

	t := s.m.Identity.Tables
	rows, err := s.db.QueryContext(ctx, `
		SELECT u."id", u."display_name", u."email", u."team_id", u."disabled_at",
		       (SELECT r."role" FROM `+quote(t["userRoles"])+` AS r WHERE r."user_id" = u."id" ORDER BY r."role" LIMIT 1)
		FROM `+quote(t["users"])+` AS u WHERE u."tenant_id" = ? ORDER BY u."display_name" COLLATE NOCASE`, a.TenantID)
	if err != nil {
		s.fail(w, r, a, http.StatusInternalServerError, err)
		return
	}
	type member struct {
		vm         MemberVM
		team, role sql.NullString
	}
	var members []member
	for rows.Next() {
		var m member
		var disabled sql.NullString
		if err := rows.Scan(&m.vm.ID, &m.vm.Name, &m.vm.Email, &m.team, &disabled, &m.role); err != nil {
			rows.Close()
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		m.vm.Disabled, m.vm.Self = disabled.Valid, m.vm.ID == a.ID
		m.vm.Post = s.path("/settings/members/") + url.PathEscape(m.vm.ID)
		members = append(members, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		s.fail(w, r, a, http.StatusInternalServerError, err)
		return
	}
	for _, m := range members {
		m.vm.Roles = s.roleOptions(m.role.String)
		if m.vm.Teams, err = s.teamOptions(ctx, a, m.team.String); err != nil {
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		if !m.vm.Disabled {
			page.Count++
		}
		page.Members = append(page.Members, m.vm)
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
	err := func() error {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		disabled := "NULL"
		if r.PostFormValue("disabled") != "" {
			disabled = `COALESCE("disabled_at", ` + sqlNow + `)`
		}
		// Bound to the administrator's own tenant: the id alone never selects a user.
		res, err := tx.ExecContext(ctx, `UPDATE `+quote(t["users"])+` SET "team_id" = ?, "disabled_at" = `+disabled+` WHERE "id" = ? AND "tenant_id" = ?`,
			optional(r.PostFormValue("team")), id, a.TenantID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNotFound
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+quote(t["userRoles"])+` WHERE "user_id" = ?`, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO `+quote(t["userRoles"])+` ("user_id", "role") VALUES (?, ?)`, id, role); err != nil {
			return err
		}
		if r.PostFormValue("disabled") != "" {
			if _, err := tx.ExecContext(ctx, `DELETE FROM `+quote(t["sessions"])+` WHERE "user_id" = ?`, id); err != nil {
				return err
			}
		}
		return tx.Commit()
	}()
	switch {
	case err == nil:
		s.flash(w, "ok", s.m.msg("flash.saved"))
	case strings.Contains(err.Error(), "FOREIGN KEY constraint failed"):
		s.flash(w, "error", s.m.msg("error.choice"))
	default:
		s.failWith(w, r, a, err)
		return
	}
	http.Redirect(w, r, s.path("/settings/members"), http.StatusSeeOther)
}
