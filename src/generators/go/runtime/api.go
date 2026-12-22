package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The JSON API: the operations of the specification over HTTP, as openapi.json
// describes them. It belongs to the server, not to any one client, and decides
// nothing of its own about access: every statement goes through the same scopes
// and row filters as the pages do.

const (
	sessionPath = "/api/session"
	maxBody     = 1 << 20
)

type API struct {
	s       *Server
	origins []string // other origins whose pages may call the API with the user's session
	routes  []apiRoute
}

type apiRoute struct {
	method   string
	segments []string
	serve    func(w http.ResponseWriter, r *http.Request, id string)
}

func newAPI(s *Server, origins []string) *API {
	api := &API{s: s, origins: origins}
	add := func(method, path string, serve func(w http.ResponseWriter, r *http.Request, id string)) {
		api.routes = append(api.routes, apiRoute{method, strings.Split(path, "/"), serve})
	}
	add("GET", sessionPath, api.showSession)
	add("POST", sessionPath, api.signIn)
	add("DELETE", sessionPath, api.signOut)
	for _, op := range s.m.API {
		add(op.Method, op.Path, api.operation(op))
	}
	return api
}

// find returns the route for a request. The most literal template wins, so
// /customers/export.csv is not taken for a customer. Without a route, allowed
// lists the methods the address does answer to.
func (api *API) find(r *http.Request) (route *apiRoute, id string, allowed []string) {
	parts := strings.Split(r.URL.EscapedPath(), "/")
	method := r.Method
	if method == http.MethodHead {
		method = http.MethodGet
	}
	best := -1
	for i := range api.routes {
		candidate := &api.routes[i]
		if len(candidate.segments) != len(parts) {
			continue
		}
		literal, param, fits := 0, "", true
		for j, segment := range candidate.segments {
			if strings.HasPrefix(segment, "{") {
				value, err := url.PathUnescape(parts[j])
				fits = fits && err == nil && value != ""
				param = value
			} else if segment == parts[j] {
				literal++
			} else {
				fits = false
			}
		}
		if !fits {
			continue
		}
		if !slices.Contains(allowed, candidate.method) {
			allowed = append(allowed, candidate.method)
		}
		if candidate.method == method && literal > best {
			best, route, id = literal, candidate, param
		}
	}
	return route, id, allowed
}

// handler answers what is the API's and leaves the rest to the pages.
func (api *API) handler(pages http.Handler) http.Handler {
	protection := http.NewCrossOriginProtection()
	for _, origin := range api.origins {
		if err := protection.AddTrustedOrigin(origin); err != nil {
			log.Fatalf("-api-origins: %v", err)
		}
	}
	protection.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		api.s.problem(w, r, http.StatusForbidden, "cross_origin", api.s.m.msg("api.crossOrigin"), nil)
	}))
	answer := protection.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route, id, allowed := api.find(r)
		switch {
		case route != nil:
			route.serve(w, r, id)
		case len(allowed) > 0:
			w.Header().Set("Allow", strings.Join(allowed, ", "))
			api.s.problem(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "", nil)
		default:
			api.s.problem(w, r, http.StatusNotFound, "not_found", api.s.m.msg("error.notFound"), nil)
		}
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			if _, _, allowed := api.find(r); len(allowed) == 0 {
				pages.ServeHTTP(w, r)
				return
			}
		}
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		if len(api.origins) > 0 {
			h.Add("Vary", "Origin")
			if origin := r.Header.Get("Origin"); slices.Contains(api.origins, origin) {
				h.Set("Access-Control-Allow-Origin", origin)
				h.Set("Access-Control-Allow-Credentials", "true")
				if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
					_, _, allowed := api.find(r)
					h.Set("Access-Control-Allow-Methods", strings.Join(allowed, ", "))
					h.Set("Access-Control-Allow-Headers", "Content-Type, If-Match")
					h.Set("Access-Control-Max-Age", "600")
					w.WriteHeader(http.StatusNoContent)
					return
				}
			}
		}
		answer.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, contentType string, status int, value any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		log.Printf("encoding a response: %v", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.WriteHeader(status)
	buf.WriteTo(w)
}

