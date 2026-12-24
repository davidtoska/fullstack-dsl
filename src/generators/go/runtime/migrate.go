package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"modernc.org/sqlite"
)

// Bringing an existing database to the schema of this version.
//
// There are no migration files. The target is the embedded schema.sql, run in
// memory; the starting point is the database as it is. What differs becomes a
// plan, and every table whose definition changed is rebuilt with its rows. A
// plan that would lose or invent anything is refused with a list of what to
// decide, before anything has been written.

type migrateOptions struct {
	renames   []string // table=new, table.column=new, table.column.value=new
	allowLoss bool     // give up removed tables and columns, roles that no longer exist, and what a new type cannot hold
	dryRun    bool
}

// problem is one thing a person has to decide.
type problem struct {
	where string // table or table.column
	what  string
	fix   string
}

type refusal struct{ problems []problem }

func (r *refusal) Error() string {
	var b strings.Builder
	b.WriteString("the database cannot be brought to this version's schema without a decision; nothing has been changed, and the previous version can still use it:")
	for _, p := range r.problems {
		fmt.Fprintf(&b, "\n  - %s: %s\n    %s", p.where, p.what, p.fix)
	}
	b.WriteString("\nGive every -rename and -allow-data-loss in one command. With -dry-run it only shows what it would do.")
	return b.String()
}

type dbColumn struct {
	name      string
	typ       string
	notNull   bool
	def       sql.NullString // the default, as an expression
	key       int            // position in the primary key, from 1
	generated bool
	reference bool   // holds the key of another row
	collation string // what its text is compared by
}

type dbTable struct {
	name    string
	sql     string
	columns []dbColumn
}

func (t *dbTable) column(name string) *dbColumn {
	for i := range t.columns {
		if t.columns[i].name == name {
			return &t.columns[i]
		}
	}
	return nil
}

// dbObject is an index, a trigger or a full-text table.
type dbObject struct{ kind, name, table, sql string }

type dbSchema struct {
	tables  []*dbTable
	objects []dbObject
}

func (s *dbSchema) table(name string) *dbTable {
	for _, t := range s.tables {
		if t.name == name {
			return t
		}
	}
	return nil
}

func (s *dbSchema) equal(other *dbSchema) bool {
	if len(s.tables) != len(other.tables) || len(s.objects) != len(other.objects) {
		return false
	}
	for _, t := range s.tables {
		if o := other.table(t.name); o == nil || o.sql != t.sql {
			return false
		}
	}
	for _, o := range s.objects {
		if !slices.Contains(other.objects, o) {
			return false
		}
	}
	return true
}

var ftsContent = regexp.MustCompile(`content='((?:[^']|'')*)'`)

