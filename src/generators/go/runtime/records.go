package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// A Record is one row, keyed by field name. Values are nil, string, int64,
// float64, bool, or Money. Keys starting with "?" hold evaluated conditions,
// and those starting with "#" what a decimal is ordered by: the number itself.
type Record map[string]any

type Money struct {
	Minor    int64
	Currency string
}

// A condition is a compiled boolean expression evaluated for every selected row.
type condition struct{ Key, SQL string }

func (r Record) is(key string) bool {
	v, _ := r["?"+key].(bool)
	return v
}

func (r Record) text(field string) string {
	switch v := r[field].(type) {
	case nil:
		return ""
	case string:
		return v
	default:
		return fmt.Sprint(v)
	}
}

func truthy(v any) bool {
	switch x := v.(type) {
	case int64:
		return x != 0
	case float64:
		return x != 0
	case bool:
		return x
	case string:
		return x != "" && x != "0"
	}
	return false
}

func normalize(f *Field, raw any) any {
	if b, ok := raw.([]byte); ok {
		raw = string(b)
	}
	if t, ok := raw.(time.Time); ok {
		raw = t.UTC().Format(timeLayout)
	}
	if raw == nil {
		return nil
	}
	switch f.Kind {
	case "bool":
		return truthy(raw)
	case "decimal":
		// SQLite keeps 5.00 as 5. Here a decimal is always text with all its decimals, so equal amounts are equal.
		text := fmt.Sprint(raw)
		if x, ok := raw.(float64); ok {
			text = strconv.FormatFloat(x, 'f', f.Scale, 64)
		}
		if decimalPattern.MatchString(text) {
			text, _ = decimalText(text, f.Scale)
		}
		return text
	}
	return raw
}

// sameValue reports whether two values of a field are one. A change is what
// this says is different, wherever that is asked: saving, locked fields, the
// fields someone may not set, and the audit trail.
func sameValue(f *Field, a, b any) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if f != nil && f.Kind == "time" {
		return timeText(fmt.Sprint(a)) == timeText(fmt.Sprint(b))
	}
	if f != nil {
		a, b = normalize(f, a), normalize(f, b)
	}
	return fmt.Sprint(a) == fmt.Sprint(b)
}

