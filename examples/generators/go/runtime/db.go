package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// sqlNow is how every timestamp is written, matching the schema's own defaults.
const sqlNow = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"

const timeLayout = "2006-01-02T15:04:05.000Z"

func openDB(path string) (*sql.DB, error) {
	// Foreign keys are off by default in SQLite, and tenant isolation rests on them.
	dsn := path + "?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// prepareDatabase creates the schema in an empty database, and brings one made
// by another version to this version's schema. With migrate false it leaves
// the latter alone and says what is wrong.
func prepareDatabase(ctx context.Context, path string, m *Model, migrate bool) error {
	// Readable by the owner alone, since it holds password hashes. SQLite gives its -wal and -shm files the same mode.
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return fmt.Errorf("the database file cannot be opened: %w", err)
	}
	file.Close()

	have, err := schemaHash(ctx, path, m)
	if err != nil || have == m.SchemaHash {
		return err
	}
	if !migrate {
		return errors.New("the database has the schema of another version; start this version on it first, or run its migrate command")
	}
	return migrateDatabase(ctx, path, m, migrateOptions{}, func(step string) { slog.Info("migration: " + step) })
}

// schemaHash is the stored hash of the schema the database has, after creating the schema if there was none.
func schemaHash(ctx context.Context, path string, m *Model) (string, error) {
	db, err := openDB(path)
	if err != nil {
		return "", err
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil) // takes the write lock, so two programs cannot both find it empty
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	info := quote(m.Identity.Tables["schemaInfo"])
	tables, err := count(ctx, tx, `SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite~_%' ESCAPE '~'`)
	if err != nil {
		return "", err
	}
	if tables == 0 {
		if _, err := tx.ExecContext(ctx, schemaSQL); err != nil {
			return "", fmt.Errorf("creating schema: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO `+info+` ("key", "value") VALUES ('schema_hash', ?)`, m.SchemaHash); err != nil {
			return "", err
		}
		return m.SchemaHash, tx.Commit()
	}
	var have string
	if err := tx.QueryRowContext(ctx, `SELECT "value" FROM `+info+` WHERE "key" = 'schema_hash'`).Scan(&have); err != nil {
		return "", fmt.Errorf("the database was not created by this application: %w", err)
	}
	return have, nil
}

func quote(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }

// newID returns a UUIDv7: time-ordered, so new rows land at the end of the index.
func newID() string {
	var b [16]byte
	ms := uint64(time.Now().UnixMilli())
	b[0], b[1], b[2], b[3], b[4], b[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
	if _, err := rand.Read(b[6:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// query collects the values of a statement under generated parameter names, so
// user input never becomes part of the SQL text.
type query struct {
	args map[string]any
	n    int
}

func newQuery() *query { return &query{args: map[string]any{}} }

func (q *query) bind(v any) string {
	q.n++
	name := fmt.Sprintf("p%d", q.n)
	q.args[name] = v
	return ":" + name
}

// set binds a value under a fixed name, for parameters that compiled expressions refer to.
func (q *query) set(name string, v any) { q.args[name] = v }

var paramPattern = regexp.MustCompile(`'(?:[^']|'')*'|"(?:[^"]|"")*"|:([A-Za-z_][A-Za-z0-9_]*)`)

// args resolves every named parameter in the statement: values bound on the
// query first, then the request context (who the actor is and what they hold).
func (s *Server) args(a *Actor, text string, q *query) ([]any, error) {
	seen := map[string]bool{}
	var out []any
	for _, match := range paramPattern.FindAllStringSubmatch(text, -1) {
		name := match[1]
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		if q != nil {
			if v, ok := q.args[name]; ok {
				out = append(out, sql.Named(name, v))
				continue
			}
		}
		v, ok := s.contextValue(a, name)
		if !ok {
			return nil, fmt.Errorf("statement uses parameter :%s, which nothing provides", name)
		}
		out = append(out, sql.Named(name, v))
	}
	return out, nil
}

type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func (s *Server) exec(ctx context.Context, db execer, a *Actor, text string, q *query) (int64, error) {
	args, err := s.args(a, text, q)
	if err != nil {
		return 0, err
	}
	res, err := db.ExecContext(ctx, text, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *Server) rows(ctx context.Context, db execer, a *Actor, text string, q *query) (*sql.Rows, error) {
	args, err := s.args(a, text, q)
	if err != nil {
		return nil, err
	}
	return db.QueryContext(ctx, text, args...)
}

// truth evaluates a compiled boolean expression that reads nothing but the request context.
func (s *Server) truth(ctx context.Context, a *Actor, expr string, q *query) (bool, error) {
	text := "SELECT COALESCE((" + expr + "), 0)"
	args, err := s.args(a, text, q)
	if err != nil {
		return false, err
	}
	var v int64
	if err := s.db.QueryRowContext(ctx, text, args...).Scan(&v); err != nil {
		return false, err
	}
	return v != 0, nil
}

// A writeError is a rejected write that the user can do something about.
type writeError struct {
	Field   string // empty when the problem is not tied to one field
	Message string
	Code    string // stable name of the problem, for the API
	Status  int    // what the API answers with; 422 when not set
}

func (e *writeError) Error() string { return e.Message }

var (
	errNotFound  = errors.New("not found")
	errForbidden = errors.New("forbidden")
	errConflict  = errors.New("conflict")
)

// explain turns a constraint violation into a message for the form. The
// database is the last line of defence for every rule in the specification;
// this is what makes its refusals readable.
func (s *Server) explain(err error, ent *Entity) error {
	text := err.Error()
	if i := strings.Index(text, "UNIQUE constraint failed: "); i >= 0 {
		cols := strings.Split(strings.TrimSpace(strings.SplitN(text[i+len("UNIQUE constraint failed: "):], " (", 2)[0]), ", ")
		last := cols[len(cols)-1]
		if dot := strings.LastIndex(last, "."); dot >= 0 {
			last = last[dot+1:]
		}
		if f := ent.fieldByColumn(last); f != nil {
			return &writeError{Field: f.Name, Message: s.m.msg("error.unique"), Code: "unique"}
		}
		return &writeError{Message: s.m.msg("error.unique"), Code: "unique"}
	}
	if i := strings.Index(text, "CHECK constraint failed: "); i >= 0 {
		name := strings.TrimSpace(strings.SplitN(text[i+len("CHECK constraint failed: "):], " (", 2)[0])
		if check, ok := s.m.Checks[name]; ok {
			return &writeError{Field: check.Field, Message: check.Message, Code: check.Code}
		}
		return &writeError{Message: s.m.msg("error.invalid")}
	}
	if i := strings.Index(text, "NOT NULL constraint failed: "); i >= 0 {
		col := strings.TrimSpace(strings.SplitN(text[i+len("NOT NULL constraint failed: "):], " (", 2)[0])
		if dot := strings.LastIndex(col, "."); dot >= 0 {
			col = col[dot+1:]
		}
		if f := ent.fieldByColumn(col); f != nil {
			return &writeError{Field: f.Name, Message: s.m.msg("error.required"), Code: "required"}
		}
	}
	if strings.Contains(text, "FOREIGN KEY constraint failed") {
		return &writeError{Message: s.m.msg("error.reference"), Code: "reference"}
	}
	return err
}
