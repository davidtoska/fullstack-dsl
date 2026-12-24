package main

import (
	"context"
	"slices"
	"strings"
	"testing"
)

// Migrations of other shapes than the tickets in migrate_test.go: workspaces,
// plans, decimals, keys, and two programs at once. Each case writes the schema
// before and after by hand.

const info = `
CREATE TABLE "sys_schema_info" (
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  CONSTRAINT "pk_sys_schema_info" PRIMARY KEY ("key")
);
`

const tenants = `
CREATE TABLE "sys_tenants" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "plan" TEXT,
  CONSTRAINT "pk_sys_tenants" PRIMARY KEY ("id")
);
`

func table(name string, lines ...string) string {
	return "\nCREATE TABLE \"" + name + "\" (\n  " + strings.Join(lines, ",\n  ") + "\n);"
}

// from makes a database with a schema and rows of its own.
func from(t *testing.T, schema, rows string) string {
	t.Helper()
	path := t.TempDir() + "/app.db"
	schemaSQL = info + schema
	if err := prepareDatabase(context.Background(), path, model("v1"), true); err != nil {
		t.Fatal(err)
	}
	write(t, path, rows)
	return path
}

// searched gives the full-text index of a table, with what keeps it up to date.
func searched(table, column string) string {
	text := `
CREATE VIRTUAL TABLE "T_fts" USING fts5("C", content='T', content_rowid='rowid');
CREATE TRIGGER "T_fts_ai" AFTER INSERT ON "T" BEGIN
  INSERT INTO "T_fts" (rowid, "C") VALUES (new.rowid, new."C");
END;
CREATE TRIGGER "T_fts_ad" AFTER DELETE ON "T" BEGIN
  INSERT INTO "T_fts" ("T_fts", rowid, "C") VALUES ('delete', old.rowid, old."C");
END;
CREATE TRIGGER "T_fts_au" AFTER UPDATE ON "T" BEGIN
  INSERT INTO "T_fts" ("T_fts", rowid, "C") VALUES ('delete', old.rowid, old."C");
  INSERT INTO "T_fts" (rowid, "C") VALUES (new.rowid, new."C");
END;`
	return strings.NewReplacer(`"T`, `"`+table, `'T'`, `'`+table+`'`, `"C"`, `"`+column+`"`).Replace(text)
}

// stillSearched reports whether the index holds the rows there are, finds one
// of them by a word, and follows when that row is changed.
func stillSearched(t *testing.T, path, table, column, word string) {
	t.Helper()
	// With the 1, the index is held against the table and not only against itself.
	write(t, path, `INSERT INTO "`+table+`_fts" ("`+table+`_fts", rank) VALUES ('integrity-check', 1)`)
	found := `SELECT i."` + column + `" FROM "` + table + `_fts" AS f JOIN "` + table + `" AS i ON i.rowid = f.rowid WHERE f."` + table + `_fts" MATCH `
	same(t, "found by "+word, read(t, path, found+literal(word)), word)
	write(t, path, `UPDATE "`+table+`" SET "`+column+`" = 'Changed' WHERE "`+column+`" = `+literal(word))
	same(t, "found by the old word", read(t, path, found+literal(word)), "")
	same(t, "found by the new word", read(t, path, found+`'changed'`), "Changed")
	write(t, path, `UPDATE "`+table+`" SET "`+column+`" = `+literal(word)+` WHERE "`+column+`" = 'Changed'`)
}

func shaped(plans []Plan, fields ...*Field) *Model {
	m := model("v2")
	m.Identity.Tables["tenants"] = "sys_tenants"
	m.Plans = plans
	m.Entities = map[string]*Entity{"Item": {Name: "Item", Table: "items", Fields: fields}}
	return m
}

func migrateTo(path, schema string, m *Model, opts migrateOptions) ([]string, error) {
	schemaSQL = info + schema
	var steps []string
	err := migrateDatabase(context.Background(), path, m, opts, func(step string) { steps = append(steps, step) })
	return steps, err
}

func refused(t *testing.T, err error, says ...string) {
	t.Helper()
	if err == nil {
		t.Fatal("it was not refused")
	}
	for _, text := range says {
		if !strings.Contains(err.Error(), text) {
			t.Errorf("the refusal does not say %q:\n%v", text, err)
		}
	}
}

