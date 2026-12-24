package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// Migrations between small schemas, written the way the generator writes them.
// tests/go-inside.test.ts copies this file into a generated application.

const identity = `
CREATE TABLE "sys_users" (
  "id" TEXT NOT NULL,
  CONSTRAINT "pk_sys_users" PRIMARY KEY ("id")
);
CREATE TABLE "sys_user_roles" (
  "user_id" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  CONSTRAINT "pk_sys_user_roles" PRIMARY KEY ("user_id", "role"),
  CONSTRAINT "ck_sys_user_roles_role" CHECK ("role" IN ('admin', 'agent', 'lead')),
  CONSTRAINT "fk_sys_user_roles_user_id" FOREIGN KEY ("user_id") REFERENCES "sys_users" ("id") ON DELETE CASCADE
);
CREATE TABLE "sys_schema_info" (
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  CONSTRAINT "pk_sys_schema_info" PRIMARY KEY ("key")
);
CREATE TABLE "sys_audit_log" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "entity" TEXT NOT NULL,
  CHECK (length("entity") <= 120)
);
CREATE TRIGGER "sys_audit_log_append_only" BEFORE UPDATE ON "sys_audit_log" BEGIN
  SELECT RAISE(ABORT, 'sys_audit_log is append-only');
END;
CREATE TRIGGER "sys_audit_log_no_delete" BEFORE DELETE ON "sys_audit_log" BEGIN
  SELECT RAISE(ABORT, 'sys_audit_log is append-only');
END;
`

const tickets = `
CREATE TABLE "tickets" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "body" TEXT,
  "priority" TEXT NOT NULL DEFAULT 'normal',
  "points" INTEGER,
  "parent_id" TEXT,
  CONSTRAINT "pk_tickets" PRIMARY KEY ("id"),
  CONSTRAINT "ck_tickets_priority_enum" CHECK ("priority" IN ('low', 'normal', 'it''s, (urgent)')),
  CHECK (length("subject") <= 20),
  CONSTRAINT "fk_tickets_parent_id" FOREIGN KEY ("tenant_id", "parent_id") REFERENCES "tickets" ("tenant_id", "id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "uq_tickets_tenant_id_id" ON "tickets" ("tenant_id", "id");
CREATE VIRTUAL TABLE "tickets_fts" USING fts5("subject", "body", content='tickets', content_rowid='rowid');
CREATE TRIGGER "tickets_fts_ai" AFTER INSERT ON "tickets" BEGIN
  INSERT INTO "tickets_fts" (rowid, "subject", "body") VALUES (new.rowid, new."subject", new."body");
END;
CREATE TRIGGER "tickets_fts_ad" AFTER DELETE ON "tickets" BEGIN
  INSERT INTO "tickets_fts" ("tickets_fts", rowid, "subject", "body") VALUES ('delete', old.rowid, old."subject", old."body");
END;
`

const rows = `
INSERT INTO "sys_users" VALUES ('u1'), ('u2');
INSERT INTO "sys_user_roles" VALUES ('u1', 'admin'), ('u2', 'agent'), ('u2', 'lead');
INSERT INTO "sys_audit_log" ("entity") VALUES ('A'), ('B'), ('C');
INSERT INTO "tickets" ("id", "tenant_id", "subject", "body", "priority", "points", "parent_id") VALUES
  ('gone', 't1', 'Deleted', NULL, 'low', NULL, NULL),
  ('a', 't1', 'Printer on fire', 'It burns', 'it''s, (urgent)', 3, NULL),
  ('b', 't1', 'Smoke', NULL, 'normal', NULL, 'a'),
  ('c', 't2', 'Printer jam', '05', 'low', 5, NULL);
DELETE FROM "tickets" WHERE "id" = 'gone';
`

func model(hash string) *Model {
	m := &Model{SchemaHash: hash}
	m.Identity.Tables = map[string]string{"schemaInfo": "sys_schema_info", "userRoles": "sys_user_roles"}
	return m
}

// created makes a database with the first schema and its rows. The newest audit
// row is gone, as after a purge, but its number has been used.
func created(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "app.db")
	schemaSQL = tickets + identity
	if err := prepareDatabase(context.Background(), path, model("v1"), true); err != nil {
		t.Fatal(err)
	}
	write(t, path, rows+`
		DROP TRIGGER "sys_audit_log_no_delete";
		DELETE FROM "sys_audit_log" WHERE "id" = 3;
		CREATE TRIGGER "sys_audit_log_no_delete" BEFORE DELETE ON "sys_audit_log" BEGIN
  SELECT RAISE(ABORT, 'sys_audit_log is append-only');
END;`)
	return path
}