// A fieldError is one property of a request that was not accepted.
type fieldError struct {
	Field   string `json:"field"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// problem answers with an RFC 9457 document. The code is for programs, the detail for people.
func (s *Server) problem(w http.ResponseWriter, r *http.Request, status int, code, detail string, more map[string]any) {
	body := map[string]any{"type": "about:blank", "title": http.StatusText(status), "status": status, "code": code, "instance": r.URL.EscapedPath()}
	if detail != "" {
		body["detail"] = detail
	}
	for key, value := range more {
		body[key] = value
	}
	writeJSON(w, "application/problem+json", status, body)
}

func (s *Server) invalid(w http.ResponseWriter, r *http.Request, errs []fieldError) {
	s.problem(w, r, http.StatusUnprocessableEntity, "validation_failed", s.m.msg("api.invalid"), map[string]any{"errors": errs})
}

func (s *Server) broken(w http.ResponseWriter, r *http.Request, err error) {
	log.Printf("%s %s: %v", r.Method, r.URL.Path, err)
	s.problem(w, r, http.StatusInternalServerError, "internal", s.m.msg("error.server"), nil)
}

// readBody reads a JSON object. No body at all is an empty object: what is
// missing from it is for the operation to say. False means it has been answered.
func (s *Server) readBody(w http.ResponseWriter, r *http.Request) (map[string]any, bool) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		s.problem(w, r, http.StatusRequestEntityTooLarge, "body_too_large", "", nil)
		return nil, false
	}
	if err != nil {
		s.problem(w, r, http.StatusBadRequest, "malformed_body", s.m.msg("api.malformed"), nil)
		return nil, false
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return map[string]any{}, true
	}
	if kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); kind != "application/json" {
		s.problem(w, r, http.StatusUnsupportedMediaType, "unsupported_media_type", s.m.msg("api.mediaType"), nil)
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var body map[string]any
	if err := dec.Decode(&body); err != nil || body == nil {
		s.problem(w, r, http.StatusBadRequest, "malformed_body", s.m.msg("api.malformed"), nil)
		return nil, false
	}
	if _, err := dec.Token(); err != io.EOF {
		s.problem(w, r, http.StatusBadRequest, "malformed_body", s.m.msg("api.malformed"), nil)
		return nil, false
	}
	return body, true
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

func moneyJSON(m Money) any {
	return map[string]any{"amountMinor": m.Minor, "currency": m.Currency}
}

func wireValue(f *Field, v any) any {
	switch x := v.(type) {
	case Money:
		return moneyJSON(x)
	case int64:
		if f.Kind == "decimal" {
			return strconv.FormatInt(x, 10)
		}
	case float64:
		if f.Kind == "decimal" {
			return strconv.FormatFloat(x, 'f', -1, 64)
		}
	}
	return v
}

// wire is a record as the contract has it, with the records nested in it.
func (c *call) wire(ent *Entity, output []APIProperty, rec Record) (map[string]any, error) {
	out := make(map[string]any, len(output))
	for _, p := range output {
		if p.Include == nil {
			// Absent rather than null: null says there is no value.
			if f := ent.field(p.Field); f != nil && c.a.sees(f) {
				out[p.Name] = wireValue(f, rec[p.Field])
			}
			continue
		}
		nested, err := c.nested(p.Include, rec)
		if err != nil {
			return nil, err
		}
		if p.Include.Many {
			out[p.Name] = nested
		} else if len(nested) > 0 {
			out[p.Name] = nested[0]
		} else {
			out[p.Name] = nil
		}
	}
	return out, nil
}

// nested loads the records inside a record. Seeing the outer one does not show
// them: they are held to what the caller may read of their own kind.
func (c *call) nested(in *APIInclude, rec Record) ([]map[string]any, error) {
	items := []map[string]any{}
	if rec[in.From] == nil {
		return items, nil
	}
	q := newQuery()
	ent, filter := c.lookupFilter(c.ctx, q, c.a, in.Lookup)
	if ent == nil {
		return items, nil
	}
	if match := ent.field(in.Match); match != nil && !c.a.sees(match) {
		return items, nil // being nested here would say what the reference holds
	}
	where := "t." + quote(ent.column(in.Match)) + " = " + q.bind(rec[in.From]) + " AND " + filter
	tail := "ORDER BY "
	if ent.has("position") {
		tail += "t." + quote(ent.column("position")) + ", "
	}
	tail += "t." + quote(ent.column(ent.Key))
	if !in.Many {
		tail += " LIMIT 1"
	} else {
		if ent.has("archivedAt") {
			where += " AND t." + quote(ent.column("archivedAt")) + " IS NULL"
		}
		if in.Max > 0 {
			tail += " LIMIT " + strconv.Itoa(in.Max)
		}
	}
	recs, err := c.find(c.ctx, c.db, c.a, ent, where, q, tail, nil)
	if err != nil {
		return nil, err
	}
	return c.wireAll(ent, in.Output, recs)
}

func (c *call) wireAll(ent *Entity, output []APIProperty, recs []Record) ([]map[string]any, error) {
	items := make([]map[string]any, len(recs))
	for i, rec := range recs {
		item, err := c.wire(ent, output, rec)
		if err != nil {
			return nil, err
		}
		items[i] = item
	}
	return items, nil
}

// answer sends one record.
func (c *call) answer(status int, rec Record) {
	body, err := c.wire(c.ent, c.op.Output, rec)
	if err != nil {
		c.broken(c.w, c.r, err)
		return
	}
	writeJSON(c.w, "application/json", status, body)
}

// page sends a page of records, with what else belongs to it.
func (c *call) page(recs []Record, more map[string]any) {
	items, err := c.wireAll(c.ent, c.op.Output, recs)
	if err != nil {
		c.broken(c.w, c.r, err)
		return
	}
	more["items"] = items
	writeJSON(c.w, "application/json", http.StatusOK, more)
}

// wireName is what a request calls a field of the entity.
func (op *APIOperation) wireName(field string) string {
	for _, p := range op.Input {
		if p.Field == field {
			return p.Name
		}
	}
	return field
}

// readJSON turns a JSON value into what is stored, by the same rules as a form
// field. A type the contract does not allow is refused, not converted.
func (s *Server) readJSON(f *Field, required bool, raw any) (value any, message, code string) {
	refuse := func(key string, args ...any) (any, string, string) {
		return nil, s.m.msg(key, args...), errorCode(key)
	}
	if raw == nil {
		if required || !f.Nullable {
			return refuse("error.required")
		}
		return nil, "", ""
	}
	text, isText := raw.(string)
	switch f.Kind {
	case "bool":
		if b, ok := raw.(bool); ok {
			return b, "", ""
		}
		return refuse("error.invalid")
	case "int", "float":
		n, ok := raw.(json.Number)
		if !ok {
			return refuse("error.number")
		}
		text = n.String()
	case "money":
		m, ok := raw.(map[string]any)
		if !ok {
			return refuse("error.invalid")
		}
		amount, _ := m["amountMinor"].(json.Number)
		minor, err := strconv.ParseInt(amount.String(), 10, 64)
		if err != nil {
			return refuse("error.number")
		}
		currency, _ := m["currency"].(string)
		if len(currency) != 3 || strings.ToUpper(currency) != currency || (len(f.Currencies) > 0 && !contains(f.Currencies, currency)) {
			return refuse("error.choice")
		}
		if f.Min != nil && float64(minor) < *f.Min {
			return refuse("error.min", strconv.FormatFloat(*f.Min/100, 'f', 2, 64))
		}
		if f.Max != nil && float64(minor) > *f.Max {
			return refuse("error.max", strconv.FormatFloat(*f.Max/100, 'f', 2, 64))
		}
		return Money{Minor: minor, Currency: currency}, "", ""
	default:
		if !isText {
			return refuse("error.invalid")
		}
	}
	if f.Kind == "decimal" && !decimalPattern.MatchString(text) {
		return refuse("error.number")
	}
	if f.Kind == "datetime" {
		t, err := time.Parse(time.RFC3339, text)
		if err != nil {
			return refuse("error.date")
		}
		return t.UTC().Format(timeLayout), "", ""
	}
	return s.checkField(f, required || !f.Nullable, url.Values{f.Name: {text}})
}

// errorCode is the stable name of a message about a field: "error.minLength" -> "min_length".
func errorCode(key string) string {
	var out strings.Builder
	for _, c := range strings.TrimPrefix(key, "error.") {
		if c >= 'A' && c <= 'Z' {
			out.WriteByte('_')
			c += 'a' - 'A'
		}
		out.WriteRune(c)
	}
	return out.String()
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

func (api *API) showSession(w http.ResponseWriter, r *http.Request, _ string) {
	s := api.s
	a, err := s.currentActor(r)
	if err != nil {
		s.broken(w, r, err)
		return
	}
	if a == nil {
		s.problem(w, r, http.StatusUnauthorized, "unauthenticated", s.m.msg("api.unauthenticated"), nil)
		return
	}
	writeSession(w, a)
}

func writeSession(w http.ResponseWriter, a *Actor) {
	roles := a.Roles
	if roles == nil {
		roles = []string{}
	}
	writeJSON(w, "application/json", http.StatusOK, map[string]any{
		"user":        map[string]any{"id": a.ID, "name": a.Name, "email": a.Email},
		"workspace":   map[string]any{"id": a.TenantID, "name": a.TenantName, "plan": optional(a.Plan)},
		"roles":       roles,
		"permissions": a.grants,
	})
}

func (api *API) signIn(w http.ResponseWriter, r *http.Request, _ string) {
	s := api.s
	body, ok := s.readBody(w, r)
	if !ok {
		return
	}
	given := map[string]string{}
	var errs []fieldError
	for _, name := range []string{"email", "password"} {
		if given[name], _ = body[name].(string); given[name] == "" {
			errs = append(errs, fieldError{name, "required", s.m.msg("error.required")})
		}
	}
	if len(errs) > 0 {
		s.invalid(w, r, errs)
		return
	}
	userID, err := s.authenticate(r, given["email"], given["password"])
	switch {
	case errors.Is(err, errThrottled):
		s.problem(w, r, http.StatusTooManyRequests, "rate_limited", s.m.msg("login.throttled"), nil)
		return
	case errors.Is(err, errCredentials):
		s.problem(w, r, http.StatusUnauthorized, "wrong_credentials", s.m.msg("login.failed"), nil)
		return
	case err != nil:
		s.broken(w, r, err)
		return
	}
	token, err := s.startSession(r.Context(), w, userID)
	if err != nil {
		s.broken(w, r, err)
		return
	}
	a, err := s.loadActor(r.Context(), sessionKey(token))
	if err != nil || a == nil {
		s.broken(w, r, fmt.Errorf("reading the new session: %v", err))
		return
	}
	writeSession(w, a)
}

func (api *API) signOut(w http.ResponseWriter, r *http.Request, _ string) {
	api.s.endSession(r.Context(), w, r)
	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

// A call is one request to an operation, by someone who may perform it.
type call struct {
	*Server
	w      http.ResponseWriter
	r      *http.Request
	ctx    context.Context
	a      *Actor
	op     *APIOperation
	action *Action
	ent    *Entity
	scopes []string
	id     string
}

func (api *API) operation(op *APIOperation) func(w http.ResponseWriter, r *http.Request, id string) {
	s := api.s
	perform := map[string]func(*call){
		"list": (*call).list, "get": (*call).get, "create": (*call).save, "update": (*call).save,
		"archive": (*call).change, "restore": (*call).change, "delete": (*call).change,
		"transition": (*call).move, "history": (*call).trail, "exportCsv": (*call).export,
	}[op.Kind]
	action := s.m.Actions[op.ID]
	return func(w http.ResponseWriter, r *http.Request, id string) {
		if op.Unserved || perform == nil || action == nil || s.m.Entities[action.Entity] == nil {
			s.problem(w, r, http.StatusNotImplemented, "not_implemented", s.m.msg("api.notImplemented"), nil)
			return
		}
		a, err := s.currentActor(r)
		if err != nil {
			s.broken(w, r, err)
			return
		}
		if a == nil {
			s.problem(w, r, http.StatusUnauthorized, "unauthenticated", s.m.msg("api.unauthenticated"), nil)
			return
		}
		scopes, ok := s.allow(r.Context(), a, action.Auth)
		if !ok || (op.Kind == "create" && !canCreate(a, scopes)) {
			s.problem(w, r, http.StatusForbidden, "forbidden", s.m.msg("error.forbidden"), nil)
			return
		}
		// Go leaves out of Query what it cannot parse; a filter lost that way would answer with everything.
		if _, err := url.ParseQuery(r.URL.RawQuery); err != nil {
			s.problem(w, r, http.StatusBadRequest, "malformed_query", "", nil)
			return
		}
		perform(&call{Server: s, w: w, r: r, ctx: r.Context(), a: a, op: op, action: action, ent: s.m.Entities[action.Entity], scopes: scopes, id: id})
	}
}

// refuse answers for an error of the data layer.
func (c *call) refuse(err error) {
	var rejected *writeError
	switch {
	case errors.As(err, &rejected):
		status := rejected.Status
		if status == 0 {
			status = http.StatusUnprocessableEntity
		}
		if rejected.Field != "" {
			c.invalid(c.w, c.r, []fieldError{{c.op.wireName(rejected.Field), firstOf(rejected.Code, "invalid"), rejected.Message}})
			return
		}
		c.problem(c.w, c.r, status, firstOf(rejected.Code, "invalid"), rejected.Message, nil)
	case errors.Is(err, errNotFound):
		c.problem(c.w, c.r, http.StatusNotFound, "not_found", c.m.msg("error.notFound"), nil)
	case errors.Is(err, errForbidden):
		c.problem(c.w, c.r, http.StatusForbidden, "forbidden", c.m.msg("error.forbidden"), nil)
	case errors.Is(err, errConflict):
		c.conflict()
	default:
		c.broken(c.w, c.r, err)
	}
}

// conflict says that someone else was first, and shows what the record is now.
func (c *call) conflict() {
	more := map[string]any{}
	if rec, err := c.readable(c.id); err == nil {
		if current, err := c.wire(c.ent, c.op.Output, rec); err == nil {
			more["current"] = current
		}
	}
	c.problem(c.w, c.r, http.StatusConflict, "version_conflict", c.m.msg("error.conflict"), more)
}

// readable loads a record as the actor may read it. Being allowed to change a
// record does not include reading all of it, so an answer to a change goes this way too.
func (c *call) readable(id string) (Record, error) {
	scopes, ok := c.scopes, true
	if c.action.RowOp != "read" {
		reading := c.m.Actions[c.op.Reads]
		if reading == nil {
			return nil, errNotFound
		}
		if scopes, ok = c.allow(c.ctx, c.a, reading.Auth); !ok {
			return nil, errNotFound
		}
	}
	q := newQuery()
	return c.one(c.ctx, c.db, c.a, c.ent, id, c.rowFilter(q, c.a, c.ent, "read", scopes), q, nil)
}

// done answers a change with the record as it now is.
func (c *call) done(id string) {
	rec, err := c.readable(id)
	if errors.Is(err, errNotFound) {
		c.w.WriteHeader(http.StatusNoContent)
		return
	}
	if err != nil {
		c.broken(c.w, c.r, err)
		return
	}
	c.answer(c.op.Status, rec)
}

func (c *call) get() {
	rec, err := c.readable(c.id)
	if err != nil {
		c.refuse(err)
		return
	}
	c.answer(http.StatusOK, rec)
}

// save creates a record, or replaces everything of one that the caller may write.
func (c *call) save() {
	body, ok := c.readBody(c.w, c.r)
	if !ok {
		return
	}
	var before Record
	var state *State
	if c.op.Kind == "update" {
		q := newQuery()
		rec, err := c.one(c.ctx, c.db, c.a, c.ent, c.id, c.rowFilter(q, c.a, c.ent, "update", c.scopes), q, nil)
		if err != nil {
			c.refuse(err)
			return
		}
		before = rec
		if machine := c.m.Machines[c.ent.Machine]; machine != nil {
			state = machine.state(rec.text(c.ent.State))
		}
	}
	version, errs := c.version(body)
	if len(errs) == 0 && version != nil && before["version"] != *version {
		c.conflict()
		return
	}
	if state != nil && state.ReadOnly {
		c.problem(c.w, c.r, http.StatusConflict, "read_only", c.m.msg("error.readOnly"), nil)
		return
	}

	values := map[string]any{}
	for _, p := range c.op.Input {
		f := c.ent.field(p.Field)
		if f == nil {
			continue
		}
		open := c.a.sets(f)
		fixed := before != nil && (f.Immutable || (state != nil && slices.Contains(state.LockFields, f.Name)))
		raw, given := body[p.Name]
		if !given {
			switch {
			case fixed, !open: // it keeps its value, or gets the default
				continue
			case p.Required:
				errs = append(errs, fieldError{p.Name, "required", c.m.msg("error.required")})
			case f.Default != nil:
				values[f.Name] = f.Default
			case before != nil && f.Nullable:
				values[f.Name] = nil
			}
			continue
		}
		if !c.a.sees(f) {
			errs = append(errs, fieldError{p.Name, "field_forbidden", c.m.msg("error.fieldForbidden")})
			continue
		}
		value, message, code := c.readJSON(f, p.Required, raw)
		unchanged := before != nil && message == "" && fmt.Sprint(before[f.Name]) == fmt.Sprint(value)
		switch {
		case unchanged:
			continue
		case !open:
			message, code = c.m.msg("error.fieldForbidden"), "field_forbidden"
		case message != "":
		case fixed:
			message, code = c.m.msg("error.readOnly"), "read_only"
		case f.Kind == "ref" && value != nil:
			allowed, err := c.mayReference(c.ctx, c.a, p.Lookup, fmt.Sprint(value))
			if err != nil {
				c.broken(c.w, c.r, err)
				return
			}
			if !allowed {
				message, code = c.m.msg("error.choice"), "reference"
			}
		}
		if message != "" {
			errs = append(errs, fieldError{p.Name, code, message})
			continue
		}
		values[f.Name] = value
	}
	if len(errs) > 0 {
		c.invalid(c.w, c.r, errs)
		return
	}
	id, err := c.Server.save(c.ctx, c.a, c.ent, c.action, c.scopes, c.id, before, values, version)
	if err != nil {
		c.refuse(err)
		return
	}
	c.done(id)
}

// version is which version of the record the caller has seen, where the operation asks.
func (c *call) version(body map[string]any) (*int64, []fieldError) {
	name, text := "version", ""
	switch c.op.Version {
	case "body":
		number, _ := body[name].(json.Number)
		text = number.String()
	case "header":
		name = "If-Match"
		text = strings.Trim(strings.TrimPrefix(c.r.Header.Get(name), "W/"), `"`)
	default:
		return nil, nil
	}
	if text == "" {
		return nil, []fieldError{{name, "required", c.m.msg("error.required")}}
	}
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		return nil, []fieldError{{name, "number", c.m.msg("error.number")}}
	}
	return &n, nil
}

