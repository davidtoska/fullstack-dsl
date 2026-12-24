package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"html/template"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

// ---------------------------------------------------------------------------
// What every page shows
// ---------------------------------------------------------------------------

type Page struct {
	App     AppInfo
	Base    string // prefix of the client's own addresses
	Title   string
	Actor   *Actor
	Nav     []NavGroupVM
	Flash   *Flash
	Path    string
	Signup  bool
	Members bool
	Barred  bool        // signed in, but this client is not made for their roles
	Clients []NavItemVM // the other clients the actor may use
}

type NavGroupVM struct {
	Label string
	Items []NavItemVM
}

type NavItemVM struct {
	Label  string
	Href   string
	Active bool
}

type Flash struct {
	Kind string // ok | error
	Text string
}

const flashCookie = "flash"

func (s *Server) flash(w http.ResponseWriter, kind, text string) {
	http.SetCookie(w, s.cookie(flashCookie, kind+":"+url.QueryEscape(text), 60))
}

// Sees reports whether whoever is looking holds the permission a field asks for.
func (p Page) Sees(permission string) bool { return p.Actor.hasPermission(permission) }

func (s *Server) base(w http.ResponseWriter, r *http.Request, a *Actor, title string) Page {
	p := Page{App: s.m.App, Base: s.m.Client.Base, Title: title, Actor: a, Path: r.URL.Path, Signup: s.m.Identity.Signup}
	if c, err := r.Cookie(flashCookie); err == nil {
		if kind, text, ok := strings.Cut(c.Value, ":"); ok {
			if decoded, err := url.QueryUnescape(text); err == nil {
				p.Flash = &Flash{Kind: kind, Text: decoded}
			}
		}
		http.SetCookie(w, s.cookie(flashCookie, "", -1))
	}
	if a == nil {
		return p
	}
	for _, other := range s.sites {
		if other != s && other.admits(a) {
			p.Clients = append(p.Clients, NavItemVM{Label: other.m.App.Name, Href: other.m.HomePath})
		}
	}
	if !s.admits(a) {
		p.Barred = true
		return p
	}
	if a.MustChange {
		return p // every other page leads back to choosing a password
	}
	p.Members = a.Admin
	for _, group := range s.m.Nav {
		vm := NavGroupVM{Label: group.Label}
		for _, item := range group.Items {
			route := s.m.routes[item.Route]
			if route == nil || !a.hasPermission(item.Permission) || !a.hasPermission(route.Permission) {
				continue
			}
			active := r.URL.Path == route.Path || strings.HasPrefix(r.URL.Path, route.Path+"/")
			vm.Items = append(vm.Items, NavItemVM{Label: item.Label, Href: route.Path, Active: active})
		}
		if len(vm.Items) > 0 {
			p.Nav = append(p.Nav, vm)
		}
	}
	return p
}

func (s *Server) render(w http.ResponseWriter, status int, name string, data any) {
	tmpl := s.pages[name]
	if tmpl == nil {
		http.Error(w, "missing template "+name, http.StatusInternalServerError)
		return
	}
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, "layout", data); err != nil {
		slog.Error("rendering a page", "page", name, "error", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	buf.WriteTo(w)
}

type ClientsPage struct {
	Page
	Choices []ClientVM
}

type ClientVM struct {
	Name        string
	Description string
	Href        string
}

// clientsPage is the front door of a system: straight in for someone who is
// signed in, and a choice of clients for everyone else.
func (s *Server) clientsPage(w http.ResponseWriter, r *http.Request) {
	a, err := s.currentActor(r)
	if err != nil {
		s.fail(w, r, nil, http.StatusInternalServerError, err)
		return
	}
	page := ClientsPage{}
	for _, site := range s.sites {
		if a != nil && site.admits(a) {
			http.Redirect(w, r, site.m.HomePath, http.StatusSeeOther)
			return
		}
		page.Choices = append(page.Choices, ClientVM{Name: site.m.App.Name, Description: site.m.Client.Description, Href: site.path("/")})
	}
	page.Page = s.base(w, r, nil, s.m.msg("clients.title"))
	page.App.Name = s.m.system
	s.render(w, http.StatusOK, "clients", page)
}

type ErrorPage struct {
	Page
	Status  int
	Message string
	Request string // the id to quote when asking for help; only when the fault is ours
}

func (s *Server) fail(w http.ResponseWriter, r *http.Request, a *Actor, status int, err error) {
	key := "error.server"
	switch status {
	case http.StatusNotFound:
		key = "error.notFound"
	case http.StatusForbidden:
		key = "error.forbidden"
	case http.StatusConflict:
		key = "error.conflict"
	case http.StatusBadRequest:
		key = "error.malformedForm"
	}
	if err != nil && busy(err) {
		w.Header().Set("Retry-After", retrySoon)
		status, key = http.StatusServiceUnavailable, "error.busy"
	}
	if status >= 500 && err != nil {
		logError(r, err)
	}
	s.failSaying(w, r, a, status, key)
}

// failSaying shows the error page with a specific message.
func (s *Server) failSaying(w http.ResponseWriter, r *http.Request, a *Actor, status int, key string) {
	message := s.m.msg(key)
	page := ErrorPage{Page: s.base(w, r, a, message), Status: status, Message: message}
	if status >= 500 {
		page.Request = infoOf(r.Context()).ID
	}
	s.render(w, status, "error", page)
}

// failWith maps the errors of the data layer to a status.
func (s *Server) failWith(w http.ResponseWriter, r *http.Request, a *Actor, err error) {
	switch {
	case errors.Is(err, errNotFound):
		s.fail(w, r, a, http.StatusNotFound, nil)
	case errors.Is(err, errForbidden):
		s.fail(w, r, a, http.StatusForbidden, nil)
	case errors.Is(err, errConflict):
		s.fail(w, r, a, http.StatusConflict, nil)
	default:
		s.fail(w, r, a, http.StatusInternalServerError, err)
	}
}

func (s *Server) href(route, id string) string {
	r := s.m.routes[route]
	if r == nil {
		return ""
	}
	return strings.ReplaceAll(r.Path, "{id}", url.PathEscape(id))
}

// localPath accepts only a path on this site, so a crafted link cannot send
// someone elsewhere after signing in or submitting a form.
func localPath(p, fallback string) string {
	// Browsers drop control characters and read a backslash as a slash, so "/\t/evil.example" is another site to them.
	if strings.ContainsFunc(p, func(c rune) bool { return c < 0x20 || c == 0x7f || c == '\\' }) {
		return fallback
	}
	u, err := url.Parse(p)
	if err != nil || u.Scheme != "" || u.Host != "" || !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") {
		return fallback
	}
	return p
}