func write(t *testing.T, path, text string) {
	t.Helper()
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(text); err != nil {
		t.Fatal(err)
	}
}

// read gives the rows of a query as text.
func read(t *testing.T, path, text string) string {
	t.Helper()
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(text)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	columns, _ := rows.Columns()
	var out []string
	for rows.Next() {
		values, into := make([]sql.NullString, len(columns)), make([]any, len(columns))
		for i := range values {
			into[i] = &values[i]
		}
		if err := rows.Scan(into...); err != nil {
			t.Fatal(err)
		}
		var line []string
		for _, v := range values {
			if v.Valid {
				line = append(line, v.String)
			} else {
				line = append(line, "NULL")
			}
		}
		out = append(out, strings.Join(line, "|"))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

func same(t *testing.T, what, got, want string) {
	t.Helper()
	if got != want {
		t.Errorf("%s:\n%s\nwant:\n%s", what, got, want)
	}
}

// changed is the first schema with parts replaced; each part must be there.
func changed(t *testing.T, pairs ...string) string {
	t.Helper()
	text := tickets + identity
	for i := 0; i < len(pairs); i += 2 {
		if !strings.Contains(text, pairs[i]) {
			t.Fatalf("the schema has no %s", pairs[i])
		}
		text = strings.Replace(text, pairs[i], pairs[i+1], 1)
	}
	return text
}

func migrate(path string, opts migrateOptions) ([]string, error) {
	var steps []string
	err := migrateDatabase(context.Background(), path, model("v2"), opts, func(step string) { steps = append(steps, step) })
	return steps, err
}

func everything(t *testing.T, path string) string {
	return read(t, path, `SELECT "sql" FROM sqlite_master ORDER BY "type", "name"`) + read(t, path, `SELECT rowid, * FROM "tickets"`) +
		read(t, path, `SELECT * FROM "sys_user_roles"`) + read(t, path, `SELECT * FROM "sys_schema_info"`) + read(t, path, `SELECT * FROM "sys_audit_log"`)
}

func backups(t *testing.T, path string) []string {
	files, err := filepath.Glob(path + ".*")
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestAddedThingsNeedNoDecision(t *testing.T) {
	path := created(t)
	before := everything(t, path)
	schemaSQL = changed(t,
		`"parent_id" TEXT,`, `"parent_id" TEXT,
  "channel" TEXT,
  "score" INTEGER NOT NULL DEFAULT 3,
  "seen_at" TEXT NOT NULL DEFAULT (strftime('%Y', 'now')),
  "shout" TEXT GENERATED ALWAYS AS (upper("subject")) STORED,`,
		`'low', 'normal'`, `'low', 'medium', 'normal'`,
		`'admin', 'agent'`, `'admin', 'agent', 'auditor'`,
		`<= 120`, `<= 100`,
	) + `
CREATE TABLE "labels" (
  "id" TEXT NOT NULL,
  CONSTRAINT "pk_labels" PRIMARY KEY ("id")
);
CREATE INDEX "idx_tickets_priority" ON "tickets" ("tenant_id", "priority");
CREATE VIRTUAL TABLE "tickets_more" USING fts5("body", content='tickets', content_rowid='rowid');
`
	dry, err := migrate(path, migrateOptions{dryRun: true})
	if err != nil {
		t.Fatal(err)
	}
	same(t, "after a dry run", everything(t, path), before)
	for _, step := range []string{"add table labels", "add column tickets.score", "add index idx_tickets_priority", "add full-text index tickets_more"} {
		if !slices.Contains(dry, step) {
			t.Errorf("the plan does not say %q: %q", step, dry)
		}
	}
	if err := prepareDatabase(context.Background(), path, model("v2"), true); err != nil {
		t.Fatal(err)
	}
	same(t, "tickets", read(t, path, `SELECT "id", "tenant_id", "body", "priority", "points", "parent_id", "channel", "score", "shout" FROM "tickets" ORDER BY "id"`),
		"a|t1|It burns|it's, (urgent)|3|NULL|NULL|3|PRINTER ON FIRE\nb|t1|NULL|normal|NULL|a|NULL|3|SMOKE\nc|t2|05|low|5|NULL|NULL|3|PRINTER JAM")
	const search = `SELECT t."id" FROM "tickets_fts" JOIN "tickets" t ON t.rowid = "tickets_fts".rowid WHERE "tickets_fts" MATCH 'printer' ORDER BY 1`
	same(t, "search", read(t, path, search), "a\nc")
	same(t, "the new search", read(t, path, `SELECT rowid = (SELECT rowid FROM "tickets" WHERE "id" = 'a') FROM "tickets_more" WHERE "tickets_more" MATCH 'burns'`), "1")
	same(t, "the hash", read(t, path, `SELECT "value" FROM "sys_schema_info"`), "v2")

	// The triggers are back, for the search and for the guard.
	write(t, path, `INSERT INTO "tickets" ("id", "tenant_id", "subject") VALUES ('d', 't2', 'New printer')`)
	same(t, "search after a write", read(t, path, search), "a\nc\nd")
	write(t, path, `INSERT INTO "sys_audit_log" ("entity") VALUES ('D')`)
	same(t, "a number is never given out twice", read(t, path, `SELECT "id" FROM "sys_audit_log"`), "1\n2\n4")
	db, _ := openDB(path)
	defer db.Close()
	if _, err := db.Exec(`UPDATE "sys_audit_log" SET "entity" = 'X'`); err == nil {
		t.Error("the audit log can be changed after the migration")
	}
	if _, err := db.Exec(`UPDATE "tickets" SET "parent_id" = 'a' WHERE "id" = 'c'`); err == nil {
		t.Error("a ticket can refer to another workspace's after the migration")
	}
	db.Close()

	// The backup is the whole database as it was, search included, and the old version accepts it.
	files := backups(t, path)
	if len(files) != 1 {
		t.Fatalf("one backup was expected: %v", files)
	}
	schemaSQL = tickets + identity
	if err := prepareDatabase(context.Background(), files[0], model("v1"), false); err != nil {
		t.Error(err)
	}
	same(t, "the backup", everything(t, files[0]), before)
	same(t, "search in the backup", read(t, files[0], search), "a\nc")
}

func TestOnlyTheTextDiffers(t *testing.T) {
	path := created(t)
	schemaSQL = "-- Another name, another version.\r\n" + strings.ReplaceAll(schemaSQL, "\n", "\r\n")
	if err := prepareDatabase(context.Background(), path, model("v2"), true); err != nil {
		t.Fatal(err)
	}
	same(t, "the hash", read(t, path, `SELECT "value" FROM "sys_schema_info"`), "v2")
	if files := backups(t, path); len(files) != 0 {
		t.Errorf("nothing changed, so nothing is backed up: %v", files)
	}
}

func TestRenames(t *testing.T) {
	path := created(t)
	text := changed(t,
		`"subject" TEXT NOT NULL`, `"title" TEXT NOT NULL`,
		`length("subject")`, `length("title")`,
		`it''s, (urgent)`, `high`,
		`'agent', 'lead'`, `'agent'`,
	)
	text = strings.NewReplacer(`"tickets`, `"cases`, `content='tickets'`, `content='cases'`, `"subject"`, `"title"`).Replace(text)
	schemaSQL = text

	_, err := migrate(path, migrateOptions{})
	if err == nil || !strings.Contains(err.Error(), "migrate -rename tickets=cases.") {
		t.Fatalf("the refusal should suggest the rename: %v", err)
	}
	if _, err = migrate(path, migrateOptions{renames: []string{"tickets=cases"}}); err == nil || !strings.Contains(err.Error(), "-rename tickets.subject=title.") {
		t.Fatalf("the refusal should suggest the column: %v", err)
	}
	if _, err := migrate(path, migrateOptions{renames: []string{"cases.priority.it's, (urgent)=high", "tickets.subject=title", "tickets=cases", "sys_user_roles.role.lead=agent"}}); err != nil {
		t.Fatal(err)
	}
	same(t, "cases", read(t, path, `SELECT "id", "title", "priority", "parent_id" FROM "cases" ORDER BY "id"`), "a|Printer on fire|high|NULL\nb|Smoke|normal|a\nc|Printer jam|low|NULL")
	same(t, "search", read(t, path, `SELECT "title" FROM "cases_fts" WHERE "cases_fts" MATCH 'smoke'`), "Smoke")
	same(t, "roles that became one", read(t, path, `SELECT * FROM "sys_user_roles" ORDER BY 1`), "u1|admin\nu2|agent")

	for _, wrong := range []string{"nothing", "tickets=nowhere", "cases.nothing=title", "cases.title=nothing", "nowhere.a=b"} {
		if _, err := migrate(path, migrateOptions{renames: []string{wrong}}); err == nil || !strings.Contains(err.Error(), "-rename "+wrong) {
			t.Errorf("-rename %s: %v", wrong, err)
		}
	}
}

func TestRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		schema []string
		says   []string
		loss   string // the tickets after accepting the loss; empty when that is not a way through
	}{
		"a dropped column": {
			[]string{"  \"points\" INTEGER,\n", ""},
			[]string{"tickets.points: the column is gone from this version, and 2 rows have a value in it.", "migrate -allow-data-loss"},
			"a|it's, (urgent)\nb|normal\nc|low",
		},
		"a required column": {
			[]string{`"points" INTEGER,`, "\"points\" INTEGER,\n  \"owner_id\" TEXT NOT NULL,"},
			[]string{"tickets.owner_id: the new column is required and has no default, and the table has 3 rows."}, "",
		},
		"a column that becomes required": {
			[]string{`"body" TEXT`, `"body" TEXT NOT NULL`},
			[]string{"tickets.body: the column becomes required, and 1 row has no value in it."}, "",
		},
		"a removed enum value": {
			[]string{`, 'it''s, (urgent)'`, ``},
			[]string{`tickets.priority: this version no longer has "it's, (urgent)" in 1 row.`, "migrate -rename tickets.priority.VALUE=NEW"}, "",
		},
		"a removed role": {
			[]string{`, 'lead'`, ``},
			[]string{`sys_user_roles.role: this version no longer has "lead" in 1 row.`},
			"a|it's, (urgent)\nb|normal\nc|low",
		},
		"a narrower limit": {
			[]string{`<= 20`, `<= 11`},
			[]string{`tickets.subject: 1 row breaks the new rule length("subject") <= 11.`}, "",
		},
		"another type": {
			[]string{`"body" TEXT`, `"body" INTEGER`},
			[]string{"tickets.body: the type changes from TEXT to INTEGER, and 2 values cannot be converted exactly, of which 1 is no number.", "accept the nearest value and leave what is no number empty: migrate -allow-data-loss."},
			"a|it's, (urgent)\nb|normal\nc|low",
		},
		"a new uniqueness": {
			[]string{`CREATE VIRTUAL TABLE`, "CREATE UNIQUE INDEX \"uq_tickets_tenant\" ON \"tickets\" (\"tenant_id\") WHERE \"priority\" <> 'low';\nCREATE VIRTUAL TABLE"},
			[]string{"tickets.tenant_id: the values must now be unique, and 2 rows share theirs with another."}, "",
		},
		"a reference that does not hold": {
			[]string{`CONSTRAINT "fk_tickets_parent_id"`, "CONSTRAINT \"fk_tickets_tenant_id\" FOREIGN KEY (\"tenant_id\") REFERENCES \"sys_users\" (\"id\") ON DELETE CASCADE,\n  CONSTRAINT \"fk_tickets_parent_id\""},
			[]string{"tickets: 3 rows refer to something in sys_users that does not exist there"}, "",
		},
	} {
		t.Run(name, func(t *testing.T) {
			path := created(t)
			before := everything(t, path)
			schemaSQL = changed(t, c.schema...)
			err := prepareDatabase(context.Background(), path, model("v2"), true)
			if err == nil {
				t.Fatal("it was not refused")
			}
			for _, text := range c.says {
				if !strings.Contains(err.Error(), text) {
					t.Errorf("the refusal does not say %q:\n%v", text, err)
				}
			}
			same(t, "after the refusal", everything(t, path), before)
			if files := backups(t, path); len(files) != 0 {
				t.Errorf("a refusal leaves nothing behind: %v", files)
			}
			_, err = migrate(path, migrateOptions{allowLoss: true})
			if (err == nil) != (c.loss != "") {
				t.Fatalf("with -allow-data-loss: %v", err)
			}
			if err == nil {
				same(t, "after the loss", read(t, path, `SELECT "id", "priority" FROM "tickets" ORDER BY "id"`), c.loss)
			} else {
				same(t, "after the second refusal", everything(t, path), before)
			}
			// Whatever happened, the version that fits can go on.
			if err != nil {
				schemaSQL = tickets + identity
				if err := prepareDatabase(context.Background(), path, model("v1"), false); err != nil {
					t.Error(err)
				}
			}
		})
	}
}

func TestDroppedTables(t *testing.T) {
	path := created(t)
	schemaSQL = identity
	_, err := migrate(path, migrateOptions{})
	if err == nil || !strings.Contains(err.Error(), "tickets: the table is gone from this version, and has 3 rows.") {
		t.Fatal(err)
	}
	if _, err := migrate(path, migrateOptions{allowLoss: true}); err != nil {
		t.Fatal(err)
	}
	same(t, "tables", read(t, path, `SELECT count(*) FROM sqlite_master WHERE "name" LIKE 'tickets%'`), "0")

	// An empty table holds nothing to lose.
	path = created(t)
	write(t, path, `DELETE FROM "tickets"`)
	schemaSQL = identity
	if err := prepareDatabase(context.Background(), path, model("v2"), true); err != nil {
		t.Fatal(err)
	}
}

// What no plan foresees stops the migration halfway, and everything is as it was.
func TestAFailureRollsBack(t *testing.T) {
	path := created(t)
	before := everything(t, path)
	schemaSQL = changed(t, `"parent_id" TEXT,`, "\"parent_id\" TEXT,\n  \"channel\" TEXT,") + `
CREATE TABLE "labels" (
  "id" TEXT NOT NULL,
  CONSTRAINT "pk_labels" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "uq_expression" ON "tickets" (lower("tenant_id"));
`
	_, err := migrate(path, migrateOptions{})
	if err == nil || !strings.Contains(err.Error(), "the migration was undone and the database is as it was") {
		t.Fatal(err)
	}
	same(t, "after the failure", everything(t, path), before)
	if files := backups(t, path); len(files) != 0 {
		t.Errorf("left behind: %v", files)
	}
}

func TestMissingValuesGetTheNewDefault(t *testing.T) {
	path := created(t)
	schemaSQL = changed(t, `"points" INTEGER`, `"points" REAL NOT NULL DEFAULT 1`)
	if _, err := migrate(path, migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "points", read(t, path, `SELECT "id", "points", typeof("points") FROM "tickets" ORDER BY "id"`), "a|3|real\nb|1|real\nc|5|real")
}

// A version that is still running has the database open; the new one does not pull it away.
func TestTheDatabaseIsInUse(t *testing.T) {
	path := created(t)
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	schemaSQL = changed(t, `<= 20`, `<= 200`)
	if _, err := migrate(path, migrateOptions{}); err == nil || !strings.Contains(err.Error(), "stop it first") {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO "tickets" ("id", "tenant_id", "subject") VALUES ('d', 't1', 'Still writing')`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if _, err := migrate(path, migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "tickets", read(t, path, `SELECT count(*) FROM "tickets"`), "4")
}

func TestBackup(t *testing.T) {
	path := created(t)
	open, err := openDB(path) // the application, running, with changes only in the -wal file
	if err != nil {
		t.Fatal(err)
	}
	defer open.Close()
	for i := range 50 {
		if _, err := open.Exec(`INSERT INTO "tickets" ("id", "tenant_id", "subject") VALUES (?, 't1', 'Late')`, fmt.Sprint("late", i)); err != nil {
			t.Fatal(err)
		}
	}
	db, err := openForMaintenance(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	file := filepath.Join(filepath.Dir(path), "copy.db")
	if err := backupInto(context.Background(), db, file); err != nil {
		t.Fatal(err)
	}
	same(t, "the copy", read(t, file, `SELECT count(*) FROM "tickets"`), "53")
	if err := backupInto(context.Background(), db, file); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Errorf("an existing file must not be replaced: %v", err)
	}
	if info, err := os.Stat(file); err != nil || (os.PathSeparator == '/' && info.Mode().Perm() != 0o600) {
		t.Errorf("the copy: %v %v", info, err)
	}
	// A backup that is cut short leaves no file that looks like one.
	stopped, cancel := context.WithCancel(context.Background())
	cancel()
	if err := backupInto(stopped, db, file+"2"); err == nil {
		t.Error("a backup that was cut short reported success")
	}
	names, _ := filepath.Glob(file + "?*")
	names = slices.DeleteFunc(names, func(name string) bool { return regexp.MustCompile(`-(wal|shm)$`).MatchString(name) })
	if len(names) != 0 {
		t.Errorf("left behind: %v", names)
	}
}