// change archives, restores or deletes.
func (c *call) change() {
	err := c.changeRecord(c.ctx, c.a, c.ent, c.action, c.scopes, c.id, c.op.Kind)
	if errors.Is(err, errNotFound) && c.op.Kind != "delete" {
		// Already so: asking again changes nothing, and is not a mistake.
		q := newQuery()
		if _, again := c.one(c.ctx, c.db, c.a, c.ent, c.id, c.rowFilter(q, c.a, c.ent, c.action.RowOp, c.scopes), q, nil); again == nil {
			err = nil
		}
	}
	if err != nil {
		c.refuse(err)
		return
	}
	if c.op.Kind == "delete" {
		c.w.WriteHeader(http.StatusNoContent)
		return
	}
	c.done(c.id)
}

// move takes a record through a transition of its state machine.
func (c *call) move() {
	var t *Transition
	if machine := c.m.Machines[c.ent.Machine]; machine != nil {
		t = machine.transition(c.op.Transition)
	}
	if t == nil {
		c.problem(c.w, c.r, http.StatusNotImplemented, "not_implemented", c.m.msg("api.notImplemented"), nil)
		return
	}
	body, ok := c.readBody(c.w, c.r)
	if !ok {
		return
	}
	var errs []fieldError
	inputs := map[string]any{}
	for _, f := range t.Inputs {
		raw, given := body[f.Name]
		if !given && !f.Required {
			inputs[f.Name] = f.Default
			continue
		}
		value, message, code := c.readJSON(f, f.Required, raw)
		if message != "" {
			errs = append(errs, fieldError{f.Name, code, message})
		}
		inputs[f.Name] = value
	}
	reason, _ := body["reason"].(string)
	if reason = strings.TrimSpace(reason); t.RequireReason && reason == "" {
		errs = append(errs, fieldError{"reason", "required", c.m.msg("error.reasonRequired")})
	}
	if len(errs) > 0 {
		c.invalid(c.w, c.r, errs)
		return
	}
	if err := c.transition(c.ctx, c.a, c.ent, t, c.id, c.scopes, inputs, reason); err != nil {
		c.refuse(err)
		return
	}
	c.done(c.id)
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

// A cursor is the place in a list where the next page starts: after this value
// of the sorted field, and this key among records that share it. Rows that come
// or go in the meantime neither repeat nor hide the others.
type cursor struct {
	Sort  string `json:"s"`
	Value any    `json:"v"`
	Key   any    `json:"k"`
}

func (cur cursor) encode() string {
	b, _ := json.Marshal(cur)
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(text, sort string) (*cursor, bool) {
	b, err := base64.RawURLEncoding.DecodeString(text)
	if err != nil {
		return nil, false
	}
	var cur cursor
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	if dec.Decode(&cur) != nil || cur.Sort != sort || cur.Key == nil {
		return nil, false
	}
	for _, v := range []*any{&cur.Value, &cur.Key} {
		switch x := (*v).(type) {
		case nil, string, bool:
		case json.Number:
			if n, err := x.Int64(); err == nil {
				*v = n
			} else if n, err := x.Float64(); err == nil {
				*v = n
			} else {
				return nil, false
			}
		default:
			return nil, false
		}
	}
	return &cur, true
}

type listing struct {
	where  []string
	q      *query
	order  string
	sort   string // as the caller writes it: "-createdAt"
	field  *Field // what is sorted by; nil is by key alone
	column string // with its collation
	key    string
	desc   bool
}

// after is the predicate for what follows a cursor. Null sorts before every value.
func (l *listing) after(cur *cursor) string {
	key := l.key + " > " + l.q.bind(cur.Key)
	if l.field == nil {
		return key
	}
	if cur.Value == nil {
		if l.desc {
			return "(" + l.column + " IS NULL AND " + key + ")"
		}
		return "(" + l.column + " IS NOT NULL OR " + key + ")"
	}
	value := l.q.bind(cur.Value)
	if l.desc {
		return "(" + l.column + " < " + value + " OR " + l.column + " IS NULL OR (" + l.column + " = " + value + " AND " + key + "))"
	}
	return "(" + l.column + " > " + value + " OR (" + l.column + " = " + value + " AND " + key + "))"
}

func (l *listing) cursorAt(ent *Entity, rec Record) cursor {
	cur := cursor{Sort: l.sort, Key: rec[ent.Key]}
	if l.field != nil {
		cur.Value = rec[l.field.Name]
		if m, ok := cur.Value.(Money); ok {
			cur.Value = m.Minor
		}
	}
	return cur
}

// listing reads what is asked for: filters, search and order. It answers itself when it cannot be done.
func (c *call) listing() (*listing, bool) {
	spec := c.op.List
	params := c.r.URL.Query()
	q := newQuery()
	l := &listing{q: q, where: []string{c.rowFilter(q, c.a, c.ent, "read", c.scopes)}, key: "t." + quote(c.ent.column(c.ent.Key))}
	if c.ent.has("archivedAt") {
		l.where = append(l.where, "t."+quote(c.ent.column("archivedAt"))+" IS NULL")
	}
	paging := map[string][]string{"cursor": {"cursor", "limit"}, "offset": {"page", "pageSize"}}[spec.Style]
	var errs []fieldError
	for name, given := range params {
		text := given[0]
		if slices.Contains(paging, name) || (name == "sort" && len(spec.Sortable) > 0) || (name == "q" && spec.Search) {
			continue
		}
		if len(given) > 1 {
			errs = append(errs, fieldError{name, "invalid", c.m.msg("error.invalid")})
			continue
		}
		// A misspelt filter that was ignored would answer with everything.
		f := c.ent.field(name)
		if f == nil || !slices.Contains(spec.Filters, name) || !c.a.sees(f) {
			errs = append(errs, fieldError{name, "unknown_parameter", c.m.msg("api.unknownParameter")})
			continue
		}
		var raw any = text
		switch f.Kind {
		case "int", "float":
			raw = json.Number(text)
		case "bool":
			if text == "true" || text == "false" {
				raw = text == "true"
			}
		}
		value, message, code := c.readJSON(f, true, raw)
		if message != "" {
			errs = append(errs, fieldError{name, code, message})
			continue
		}
		l.where = append(l.where, "t."+quote(f.Column)+" = "+q.bind(value))
	}
	if text := strings.TrimSpace(params.Get("q")); spec.Search && text != "" {
		l.where = append(l.where, searchPredicate(q, c.a, c.ent, text))
	}

	// An order gives away what it is by.
	sortable := func(name string) bool { f := c.ent.field(name); return f != nil && c.a.sees(f) }
	if spec.Sort != nil && sortable(spec.Sort.Field) {
		l.sort = spec.Sort.Field
		if spec.Sort.Desc {
			l.sort = "-" + l.sort
		}
	}
	if asked := params.Get("sort"); asked != "" && asked != l.sort {
		if name := strings.TrimPrefix(asked, "-"); !slices.Contains(spec.Sortable, name) || !sortable(name) {
			errs = append(errs, fieldError{"sort", "choice", c.m.msg("error.choice")})
		}
		l.sort = asked
	}
	l.order = l.key
	if f := c.ent.field(strings.TrimPrefix(l.sort, "-")); f != nil {
		l.field, l.desc, l.column = f, strings.HasPrefix(l.sort, "-"), "t."+quote(f.Column)
		if f.Kind == "string" || f.Kind == "text" {
			l.column += " COLLATE NOCASE"
		}
		l.order = l.column + map[bool]string{true: " DESC", false: " ASC"}[l.desc] + ", " + l.key
	}
	if len(errs) > 0 {
		slices.SortFunc(errs, func(a, b fieldError) int { return strings.Compare(a.Field, b.Field) })
		c.invalid(c.w, c.r, errs)
		return nil, false
	}
	return l, true
}

// number reads a whole number between 1 and max from the query.
func (c *call) number(name string, fallback, max int) (int, bool) {
	text := c.r.URL.Query().Get(name)
	if text == "" {
		return fallback, true
	}
	n, err := strconv.Atoi(text)
	if err == nil && n >= 1 && n <= max {
		return n, true
	}
	key, args := "error.number", []any{}
	if err == nil && n < 1 {
		key, args = "error.min", []any{"1"}
	} else if err == nil {
		key, args = "error.max", []any{strconv.Itoa(max)}
	}
	c.invalid(c.w, c.r, []fieldError{{name, errorCode(key), c.m.msg(key, args...)}})
	return 0, false
}

func (c *call) badCursor() {
	c.invalid(c.w, c.r, []fieldError{{"cursor", "invalid", c.m.msg("error.invalid")}})
}

func (c *call) list() {
	l, ok := c.listing()
	if !ok {
		return
	}
	spec := c.op.List
	if spec.Style == "offset" {
		page, ok := c.number("page", 1, 1_000_000)
		if !ok {
			return
		}
		size, ok := c.number("pageSize", spec.Size, spec.Max)
		if !ok {
			return
		}
		where := strings.Join(l.where, " AND ")
		text := "SELECT count(*) FROM " + quote(c.ent.Table) + " AS t WHERE " + where
		args, err := c.args(c.a, text, l.q)
		if err != nil {
			c.broken(c.w, c.r, err)
			return
		}
		var total int
		if err := c.db.QueryRowContext(c.ctx, text, args...).Scan(&total); err != nil {
			c.broken(c.w, c.r, err)
			return
		}
		recs, err := c.find(c.ctx, c.db, c.a, c.ent, where, l.q, "ORDER BY "+l.order+" LIMIT "+strconv.Itoa(size)+" OFFSET "+strconv.Itoa((page-1)*size), nil)
		if err != nil {
			c.broken(c.w, c.r, err)
			return
		}
		c.page(recs, map[string]any{"page": page, "pageSize": size, "total": total})
		return
	}

	limit, ok := c.number("limit", spec.Size, spec.Max)
	if !ok {
		return
	}
	if text := c.r.URL.Query().Get("cursor"); text != "" {
		cur, ok := decodeCursor(text, l.sort)
		if !ok {
			c.badCursor()
			return
		}
		l.where = append(l.where, l.after(cur))
	}
	recs, err := c.find(c.ctx, c.db, c.a, c.ent, strings.Join(l.where, " AND "), l.q, "ORDER BY "+l.order+" LIMIT "+strconv.Itoa(limit+1), nil)
	if err != nil {
		c.broken(c.w, c.r, err)
		return
	}
	var next any
	if len(recs) > limit {
		recs = recs[:limit]
		next = l.cursorAt(c.ent, recs[limit-1]).encode()
	}
	c.page(recs, map[string]any{"nextCursor": next})
}

// export is the whole list as CSV, with the same filters and order. Nested records have no column.
func (c *call) export() {
	l, ok := c.listing()
	if !ok {
		return
	}
	recs, err := c.find(c.ctx, c.db, c.a, c.ent, strings.Join(l.where, " AND "), l.q, "ORDER BY "+l.order, nil)
	if err != nil {
		c.broken(c.w, c.r, err)
		return
	}
	var buf bytes.Buffer
	out := csv.NewWriter(&buf)
	var header []string
	columns := slices.DeleteFunc(slices.Clone(c.op.Output), func(p APIProperty) bool { f := c.ent.field(p.Field); return f == nil || !c.a.sees(f) })
	for _, p := range columns {
		if c.ent.field(p.Field).Kind == "money" {
			header = append(header, p.Name+".amountMinor", p.Name+".currency")
		} else {
			header = append(header, p.Name)
		}
	}
	out.Write(header)
	for _, rec := range recs {
		var row []string
		for _, p := range columns {
			f := c.ent.field(p.Field)
			value := rec[p.Field]
			if f.Kind == "money" {
				m, ok := value.(Money)
				if ok {
					row = append(row, strconv.FormatInt(m.Minor, 10), m.Currency)
				} else {
					row = append(row, "", "")
				}
				continue
			}
			text := ""
			if value != nil {
				text = fmt.Sprint(wireValue(f, value))
			}
			// A spreadsheet would run text that starts like a formula.
			if (f.Kind == "string" || f.Kind == "text") && text != "" && strings.ContainsRune("=+-@\t\r", rune(text[0])) {
				text = "'" + text
			}
			row = append(row, text)
		}
		out.Write(row)
	}
	out.Flush()
	c.w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	c.w.Header().Set("Content-Disposition", `attachment; filename="export.csv"`)
	buf.WriteTo(c.w)
}

// trail is the record's history. Only fields the caller could read of the
// record are named in it.
func (c *call) trail() {
	if _, err := c.readable(c.id); err != nil {
		c.refuse(err)
		return
	}
	limit, ok := c.number("limit", 50, 200)
	if !ok {
		return
	}
	before := int64(0)
	if text := c.r.URL.Query().Get("cursor"); text != "" {
		cur, ok := decodeCursor(text, "history")
		if ok {
			before, ok = cur.Key.(int64)
		}
		if !ok {
			c.badCursor()
			return
		}
	}
	entries, err := c.historyPage(c.ctx, c.a, c.ent, c.id, before, limit+1)
	if err != nil {
		c.broken(c.w, c.r, err)
		return
	}
	var next any
	if len(entries) > limit {
		entries = entries[:limit]
		next = cursor{Sort: "history", Key: entries[limit-1].ID}.encode()
	}
	items := make([]map[string]any, len(entries))
	for i, entry := range entries {
		changes := []map[string]any{}
		for _, p := range c.op.Output {
			if f := c.ent.field(p.Field); f != nil && !c.a.sees(f) {
				continue
			}
			if change, ok := entry.Changes[p.Field]; ok {
				changes = append(changes, map[string]any{"field": p.Name, "old": loggedValue(change["from"]), "new": loggedValue(change["to"])})
			}
		}
		items[i] = map[string]any{
			"id": strconv.FormatInt(entry.ID, 10), "action": entry.Action, "actorId": optional(entry.ActorID), "reason": optional(entry.Reason),
			"summary": nil, "changes": changes, "occurredAt": entry.At,
		}
	}
	writeJSON(c.w, "application/json", http.StatusOK, map[string]any{"items": items, "nextCursor": next})
}

// loggedValue gives an amount from the audit trail the shape it has everywhere else.
func loggedValue(v any) any {
	if m, ok := v.(map[string]any); ok && m["Currency"] != nil {
		return map[string]any{"amountMinor": m["Minor"], "currency": m["Currency"]}
	}
	return v
}