// find selects records of an entity. The caller supplies the predicate, which
// must already contain the row filter: nothing here adds or removes rows.
// A field the actor may not see is not read at all, so nothing built from the
// record can show it.
func (s *Server) find(ctx context.Context, db execer, a *Actor, ent *Entity, where string, q *query, tail string, conds []condition) ([]Record, error) {
	var cols []string
	var fields []*Field
	for _, f := range ent.Fields {
		if !a.sees(f) {
			continue
		}
		fields = append(fields, f)
		cols = append(cols, "t."+quote(f.Column))
		if f.CurrencyColumn != "" {
			cols = append(cols, "t."+quote(f.CurrencyColumn))
		}
	}
	for _, c := range conds {
		cols = append(cols, "COALESCE(("+c.SQL+"), 0)")
	}
	text := "SELECT " + strings.Join(cols, ", ") + " FROM " + quote(ent.Table) + " AS t WHERE " + where + " " + tail
	rows, err := s.rows(ctx, db, a, text, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Record
	for rows.Next() {
		raw := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range raw {
			ptrs[i] = &raw[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		rec := Record{}
		i := 0
		for _, f := range fields {
			if f.CurrencyColumn != "" {
				if minor, ok := raw[i].(int64); ok {
					rec[f.Name] = Money{Minor: minor, Currency: fmt.Sprint(raw[i+1])}
				} else {
					rec[f.Name] = nil
				}
				i += 2
				continue
			}
			rec[f.Name] = normalize(f, raw[i])
			if f.Kind == "decimal" && !f.Wide {
				rec["#"+f.Name] = raw[i]
			}
			i++
		}
		for _, c := range conds {
			rec["?"+c.Key] = truthy(raw[i])
			i++
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// keyPredicate finds the record with a key. SQLite would also find number 1 by
// "01" or "1.0"; only the way the key is written is an address of the record.
func (s *Server) keyPredicate(q *query, ent *Entity, id string) string {
	if f := ent.field(ent.Key); f != nil && f.Kind == "int" {
		if n, err := strconv.ParseInt(id, 10, 64); err != nil || strconv.FormatInt(n, 10) != id {
			return "1 = 0"
		}
	}
	return "t." + quote(ent.column(ent.Key)) + " = " + q.bind(id)
}

// storedKey is the key as the record itself has it. A natural key may be found
// by another spelling, such as other letter case, and the audit trail must not
// be split between them.
func (s *Server) storedKey(ctx context.Context, db execer, a *Actor, ent *Entity, id string) (string, error) {
	f := ent.field(ent.Key)
	if ent.KeyGen != "natural" || f == nil {
		return id, nil
	}
	q := newQuery()
	text := "SELECT t." + quote(f.Column) + " FROM " + quote(ent.Table) + " AS t WHERE " + s.keyPredicate(q, ent, id)
	if ent.Tenant != "" {
		text += " AND t." + quote(ent.Tenant) + " = " + q.bind(a.TenantID)
	}
	args, err := s.args(a, text, q)
	if err != nil {
		return "", err
	}
	var raw any
	err = db.QueryRowContext(ctx, text, args...).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return id, nil // whoever asked finds out for themselves
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprint(normalize(f, raw)), nil
}

// one loads a single record through a row filter; errNotFound covers both
// "does not exist" and "exists, but not for you", so existence never leaks.
func (s *Server) one(ctx context.Context, db execer, a *Actor, ent *Entity, id, filter string, q *query, conds []condition) (Record, error) {
	recs, err := s.find(ctx, db, a, ent, s.keyPredicate(q, ent, id)+" AND "+filter, q, "LIMIT 1", conds)
	if err != nil {
		return nil, err
	}
	if len(recs) == 0 {
		return nil, errNotFound
	}
	return recs[0], nil
}

func bindable(v any) []any {
	if m, ok := v.(Money); ok {
		return []any{m.Minor, m.Currency}
	}
	return []any{v}
}

func columnsOf(f *Field) []string {
	if f.CurrencyColumn != "" {
		return []string{f.Column, f.CurrencyColumn}
	}
	return []string{f.Column}
}

func optional(v string) any {
	if v == "" {
		return nil
	}
	return v
}

// checkLimits refuses a new row once the tenant has used what its plan allows.
// It counts inside the write transaction, so two requests cannot both take the
// last one.
func (s *Server) checkLimits(ctx context.Context, tx *sql.Tx, a *Actor, ent *Entity) error {
	plan := s.m.plan(a.Plan)
	if plan == nil || ent.Tenant == "" {
		return nil
	}
	for _, l := range s.m.Limits {
		allowed, set := plan.Limits[l.Key]
		if l.Counts != "rows" || l.Entity != ent.Name || !set {
			continue
		}
		text := `SELECT count(*) FROM ` + quote(ent.Table) + ` WHERE ` + quote(ent.Tenant) + ` = ?`
		message := "limit.reached"
		if l.PerMonth {
			// Creation times are stored as ISO 8601 text in UTC, which sorts as time.
			text += ` AND ` + quote(l.Created) + ` >= strftime('%Y-%m-01T00:00:00.000Z', 'now')`
			message = "limit.reachedMonth"
		}
		var used int
		if err := tx.QueryRowContext(ctx, text, a.TenantID).Scan(&used); err != nil {
			return err
		}
		if used >= int(allowed) {
			what := l.Label
			if what == "" {
				what = strings.ToLower(ent.Plural)
			}
			return &writeError{Message: s.m.msg(message, plan.Label, int(allowed), what), Code: "limit_reached"}
		}
	}
	return nil
}

func (s *Server) insertRecord(ctx context.Context, tx *sql.Tx, a *Actor, ent *Entity, values map[string]any) (string, error) {
	if err := s.checkLimits(ctx, tx, a, ent); err != nil {
		return "", err
	}
	q := newQuery()
	var cols, vals []string
	written := map[string]bool{}
	put := func(column string, v any) {
		cols = append(cols, quote(column))
		vals = append(vals, q.bind(v))
		written[column] = true
	}

	id := ""
	switch ent.KeyGen {
	case "uuid":
		id = newID()
		put(ent.column(ent.Key), id)
	case "natural":
		id = fmt.Sprint(values[ent.Key])
	}
	if ent.Tenant != "" {
		put(ent.Tenant, a.TenantID)
	}
	for name, v := range values {
		f := ent.field(name)
		if f == nil {
			continue
		}
		bound := bindable(v)
		for i, column := range columnsOf(f) {
			if v == nil {
				put(column, nil)
			} else {
				put(column, bound[i])
			}
		}
	}
	// Who a record belongs to is never taken from the request.
	for column, source := range ent.Stamps {
		if written[column] {
			continue
		}
		switch source {
		case "actor":
			put(column, a.ID)
		case "team":
			put(column, optional(a.TeamID))
		case "department":
			put(column, optional(a.DepartmentID))
		}
	}

	text := "INSERT INTO " + quote(ent.Table) + " (" + strings.Join(cols, ", ") + ") VALUES (" + strings.Join(vals, ", ") + ")"
	args, err := s.args(a, text, q)
	if err != nil {
		return "", err
	}
	res, err := tx.ExecContext(ctx, text, args...)
	if err != nil {
		return "", s.explain(err, ent)
	}
	if ent.KeyGen == "auto" {
		n, err := res.LastInsertId()
		if err != nil {
			return "", err
		}
		id = strconv.FormatInt(n, 10)
	}
	return id, nil
}

// bookkeeping is what every change to a record also updates.
func (s *Server) bookkeeping(q *query, a *Actor, ent *Entity) []string {
	var sets []string
	if ent.has("updatedAt") {
		sets = append(sets, quote(ent.column("updatedAt"))+" = "+sqlNow)
	}
	if ent.has("updatedBy") {
		sets = append(sets, quote(ent.column("updatedBy"))+" = "+q.bind(a.ID))
	}
	if ent.has("version") {
		sets = append(sets, quote(ent.column("version"))+" = "+quote(ent.column("version"))+" + 1")
	}
	return sets
}

// updateRecord writes the given fields to one record inside the row filter.
func (s *Server) updateRecord(ctx context.Context, tx *sql.Tx, a *Actor, ent *Entity, id string, values map[string]any, filter string, q *query) error {
	var sets []string
	for name, v := range values {
		f := ent.field(name)
		if f == nil {
			continue
		}
		bound := bindable(v)
		for i, column := range columnsOf(f) {
			if v == nil {
				sets = append(sets, quote(column)+" = NULL")
			} else {
				sets = append(sets, quote(column)+" = "+q.bind(bound[i]))
			}
		}
	}
	sets = append(sets, s.bookkeeping(q, a, ent)...)
	if len(sets) == 0 {
		return nil
	}
	where := s.keyPredicate(q, ent, id) + " AND " + filter
	text := "UPDATE " + quote(ent.Table) + " AS t SET " + strings.Join(sets, ", ") + " WHERE " + where
	n, err := s.exec(ctx, tx, a, text, q)
	if err != nil {
		return s.explain(err, ent)
	}
	if n == 0 {
		return errConflict
	}
	return nil
}

// setArchived archives or restores a record; deleteRecord removes it.
func (s *Server) setArchived(ctx context.Context, tx *sql.Tx, a *Actor, ent *Entity, id, filter string, q *query, archived bool) error {
	at, by := quote(ent.column("archivedAt")), quote(ent.column("archivedBy"))
	sets := []string{at + " = NULL", by + " = NULL"}
	where := s.keyPredicate(q, ent, id) + " AND " + filter + " AND t." + at + " IS NOT NULL"
	if archived {
		sets = []string{at + " = " + sqlNow, by + " = " + q.bind(a.ID)}
		where = s.keyPredicate(q, ent, id) + " AND " + filter + " AND t." + at + " IS NULL"
	}
	sets = append(sets, s.bookkeeping(q, a, ent)...)
	n, err := s.exec(ctx, tx, a, "UPDATE "+quote(ent.Table)+" AS t SET "+strings.Join(sets, ", ")+" WHERE "+where, q)
	if err != nil {
		return s.explain(err, ent)
	}
	if n == 0 {
		return errNotFound
	}
	return nil
}

func (s *Server) deleteRecord(ctx context.Context, tx *sql.Tx, a *Actor, ent *Entity, id, filter string, q *query) error {
	n, err := s.exec(ctx, tx, a, "DELETE FROM "+quote(ent.Table)+" AS t WHERE "+s.keyPredicate(q, ent, id)+" AND "+filter, q)
	if err != nil {
		if strings.Contains(err.Error(), "FOREIGN KEY constraint failed") {
			return &writeError{Message: s.m.msg("error.inUse"), Code: "in_use", Status: 409}
		}
		return err
	}
	if n == 0 {
		return errNotFound
	}
	return nil
}

// transition moves a record along its state machine. The state check, the
// guard, and the row filter are all part of the UPDATE itself, so two people
// acting at once cannot both succeed.
func (s *Server) transition(ctx context.Context, a *Actor, ent *Entity, tr *Transition, id string, scopes []string, inputs map[string]any, reason string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if id, err = s.storedKey(ctx, tx, a, ent, id); err != nil {
		return err
	}

	q := newQuery()
	for name, v := range inputs {
		q.set("in_"+name, v)
	}
	filter := s.rowFilter(q, a, ent, "transition", scopes)
	conds := []condition{}
	if tr.Guard != "" {
		conds = append(conds, condition{"guard", tr.Guard})
	}
	for i, assertion := range tr.Asserts {
		conds = append(conds, condition{"assert" + strconv.Itoa(i), assertion.SQL})
	}
	rec, err := s.one(ctx, tx, a, ent, id, filter, q, conds)
	if err != nil {
		return err
	}
	from := rec.text(ent.State)
	if !slices.Contains(tr.From, from) {
		return &writeError{Message: s.m.msg("error.transitionState"), Code: "invalid_state", Status: 409}
	}
	if tr.Guard != "" && !rec.is("guard") {
		return &writeError{Message: firstOf(tr.GuardMessage, s.m.msg("error.transitionGuard")), Code: "guard_failed", Status: 409}
	}
	for i, assertion := range tr.Asserts {
		if !rec.is("assert" + strconv.Itoa(i)) {
			return &writeError{Message: assertion.Message, Code: assertion.Code, Status: assertion.Status}
		}
	}

	stateColumn := quote(ent.column(ent.State))
	sets := []string{stateColumn + " = " + q.bind(tr.To)}
	for _, set := range tr.Sets {
		sets = append(sets, quote(set.Column)+" = ("+set.SQL+")")
	}
	sets = append(sets, s.bookkeeping(q, a, ent)...)
	text := "UPDATE " + quote(ent.Table) + " AS t SET " + strings.Join(sets, ", ") +
		" WHERE " + s.keyPredicate(q, ent, id) + " AND " + filter + " AND t." + stateColumn + " = " + q.bind(from)
	n, err := s.exec(ctx, tx, a, text, q)
	if err != nil {
		return s.explain(err, ent)
	}
	if n == 0 {
		return errConflict
	}
	changes := map[string]any{ent.State: map[string]any{"from": from, "to": tr.To}}
	if err := s.audit(ctx, tx, a, ent, id, tr.Action, reason, changes); err != nil {
		return err
	}
	return tx.Commit()
}

func firstOf(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// ---------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------

func (s *Server) audit(ctx context.Context, tx *sql.Tx, a *Actor, ent *Entity, id, action, reason string, changes map[string]any) error {
	if !ent.Audited || s.m.Identity.Tables["auditLog"] == "" {
		return nil
	}
	cols := []string{`"entity"`, `"entity_id"`, `"action"`, `"actor_id"`, `"reason"`, `"changes"`}
	var encoded any
	if len(changes) > 0 {
		b, err := json.Marshal(changes)
		if err != nil {
			return err
		}
		encoded = string(b)
	}
	args := []any{ent.Name, id, action, a.ID, optional(reason), encoded}
	// Also for a record all workspaces share: the entry belongs to the one the change came from.
	if s.m.AuditTenant {
		cols = append(cols, `"tenant_id"`)
		args = append(args, a.TenantID)
	}
	marks := strings.TrimSuffix(strings.Repeat("?, ", len(cols)), ", ")
	_, err := tx.ExecContext(ctx, "INSERT INTO "+quote(s.m.Identity.Tables["auditLog"])+" ("+strings.Join(cols, ", ")+") VALUES ("+marks+")", args...)
	return err
}

// diff lists the fields whose value changes, for the audit trail. Of a field
// whose privacy the specification protects there, it says only that it changed.
func diff(ent *Entity, before Record, values map[string]any) map[string]any {
	changes := map[string]any{}
	for name, to := range values {
		from := before[name]
		f := ent.field(name)
		if !sameValue(f, from, to) {
			changes[name] = map[string]any{"from": from, "to": to}
			if f != nil && f.Redact {
				changes[name] = map[string]any{"redacted": true}
			}
		}
	}
	return changes
}

type auditEntry struct {
	ID      int64
	At      string
	Action  string
	Actor   string // name
	ActorID string
	Reason  string
	Changes map[string]map[string]any
}

func (s *Server) history(ctx context.Context, a *Actor, ent *Entity, id string) ([]auditEntry, error) {
	return s.historyPage(ctx, a, ent, id, 0, 100)
}

// historyPage reads a record's history, newest first, from before an entry (or from the start, with 0).
func (s *Server) historyPage(ctx context.Context, a *Actor, ent *Entity, id string, before int64, limit int) ([]auditEntry, error) {
	table := s.m.Identity.Tables["auditLog"]
	if table == "" {
		return nil, nil
	}
	id, err := s.storedKey(ctx, s.db, a, ent, id)
	if err != nil {
		return nil, err
	}
	// Of a record that workspaces share, everyone sees what changed. Who did it,
	// and why, is shown only to the workspace they belong to.
	foreign, args := "0", []any{}
	if ent.Tenant == "" && s.m.AuditTenant {
		foreign, args = `l."tenant_id" <> ?`, append(args, a.TenantID)
	}
	text := `SELECT l."id", l."occurred_at", l."action", l."actor_id", l."reason", l."changes", u."display_name", ` + foreign + `
		FROM ` + quote(table) + ` AS l LEFT JOIN ` + quote(s.m.Identity.Tables["users"]) + ` AS u ON u."id" = l."actor_id"
		WHERE l."entity" = ? AND l."entity_id" = ?`
	args = append(args, ent.Name, id)
	if ent.Tenant != "" {
		text += ` AND l."tenant_id" = ?`
		args = append(args, a.TenantID)
	}
	if before > 0 {
		text += ` AND l."id" < ?`
		args = append(args, before)
	}
	rows, err := s.db.QueryContext(ctx, text+` ORDER BY l."id" DESC LIMIT `+strconv.Itoa(limit), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []auditEntry
	for rows.Next() {
		var entry auditEntry
		var reason, changes, actor, actorID sql.NullString
		var foreign bool
		if err := rows.Scan(&entry.ID, &entry.At, &entry.Action, &actorID, &reason, &changes, &actor, &foreign); err != nil {
			return nil, err
		}
		if !foreign {
			entry.Reason, entry.Actor, entry.ActorID = reason.String, actor.String, actorID.String
		}
		if changes.Valid {
			json.Unmarshal([]byte(changes.String), &entry.Changes)
		}
		// An entry may be from before the field was protected.
		for name := range entry.Changes {
			if f := ent.field(name); f != nil && f.Redact {
				entry.Changes[name] = map[string]any{"redacted": true}
			}
		}
		out = append(out, entry)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// References: labels for display, choices for forms
// ---------------------------------------------------------------------------

// labelColumn is what a record is called to this actor: by the preferred field,
// by its usual name, or by its key when they may see neither.
func (s *Server) labelColumn(a *Actor, target *Entity, preferred string) string {
	for _, name := range []string{preferred, target.Display} {
		if f := target.field(name); f != nil && a.sees(f) {
			return f.Column
		}
	}
	return target.column(target.Key)
}

// labels resolves ids of referenced records to what the user should read.
// A label is part of the record that carries the reference, so it is bound by
// tenant only: whoever may see a ticket may see the name of its customer.
func (s *Server) labels(ctx context.Context, a *Actor, target *Entity, ids []string) (map[string]string, error) {
	out := map[string]string{}
	if len(ids) == 0 {
		return out, nil
	}
	q := newQuery()
	marks := make([]string, len(ids))
	for i, id := range ids {
		marks[i] = q.bind(id)
	}
	key := "t." + quote(target.column(target.Key))
	text := "SELECT " + key + ", t." + quote(s.labelColumn(a, target, "")) + " FROM " + quote(target.Table) + " AS t WHERE " + key + " IN (" + strings.Join(marks, ", ") + ")"
	if target.Tenant != "" {
		text += " AND t." + quote(target.Tenant) + " = " + q.bind(a.TenantID)
	}
	rows, err := s.rows(ctx, s.db, a, text, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, label any
		if err := rows.Scan(&id, &label); err != nil {
			return nil, err
		}
		out[fmt.Sprint(id)] = fmt.Sprint(label)
	}
	return out, rows.Err()
}

// userNames fills in the names of users of the actor's own workspace, keyed by id.
func (s *Server) userNames(ctx context.Context, a *Actor, names map[string]string) error {
	delete(names, "")
	if len(names) == 0 {
		return nil
	}
	q := newQuery()
	var marks []string
	for id := range names {
		marks = append(marks, q.bind(id))
	}
	rows, err := s.rows(ctx, s.db, a, `SELECT "id", "display_name" FROM `+quote(s.m.Identity.Tables["users"])+` WHERE "tenant_id" = `+q.bind(a.TenantID)+` AND "id" IN (`+strings.Join(marks, ", ")+`)`, q)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return err
		}
		names[id] = name
	}
	return rows.Err()
}

// lookupFilter bounds the records a reference may point at: what the actor
// may read through the lookup's action, or the whole tenant when there is none.
func (s *Server) lookupFilter(ctx context.Context, q *query, a *Actor, lk Lookup) (*Entity, string) {
	target := s.m.Entities[lk.Entity]
	if target == nil {
		return nil, "1 = 0"
	}
	if action := s.m.Actions[lk.Action]; action != nil {
		scopes, ok := s.allow(ctx, a, action.Auth)
		if !ok {
			return target, "1 = 0"
		}
		return target, s.rowFilter(q, a, target, "read", scopes)
	}
	if target.Tenant != "" {
		return target, "t." + quote(target.Tenant) + " = " + q.bind(a.TenantID)
	}
	return target, "1 = 1"
}

const maxChoices = 500

// choices lists the records a reference may point at, as many as fit in a
// form, and says whether there are more. The caller sees to it that what is stored is among them: withStored.
func (s *Server) choices(ctx context.Context, a *Actor, lk Lookup, selected string) (options []Option, more bool, err error) {
	q := newQuery()
	target, filter := s.lookupFilter(ctx, q, a, lk)
	if target == nil {
		return nil, false, nil
	}
	key := "t." + quote(target.column(target.Key))
	label := "t." + quote(s.labelColumn(a, target, lk.Label))
	if target.has("archivedAt") {
		filter += " AND (t." + quote(target.column("archivedAt")) + " IS NULL OR " + key + " = " + q.bind(selected) + ")"
	}
	text := "SELECT " + key + ", " + label + " FROM " + quote(target.Table) + " AS t WHERE " + filter + " ORDER BY " + label + " COLLATE NOCASE LIMIT " + strconv.Itoa(maxChoices+1)
	rows, err := s.rows(ctx, s.db, a, text, q)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, text any
		if err := rows.Scan(&id, &text); err != nil {
			return nil, false, err
		}
		if len(options) == maxChoices {
			more = true
			break
		}
		value := fmt.Sprint(id)
		options = append(options, Option{Value: value, Label: fmt.Sprint(text), Selected: value == selected})
	}
	return options, more, rows.Err()
}

// withStored puts what a record holds among the choices when it is not one of
// them: beyond the limit, or not the actor's to choose. A form without it would
// clear the reference when saved. Its name is shown as on the record's page.
func (s *Server) withStored(ctx context.Context, a *Actor, lk Lookup, options []Option, stored string) ([]Option, error) {
	if stored == "" || offers(options, stored) {
		return options, nil
	}
	label := stored
	if target := s.m.Entities[lk.Entity]; target != nil {
		names, err := s.labels(ctx, a, target, []string{stored})
		if err != nil {
			return nil, err
		}
		label = firstOf(names[stored], stored)
	}
	return append(options, Option{Value: stored, Label: label}), nil
}

func offers(options []Option, value string) bool {
	return slices.ContainsFunc(options, func(o Option) bool { return o.Value == value })
}

// mayReference reports whether the actor may point a reference at this record,
// and gives its key as the record has it: that is what a reference must hold
// for labels, filters and related lists to find it.
func (s *Server) mayReference(ctx context.Context, a *Actor, lk Lookup, id string) (key string, ok bool, err error) {
	q := newQuery()
	target, filter := s.lookupFilter(ctx, q, a, lk)
	if target == nil {
		return "", false, nil
	}
	text := "SELECT count(*) FROM " + quote(target.Table) + " AS t WHERE " + s.keyPredicate(q, target, id) + " AND " + filter
	args, err := s.args(a, text, q)
	if err != nil {
		return "", false, err
	}
	var n int
	if err := s.db.QueryRowContext(ctx, text, args...).Scan(&n); err != nil || n == 0 {
		return "", false, err
	}
	key, err = s.storedKey(ctx, s.db, a, target, id)
	return key, err == nil, err
}