func withQuery(r *http.Request, changes map[string]string) string {
	v := url.Values{}
	for k, vals := range r.URL.Query() {
		v[k] = vals
	}
	for k, val := range changes {
		if val == "" {
			v.Del(k)
		} else {
			v.Set(k, val)
		}
	}
	if enc := v.Encode(); enc != "" {
		return r.URL.Path + "?" + enc
	}
	return r.URL.Path
}

// ---------------------------------------------------------------------------
// Presenting records
// ---------------------------------------------------------------------------

type RowVM struct {
	ID       string
	Href     string
	F        map[string]Value
	Is       map[string]bool
	Archived bool
}

func (s *Server) present(ctx context.Context, a *Actor, ent *Entity, recs []Record, fields []ViewField, rowRoute string) ([]RowVM, error) {
	// Resolve every reference on the page with one query per target entity.
	wanted := map[string]map[string]bool{}
	people := map[string]string{}
	for _, vf := range fields {
		f := ent.field(vf.Field)
		if f != nil && f.User {
			for _, rec := range recs {
				people[rec.text(f.Name)] = ""
			}
		}
		if f == nil || f.Kind != "ref" {
			continue
		}
		for _, rec := range recs {
			if id := rec.text(f.Name); id != "" {
				if wanted[f.Ref] == nil {
					wanted[f.Ref] = map[string]bool{}
				}
				wanted[f.Ref][id] = true
			}
		}
	}
	labels := map[string]map[string]string{}
	for target, ids := range wanted {
		list := make([]string, 0, len(ids))
		for id := range ids {
			list = append(list, id)
		}
		found, err := s.labels(ctx, a, s.m.Entities[target], list)
		if err != nil {
			return nil, err
		}
		labels[target] = found
	}

	if err := s.userNames(ctx, a, people); err != nil {
		return nil, err
	}

	rows := make([]RowVM, 0, len(recs))
	for _, rec := range recs {
		row := RowVM{ID: rec.text(ent.Key), F: map[string]Value{}, Is: map[string]bool{}}
		row.Archived = ent.has("archivedAt") && rec["archivedAt"] != nil
		if rowRoute != "" {
			row.Href = s.href(rowRoute, row.ID)
		}
		for _, vf := range fields {
			f := ent.field(vf.Field)
			if f == nil {
				continue
			}
			if !a.sees(f) {
				row.F[f.Name] = Value{Null: true}
				continue
			}
			value := s.display(f, rec[f.Name], labels)
			if f.User && !value.Null {
				value.Text = firstOf(people[value.Text], s.m.msg("history.someone"))
			}
			if vf.Link != "" && !value.Null {
				if f.Kind == "ref" {
					value.Href = s.href(vf.Link, rec.text(f.Name))
				} else {
					value.Href = s.href(vf.Link, row.ID)
				}
			}
			row.F[f.Name] = value
		}
		for key, v := range rec {
			if strings.HasPrefix(key, "?") {
				row.Is[key[1:]], _ = v.(bool)
			}
		}
		rows = append(rows, row)
	}
	return rows, nil
}

// can decides whether to offer an action: the actor holds its permission, its
// condition holds for the record, and where it leads they are allowed to go.
func (s *Server) can(ctx context.Context, a *Actor, t Trigger, rec Record) bool {
	if !a.hasPermission(t.Permission) {
		return false
	}
	if t.When != "" && (rec == nil || !rec.is(t.When)) {
		return false
	}
	if t.Route == "" {
		return true
	}
	route := s.m.routes[t.Route]
	if route == nil || !a.hasPermission(route.Permission) {
		return false
	}
	if target := s.m.Views[route.View]; target != nil && target.Kind == "form" {
		if route.HasID {
			return rec != nil && rec.is("can.update")
		}
		action := s.m.Actions[target.Create]
		if action == nil {
			return false
		}
		scopes, ok := s.allow(ctx, a, action.Auth)
		return ok && canCreate(a, scopes)
	}
	return true
}

// permission compiles "may the actor do this to the row" into a condition, so
// that buttons are only offered where the server would accept them.
func (s *Server) permission(ctx context.Context, q *query, a *Actor, ent *Entity, key, actionID string) condition {
	action := s.m.Actions[actionID]
	if action == nil {
		return condition{key, "0"}
	}
	scopes, ok := s.allow(ctx, a, action.Auth)
	if !ok {
		return condition{key, "0"}
	}
	return condition{key, s.rowFilter(q, a, ent, action.RowOp, scopes)}
}