func stepped(t *testing.T, steps []string, want ...string) {
	t.Helper()
	for _, step := range want {
		if !slices.Contains(steps, step) {
			t.Errorf("the steps do not say %q: %q", step, steps)
		}
	}
}

// meanwhile lets another program write between the reading of the schema and the lock.
func meanwhile(t *testing.T, path, text, schema string, opts migrateOptions) error {
	t.Helper()
	ctx := context.Background()
	db, err := openForMaintenance(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	before, err := readSchema(ctx, conn)
	if err != nil {
		t.Fatal(err)
	}
	write(t, path, text)
	schemaSQL = info + schema
	to, err := targetSchema(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return carryOut(ctx, conn, path, shaped(nil), before, to, opts, func(string) {})
}

func TestTheDatabaseChangesWhileItIsPlanned(t *testing.T) {
	before := table("items", `"id" TEXT NOT NULL`, `"title" TEXT`, `"extra" TEXT`)
	path := from(t, before, `INSERT INTO "items" VALUES ('a', 'Printer', NULL)`)
	after := strings.ReplaceAll(before, `"title"`, `"subject"`)
	err := meanwhile(t, path, `ALTER TABLE "items" RENAME COLUMN "title" TO "subject"`, after, migrateOptions{renames: []string{"items.title=subject"}})
	refused(t, err, "the database was changed meanwhile", "run the command again")
	same(t, "subjects", read(t, path, `SELECT "subject" FROM "items"`), "Printer")

	path = from(t, before, `INSERT INTO "items" VALUES ('a', 'Printer', NULL)`)
	err = meanwhile(t, path, `UPDATE "items" SET "extra" = 'Written late'`, strings.Replace(before, `,
  "extra" TEXT`, "", 1), migrateOptions{})
	refused(t, err, "items.extra: the column is gone from this version, and 1 row has a value in it.")
	same(t, "the late value", read(t, path, `SELECT "extra" FROM "items"`), "Written late")
}

func TestWorkspacesAreNeverJoined(t *testing.T) {
	log := func(columns ...string) string {
		return table("sys_audit_log", append([]string{`"id" TEXT NOT NULL`}, columns...)...)
	}
	shared := tenants + table("items", `"id" TEXT NOT NULL`, `"tenant_id" TEXT NOT NULL`, `"title" TEXT`) + log(`"tenant_id" TEXT`)
	single := tenants + table("items", `"id" TEXT NOT NULL`, `"title" TEXT`) + log()
	path := from(t, shared, `
		INSERT INTO "sys_tenants" ("id", "name") VALUES ('t1', 'A'), ('t2', 'B');
		INSERT INTO "items" VALUES ('a', 't1', 'Secret of A'), ('b', 't2', 'Secret of B');
		INSERT INTO "sys_audit_log" VALUES ('1', 't1');`)
	for _, opts := range []migrateOptions{{}, {allowLoss: true}, {allowLoss: true, dryRun: true}} {
		_, err := migrateTo(path, single, shaped(nil), opts)
		refused(t, err, "items, sys_audit_log: this version does not keep these records apart by workspace, and the database has 2 workspaces; their records would be joined and visible to all of them.")
		if strings.Contains(err.Error(), "items.tenant_id") {
			t.Errorf("it is said once, not for each table: %v", err)
		}
	}
	// Moving the column elsewhere does not keep them apart either.
	_, err := migrateTo(path, strings.Replace(single, `"title" TEXT`, `"title" TEXT, "owner" TEXT`, 1), shaped(nil), migrateOptions{allowLoss: true, renames: []string{"items.tenant_id=owner"}})
	refused(t, err, "the database has 2 workspaces")

	// With one workspace nothing is lost, so nothing is asked.
	path = from(t, shared, `INSERT INTO "sys_tenants" ("id", "name") VALUES ('t1', 'A'); INSERT INTO "items" VALUES ('a', 't1', 'Mine')`)
	if _, err := migrateTo(path, single, shaped(nil), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "items", read(t, path, `SELECT * FROM "items"`), "a|Mine")

	// A field that only has the same name is a field like any other.
	path = from(t, shared, `INSERT INTO "sys_tenants" ("id", "name") VALUES ('t1', 'A'); INSERT INTO "items" VALUES ('a', 'flat 4', 'Mine')`)
	_, err = migrateTo(path, single, shaped(nil), migrateOptions{})
	refused(t, err, "items.tenant_id: the column is gone from this version, and 1 row has a value in it.")
}

func TestWorkspacesGetTheFirstPlan(t *testing.T) {
	path := from(t, tenants, `INSERT INTO "sys_tenants" VALUES ('t1', 'A', NULL), ('t2', 'B', NULL), ('t3', 'C', 'pro')`)
	planned := strings.Replace(tenants, `("id")`, `("id"),
  CONSTRAINT "ck_sys_tenants_plan" CHECK ("plan" IN ('free', 'pro'))`, 1)
	m := shaped([]Plan{{Key: "free"}, {Key: "pro"}})
	steps, err := migrateTo(path, planned, m, migrateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	stepped(t, steps, `give 2 workspaces without a plan the first one, "free"`)
	same(t, "plans", read(t, path, `SELECT "id", "plan" FROM "sys_tenants" ORDER BY "id"`), "t1|free\nt2|free\nt3|pro")

	// A database that got its plans before this was done for it.
	write(t, path, `UPDATE "sys_tenants" SET "plan" = NULL WHERE "id" = 't3'`)
	if steps, err = migrateTo(path, planned, m, migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	stepped(t, steps, `give 1 workspace without a plan the first one, "free"`)
	same(t, "the third", read(t, path, `SELECT "plan" FROM "sys_tenants" WHERE "id" = 't3'`), "free")
	if steps, err = migrateTo(path, planned, m, migrateOptions{}); err != nil || !slices.Equal(steps, []string{"the database already has this version's schema"}) {
		t.Errorf("again: %q %v", steps, err)
	}
}

func TestUniquenessFollowsTheNewLetterCase(t *testing.T) {
	plain := table("items", `"id" TEXT NOT NULL`, `"code" TEXT`)
	nocase := strings.Replace(plain, `"code" TEXT`, `"code" TEXT COLLATE NOCASE`, 1) + "\nCREATE UNIQUE INDEX \"uq_items_code\" ON \"items\" (\"code\");"
	path := from(t, plain, `INSERT INTO "items" VALUES ('a', 'abc'), ('b', 'ABC'), ('c', 'd')`)
	_, err := migrateTo(path, nocase, shaped(nil), migrateOptions{dryRun: true})
	refused(t, err, "items.code: the values must now be unique, and 2 rows share theirs with another.")

	// And the other way: they were equal, and no longer are.
	path = from(t, strings.Split(nocase, "\nCREATE UNIQUE")[0], `INSERT INTO "items" VALUES ('a', 'abc'), ('b', 'ABC')`)
	if _, err := migrateTo(path, strings.Replace(nocase, " COLLATE NOCASE", "", 1), shaped(nil), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
}

func TestDecimalsAreWrittenInOneWay(t *testing.T) {
	items := func(typ string) string {
		return table("items", `"id" TEXT NOT NULL`, `"weight" `+typ) + "\nCREATE UNIQUE INDEX \"uq_items_weight\" ON \"items\" (\"weight\");"
	}
	wide := func(scale int) *Model {
		return shaped(nil, &Field{Name: "weight", Column: "weight", Kind: "decimal", Wide: true, Scale: scale})
	}
	const all = `SELECT "id", "weight", typeof("weight") FROM "items" ORDER BY "id"`

	path := from(t, items("NUMERIC"), `INSERT INTO "items" VALUES ('a', 1.5), ('b', 2), ('c', 0.01), ('d', NULL), ('e', -0.5)`)
	if _, err := migrateTo(path, items("TEXT"), wide(2), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "more digits", read(t, path, all), "a|1.50|text\nb|2.00|text\nc|0.01|text\nd|NULL|null\ne|-0.50|text")

	// The tables are the same, only the decimals are more.
	steps, err := migrateTo(path, items("TEXT"), wide(4), migrateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	stepped(t, steps, "write 4 values in items.weight with 4 decimals")
	same(t, "more decimals", read(t, path, all), "a|1.5000|text\nb|2.0000|text\nc|0.0100|text\nd|NULL|null\ne|-0.5000|text")

	// Fewer digits: the zeros at the end are no part of the number.
	if _, err := migrateTo(path, items("NUMERIC"), shaped(nil), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "fewer digits", read(t, path, all), "a|1.5|real\nb|2|integer\nc|0.01|real\nd|NULL|null\ne|-0.5|real")

	// Decimals from before there was one way to write them, too long for a float.
	path = from(t, items("TEXT"), `INSERT INTO "items" VALUES ('a', '012345678901234567.8'), ('b', '5'), ('c', '-0')`)
	if _, err := migrateTo(path, items("TEXT"), wide(2), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "as typed", read(t, path, all), "a|12345678901234567.80|text\nb|5.00|text\nc|0.00|text")
	path = from(t, items("TEXT"), `INSERT INTO "items" VALUES ('a', '5'), ('b', '5.0')`)
	_, err = migrateTo(path, items("TEXT"), wide(2), migrateOptions{})
	refused(t, err, "items.weight: the values must now be unique, and 2 rows share theirs with another.")

	// Decimals there is no longer room for.
	path = from(t, items("TEXT"), `INSERT INTO "items" VALUES ('a', '1.2350'), ('b', '1.1000')`)
	_, err = migrateTo(path, items("TEXT"), wide(2), migrateOptions{})
	refused(t, err, "items.weight: the column now holds a decimal with 2 decimals, and 1 value cannot be converted exactly.", "accept the nearest value")
	if _, err := migrateTo(path, items("TEXT"), wide(2), migrateOptions{allowLoss: true}); err != nil {
		t.Fatal(err)
	}
	same(t, "rounded", read(t, path, all), "a|1.24|text\nb|1.10|text")
}

// A decimal short enough for a number is held to its decimals like the others:
// what the pages show rounded must not be another number in the rules and sums.
func TestShortDecimalsKeepNoHiddenDigits(t *testing.T) {
	items := func(typ string) string {
		return table("items", `"id" TEXT NOT NULL`, `"title" TEXT`, `"price" `+typ, `CONSTRAINT "pk_items" PRIMARY KEY ("id")`) + `
CREATE UNIQUE INDEX "uq_items_price" ON "items" ("price");` + searched("items", "title")
	}
	priced := func(scale int) *Model {
		return shaped(nil, &Field{Name: "price", Column: "price", Kind: "decimal", Precision: 8, Scale: scale})
	}
	const all = `SELECT "id", "price", typeof("price") FROM "items" ORDER BY "id"`
	const rows = `INSERT INTO "items" VALUES ('gone', 'Gone', 9), ('one', 'Lamp', 1.25), ('two', 'Chair', 1.44), ('three', 'Desk', 1.5), ('four', 'Shelf', 2), ('none', 'Rug', NULL);
		DELETE FROM "items" WHERE "id" = 'gone';`

	path := from(t, items("NUMERIC"), rows)
	_, err := migrateTo(path, items("NUMERIC"), priced(1), migrateOptions{})
	refused(t, err, "items.price: the column now holds a decimal with 1 decimal, and 2 values cannot be converted exactly.", "accept the nearest value")
	same(t, "after the refusal", read(t, path, all), "four|2|integer\nnone|NULL|null\none|1.25|real\nthree|1.5|real\ntwo|1.44|real")
	steps, err := migrateTo(path, items("NUMERIC"), priced(1), migrateOptions{allowLoss: true})
	if err != nil {
		t.Fatal(err)
	}
	stepped(t, steps, "write 2 values in items.price with 1 decimal (2 values get the nearest number)")
	same(t, "rounded", read(t, path, all), "four|2|integer\nnone|NULL|null\none|1.3|real\nthree|1.5|real\ntwo|1.4|real")
	stillSearched(t, path, "items", "title", "Lamp")
	write(t, path, `INSERT INTO "items" VALUES ('new', 'Bench', 7)`)
	same(t, "a new row", read(t, path, `SELECT count(*) FROM "items_fts" WHERE "items_fts" MATCH 'bench'`), "1")

	// Two prices that would come to look the same are found, also then.
	path = from(t, items("NUMERIC"), `INSERT INTO "items" VALUES ('a', 'Lamp', 1.41), ('b', 'Chair', 1.44)`)
	_, err = migrateTo(path, items("NUMERIC"), priced(1), migrateOptions{allowLoss: true})
	refused(t, err, "items.price: the values must now be unique, and 2 rows share theirs with another.")

	// More decimals change no number, so nothing is written.
	if steps, err = migrateTo(path, items("NUMERIC"), priced(3), migrateOptions{}); err != nil || !slices.Equal(steps, []string{"the database already has this version's schema"}) {
		t.Errorf("more decimals: %q %v", steps, err)
	}

	// A float has digits of its own. Those that only come from adding are no loss.
	path = from(t, items("REAL"), `INSERT INTO "items" VALUES ('a', 'Lamp', 0.1 + 0.2), ('b', 'Chair', 2.0)`)
	if _, err := migrateTo(path, items("NUMERIC"), priced(2), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "from a float", read(t, path, all+` LIMIT 2`), "a|0.3|real\nb|2|integer")
	same(t, "the very number", read(t, path, `SELECT "price" = 0.3 FROM "items" WHERE "id" = 'a'`), "1")
	path = from(t, items("REAL"), `INSERT INTO "items" VALUES ('a', 'Lamp', 0.125)`)
	_, err = migrateTo(path, items("NUMERIC"), priced(2), migrateOptions{})
	refused(t, err, "items.price: the type changes from REAL to NUMERIC, and 1 value cannot be converted exactly.")

	// From a number kept as text to one that is not, with fewer decimals.
	path = from(t, items("TEXT"), `INSERT INTO "items" VALUES ('a', 'Lamp', '1.50'), ('b', 'Chair', '2.00')`)
	if _, err := migrateTo(path, items("NUMERIC"), priced(1), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "from text", read(t, path, all), "a|1.5|real\nb|2|integer")
}

func TestTextThatIsNoNumber(t *testing.T) {
	items := func(column string) string { return table("items", `"id" TEXT NOT NULL`, column) }
	const rows = `INSERT INTO "items" VALUES ('a', 'abc'), ('b', '12'), ('c', '1.6'), ('d', '1 0'), ('e', '99999999999999999999')`
	path := from(t, items(`"code" TEXT`), rows)
	_, err := migrateTo(path, items(`"code" INTEGER`), shaped(nil), migrateOptions{})
	refused(t, err, "items.code: the type changes from TEXT to INTEGER, and 4 values cannot be converted exactly, of which 3 are no number.", "leave what is no number empty")
	steps, err := migrateTo(path, items(`"code" INTEGER`), shaped(nil), migrateOptions{allowLoss: true})
	if err != nil {
		t.Fatal(err)
	}
	stepped(t, steps, "convert items.code from TEXT to INTEGER (1 value gets the nearest number, 3 values are no number and become empty)")
	same(t, "codes", read(t, path, `SELECT "id", "code" FROM "items" ORDER BY "id"`), "a|NULL\nb|12\nc|2\nd|NULL\ne|NULL")

	path = from(t, items(`"code" TEXT NOT NULL`), rows)
	_, err = migrateTo(path, items(`"code" INTEGER NOT NULL DEFAULT 7`), shaped(nil), migrateOptions{allowLoss: true})
	refused(t, err, "of which 3 are no number", "A required column cannot be left empty")
	same(t, "codes after the refusal", read(t, path, `SELECT count(*) FROM "items" WHERE "code" = 'abc'`), "1")
}

func TestATextIsNoReference(t *testing.T) {
	organizations := table("organizations", `"id" TEXT NOT NULL`, `CONSTRAINT "pk_organizations" PRIMARY KEY ("id")`)
	before := table("contacts", `"id" TEXT NOT NULL`, `"company" TEXT`)
	reference := `CONSTRAINT "fk_contacts_organization_id" FOREIGN KEY ("organization_id") REFERENCES "organizations" ("id") ON DELETE RESTRICT`
	after := organizations + table("contacts", `"id" TEXT NOT NULL`, `"organization_id" TEXT`, reference)
	path := from(t, before, `INSERT INTO "contacts" VALUES ('a', 'Acme')`)
	_, err := migrateTo(path, after, shaped(nil), migrateOptions{})
	refused(t, err, "contacts.company: the column is gone", "migrate -allow-data-loss")
	if strings.Contains(err.Error(), "If it was renamed") {
		t.Errorf("a rename to a reference is suggested: %v", err)
	}
	_, err = migrateTo(path, after, shaped(nil), migrateOptions{renames: []string{"contacts.company=organization_id"}})
	refused(t, err, "contacts: 1 row refers to something in organizations", "leave that -rename out")

	// One reference may take over from another, and a text from a text.
	path = from(t, after, `INSERT INTO "organizations" VALUES ('o'); INSERT INTO "contacts" VALUES ('a', 'o')`)
	_, err = migrateTo(path, strings.ReplaceAll(after, "organization_id", "employer_id"), shaped(nil), migrateOptions{})
	refused(t, err, "migrate -rename contacts.organization_id=employer_id.")
	path = from(t, before, `INSERT INTO "contacts" VALUES ('a', 'Acme')`)
	_, err = migrateTo(path, organizations+table("contacts", `"id" TEXT NOT NULL`, `"employer" TEXT`, `"organization_id" TEXT`, reference), shaped(nil), migrateOptions{})
	refused(t, err, "migrate -rename contacts.company=employer.")
}

// A natural key of a record that belongs to a workspace was unique across all
// workspaces, and is now unique within each. The references to it stay, also
// one that a trigger clears when what it points at is deleted.
func TestANaturalKeyWithinTheWorkspace(t *testing.T) {
	reference := func(name, column, action string) string {
		return `CONSTRAINT "` + name + `" FOREIGN KEY ("tenant_id", "` + column + `") REFERENCES "products" ("tenant_id", "sku") ON DELETE ` + action
	}
	parts := table("parts", `"id" TEXT NOT NULL`, `"tenant_id" TEXT NOT NULL`, `"product" TEXT`, `"spare" TEXT`, `CONSTRAINT "pk_parts" PRIMARY KEY ("id")`,
		reference("fk_parts_product", "product", "RESTRICT"), reference("fk_parts_spare", "spare", "NO ACTION"))
	const clear = `
CREATE TRIGGER "fk_parts_spare_clear" AFTER DELETE ON "products" BEGIN
  UPDATE "parts" SET "spare" = NULL WHERE old."tenant_id" = "tenant_id" AND old."sku" = "spare";
END;`
	products := func(key string) string {
		return table("products", `"sku" TEXT NOT NULL`, `"tenant_id" TEXT NOT NULL`, `"name" TEXT`, `CONSTRAINT "pk_products" PRIMARY KEY (`+key+`)`)
	}
	search := searched("products", "name") + clear
	before := tenants + products(`"sku"`) + parts + "\nCREATE UNIQUE INDEX \"uq_products_tenant_id_sku\" ON \"products\" (\"tenant_id\", \"sku\");" + search
	after := tenants + products(`"tenant_id", "sku"`) + parts + search
	const rows = `
		INSERT INTO "sys_tenants" ("id", "name") VALUES ('t1', 'A'), ('t2', 'B');
		INSERT INTO "products" VALUES ('X1', 't1', 'Lamp'), ('X2', 't2', 'Chair'), ('X3', 't1', 'Shade');
		INSERT INTO "parts" VALUES ('p1', 't1', 'X1', 'X3'), ('p2', 't2', 'X2', NULL);`
	path := from(t, before, rows)
	if _, err := migrateTo(path, after, shaped(nil), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "products", read(t, path, `SELECT * FROM "products" ORDER BY "sku"`), "X1|t1|Lamp\nX2|t2|Chair\nX3|t1|Shade")
	same(t, "parts", read(t, path, `SELECT * FROM "parts" ORDER BY "id"`), "p1|t1|X1|X3\np2|t2|X2|NULL")
	stillSearched(t, path, "products", "name", "Chair")
	same(t, "the key", read(t, path, `SELECT group_concat("name", ', ') FROM (SELECT "name" FROM pragma_table_info('products') WHERE "pk" > 0 ORDER BY "pk")`), "tenant_id, sku")
	write(t, path, `
		INSERT INTO "products" VALUES ('X1', 't2', 'Their own'), ('X3', 't2', 'Their shade');
		INSERT INTO "parts" VALUES ('p4', 't2', 'X1', 'X3');`)
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, wrong := range []string{`INSERT INTO "products" VALUES ('X1', 't1', 'Again')`, `INSERT INTO "parts" VALUES ('p3', 't1', 'X2', NULL)`, `INSERT INTO "parts" VALUES ('p3', 't1', NULL, 'X2')`, `DELETE FROM "products" WHERE "sku" = 'X1'`} {
		if _, err := db.Exec(wrong); err == nil {
			t.Errorf("accepted: %s", wrong)
		}
	}
	db.Close()
	write(t, path, `DELETE FROM "products" WHERE "tenant_id" = 't1' AND "sku" = 'X3'`)
	same(t, "the spare part is gone in one workspace", read(t, path, `SELECT "id", "product", "spare" FROM "parts" ORDER BY "id"`), "p1|X1|NULL\np2|X2|NULL\np4|X1|X3")

	// Going back would make two products one; that is found before anything is written.
	_, err = migrateTo(path, before, shaped(nil), migrateOptions{dryRun: true})
	refused(t, err, "products.sku: the values must now be unique, and 2 rows share theirs with another.")
}

// What a newer generator writes differently for the same specification.
func TestTheSameRuleInOtherWords(t *testing.T) {
	items := func(check, now string) string {
		return table("items", `"id" TEXT NOT NULL`, `"price" NUMERIC`, `"at" TEXT NOT NULL DEFAULT (`+now+`)`, `CONSTRAINT "ck_items_price_rule" CHECK (`+check+`)`)
	}
	before := items(`"price" >= 0`, `strftime('%H:%M:%S', 'now')`)
	const exact = `ROUND(CAST("price" AS REAL), 2) = CAST("price" AS REAL)`
	after := items(exact, `strftime('%H:%M', 'now')`)
	path := from(t, before, `INSERT INTO "items" VALUES ('a', 1.25, '08:30:00'), ('b', NULL, '09:00')`)
	if _, err := migrateTo(path, after, shaped(nil), migrateOptions{}); err != nil {
		t.Fatal(err)
	}
	same(t, "items", read(t, path, `SELECT * FROM "items" ORDER BY "id"`), "a|1.25|08:30:00\nb|NULL|09:00")
	write(t, path, `INSERT INTO "items" ("id") VALUES ('c')`)
	same(t, "the new default", read(t, path, `SELECT length("at") FROM "items" WHERE "id" = 'c'`), "5")

	// Rows the new words do not let through.
	path = from(t, before, `INSERT INTO "items" VALUES ('a', 1.255, '08:30'), ('b', 2, '08:30')`)
	m := shaped(nil)
	m.Checks = map[string]Check{"ck_items_price_rule": {Field: "price", Message: "The price has two decimals."}}
	_, err := migrateTo(path, after, m, migrateOptions{allowLoss: true})
	refused(t, err, `items.price: 1 row breaks the new rule "The price has two decimals.": `+exact+`.`, "Correct them with the previous version")
	same(t, "after the refusal", read(t, path, `SELECT "price" FROM "items" ORDER BY "id"`), "1.255\n2")
}

// From one organisation to many. No column of the rows says which workspace
// they belong to, and a wrong one would hide them from everybody.
func TestRowsFromASingleOrganisationBelongToNoWorkspace(t *testing.T) {
	log := func(columns ...string) string {
		return table("sys_audit_log", append([]string{`"id" TEXT NOT NULL`}, columns...)...)
	}
	single := tenants + table("machines", `"id" TEXT NOT NULL`, `"bought_on" TEXT NOT NULL`) + log()
	shared := tenants + table("machines", `"id" TEXT NOT NULL`, `"tenant_id" TEXT NOT NULL`) + log(`"tenant_id" TEXT NOT NULL`)
	m := shaped(nil)
	m.Entities = map[string]*Entity{"Machine": {Name: "Machine", Table: "machines", Tenant: "tenant_id", Fields: []*Field{{Name: "tenantId", Column: "tenant_id", Kind: "uuid", Origin: "tenantScoped"}}}}
	const organisation = `INSERT INTO "sys_tenants" ("id", "name") VALUES ('t1', 'A');`

	path := from(t, single, organisation+`INSERT INTO "machines" VALUES ('a', '2020-01-02'), ('b', '2020-01-02'); INSERT INTO "sys_audit_log" VALUES ('1')`)
	_, err := migrateTo(path, shared, m, migrateOptions{})
	refused(t, err, "machines.bought_on: the column is gone", "machines.tenant_id: the new column is required",
		"This version keeps the rows apart by workspace, and these belong to none. Keep a single organisation in the specification, or these records shared by all workspaces, or start this version with an empty database.",
		"these belong to none. Keep a single organisation in the specification, or start this version")
	for _, wrong := range []string{"-rename machines.bought_on", "Give the field a default"} {
		if strings.Contains(err.Error(), wrong) {
			t.Errorf("the refusal says %q: %v", wrong, err)
		}
	}
	for _, opts := range []migrateOptions{{dryRun: true}, {}, {allowLoss: true}} {
		opts.renames = []string{"machines.bought_on=tenant_id"}
		_, err = migrateTo(path, shared, m, opts)
		refused(t, err, "machines.tenant_id: the column says which workspace a row belongs to, and 2 rows have something in bought_on that is no workspace.", "Leave that -rename out.")
	}
	same(t, "machines", read(t, path, `SELECT * FROM "machines"`), "a|2020-01-02\nb|2020-01-02")

	// The column has the right name already, and held a field of the author's own.
	path = from(t, shared, organisation+`INSERT INTO "machines" VALUES ('a', 'acme')`)
	for _, opts := range []migrateOptions{{dryRun: true}, {}, {allowLoss: true}} {
		_, err = migrateTo(path, shared, m, opts)
		refused(t, err, "machines.tenant_id: the column says which workspace a row belongs to, and 1 row has something in tenant_id that is no workspace.", "start this version with an empty database")
		if strings.Contains(err.Error(), "-rename machines") || strings.Contains(err.Error(), "that -rename") {
			t.Errorf("nothing was renamed: %v", err)
		}
	}
	// Some rows may be left from a workspace deleted by hand.
	path = from(t, shared, organisation+`INSERT INTO "machines" VALUES ('a', 't1'), ('b', 'gone')`)
	if _, err = migrateTo(path, shared, m, migrateOptions{}); err != nil {
		t.Fatal(err)
	}

	// A column that does say it may be renamed.
	path = from(t, single, organisation+`INSERT INTO "machines" VALUES ('a', 't1')`)
	_, err = migrateTo(path, shared, m, migrateOptions{})
	refused(t, err, "migrate -rename machines.bought_on=tenant_id.")
	if _, err = migrateTo(path, shared, m, migrateOptions{renames: []string{"machines.bought_on=tenant_id"}}); err != nil {
		t.Fatal(err)
	}
	same(t, "machines", read(t, path, `SELECT * FROM "machines"`), "a|t1")

	// A field of the same name that the specification declares is no workspace.
	m.Entities["Machine"].Tenant, m.Entities["Machine"].Fields[0].Origin = "", "declared"
	path = from(t, single, `INSERT INTO "machines" VALUES ('a', 'flat 4')`)
	_, err = migrateTo(path, shared, m, migrateOptions{})
	refused(t, err, "migrate -rename machines.bought_on=tenant_id.", "Give the field a default")
	if _, err = migrateTo(path, shared, m, migrateOptions{renames: []string{"machines.bought_on=tenant_id"}}); err != nil {
		t.Fatal(err)
	}
}

func TestATraitOnAnEntityWithRows(t *testing.T) {
	before := table("machines", `"id" TEXT NOT NULL`, `"bought_on" TEXT`)
	after := table("machines", `"id" TEXT NOT NULL`, `"owner_id" TEXT NOT NULL`, `"created_by" TEXT`, `"archived_at" TEXT`)
	owned := func(origin string) *Model {
		m := shaped(nil)
		m.Entities = map[string]*Entity{"Machine": {Name: "Machine", Table: "machines", Fields: []*Field{
			{Name: "ownerId", Column: "owner_id", Kind: "uuid", Origin: origin},
			{Name: "createdBy", Column: "created_by", Kind: "uuid", Origin: "timestamps"},
			{Name: "archivedAt", Column: "archived_at", Kind: "datetime", Origin: "archivable"},
		}}}
		return m
	}
	path := from(t, before, `INSERT INTO "machines" VALUES ('a', '2020-01-02')`)
	_, err := migrateTo(path, after, owned("owned"), migrateOptions{})
	refused(t, err, "machines.bought_on: the column is gone", "machines.owner_id: the new column is required",
		"The trait `owned` brings this field, and the rows have no owner. Leave the trait out, or start this version with an empty database.")
	for _, wrong := range []string{"If it", "Give the field a default"} {
		if strings.Contains(err.Error(), wrong) {
			t.Errorf("the refusal says %q: %v", wrong, err)
		}
	}
	// The same names, written in the specification, are fields like any other.
	_, err = migrateTo(path, after, owned("declared"), migrateOptions{})
	refused(t, err, "migrate -rename machines.bought_on=owner_id.", "Give the field a default")
	// One of them may take over from another.
	_, err = migrateTo(from(t, strings.Replace(before, "bought_on", "updated_by", 1), `INSERT INTO "machines" VALUES ('a', 'u1')`), after, owned("owned"), migrateOptions{})
	refused(t, err, "where NEW is one of owner_id, created_by, archived_at.")
}