func readSchema(ctx context.Context, db execer) (*dbSchema, error) {
	// A full-text table brings tables of its own, which come and go with it.
	rows, err := db.QueryContext(ctx, `
		SELECT m."type", m."name", m."tbl_name", m."sql", COALESCE(l."type", '')
		FROM sqlite_master AS m LEFT JOIN pragma_table_list AS l ON l."name" = m."name" AND l."schema" = 'main' AND m."type" = 'table'
		WHERE m."sql" IS NOT NULL AND m."name" NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY m.rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	s := &dbSchema{}
	for rows.Next() {
		var kind, name, table, text, storage string
		if err := rows.Scan(&kind, &name, &table, &text, &storage); err != nil {
			return nil, err
		}
		text = strings.ReplaceAll(text, "\r", "")
		switch {
		case storage == "shadow":
		case storage == "virtual":
			content := ""
			if match := ftsContent.FindStringSubmatch(text); match != nil {
				content = strings.ReplaceAll(match[1], "''", "'")
			}
			s.objects = append(s.objects, dbObject{"full-text index", name, content, text})
		case kind == "table":
			s.tables = append(s.tables, &dbTable{name: name, sql: text})
		default:
			s.objects = append(s.objects, dbObject{kind, name, table, text})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close() // the connection is needed again
	for _, t := range s.tables {
		if err := t.readColumns(ctx, db); err != nil {
			return nil, err
		}
		if err := t.readReferences(ctx, db); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (t *dbTable) readColumns(ctx context.Context, db execer) error {
	rows, err := db.QueryContext(ctx, `SELECT "name", "type", "notnull", "dflt_value", "pk", "hidden" FROM pragma_table_xinfo(?)`, t.name)
	if err != nil {
		return err
	}
	defer rows.Close()
	definitions := sqlParts(t.sql)
	for rows.Next() {
		var c dbColumn
		var hidden int
		if err := rows.Scan(&c.name, &c.typ, &c.notNull, &c.def, &c.key, &hidden); err != nil {
			return err
		}
		c.generated = hidden == 2 || hidden == 3
		c.collation = "BINARY"
		if slices.ContainsFunc(definitions, func(part string) bool {
			return strings.HasPrefix(part, quote(c.name)+" "+c.typ+" COLLATE NOCASE")
		}) {
			c.collation = "NOCASE"
		}
		t.columns = append(t.columns, c)
	}
	return rows.Err()
}

// readReferences marks the columns that hold the key of another row. In a key
// of two columns that is the last one; the first is the workspace.
func (t *dbTable) readReferences(ctx context.Context, db execer) error {
	rows, err := db.QueryContext(ctx, `SELECT "from" FROM pragma_foreign_key_list(?) AS f WHERE "seq" = (SELECT max("seq") FROM pragma_foreign_key_list(?) WHERE "id" = f."id")`, t.name, t.name)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return err
		}
		if c := t.column(name); c != nil {
			c.reference = true
		}
	}
	return rows.Err()
}

// targetSchema is what schema.sql describes, as the database itself reports it.
func targetSchema(ctx context.Context) (*dbSchema, error) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1) // every connection to :memory: is a database of its own
	if _, err := db.ExecContext(ctx, schemaSQL); err != nil {
		return nil, fmt.Errorf("schema.sql: %w", err)
	}
	return readSchema(ctx, db)
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

type rebuild struct {
	from, to *dbTable
	columns  []string // written in the new table; the others get their default
	values   []string // what goes into them, over the old table
	filter   string   // which rows are kept; empty is all of them
	merge    bool     // rows that become equal are kept once
}

type migration struct {
	from, to *dbSchema
	steps    []string // for people
	problems []problem
	create   []*dbTable
	drop     []*dbTable
	rebuild  []*rebuild
	fill     string // gives workspaces without a plan the first one; empty when there are none
	model    *Model
}

// renames, by the names of the new schema.
type renames struct {
	tables  map[string]string                         // new table -> old table
	columns map[string]map[string]string              // new table -> new column -> old column
	values  map[string]map[string][]map[string]string // new table -> new column -> {from, to}
}

func nested[V any](m map[string]map[string]V, key string) map[string]V {
	if m[key] == nil {
		m[key] = map[string]V{}
	}
	return m[key]
}

func readRenames(texts []string, from, to *dbSchema) (*renames, error) {
	r := &renames{map[string]string{}, map[string]map[string]string{}, map[string]map[string][]map[string]string{}}
	split := func(text string) ([]string, string, error) {
		left, right, ok := strings.Cut(text, "=")
		if !ok || left == "" || right == "" {
			return nil, "", fmt.Errorf("-rename %s: write table=new, table.column=new or table.column.value=new", text)
		}
		return strings.SplitN(left, ".", 3), right, nil
	}
	// Tables first, whatever the order given: the others may use either name of a table.
	for _, text := range texts {
		left, name, err := split(text)
		if err != nil {
			return nil, err
		}
		if len(left) > 1 {
			continue
		}
		switch {
		case from.table(left[0]) == nil:
			return nil, fmt.Errorf("-rename %s: the database has no table %s", text, left[0])
		case to.table(name) == nil:
			return nil, fmt.Errorf("-rename %s: this version has no table %s", text, name)
		case r.tables[name] != "" || (from.table(name) != nil && to.table(left[0]) != nil):
			return nil, fmt.Errorf("-rename %s: both tables exist before and after, or %s is given twice", text, name)
		}
		r.tables[name] = left[0]
	}
	for _, text := range texts {
		left, name, err := split(text)
		if err != nil {
			return nil, err
		}
		if len(left) == 1 {
			continue
		}
		target := left[0]
		for renamed, old := range r.tables {
			if old == target {
				target = renamed
			}
		}
		source := from.table(firstOf(r.tables[target], target))
		if source == nil || to.table(target) == nil {
			return nil, fmt.Errorf("-rename %s: there is no table %s both before and after", text, left[0])
		}
		if len(left) == 2 {
			switch {
			case source.column(left[1]) == nil:
				return nil, fmt.Errorf("-rename %s: %s has no column %s in the database", text, source.name, left[1])
			case to.table(target).column(name) == nil:
				return nil, fmt.Errorf("-rename %s: %s has no column %s in this version", text, target, name)
			case nested(r.columns, target)[name] != "" || source.column(name) != nil:
				return nil, fmt.Errorf("-rename %s: %s already gets its values from another column", text, name)
			}
			nested(r.columns, target)[name] = left[1]
		}
	}
	for _, text := range texts {
		left, value, _ := split(text)
		if len(left) != 3 {
			continue
		}
		target := left[0]
		for renamed, old := range r.tables {
			if old == target {
				target = renamed
			}
		}
		column := left[1]
		for renamed, old := range r.columns[target] {
			if old == column {
				column = renamed
			}
		}
		if to.table(target).column(column) == nil {
			return nil, fmt.Errorf("-rename %s: %s has no column %s in this version", text, target, left[1])
		}
		values := nested(r.values, target)
		values[column] = append(values[column], map[string]string{"from": left[2], "to": value})
	}
	return r, nil
}

func plural(n int64, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

func literal(text string) string { return "'" + strings.ReplaceAll(text, "'", "''") + "'" }

func count(ctx context.Context, db execer, text string) (int64, error) {
	var n int64
	err := db.QueryRowContext(ctx, text).Scan(&n)
	return n, err
}

// planMigration only reads.
func planMigration(ctx context.Context, db execer, m *Model, from, to *dbSchema, opts migrateOptions) (*migration, error) {
	names, err := readRenames(opts.renames, from, to)
	if err != nil {
		return nil, err
	}
	p := &migration{from: from, to: to, model: m}
	used := map[string]bool{}
	sources := map[string]*dbTable{}
	var added []string
	for _, t := range to.tables {
		source := from.table(names.tables[t.name])
		if source == nil && !slices.ContainsFunc(to.tables, func(o *dbTable) bool { return names.tables[o.name] == t.name }) {
			source = from.table(t.name)
		}
		if source == nil {
			added = append(added, t.name)
			continue
		}
		sources[t.name], used[source.name] = source, true
	}

	tenants := sources[m.Identity.Tables["tenants"]]
	if err := p.checkTenants(ctx, db, tenants, sources); err != nil {
		return nil, err
	}

	for _, t := range from.tables {
		if used[t.name] {
			continue
		}
		n, err := count(ctx, db, `SELECT count(*) FROM `+quote(t.name))
		if err != nil {
			return nil, err
		}
		if n > 0 && !opts.allowLoss {
			p.problems = append(p.problems, problem{t.name, "the table is gone from this version, and has " + plural(n, "row", "rows") + ".", lossHint(t.name, added, "table")})
		}
		p.drop = append(p.drop, t)
		p.steps = append(p.steps, fmt.Sprintf("remove table %s (%s)", t.name, plural(n, "row", "rows")))
	}
	for _, t := range to.tables {
		source := sources[t.name]
		if source == nil {
			p.create = append(p.create, t)
			p.steps = append(p.steps, "add table "+t.name)
			continue
		}
		rewrite := source.sql != t.sql || source.name != t.name || len(names.values[t.name]) > 0
		if !rewrite {
			// The same definition may now stand for decimals written another way.
			if rewrite, err = p.oddDecimals(ctx, db, source, t); err != nil {
				return nil, err
			}
		}
		if !rewrite && tenants != nil && t.column(tenantColumn) != nil && p.separates(t.name, tenantColumn) {
			// Neither does it say that the column held something else before.
			if rewrite, err = belongsNowhere(ctx, db, source, tenants); err != nil {
				return nil, err
			}
		}
		var r *rebuild
		if rewrite {
			if r, err = p.planTable(ctx, db, source, t, tenants, names, opts, t.name == m.Identity.Tables["userRoles"]); err != nil {
				return nil, err
			}
			p.rebuild = append(p.rebuild, r)
		}
		if err := p.checkUnique(ctx, db, source, t, r); err != nil {
			return nil, err
		}
	}
	// Without a plan there is no limit, and nobody can choose a plan afterwards.
	if len(m.Plans) > 0 && tenants != nil && tenants.column("plan") != nil {
		n, err := count(ctx, db, `SELECT count(*) FROM `+quote(tenants.name)+` AS t WHERE t."plan" IS NULL`)
		if err != nil {
			return nil, err
		}
		if n > 0 {
			p.fill = `UPDATE ` + quote(m.Identity.Tables["tenants"]) + ` SET "plan" = ` + literal(m.Plans[0].Key) + ` WHERE "plan" IS NULL`
			p.steps = append(p.steps, fmt.Sprintf("give %s without a plan the first one, %q", plural(n, "workspace", "workspaces"), m.Plans[0].Key))
		}
	}
	for _, o := range from.objects {
		if o.kind != "trigger" && !slices.Contains(to.objects, o) {
			p.steps = append(p.steps, "remove "+o.kind+" "+o.name)
		}
	}
	for _, o := range to.objects {
		if o.kind != "trigger" && !slices.Contains(from.objects, o) {
			p.steps = append(p.steps, "add "+o.kind+" "+o.name)
		}
	}
	return p, nil
}

func lossHint(old string, candidates []string, what string) string {
	hint := ""
	if len(candidates) == 1 {
		hint = fmt.Sprintf("If it was renamed: migrate -rename %s=%s. ", old, candidates[0])
	} else if len(candidates) > 1 {
		hint = fmt.Sprintf("If it was renamed: migrate -rename %s=NEW, where NEW is one of %s. ", old, strings.Join(candidates, ", "))
	}
	return hint + "To delete the " + what + " for good: migrate -allow-data-loss."
}

const tenantColumn = "tenant_id"

// holdsTenants reports whether a table says which workspace each row belongs
// to. A specification without workspaces may have a field of the same name.
func holdsTenants(ctx context.Context, db execer, t, tenants *dbTable) (bool, error) {
	if tenants == nil || t == tenants || t.column(tenantColumn) == nil {
		return false, nil
	}
	n, err := strangers(ctx, db, t, tenantColumn, tenants)
	return n == 0, err
}

// strangers counts the rows whose value in a column is not the id of a workspace.
func strangers(ctx context.Context, db execer, t *dbTable, column string, tenants *dbTable) (int64, error) {
	text := `SELECT count(*) FROM ` + quote(t.name) + ` AS t WHERE t.` + quote(column) + ` IS NOT NULL`
	if tenants != nil {
		text += ` AND t.` + quote(column) + ` NOT IN (SELECT w."id" FROM ` + quote(tenants.name) + ` AS w)`
	}
	return count(ctx, db, text)
}

// belongsNowhere reports whether a table has rows, and none of them holds the id of a workspace.
func belongsNowhere(ctx context.Context, db execer, t, tenants *dbTable) (bool, error) {
	total, err := count(ctx, db, `SELECT count(*) FROM `+quote(t.name))
	if err != nil || total == 0 {
		return false, err
	}
	n, err := strangers(ctx, db, t, tenantColumn, tenants)
	return n == total, err
}

// entity is what the specification says about a table; nil for the tables that sign-in and history need.
func (p *migration) entity(table string) *Entity {
	for _, ent := range p.model.Entities {
		if ent.Table == table {
			return ent
		}
	}
	return nil
}

// separates reports whether a column of the new schema says which workspace a row belongs to.
func (p *migration) separates(table, column string) bool {
	if column != tenantColumn {
		return false
	}
	ent := p.entity(table)
	return ent == nil || ent.Tenant != "" || ent.fieldByColumn(column) == nil
}

// Columns the application fills in itself, when an entity has the trait they
// come from. What a person wrote in another column is none of this.
var traitColumns = []string{"owner_id", "created_at", "created_by", "updated_at", "updated_by", "archived_at", "archived_by"}

// fromTrait reports whether a column of the new schema is one of those. A
// specification may declare a field of the same name itself.
func (p *migration) fromTrait(table, column string) bool {
	if !slices.Contains(traitColumns, column) {
		return false
	}
	ent := p.entity(table)
	if ent == nil {
		return false
	}
	f := ent.fieldByColumn(column)
	return f != nil && f.Origin != "declared"
}

// missingFix says what to do about a new required column in a table with rows.
func (p *migration) missingFix(table, column string) string {
	switch {
	case p.separates(table, column):
		shared := ""
		if p.entity(table) != nil {
			shared = ", or these records shared by all workspaces"
		}
		return "This version keeps the rows apart by workspace, and these belong to none. Keep a single organisation in the specification" + shared + ", or start this version with an empty database."
	case column == "owner_id" && p.fromTrait(table, column):
		return "The trait `owned` brings this field, and the rows have no owner. Leave the trait out, or start this version with an empty database."
	}
	return "Give the field a default in the specification, or make it optional until every row has a value."
}

// checkTenants refuses, whatever is allowed, to take the workspace off the rows
// of several: everyone would then see the records of all.
func (p *migration) checkTenants(ctx context.Context, db execer, tenants *dbTable, sources map[string]*dbTable) error {
	if tenants == nil {
		return nil
	}
	n, err := count(ctx, db, `SELECT count(*) FROM `+quote(tenants.name))
	if err != nil || n < 2 {
		return err
	}
	var tables []string
	for _, t := range p.to.tables {
		source := sources[t.name]
		if source == nil || t.column(tenantColumn) != nil {
			continue
		}
		holds, err := holdsTenants(ctx, db, source, tenants)
		if err != nil {
			return err
		}
		if !holds {
			continue
		}
		rows, err := count(ctx, db, `SELECT count(*) FROM `+quote(source.name))
		if err != nil {
			return err
		}
		if rows > 0 {
			tables = append(tables, source.name)
		}
	}
	if len(tables) > 0 {
		p.problems = append(p.problems, problem{strings.Join(tables, ", "),
			fmt.Sprintf("this version does not keep these records apart by workspace, and the database has %d workspaces; their records would be joined and visible to all of them.", n),
			"No flag allows this. Keep the workspaces in the specification, or start this version with an empty database."})
	}
	return nil
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

// Two functions the statements of a migration use, so that a decimal never
// passes through a float on its way from text to text.
func init() {
	sqlite.MustRegisterDeterministicScalarFunction("migrate_number", 3, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		typ, _ := args[1].(string)
		scale, _ := args[2].(int64)
		return convertNumber(args[0], typ, int(scale)), nil
	})
	sqlite.MustRegisterDeterministicScalarFunction("migrate_exact", 3, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		typ, _ := args[2].(string)
		if exactNumber(args[0], args[1], typ) {
			return int64(1), nil
		}
		return int64(0), nil
	})
}

var plainNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$`)

// numberText writes a stored value without an exponent. Text is left as it is.
func numberText(v driver.Value) string {
	switch v := v.(type) {
	case int64:
		return strconv.FormatInt(v, 10)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case string:
		return v
	}
	return ""
}

func numberOf(v driver.Value) *big.Rat {
	text := numberText(v)
	if !plainNumber.MatchString(text) {
		return nil
	}
	number, ok := new(big.Rat).SetString(text)
	if !ok {
		return nil
	}
	return number
}

// convertNumber gives the nearest value a column of the type can hold, and nil
// for what is no number. The type TEXT is a decimal, written the way
// decimalText writes it.
func convertNumber(v driver.Value, typ string, scale int) driver.Value {
	number := numberOf(v)
	if number == nil {
		return nil
	}
	switch typ {
	case "TEXT":
		text := number.FloatString(scale)
		if strings.Trim(text, "-0.") == "" {
			text = strings.TrimPrefix(text, "-")
		}
		return text
	case "INTEGER":
		whole, err := strconv.ParseInt(number.FloatString(0), 10, 64)
		if err != nil {
			return nil
		}
		return whole
	}
	if number.IsInt() && number.Num().IsInt64() && typ == "NUMERIC" {
		return number.Num().Int64()
	}
	near, _ := number.Float64()
	return near
}

// exactNumber reports whether nothing was lost. Text that was not a decimal
// before must read the same afterwards, apart from zeros that end a fraction:
// "05" may be a postal code. A float that becomes a decimal is read with the 15
// digits it is sure of: 0.30000000000000004 is how it writes a sum that is 0.3.
func exactNumber(before, after driver.Value, typ string) bool {
	if text, ok := before.(string); ok && typ != "TEXT" {
		if strings.Contains(text, ".") {
			text = strings.TrimSuffix(strings.TrimRight(text, "0"), ".")
		}
		return text == numberText(after)
	}
	a, b := numberOf(before), numberOf(after)
	if x, ok := before.(float64); ok && typ == "NUMERIC" {
		a, _ = new(big.Rat).SetString(strconv.FormatFloat(x, 'g', 15, 64)) // nil for infinity
	}
	return a != nil && b != nil && a.Cmp(b) == 0
}

// decimal is the field a column of a table holds, when it is a decimal.
func (p *migration) decimal(table, column string) *Field {
	if ent := p.entity(table); ent != nil {
		if f := ent.fieldByColumn(column); f != nil && f.Kind == "decimal" {
			return f
		}
	}
	return nil
}

// convertedDecimal rounds to the decimals of the field, and gives text or a
// number, as the column holds it.
func convertedDecimal(value, typ string, f *Field) string {
	converted := fmt.Sprintf("migrate_number(%s, 'TEXT', %d)", value, f.Scale)
	if typ != "TEXT" {
		converted = fmt.Sprintf("migrate_number(%s, %s, 0)", converted, literal(typ))
	}
	return converted
}

// oddDecimals reports whether a table whose definition stands holds decimals
// that are not written as this version writes them.
func (p *migration) oddDecimals(ctx context.Context, db execer, from, to *dbTable) (bool, error) {
	for _, c := range to.columns {
		f := p.decimal(to.name, c.name)
		if f == nil || c.generated {
			continue
		}
		value := quote(from.name) + "." + quote(c.name)
		n, err := count(ctx, db, `SELECT count(*) FROM `+quote(from.name)+` WHERE `+value+` IS NOT `+convertedDecimal(value, c.typ, f))
		if err != nil || n > 0 {
			return n > 0, err
		}
	}
	return false, nil
}

// staged selects the rows a table will hold, under its new column names.
func (r *rebuild) staged() string {
	list := make([]string, 0, len(r.to.columns))
	for _, c := range r.to.columns {
		if c.generated {
			continue
		}
		value := "NULL"
		if i := slices.Index(r.columns, c.name); i >= 0 {
			value = r.values[i]
		} else if c.def.Valid {
			value = "(" + c.def.String + ")"
		}
		if c.typ == "TEXT" { // compared as the new column will compare it
			value += " COLLATE " + c.collation
		}
		list = append(list, value+" AS "+quote(c.name))
	}
	return `SELECT ` + strings.Join(list, ", ") + ` FROM ` + quote(r.from.name)
}

func (p *migration) planTable(ctx context.Context, db execer, from, to, tenants *dbTable, names *renames, opts migrateOptions, roles bool) (*rebuild, error) {
	r := &rebuild{from: from, to: to, merge: roles}
	total, err := count(ctx, db, `SELECT count(*) FROM `+quote(from.name))
	if err != nil {
		return nil, err
	}
	refuse := func(column, what, fix string) {
		p.problems = append(p.problems, problem{to.name + "." + column, what, fix})
	}
	if from.name != to.name {
		p.steps = append(p.steps, fmt.Sprintf("rename table %s to %s", from.name, to.name))
	}
	steps := len(p.steps)

	taken := map[string]bool{}
	var added, removed []*dbColumn
	for i := range to.columns {
		c := &to.columns[i]
		if old := from.column(firstOf(names.columns[to.name][c.name], c.name)); old != nil {
			taken[old.name] = true
		} else {
			added = append(added, c)
		}
	}
	for i := range from.columns {
		if c := &from.columns[i]; !taken[c.name] && !c.generated {
			removed = append(removed, c)
		}
	}
	// A reference holds the key of another row, which other text never is.
	// Neither is it a workspace, or something the application fills in itself.
	workspaces := map[string]bool{} // removed columns that hold ids of workspaces, and nothing else
	mayBecome := func(old, c *dbColumn) bool {
		if p.separates(to.name, c.name) && !workspaces[old.name] || p.fromTrait(to.name, c.name) && !slices.Contains(traitColumns, old.name) {
			return false
		}
		return old.typ == c.typ && !c.generated && (old.reference || !c.reference)
	}
	// Always with the table's name: SQLite takes a quoted name it does not know for a text.
	source := func(c *dbColumn) string { return quote(from.name) + "." + quote(c.name) }
	tenanted, err := holdsTenants(ctx, db, from, tenants)
	if err != nil {
		return nil, err
	}

	for _, c := range removed {
		n, err := count(ctx, db, `SELECT count(*) FROM `+quote(from.name)+` WHERE `+source(c)+` IS NOT NULL`)
		if err != nil {
			return nil, err
		}
		other, err := strangers(ctx, db, from, c.name, tenants)
		if err != nil {
			return nil, err
		}
		workspaces[c.name] = n > 0 && other == 0
		// Which workspace the rows belong to says nothing when there is one, and checkTenants has refused when there are several.
		if n > 0 && !opts.allowLoss && !(tenanted && c.name == tenantColumn) {
			var candidates []string
			for _, other := range added {
				if mayBecome(c, other) {
					candidates = append(candidates, other.name)
				}
			}
			p.problems = append(p.problems, problem{from.name + "." + c.name, "the column is gone from this version, and " + plural(n, "row has", "rows have") + " a value in it.", lossHint(from.name+"."+c.name, candidates, "values")})
		}
		p.steps = append(p.steps, fmt.Sprintf("remove column %s.%s (%s)", from.name, c.name, plural(n, "value", "values")))
	}

	for i := range to.columns {
		c := &to.columns[i]
		if c.generated {
			continue
		}
		old := from.column(firstOf(names.columns[to.name][c.name], c.name))
		if old == nil {
			p.steps = append(p.steps, "add column "+to.name+"."+c.name)
			if c.notNull && !c.def.Valid && total > 0 {
				fix := p.missingFix(to.name, c.name)
				var candidates []string
				for _, other := range removed {
					if mayBecome(other, c) {
						candidates = append(candidates, other.name)
					}
				}
				if len(candidates) > 0 {
					fix += fmt.Sprintf(" If it is a column renamed: migrate -rename %s.%s=%s.", from.name, strings.Join(candidates, "|"), c.name)
				}
				refuse(c.name, "the new column is required and has no default, and the table has "+plural(total, "row", "rows")+".", fix)
			}
			continue
		}
		if old.name != c.name {
			p.steps = append(p.steps, fmt.Sprintf("rename column %s.%s to %s", to.name, old.name, c.name))
		}
		if p.separates(to.name, c.name) {
			n, err := strangers(ctx, db, from, old.name, tenants)
			if err != nil {
				return nil, err
			}
			// Some of them may be left from a workspace deleted by hand. When all are, the column was a field of another kind.
			if n > 0 && (old.name != c.name || tenants != nil && n == total) { // nobody could reach those rows
				fix := p.missingFix(to.name, c.name)
				if old.name != c.name {
					fix = "Leave that -rename out. " + fix
				}
				refuse(c.name, "the column says which workspace a row belongs to, and "+plural(n, "row has", "rows have")+" something in "+old.name+" that is no workspace.", fix)
			}
		}
		value := source(old)
		if mapped := names.values[to.name][c.name]; len(mapped) > 0 {
			whens := ""
			for _, v := range mapped {
				whens += " WHEN " + literal(v["from"]) + " THEN " + literal(v["to"])
				p.steps = append(p.steps, fmt.Sprintf("replace %q with %q in %s.%s", v["from"], v["to"], to.name, c.name))
			}
			value = "CASE " + value + whens + " ELSE " + value + " END"
		}
		decimal := p.decimal(to.name, c.name)
		switch {
		case decimal != nil || (old.typ != c.typ && slices.Contains([]string{"INTEGER", "REAL", "NUMERIC"}, c.typ)):
			if value, err = p.planNumber(ctx, db, from, to, old, c, value, decimal, opts); err != nil {
				return nil, err
			}
		case old.typ != c.typ:
			// A value is only converted when it reads the same afterwards.
			cast := "CAST(" + value + " AS " + c.typ + ")"
			n, err := count(ctx, db, `SELECT count(*) FROM (SELECT `+value+` AS v, `+cast+` AS w FROM `+quote(from.name)+`) WHERE v IS NOT NULL AND CASE WHEN typeof(v) IN ('integer', 'real') THEN w <> v ELSE CAST(w AS TEXT) <> v END`)
			if err != nil {
				return nil, err
			}
			if n > 0 && !opts.allowLoss {
				refuse(c.name, fmt.Sprintf("the type changes from %s to %s, and %s cannot be converted exactly.", old.typ, c.typ, plural(n, "value", "values")), "Change those rows with the previous version, or accept the nearest value: migrate -allow-data-loss.")
			}
			p.steps = append(p.steps, fmt.Sprintf("convert %s.%s from %s to %s", to.name, c.name, old.typ, c.typ))
			value = cast
		}
		if c.notNull && !old.notNull {
			n, err := count(ctx, db, `SELECT count(*) FROM `+quote(from.name)+` WHERE `+source(old)+` IS NULL`)
			if err != nil {
				return nil, err
			}
			switch {
			case n > 0 && c.def.Valid:
				value = "COALESCE(" + value + ", (" + c.def.String + "))"
				p.steps = append(p.steps, fmt.Sprintf("fill %s in %s.%s with the default", plural(n, "missing value", "missing values"), to.name, c.name))
			case n > 0:
				refuse(c.name, "the column becomes required, and "+plural(n, "row has", "rows have")+" no value in it.", "Fill them in with the previous version, or give the field a default in the specification.")
			}
		}
		r.columns, r.values = append(r.columns, c.name), append(r.values, value)
	}
	if err := p.checkRows(ctx, db, r, opts, roles); err != nil {
		return nil, err
	}
	if len(p.steps) == steps && from.name == to.name {
		p.steps = append(p.steps, "update the rules of "+to.name)
	}
	return r, nil
}

// planNumber gives what goes into a column of numbers that held something
// else, or into a decimal, which is always written with the decimals it has.
func (p *migration) planNumber(ctx context.Context, db execer, from, to *dbTable, old, c *dbColumn, value string, decimal *Field, opts migrateOptions) (string, error) {
	converted := fmt.Sprintf("migrate_number(%s, %s, 0)", value, literal(c.typ))
	if decimal != nil {
		converted = convertedDecimal(value, c.typ, decimal)
	}
	var odd, wrong, near int64
	err := db.QueryRowContext(ctx, `SELECT COALESCE(sum(v IS NOT w), 0), COALESCE(sum(v IS NOT NULL AND w IS NULL), 0), COALESCE(sum(v IS NOT NULL AND w IS NOT NULL AND NOT migrate_exact(v, w, `+literal(c.typ)+`)), 0)
		FROM (SELECT `+value+` AS v, `+converted+` AS w FROM `+quote(from.name)+`)`).Scan(&odd, &wrong, &near)
	if err != nil {
		return "", err
	}
	if lossy := wrong + near; lossy > 0 {
		change := fmt.Sprintf("the type changes from %s to %s", old.typ, c.typ)
		if old.typ == c.typ {
			change = "the column now holds a decimal with " + plural(int64(decimal.Scale), "decimal", "decimals")
		}
		what := fmt.Sprintf("%s, and %s cannot be converted exactly", change, plural(lossy, "value", "values"))
		if wrong > 0 {
			what += fmt.Sprintf(", of which %d %s no number", wrong, map[bool]string{true: "is", false: "are"}[wrong == 1])
		}
		where := problem{to.name + "." + c.name, what + ".", ""}
		switch {
		case wrong > 0 && c.notNull:
			// Nothing stands in for them: a 0 could not be told from a real one.
			where.fix = "Change those rows with the previous version. A required column cannot be left empty, so -allow-data-loss is no way through for what is no number."
			p.problems = append(p.problems, where)
		case !opts.allowLoss:
			var outcome []string
			if near > 0 {
				outcome = append(outcome, "accept the nearest value")
			}
			if wrong > 0 {
				outcome = append(outcome, "leave what is no number empty")
			}
			where.fix = "Change those rows with the previous version, or " + strings.Join(outcome, " and ") + ": migrate -allow-data-loss."
			p.problems = append(p.problems, where)
		}
	}
	step := fmt.Sprintf("convert %s.%s from %s to %s", to.name, c.name, old.typ, c.typ)
	if old.typ == c.typ {
		if odd == 0 {
			return value, nil
		}
		step = fmt.Sprintf("write %s in %s.%s with %s", plural(odd, "value", "values"), to.name, c.name, plural(int64(decimal.Scale), "decimal", "decimals"))
	}
	var notes []string
	if near > 0 {
		notes = append(notes, plural(near, "value gets", "values get")+" the nearest number")
	}
	if wrong > 0 {
		notes = append(notes, plural(wrong, "value is", "values are")+" no number and "+map[bool]string{true: "becomes", false: "become"}[wrong == 1]+" empty")
	}
	if len(notes) > 0 {
		step += " (" + strings.Join(notes, ", ") + ")"
	}
	p.steps = append(p.steps, step)
	return "CAST(" + converted + " AS " + c.typ + ")", nil // the cast gives it the column's affinity in comparisons
}

var (
	checkPattern  = regexp.MustCompile(`(?s)^(?:CONSTRAINT\s+"((?:[^"]|"")*)"\s+)?CHECK\s*\((.*)\)$`)
	keyPattern    = regexp.MustCompile(`^CONSTRAINT\s+"(?:[^"]|"")*"\s+PRIMARY KEY\s*\((.*)\)$`)
	quotedPattern = regexp.MustCompile(`'(?:[^']|'')*'|"((?:[^"]|"")*)"`)
)

// checkRows holds the rows against the limits, enum values and roles of the new table.
func (p *migration) checkRows(ctx context.Context, db execer, r *rebuild, opts migrateOptions, roles bool) error {
	var names, checks, sums []string
	for _, part := range sqlParts(r.to.sql) {
		if match := checkPattern.FindStringSubmatch(part); match != nil {
			names = append(names, match[1])
			checks = append(checks, match[2])
			sums = append(sums, "COALESCE(sum(NOT ("+match[2]+")), 0)") // a rule that comes to NULL holds
		}
	}
	if len(checks) == 0 {
		return nil
	}
	broken := make([]int64, len(checks))
	into := make([]any, len(checks))
	for i := range broken {
		into[i] = &broken[i]
	}
	if err := db.QueryRowContext(ctx, `SELECT `+strings.Join(sums, ", ")+` FROM (`+r.staged()+`)`).Scan(into...); err != nil {
		return err
	}
	for i, n := range broken {
		if n == 0 {
			continue
		}
		var columns []string
		for _, match := range quotedPattern.FindAllStringSubmatch(checks[i], -1) {
			if name := match[1]; name != "" && r.to.column(name) != nil && !slices.Contains(columns, name) {
				columns = append(columns, name)
			}
		}
		where := r.to.name
		if len(columns) > 0 {
			where += "." + strings.Join(columns, ", ")
		}
		// The values of an enum are the specification's own; anything else may be personal, and is only counted.
		if len(columns) != 1 || !strings.Contains(checks[i], " IN ('") {
			rule := checks[i]
			if own, ok := p.model.Checks[names[i]]; ok { // in the specification's own words
				rule = fmt.Sprintf("%q: %s", own.Message, rule)
			}
			p.problems = append(p.problems, problem{where, plural(n, "row breaks", "rows break") + " the new rule " + rule + ".", "Correct them with the previous version, or keep the wider rule in the specification."})
			continue
		}
		if roles && opts.allowLoss {
			r.filter = checks[i]
			p.steps = append(p.steps, fmt.Sprintf("take away %s that no longer exist", plural(n, "role", "roles")))
			continue
		}
		values, err := db.QueryContext(ctx, `SELECT `+quote(columns[0])+`, count(*) FROM (`+r.staged()+`) WHERE NOT (`+checks[i]+`) GROUP BY 1 ORDER BY 1`)
		if err != nil {
			return err
		}
		defer values.Close()
		var found []string
		for values.Next() {
			var value string
			var rows int64
			if err := values.Scan(&value, &rows); err != nil {
				return err
			}
			found = append(found, fmt.Sprintf("%q in %s", value, plural(rows, "row", "rows")))
		}
		if err := values.Err(); err != nil {
			return err
		}
		values.Close()
		fix := fmt.Sprintf("Say what replaces it: migrate -rename %s.VALUE=NEW. Or keep the value in the specification.", where)
		if roles {
			fix += " To take the role away from those members: migrate -allow-data-loss."
		}
		p.problems = append(p.problems, problem{where, "this version no longer has " + strings.Join(found, ", ") + ".", fix})
	}
	return nil
}

var indexPattern = regexp.MustCompile(`(?s)^CREATE UNIQUE INDEX "(?:[^"]|"")*" ON "(?:[^"]|"")*" \(((?:"(?:[^"]|"")*"(?:, )?)+)\)(?: WHERE (.*))?$`)

// checkUnique finds rows that would be equal where the new schema wants them to differ.
func (p *migration) checkUnique(ctx context.Context, db execer, from, to *dbTable, r *rebuild) error {
	rows := `SELECT * FROM ` + quote(from.name)
	if r != nil {
		rows = r.staged()
	}
	type rule struct{ columns, where string }
	var rules []rule
	if r != nil && !r.merge {
		for _, part := range sqlParts(to.sql) {
			if match := keyPattern.FindStringSubmatch(part); match != nil {
				rules = append(rules, rule{columns: match[1]})
			}
		}
	}
	for _, o := range p.to.objects {
		if o.kind != "index" || o.table != to.name || (r == nil && slices.Contains(p.from.objects, o)) {
			continue
		}
		if match := indexPattern.FindStringSubmatch(o.sql); match != nil && !slices.Contains(rules, rule{match[1], match[2]}) {
			rules = append(rules, rule{match[1], match[2]})
		}
	}
	for _, u := range rules {
		var set, columns []string
		for _, column := range quotedPattern.FindAllStringSubmatch(u.columns, -1) {
			columns = append(columns, column[1])
			set = append(set, column[0]+" IS NOT NULL")
		}
		if u.where != "" {
			set = append(set, "("+u.where+")")
		}
		n, err := count(ctx, db, `SELECT COALESCE(sum(n), 0) FROM (SELECT count(*) AS n FROM (`+rows+`) WHERE `+strings.Join(set, " AND ")+` GROUP BY `+u.columns+` HAVING count(*) > 1)`)
		if err != nil {
			return err
		}
		if n > 0 {
			p.problems = append(p.problems, problem{to.name + "." + strings.Join(columns, ", "), "the values must now be unique, and " + plural(n, "row shares", "rows share") + " theirs with another.", "Make them differ with the previous version, or leave the rule out of the specification."})
		}
	}
	return nil
}

// sqlParts gives what stands between the outer parentheses of a CREATE TABLE,
// split at the commas that separate columns and constraints.
func sqlParts(text string) []string {
	var parts []string
	var quoted byte
	depth, start := 0, 0
	for i := 0; i < len(text); i++ {
		c := text[i]
		switch {
		case quoted != 0:
			if c == quoted { // a doubled quote closes and opens again
				quoted = 0
			}
		case c == '\'' || c == '"':
			quoted = c
		case c == '(':
			if depth++; depth == 1 {
				start = i + 1
			}
		case c == ')':
			if depth--; depth == 0 {
				return append(parts, strings.TrimSpace(text[start:i]))
			}
		case c == ',' && depth == 1:
			parts = append(parts, strings.TrimSpace(text[start:i]))
			start = i + 1
		}
	}
	return parts
}

// ---------------------------------------------------------------------------
// Carrying it out
// ---------------------------------------------------------------------------

// apply rebuilds what differs. It runs inside one transaction on a connection
// with foreign keys off, and is only committed when the result is exactly the
// schema that was asked for and every reference still holds.
func (p *migration) apply(ctx context.Context, conn *sql.Conn) error {
	exec := func(text string) error {
		if _, err := conn.ExecContext(ctx, text); err != nil {
			return fmt.Errorf("%s: %w", strings.SplitN(text, "\n", 2)[0], err)
		}
		return nil
	}
	// Triggers would act on the copying, and may name tables that are briefly gone.
	touched := map[string]bool{}
	for _, t := range p.drop {
		touched[t.name] = true
	}
	for _, r := range p.rebuild {
		touched[r.from.name] = true
	}
	kept := func(o dbObject) bool {
		return o.kind != "trigger" && !touched[o.table] && slices.Contains(p.to.objects, o)
	}
	for _, kind := range []string{"trigger", "full-text index", "index"} {
		for _, o := range p.from.objects {
			if o.kind != kind || kept(o) {
				continue
			}
			word := map[string]string{"trigger": "TRIGGER", "full-text index": "TABLE", "index": "INDEX"}[kind]
			if err := exec(`DROP ` + word + ` ` + quote(o.name)); err != nil {
				return err
			}
		}
	}

	const building = "migrating__"
	for _, r := range p.rebuild {
		if err := p.copyRows(ctx, conn, r, building+r.to.name); err != nil {
			return err
		}
	}
	for _, t := range p.drop {
		if err := exec(`DROP TABLE ` + quote(t.name)); err != nil {
			return err
		}
	}
	for _, r := range p.rebuild {
		if err := exec(`DROP TABLE ` + quote(r.from.name)); err != nil {
			return err
		}
	}
	for _, r := range p.rebuild {
		if err := exec(`ALTER TABLE ` + quote(building+r.to.name) + ` RENAME TO ` + quote(r.to.name)); err != nil {
			return err
		}
	}
	for _, t := range p.create {
		if err := exec(t.sql); err != nil {
			return err
		}
	}
	if p.fill != "" {
		if err := exec(p.fill); err != nil {
			return err
		}
	}
	for _, o := range p.to.objects {
		if slices.ContainsFunc(p.from.objects, func(old dbObject) bool { return old == o && kept(old) }) {
			continue
		}
		if err := exec(o.sql); err != nil {
			return err
		}
		if o.kind == "full-text index" {
			if err := exec(`INSERT INTO ` + quote(o.name) + ` (` + quote(o.name) + `) VALUES ('rebuild')`); err != nil {
				return err
			}
		}
	}

	if err := checkReferences(ctx, conn); err != nil {
		return err
	}
	result, err := readSchema(ctx, conn)
	if err != nil {
		return err
	}
	if !result.equal(p.to) {
		return errors.New("the migrated database does not have the schema that was asked for")
	}
	return nil
}

func (p *migration) copyRows(ctx context.Context, conn *sql.Conn, r *rebuild, name string) error {
	fail := func(err error) error { return fmt.Errorf("rebuilding %s: %w", r.to.name, err) }
	// schema.sql quotes every name, so this is how each definition begins.
	text, ok := strings.CutPrefix(r.to.sql, "CREATE TABLE "+quote(r.to.name))
	if !ok {
		return fail(errors.New("unexpected definition"))
	}
	if _, err := conn.ExecContext(ctx, "CREATE TABLE "+quote(name)+text); err != nil {
		return fail(err)
	}
	columns := make([]string, len(r.columns))
	for i, c := range r.columns {
		columns[i] = quote(c)
	}
	list := strings.Join(columns, ", ")
	verb := "INSERT INTO "
	if r.merge {
		verb = "INSERT OR IGNORE INTO "
	}
	copying := verb + quote(name) + ` (` + list + `) SELECT ` + strings.Join(r.values, ", ") + ` FROM ` + quote(r.from.name) + ` ORDER BY rowid`
	if r.filter != "" {
		copying = verb + quote(name) + ` (` + list + `) SELECT ` + list + ` FROM (` + r.staged() + `) WHERE ` + r.filter
	}
	if len(columns) > 0 {
		if _, err := conn.ExecContext(ctx, copying); err != nil {
			return fail(err)
		}
	}
	if !r.merge {
		lost, err := count(ctx, conn, `SELECT (SELECT count(*) FROM `+quote(r.from.name)+`) - (SELECT count(*) FROM `+quote(name)+`)`)
		if err != nil {
			return fail(err)
		}
		if lost != 0 {
			return fail(fmt.Errorf("%d rows were not copied", lost))
		}
	}
	// A number once given out is never given out again, also when its row is gone.
	if strings.Contains(r.from.sql, "PRIMARY KEY AUTOINCREMENT") && strings.Contains(r.to.sql, "PRIMARY KEY AUTOINCREMENT") {
		if _, err := conn.ExecContext(ctx, `DELETE FROM sqlite_sequence WHERE name = ?`, name); err != nil {
			return fail(err)
		}
		if _, err := conn.ExecContext(ctx, `INSERT INTO sqlite_sequence (name, seq) SELECT ?, seq FROM sqlite_sequence WHERE name = ?`, name, r.from.name); err != nil {
			return fail(err)
		}
	}
	return nil
}

// checkReferences finds what no plan can see beforehand: rows that a reference new in this version does not fit.
func checkReferences(ctx context.Context, conn *sql.Conn) error {
	rows, err := conn.QueryContext(ctx, `SELECT "table", "parent", count(DISTINCT "rowid") FROM pragma_foreign_key_check GROUP BY 1, 2 ORDER BY 1, 2`)
	if err != nil {
		return err
	}
	defer rows.Close()
	r := &refusal{}
	for rows.Next() {
		var table, parent string
		var n int64
		if err := rows.Scan(&table, &parent, &n); err != nil {
			return err
		}
		r.problems = append(r.problems, problem{table, plural(n, "row refers", "rows refer") + " to something in " + parent + " that does not exist there, or belongs to another workspace.", "Correct them with the previous version, or, if the column was renamed to a reference, leave that -rename out and give the values up with -allow-data-loss."})
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(r.problems) > 0 {
		return r
	}
	return nil
}

// migrateDatabase brings an existing database to this version's schema, and
// says what it did. It has the database to itself while it writes.
func migrateDatabase(ctx context.Context, path string, m *Model, opts migrateOptions, say func(string)) error {
	db, err := openForMaintenance(path)
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	// What is read from here to the end of the plan is the database at one moment.
	if _, err := conn.ExecContext(ctx, `BEGIN`); err != nil {
		return err
	}
	from, err := readSchema(ctx, conn)
	if err != nil {
		return err
	}
	to, err := targetSchema(ctx)
	if err != nil {
		return err
	}
	info := m.Identity.Tables["schemaInfo"]
	if from.table(info) == nil {
		return errors.New("the database was not created by this application")
	}

	// This plan shows what there is to decide while the previous version still
	// runs. The one that is carried out is made again with the database locked.
	p, err := planMigration(ctx, conn, m, from, to, opts)
	if err != nil {
		return err
	}
	if len(p.problems) > 0 {
		return &refusal{p.problems}
	}
	if _, err := conn.ExecContext(ctx, `ROLLBACK`); err != nil {
		return err
	}
	if from.equal(to) && len(p.steps) == 0 {
		say("the database already has this version's schema")
		if opts.dryRun {
			return nil
		}
		return storeHash(ctx, conn, m) // the text differed, or an earlier version made the hash another way
	}
	if opts.dryRun {
		for _, step := range p.steps {
			say(step)
		}
		return nil
	}

	return carryOut(ctx, conn, path, m, from, to, opts, say)
}

func storeHash(ctx context.Context, db execer, m *Model) error {
	_, err := db.ExecContext(ctx, `INSERT INTO `+quote(m.Identity.Tables["schemaInfo"])+` ("key", "value") VALUES ('schema_hash', ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, m.SchemaHash)
	return err
}

// carryOut locks the database, plans again and migrates. Another program may
// have written, or migrated, since from was read.
func carryOut(ctx context.Context, conn *sql.Conn, path string, m *Model, from, to *dbSchema, opts migrateOptions, say func(string)) error {
	// Leaving WAL mode needs every other connection gone, so this is also how
	// an earlier version that is still running is noticed. The next ordinary
	// start goes back to WAL. The lock is taken before it is made to last: two
	// migrations that both kept the right to read would wait for each other.
	if _, err := conn.ExecContext(ctx, `BEGIN EXCLUSIVE; PRAGMA locking_mode = EXCLUSIVE; COMMIT; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; COMMIT`); err != nil {
		return fmt.Errorf("the database is in use, probably by the version that is still running; stop it first: %w", err)
	}
	locked, err := readSchema(ctx, conn)
	if err != nil {
		return err
	}
	if !locked.equal(from) {
		return errors.New("the database was changed meanwhile, probably by another migration; run the command again")
	}
	p, err := planMigration(ctx, conn, m, locked, to, opts)
	if err != nil {
		return err
	}
	if len(p.problems) > 0 {
		return &refusal{p.problems}
	}
	for _, step := range p.steps {
		say(step)
	}
	backup := fmt.Sprintf("%s.before-%s.bak", path, time.Now().UTC().Format("20060102T150405.000Z"))
	if err := backupInto(ctx, conn, backup); err != nil {
		return fmt.Errorf("no backup could be taken, so nothing has been changed: %w", err)
	}

	if _, err := conn.ExecContext(ctx, `BEGIN EXCLUSIVE`); err != nil {
		return err
	}
	err = p.apply(ctx, conn)
	if err == nil {
		err = storeHash(ctx, conn, m)
	}
	if err == nil {
		_, err = conn.ExecContext(ctx, `COMMIT`)
	}
	if err != nil {
		conn.ExecContext(context.WithoutCancel(ctx), `ROLLBACK`)
		os.Remove(backup) // the database is still what the backup holds
		var refused *refusal
		if errors.As(err, &refused) {
			return err
		}
		return fmt.Errorf("the migration was undone and the database is as it was: %w", err)
	}
	say("the database as it was is kept in " + backup)
	return nil
}

// openForMaintenance opens an existing database without changing how it is
// kept: one connection, foreign keys off.
func openForMaintenance(path string) (*sql.DB, error) {
	if _, err := os.Stat(path); err != nil {
		return nil, fmt.Errorf("there is no database to work on: %w", err)
	}
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(5000)&_pragma=foreign_keys(0)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

// backupInto writes a complete copy, also while others use the database. The
// copy gets its name only when it is whole and has been checked, so a file
// under that name can be trusted. An existing file is never replaced.
func backupInto(ctx context.Context, db execer, file string) error {
	if _, err := os.Lstat(file); err == nil {
		return fmt.Errorf("%s already exists", file)
	}
	// Readable by the owner alone: it holds password hashes.
	unfinished, err := os.CreateTemp(filepath.Dir(file), filepath.Base(file)+".unfinished-*")
	if err != nil {
		return err
	}
	unfinished.Close()
	defer os.Remove(unfinished.Name())
	if _, err := db.ExecContext(ctx, `VACUUM INTO ?`, unfinished.Name()); err != nil {
		return err
	}
	if err := checkDatabase(ctx, unfinished.Name()); err != nil {
		return err
	}
	// SQLite leaves the copy to the system to write out; a backup should survive losing power.
	f, err := os.OpenFile(unfinished.Name(), os.O_RDWR, 0)
	if err != nil {
		return err
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	return os.Rename(unfinished.Name(), file)
}

func checkDatabase(ctx context.Context, path string) error {
	db, err := openForMaintenance(path)
	if err != nil {
		return err
	}
	defer db.Close()
	var result string
	if err := db.QueryRowContext(ctx, `PRAGMA integrity_check(1)`).Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return fmt.Errorf("the copy is damaged: %s", result)
	}
	return nil
}