func (s *Server) viewConditions(view *View) []condition {
	var out []condition
	for key, sql := range view.Conditions {
		out = append(out, condition{key, sql})
	}
	return out
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

type ListPage struct {
	Page
	Rows         []RowVM
	Search       bool
	Query        string
	QueryMax     int
	Filters      []*FieldVM
	Filtered     bool
	ClearHref    string
	Sort         map[string]SortVM
	Keep         []Option
	Prev         string
	Next         string
	Can          map[string]bool
	Href         map[string]string
	Archivable   bool
	Archived     bool
	ArchivedHref string
}

type SortVM struct {
	Href string
	Dir  string
}

// maxSearch is how long a text may be searched for. SQLite gives up on a very long one.
const maxSearch = 200

// searchPredicate finds text anywhere in the fields the entity is searched in.
// Only those the actor may see: a match in another would tell what is in it.
func searchPredicate(q *query, a *Actor, ent *Entity, text string) string {
	escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(text)
	pattern := q.bind("%" + escaped + "%")
	var any []string
	for _, name := range ent.Search {
		if f := ent.field(name); f != nil && a.sees(f) {
			any = append(any, "t."+quote(f.Column)+" LIKE "+pattern+` ESCAPE '\'`)
		}
	}
	if len(any) == 0 {
		return "1 = 0"
	}
	return "(" + strings.Join(any, " OR ") + ")"
}

func (s *Server) listPage(view *View) pageFunc {
	return func(w http.ResponseWriter, r *http.Request, a *Actor) {
		ctx := r.Context()
		ent := s.m.Entities[view.Entity]
		action := s.m.Actions[view.List]
		if ent == nil || action == nil {
			s.fail(w, r, a, http.StatusNotFound, nil)
			return
		}
		scopes, ok := s.allow(ctx, a, action.Auth)
		if !ok {
			s.fail(w, r, a, http.StatusForbidden, nil)
			return
		}
		params := r.URL.Query()
		page := ListPage{Page: s.base(w, r, a, view.Title), Search: view.Search, QueryMax: maxSearch, Sort: map[string]SortVM{}, Can: map[string]bool{}, Href: map[string]string{}}

		q := newQuery()
		where := []string{s.rowFilter(q, a, ent, "read", scopes)}

		if ent.has("archivedAt") {
			page.Archivable = view.Archive != ""
			page.Archived = page.Archivable && params.Get("archived") == "1"
			null := "IS NULL"
			if page.Archived {
				null = "IS NOT NULL"
			}
			where = append(where, "t."+quote(ent.column("archivedAt"))+" "+null)
			page.ArchivedHref = withQuery(r, map[string]string{"archived": map[bool]string{true: "", false: "1"}[page.Archived], "page": ""})
		}

		page.Query = strings.TrimSpace(params.Get("q"))
		if long := []rune(page.Query); len(long) > maxSearch {
			page.Query = string(long[:maxSearch])
		}
		if view.Search && page.Query != "" && len(ent.Search) > 0 {
			where = append(where, searchPredicate(q, a, ent, page.Query))
			page.Filtered = true
		}

		for _, name := range view.Filters {
			f := ent.field(name)
			if f == nil || !a.sees(f) {
				continue
			}
			selected := params.Get("f." + name)
			vm := &FieldVM{Name: "f." + name, Label: f.Label, Widget: "select", Options: []Option{{Label: s.m.msg("filter.any")}}}
			switch f.Kind {
			case "enum":
				for _, v := range s.m.Enums[f.Enum].Values {
					vm.Options = append(vm.Options, Option{Value: v.Value, Label: v.Label})
				}
			case "bool":
				vm.Options = append(vm.Options, Option{Value: "1", Label: s.m.msg("value.yes")}, Option{Value: "0", Label: s.m.msg("value.no")})
			case "ref":
				choices, more, err := s.choices(ctx, a, view.Lookups[name], selected)
				if err != nil {
					s.fail(w, r, a, http.StatusInternalServerError, err)
					return
				}
				vm.Options = append(vm.Options, choices...)
				if more {
					vm.Note = s.m.msg("form.firstChoices", maxChoices)
				}
			default:
				continue
			}
			// Only a value that is one of the choices filters; anything else is ignored.
			for i := range vm.Options {
				if vm.Options[i].Value == selected && selected != "" {
					vm.Options[i].Selected = true
					var bound any = selected
					if f.Kind == "bool" {
						bound = selected == "1"
					}
					where = append(where, "t."+quote(f.Column)+" = "+q.bind(bound))
					page.Filtered = true
				}
			}
			page.Filters = append(page.Filters, vm)
		}

		sortField, desc := "", false
		if view.Sort != nil {
			sortField, desc = view.Sort.Field, view.Sort.Desc
		}
		// An order gives away what it is by, so a field the actor may not see is not one to sort on.
		sortable := slices.DeleteFunc(slices.Clone(view.Sortable), func(name string) bool { return ent.field(name) == nil || !a.sees(ent.field(name)) })
		if requested := params.Get("sort"); contains(sortable, requested) {
			sortField, desc = requested, params.Get("dir") == "desc"
			page.Keep = append(page.Keep, Option{Value: requested, Label: "sort"}, Option{Value: params.Get("dir"), Label: "dir"})
		}
		for _, name := range sortable {
			vm := SortVM{Href: withQuery(r, map[string]string{"sort": name, "dir": "asc", "page": ""})}
			if name == sortField {
				vm.Dir = "asc"
				if desc {
					vm.Dir = "desc"
				} else {
					vm.Href = withQuery(r, map[string]string{"sort": name, "dir": "desc", "page": ""})
				}
			}
			page.Sort[name] = vm
		}
		key := "t." + quote(ent.column(ent.Key))
		order := key
		if f := ent.field(sortField); f != nil && a.sees(f) {
			direction := "ASC"
			if desc {
				direction = "DESC"
			}
			order = f.sorted() + " " + direction + ", " + key
		}

		size := view.PageSize
		if size <= 0 {
			size = 50
		}
		number, _ := strconv.Atoi(params.Get("page"))
		if number < 1 {
			number = 1
		}
		tail := "ORDER BY " + order + " LIMIT " + strconv.Itoa(size+1) + " OFFSET " + strconv.Itoa((number-1)*size)

		recs, err := s.find(ctx, s.db, a, ent, strings.Join(where, " AND "), q, tail, s.viewConditions(view))
		if err != nil {
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		if len(recs) > size {
			recs = recs[:size]
			page.Next = withQuery(r, map[string]string{"page": strconv.Itoa(number + 1)})
		}
		if number > 1 {
			page.Prev = withQuery(r, map[string]string{"page": map[bool]string{true: "", false: strconv.Itoa(number - 1)}[number == 2]})
		}
		if page.Rows, err = s.present(ctx, a, ent, recs, view.Fields, view.RowRoute); err != nil {
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		page.ClearHref = r.URL.Path
		for _, t := range view.Triggers {
			page.Can[t.ID] = s.can(ctx, a, t, nil)
			page.Href[t.ID] = s.href(t.Route, "")
		}
		s.render(w, http.StatusOK, "view."+view.Name, page)
	}
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

type DetailPage struct {
	Page
	ID          string
	Heading     Value
	Subtitle    Value
	Status      Value
	F           map[string]Value
	Is          map[string]bool
	Can         map[string]bool
	Href        map[string]string
	Transitions []TransitionVM
	Related     map[string][]RowVM
	History     []HistoryVM
	ShowHistory bool
	Record      RecordActions
	Archived    bool
}

type TransitionVM struct {
	Action        string
	Label         string
	Tone          string
	Confirm       string
	Post          string
	RequireReason bool
	Inputs        []*FieldVM
	Disabled      bool
	Why           string
}

// RecordActions are the operations a resource offers on one record that no
// view declares: archive, restore, and delete. Each is the URL to post to.
type RecordActions struct {
	Archive string
	Restore string
	Delete  string
	Next    string // where to return while the record still exists
	After   string // where to go once it is gone
}

func (r RecordActions) Any() bool { return r.Archive != "" || r.Restore != "" || r.Delete != "" }

type HistoryVM struct {
	At      string
	Actor   string
	Action  string
	Reason  string
	Changes []ChangeVM
}

type ChangeVM struct {
	Label string
	From  string
	To    string
}

// recordConditions are the per-record permissions a page needs to decide which buttons to show.
func (s *Server) recordConditions(ctx context.Context, q *query, a *Actor, ent *Entity, view *View) []condition {
	conds := s.viewConditions(view)
	conds = append(conds,
		s.permission(ctx, q, a, ent, "can.update", view.Update),
		s.permission(ctx, q, a, ent, "can.archive", view.Archive),
		s.permission(ctx, q, a, ent, "can.restore", view.Restore),
		s.permission(ctx, q, a, ent, "can.delete", view.Delete),
	)
	if machine := s.m.Machines[view.Machine]; machine != nil {
		for _, t := range machine.Transitions {
			conds = append(conds, s.permission(ctx, q, a, ent, "can.move."+t.Action, view.Transitions[t.Action]))
			if t.Guard != "" && !t.GuardAsks {
				conds = append(conds, condition{"guard." + t.Action, t.Guard})
			}
		}
	}
	return conds
}

func (s *Server) recordActions(view *View, ent *Entity, rec Record, here string) RecordActions {
	id := rec.text(ent.Key)
	base := s.path("/_/") + view.Name + "/" + url.PathEscape(id) + "/"
	actions := RecordActions{Next: here, After: firstOf(s.href(view.Cancel, ""), s.href(view.Success, ""), s.m.HomePath)}
	archived := ent.has("archivedAt") && rec["archivedAt"] != nil
	if view.Archive != "" && !archived && rec.is("can.archive") {
		actions.Archive = base + "archive"
	}
	if view.Restore != "" && archived && rec.is("can.restore") {
		actions.Restore = base + "restore"
	}
	if view.Delete != "" && rec.is("can.delete") {
		actions.Delete = base + "delete"
	}
	return actions
}

func (s *Server) detailPage(view *View) pageFunc {
	return func(w http.ResponseWriter, r *http.Request, a *Actor) {
		ctx := r.Context()
		ent := s.m.Entities[view.Entity]
		action := s.m.Actions[view.Get]
		if ent == nil || action == nil {
			s.fail(w, r, a, http.StatusNotFound, nil)
			return
		}
		scopes, ok := s.allow(ctx, a, action.Auth)
		if !ok {
			s.fail(w, r, a, http.StatusForbidden, nil)
			return
		}
		id := r.PathValue("id")
		q := newQuery()
		filter := s.rowFilter(q, a, ent, "read", scopes)
		rec, err := s.one(ctx, s.db, a, ent, id, filter, q, s.recordConditions(ctx, q, a, ent, view))
		if err != nil {
			s.failWith(w, r, a, err)
			return
		}
		// What refers to the record has its key as the record does, not as the address happens to spell it.
		id = firstOf(rec.text(ent.Key), id)
		rows, err := s.present(ctx, a, ent, []Record{rec}, view.Fields, "")
		if err != nil {
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		row := rows[0]
		page := DetailPage{
			ID: id, F: row.F, Is: row.Is, Archived: row.Archived,
			Heading: row.F[view.TitleField], Subtitle: row.F[view.SubtitleField], Status: row.F[view.StatusField],
			Can: map[string]bool{}, Href: map[string]string{}, Related: map[string][]RowVM{},
			Record: s.recordActions(view, ent, rec, r.URL.Path),
		}
		page.Heading.Text = firstOf(page.Heading.Text, view.Title)
		page.Page = s.base(w, r, a, page.Heading.Text)
		for _, t := range view.Triggers {
			page.Can[t.ID] = s.can(ctx, a, t, rec)
			page.Href[t.ID] = s.href(t.Route, id)
		}

		if machine := s.m.Machines[view.Machine]; machine != nil {
			state := rec.text(ent.State)
			for _, t := range machine.Transitions {
				if !contains(t.From, state) || !rec.is("can.move."+t.Action) {
					continue
				}
				vm := TransitionVM{
					Action: t.Action, Label: t.Label, Tone: firstOf(t.Tone, "neutral"), Confirm: t.Confirm, RequireReason: t.RequireReason,
					Post: s.path("/_/") + view.Name + "/" + url.PathEscape(id) + "/transition/" + url.PathEscape(t.Action),
				}
				for _, input := range t.Inputs {
					widget := "input"
					if input.Kind == "text" {
						widget = "textarea"
					}
					vm.Inputs = append(vm.Inputs, s.fieldVM(input, widget, input.Required))
				}
				if t.Guard != "" && !t.GuardAsks && !rec.is("guard."+t.Action) {
					vm.Disabled, vm.Why = true, firstOf(t.GuardMessage, s.m.msg("error.transitionGuard"))
				}
				page.Transitions = append(page.Transitions, vm)
			}
		}

		for _, rel := range view.Related {
			target := s.m.Entities[rel.Entity]
			list := s.m.Actions[rel.Action]
			if target == nil || list == nil {
				continue
			}
			// Being listed here says what the reference holds.
			if hidden := slices.ContainsFunc(target.Fields, func(f *Field) bool { return f.Column == rel.ForeignKey && !a.sees(f) }); hidden {
				continue
			}
			relScopes, ok := s.allow(ctx, a, list.Auth)
			if !ok {
				continue
			}
			rq := newQuery()
			where := "t." + quote(rel.ForeignKey) + " = " + rq.bind(id) + " AND " + s.rowFilter(rq, a, target, "read", relScopes)
			if target.has("archivedAt") {
				where += " AND t." + quote(target.column("archivedAt")) + " IS NULL"
			}
			order := "t." + quote(target.column(target.Key))
			if target.has("updatedAt") {
				order = "t." + quote(target.column("updatedAt")) + " DESC"
			}
			recs, err := s.find(ctx, s.db, a, target, where, rq, "ORDER BY "+order+" LIMIT 50", nil)
			if err != nil {
				s.fail(w, r, a, http.StatusInternalServerError, err)
				return
			}
			if page.Related[rel.ID], err = s.present(ctx, a, target, recs, rel.Fields, ""); err != nil {
				s.fail(w, r, a, http.StatusInternalServerError, err)
				return
			}
		}

		if history := s.m.Actions[view.History]; history != nil {
			if _, ok := s.allow(ctx, a, history.Auth); ok {
				entries, err := s.history(ctx, a, ent, id)
				if err != nil {
					s.fail(w, r, a, http.StatusInternalServerError, err)
					return
				}
				page.ShowHistory = true
				page.History = s.presentHistory(ctx, a, ent, entries)
			}
		}
		s.render(w, http.StatusOK, "view."+view.Name, page)
	}
}

func (s *Server) presentHistory(ctx context.Context, a *Actor, ent *Entity, entries []auditEntry) []HistoryVM {
	machine := s.m.Machines[ent.Machine]
	out := make([]HistoryVM, 0, len(entries))
	for _, entry := range entries {
		vm := HistoryVM{At: s.formatTime(entry.At), Actor: firstOf(entry.Actor, s.m.msg("history.someone")), Reason: entry.Reason}
		vm.Action = s.m.msg("history." + entry.Action)
		if machine != nil {
			if t := machine.transition(entry.Action); t != nil {
				vm.Action = t.Label
			}
		}
		for name, change := range entry.Changes {
			f := ent.field(name)
			if f == nil || !a.sees(f) {
				continue
			}
			show := func(v any) string {
				if redacted, _ := change["redacted"].(bool); redacted {
					return s.m.msg("history.redacted")
				}
				if v == nil {
					return "—"
				}
				if f.User {
					who := map[string]string{fmt.Sprint(v): ""}
					if err := s.userNames(ctx, a, who); err != nil {
						return s.m.msg("history.someone")
					}
					return firstOf(who[fmt.Sprint(v)], s.m.msg("history.someone"))
				}
				if f.Kind == "ref" {
					if found, err := s.labels(ctx, a, s.m.Entities[f.Ref], []string{fmt.Sprint(v)}); err == nil {
						return firstOf(found[fmt.Sprint(v)], fmt.Sprint(v))
					}
				}
				if m, ok := v.(map[string]any); ok && f.Kind == "money" {
					minor, _ := m["Minor"].(float64)
					return s.formatMoney(Money{Minor: int64(minor), Currency: fmt.Sprint(m["Currency"])})
				}
				return s.display(f, normalize(f, v), nil).Text
			}
			vm.Changes = append(vm.Changes, ChangeVM{Label: f.Label, From: show(change["from"]), To: show(change["to"])})
		}
		out = append(out, vm)
	}
	return out
}

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

type FormPage struct {
	Page
	Edit    bool
	Post    string
	Cancel  string
	F       map[string]*FieldVM
	Errors  []string
	Version string // which state of the record the form shows; saving is refused once there is another
	Record  RecordActions
}

// seenAs names the state of a record that a form shows: its version, or for a
// record without one a digest of the form's own fields and the state it is in.
func seenAs(view *View, ent *Entity, rec Record) string {
	if ent.has("version") {
		return rec.text("version")
	}
	h := sha256.New()
	fmt.Fprintf(h, "%q", rec.text(ent.State))
	for _, ff := range view.Form {
		// The digest is sent to the browser, and a short secret could be guessed from it.
		if f := ent.field(ff.Field); f != nil && f.Hidden {
			continue
		}
		fmt.Fprintf(h, "%q=%q", ff.Field, fmt.Sprint(rec[ff.Field]))
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

// showSaved puts what is now stored beside the fields where something else was typed.
func (s *Server) showSaved(ctx context.Context, a *Actor, ent *Entity, page *FormPage, latest Record) {
	var fields []ViewField
	for name := range page.F {
		fields = append(fields, ViewField{Field: name})
	}
	rows, err := s.present(ctx, a, ent, []Record{latest}, fields, "")
	if err != nil {
		return
	}
	for name, vm := range page.F {
		f := ent.field(name)
		if f.Hidden {
			continue
		}
		stored := *vm
		stored.Options, stored.Currencies = nil, nil
		stored.fill(f, latest[name])
		same := stored.shows(f, vm.Value, vm.Currency)
		if f.Kind == "bool" {
			same = stored.Checked == vm.Checked
		}
		if !vm.Disabled && !same {
			vm.Hint = s.m.msg("form.saved", firstOf(rows[0].F[name].Text, "—"))
		}
	}
}

func (s *Server) formPage(view *View) pageFunc {
	return func(w http.ResponseWriter, r *http.Request, a *Actor) {
		ctx := r.Context()
		ent := s.m.Entities[view.Entity]
		id := r.PathValue("id")
		edit := id != ""
		actionID := view.Create
		if edit {
			actionID = view.Update
		}
		action := s.m.Actions[actionID]
		if ent == nil || action == nil {
			s.fail(w, r, a, http.StatusNotFound, nil)
			return
		}
		scopes, ok := s.allow(ctx, a, action.Auth)
		if !ok || (!edit && !canCreate(a, scopes)) {
			s.fail(w, r, a, http.StatusForbidden, nil)
			return
		}

		// When editing, the record must be one the actor may change, in a state that allows it.
		var before Record
		locked := map[string]bool{}
		q := newQuery()
		filter := s.rowFilter(q, a, ent, "update", scopes)
		if edit {
			rec, err := s.one(ctx, s.db, a, ent, id, filter, q, s.recordConditions(ctx, q, a, ent, view))
			if err != nil {
				s.failWith(w, r, a, err)
				return
			}
			before = rec
			if machine := s.m.Machines[ent.Machine]; machine != nil {
				if state := machine.state(rec.text(ent.State)); state != nil {
					if state.ReadOnly {
						s.failSaying(w, r, a, http.StatusConflict, "error.readOnly")
						return
					}
					for _, name := range state.LockFields {
						locked[name] = true
					}
				}
			}
		}

		accepts := map[string]bool{}
		required := map[string]bool{}
		for _, arg := range action.Fields {
			accepts[arg.Field] = true
			required[arg.Field] = arg.Required
		}

		page := FormPage{Edit: edit, Post: r.URL.Path, F: map[string]*FieldVM{}}
		page.Page = s.base(w, r, a, view.Title)
		page.Cancel = firstOf(s.href(view.Cancel, id), s.m.HomePath)
		if edit {
			page.Record = s.recordActions(view, ent, before, r.URL.Path)
			page.Version = seenAs(view, ent, before)
			if detail := s.href(ent.Detail, id); detail != "" {
				page.Cancel = detail
			}
		}

		submitted := r.Method == http.MethodPost
		if submitted {
			if err := r.ParseForm(); err != nil {
				s.fail(w, r, a, http.StatusBadRequest, nil)
				return
			}
			// What was seen stays what was seen until a conflict has been shown, also when the form comes back for another reason.
			page.Version = r.PostForm.Get("version")
		}
		// Someone else has saved since the form was opened: what it shows is not what is stored.
		overtaken := submitted && edit && page.Version != seenAs(view, ent, before)
		values := map[string]any{}
		valid := true
		for _, ff := range view.Form {
			f := ent.field(ff.Field)
			// A field that cannot be set is shown when there is a value to show, and otherwise left out.
			if f == nil || !a.sees(f) || (!edit && !a.sets(f)) {
				continue
			}
			vm := s.fieldVM(f, ff.Widget, required[f.Name])
			vm.Disabled = !accepts[f.Name] || !a.sets(f) || locked[f.Name] || (edit && f.Immutable)
			if vm.Disabled && f.Hidden {
				continue
			}
			page.F[f.Name] = vm
			lookup, isRef := view.Lookups[f.Name]

			current := before[f.Name]
			if !edit {
				current = f.Default
			}
			if edit && f.Hidden && current != nil {
				vm.withhold(s, f)
			} else {
				vm.fill(f, current)
			}
			stored := ""
			if edit {
				stored = vm.Value
			}

			// What was shown and comes back unchanged is not a change, and is not judged as one:
			// it may have more to it than the control shows, or not be the actor's to choose.
			// A required field that has nothing still asks for something.
			kept := edit && vm.untouched(f, r.PostForm) && (current != nil || !vm.Required || f.Kind == "bool")
			chosen := ""
			if submitted && !vm.Disabled && !kept {
				vm.echo(r.PostForm)
				value, message := s.parseField(f, required[f.Name], r.PostForm)
				if message == "" && value != nil && isRef {
					key, allowed, err := s.mayReference(ctx, a, lookup, fmt.Sprint(value))
					if err != nil {
						s.fail(w, r, a, http.StatusInternalServerError, err)
						return
					}
					switch {
					case allowed:
						value, vm.Value, chosen = key, key, key
					case overtaken:
						// Most likely what the form was opened with. It is not the actor's to put back;
						// saving is refused below, and the form then shows what is stored now.
						value = before[f.Name]
					default:
						message = s.m.msg("error.choice")
					}
				}
				if message != "" {
					vm.Error, valid = message, false
				} else {
					values[f.Name] = value
				}
			}
			if isRef {
				choices, more, err := s.choices(ctx, a, lookup, vm.Value)
				if err != nil {
					s.fail(w, r, a, http.StatusInternalServerError, err)
					return
				}
				if more {
					vm.Note = strings.TrimSpace(vm.Note + " " + s.m.msg("form.firstChoices", maxChoices))
				}
				vm.Options = append([]Option{{Label: s.m.msg("form.choose")}}, choices...)
				for _, value := range []string{stored, chosen} {
					if vm.Options, err = s.withStored(ctx, a, lookup, vm.Options, value); err != nil {
						s.fail(w, r, a, http.StatusInternalServerError, err)
						return
					}
				}
				// Left at "Choose", a refused choice would clear the reference at the next save.
				if !offers(vm.Options, vm.Value) {
					vm.Value = stored
				}
				vm.selectValue(vm.Value)
			}
		}

		if !submitted {
			s.render(w, http.StatusOK, "view."+view.Name, page)
			return
		}
		if valid {
			saved, err := s.save(ctx, a, ent, action, scopes, id, values, func(rec Record) bool { return seenAs(view, ent, rec) == page.Version })
			if err == nil {
				s.flash(w, "ok", s.m.msg("flash.saved"))
				target := firstOf(s.href(view.Success, saved), s.href(ent.Detail, saved), s.m.HomePath)
				http.Redirect(w, r, target, http.StatusSeeOther)
				return
			}
			var rejected *writeError
			switch {
			case errors.As(err, &rejected):
				if vm := page.F[rejected.Field]; vm != nil {
					vm.Error = rejected.Message
				} else {
					page.Errors = append(page.Errors, rejected.Message)
				}
			case errors.Is(err, errConflict):
				// Someone else saved first. Keep what was typed beside what they saved, and take the new version so the next save can land.
				page.Errors = append(page.Errors, s.m.msg("error.conflict"))
				cq := newQuery()
				if latest, err := s.one(ctx, s.db, a, ent, id, s.rowFilter(cq, a, ent, "update", scopes), cq, nil); err == nil {
					page.Version = seenAs(view, ent, latest)
					s.showSaved(ctx, a, ent, &page, latest)
				}
			default:
				s.failWith(w, r, a, err)
				return
			}
		}
		s.render(w, http.StatusUnprocessableEntity, "view."+view.Name, page)
	}
}

// save creates or updates one record in a transaction, with its audit entry.
// Every write of a form or a request comes through here, so this is where a
// field the actor may not set is stopped, whatever the caller let through.
// The record is read again once nobody else can write: what is compared with
// it, and whether it may still be changed, cannot be overtaken. Seen says
// whether that is the record the caller had in view; nil is for not asking.
func (s *Server) save(ctx context.Context, a *Actor, ent *Entity, action *Action, scopes []string, id string, values map[string]any, seen func(Record) bool) (string, error) {
	for name := range values {
		if f := ent.field(name); f != nil && !a.sets(f) {
			return "", &writeError{Field: name, Message: s.m.msg("error.fieldForbidden"), Code: "field_forbidden"}
		}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()

	if id == "" {
		created, err := s.insertRecord(ctx, tx, a, ent, values)
		if err != nil {
			return "", err
		}
		// The new record must itself satisfy the rules for creating one.
		q := newQuery()
		if _, err := s.one(ctx, tx, a, ent, created, s.rowFilter(q, a, ent, "create", scopes), q, nil); err != nil {
			if errors.Is(err, errNotFound) {
				return "", errForbidden
			}
			return "", err
		}
		if err := s.audit(ctx, tx, a, ent, created, "create", "", nil); err != nil {
			return "", err
		}
		return created, tx.Commit()
	}

	if id, err = s.storedKey(ctx, tx, a, ent, id); err != nil {
		return "", err
	}
	q := newQuery()
	before, err := s.one(ctx, tx, a, ent, id, s.rowFilter(q, a, ent, "update", scopes), q, nil)
	if err != nil {
		return "", err
	}
	if seen != nil && !seen(before) {
		return "", errConflict
	}
	var state *State
	if machine := s.m.Machines[ent.Machine]; machine != nil {
		state = machine.state(before.text(ent.State))
	}
	if state != nil && state.ReadOnly {
		return "", &writeError{Message: s.m.msg("error.readOnly"), Code: "read_only", Status: http.StatusConflict}
	}
	changes := diff(ent, before, values)
	if len(changes) == 0 {
		return id, nil
	}
	changed := map[string]any{}
	for name := range changes {
		if f := ent.field(name); (f != nil && f.Immutable) || (state != nil && slices.Contains(state.LockFields, name)) {
			return "", &writeError{Field: name, Message: s.m.msg("error.readOnly"), Code: "read_only"}
		}
		changed[name] = values[name]
	}
	q = newQuery()
	if err := s.updateRecord(ctx, tx, a, ent, id, changed, s.rowFilter(q, a, ent, "update", scopes), q); err != nil {
		return "", err
	}
	if err := s.audit(ctx, tx, a, ent, id, "update", "", changes); err != nil {
		return "", err
	}
	return id, tx.Commit()
}

// ---------------------------------------------------------------------------
// Operations on one record: transitions, archive, restore, delete
// ---------------------------------------------------------------------------

func (s *Server) transitionPost(w http.ResponseWriter, r *http.Request, a *Actor) {
	ctx := r.Context()
	view := s.m.Views[r.PathValue("view")]
	id, name := r.PathValue("id"), r.PathValue("action")
	if view == nil {
		s.fail(w, r, a, http.StatusNotFound, nil)
		return
	}
	ent := s.m.Entities[view.Entity]
	machine := s.m.Machines[view.Machine]
	action := s.m.Actions[view.Transitions[name]]
	if ent == nil || machine == nil || action == nil || machine.transition(name) == nil {
		s.fail(w, r, a, http.StatusNotFound, nil)
		return
	}
	t := machine.transition(name)
	scopes, ok := s.allow(ctx, a, action.Auth)
	if !ok {
		s.fail(w, r, a, http.StatusForbidden, nil)
		return
	}
	if err := r.ParseForm(); err != nil {
		s.fail(w, r, a, http.StatusBadRequest, nil)
		return
	}
	back := localPath(r.PostForm.Get("next"), s.m.HomePath)

	inputs := map[string]any{}
	for _, input := range t.Inputs {
		value, message := s.parseField(input, input.Required, r.PostForm)
		if message != "" {
			// A label that is itself a question keeps its own punctuation.
			separator := ": "
			if strings.HasSuffix(input.Label, "?") || strings.HasSuffix(input.Label, ":") {
				separator = " "
			}
			s.flash(w, "error", input.Label+separator+message)
			http.Redirect(w, r, back, http.StatusSeeOther)
			return
		}
		inputs[input.Name] = value
	}
	reason := strings.TrimSpace(r.PostForm.Get("reason"))
	if t.RequireReason && reason == "" {
		s.flash(w, "error", s.m.msg("error.reasonRequired"))
		http.Redirect(w, r, back, http.StatusSeeOther)
		return
	}

	err := s.transition(ctx, a, ent, t, id, scopes, inputs, reason)
	var rejected *writeError
	switch {
	case err == nil:
		s.flash(w, "ok", s.m.msg("flash.done", t.Label))
	case errors.As(err, &rejected):
		s.flash(w, "error", rejected.Message)
	case errors.Is(err, errConflict):
		s.flash(w, "error", s.m.msg("error.transitionState"))
	default:
		s.failWith(w, r, a, err)
		return
	}
	http.Redirect(w, r, back, http.StatusSeeOther)
}

func (s *Server) recordPost(w http.ResponseWriter, r *http.Request, a *Actor) {
	ctx := r.Context()
	view := s.m.Views[r.PathValue("view")]
	id, verb := r.PathValue("id"), r.PathValue("verb")
	if view == nil {
		s.fail(w, r, a, http.StatusNotFound, nil)
		return
	}
	ent := s.m.Entities[view.Entity]
	action := s.m.Actions[map[string]string{"archive": view.Archive, "restore": view.Restore, "delete": view.Delete}[verb]]
	if ent == nil || action == nil {
		s.fail(w, r, a, http.StatusNotFound, nil)
		return
	}
	scopes, ok := s.allow(ctx, a, action.Auth)
	if !ok {
		s.fail(w, r, a, http.StatusForbidden, nil)
		return
	}
	if err := r.ParseForm(); err != nil {
		s.fail(w, r, a, http.StatusBadRequest, nil)
		return
	}
	back := localPath(r.PostForm.Get("next"), s.m.HomePath)
	after := localPath(r.PostForm.Get("after"), s.m.HomePath)

	err := s.changeRecord(ctx, a, ent, action, scopes, id, verb)

	var rejected *writeError
	switch {
	case err == nil:
		s.flash(w, "ok", s.m.msg("flash."+verb))
		if verb == "delete" {
			back = after
		}
	case errors.As(err, &rejected):
		s.flash(w, "error", rejected.Message)
	default:
		s.failWith(w, r, a, err)
		return
	}
	http.Redirect(w, r, back, http.StatusSeeOther)
}

// changeRecord archives, restores or deletes one record, with its audit entry.
func (s *Server) changeRecord(ctx context.Context, a *Actor, ent *Entity, action *Action, scopes []string, id, verb string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if id, err = s.storedKey(ctx, tx, a, ent, id); err != nil {
		return err
	}
	q := newQuery()
	filter := s.rowFilter(q, a, ent, action.RowOp, scopes)
	switch verb {
	case "delete":
		err = s.deleteRecord(ctx, tx, a, ent, id, filter, q)
	default:
		err = s.setArchived(ctx, tx, a, ent, id, filter, q, verb == "archive")
	}
	if err != nil {
		return err
	}
	if err := s.audit(ctx, tx, a, ent, id, verb, "", nil); err != nil {
		return err
	}
	return tx.Commit()
}

// templateFuncs are available to every template.
func (s *Server) templateFuncs() template.FuncMap {
	return template.FuncMap{
		"t": func(key string, args ...any) string { return s.m.msg(key, args...) },
	}
}
