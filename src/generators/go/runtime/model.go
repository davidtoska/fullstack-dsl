package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
)

// The application is described by app.model.json, which the generator derives
// from the specification. Everything in this package is generic: it reads the
// model and serves whatever application the model describes.

//go:embed app.model.json
var modelJSON []byte

//go:embed schema.sql
var schemaSQL string

//go:embed templates
var templateFS embed.FS

//go:embed static
var staticFS embed.FS

type Model struct {
	App       AppInfo             `json:"app"`
	Session   SessionConfig       `json:"session"`
	Identity  IdentityConfig      `json:"identity"`
	Plans     []Plan              `json:"plans"`
	Limits    []Limit             `json:"limits"`
	RateLimit RateLimit           `json:"rateLimit"`
	Roles     []*Role             `json:"roles"`
	Params    map[string]CtxParam `json:"params"`
	Enums     map[string]*Enum    `json:"enums"`
	Entities  map[string]*Entity  `json:"entities"`
	Machines  map[string]*Machine `json:"machines"`
	Actions   map[string]*Action  `json:"actions"`
	API       []*APIOperation     `json:"api"`
	Views     map[string]*View    `json:"views"`
	Routes    []*Route            `json:"routes"`
	Nav       []NavGroup          `json:"nav"`
	HomePath  string              `json:"homePath"`
	Messages  map[string]string   `json:"messages"`
	Checks    map[string]Check    `json:"checks"`

	AuditTenant bool `json:"auditTenant"` // the audit trail says which workspace an entry is from

	SchemaHash string `json:"schemaHash"` // of schema.sql without its comments
	Timezone   string `json:"timezone"`   // what the specification says, for when the installation does not

	// Set for each client of a system; a single application is a client without a name.
	Client  ClientInfo        `json:"client"`
	Details map[string]string `json:"details"` // entity -> route showing one record of it

	system string // the name of the whole, when App.Name is the client's

	routes map[string]*Route
	roles  map[string]*Role
}

// ClientInfo is what sets one client apart from the others on the same server.
type ClientInfo struct {
	Name        string   `json:"name"` // directory of its templates
	Base        string   `json:"base"` // path everything of it is under: "/desk", or "" for a single application
	Description string   `json:"description"`
	Roles       []string `json:"roles"` // who may use it; empty means everyone
}

type AppInfo struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description"`
	Locale      string `json:"locale"`
}

type SessionConfig struct {
	CookieName string `json:"cookieName"`
	TTLMinutes int    `json:"ttlMinutes"`
	SameSite   string `json:"sameSite"`
}

type IdentityConfig struct {
	Signup            bool              `json:"signup"`
	PasswordMinLength int               `json:"passwordMinLength"`
	AdminRole         string            `json:"adminRole"`
	TeamEntity        string            `json:"teamEntity"`
	Tables            map[string]string `json:"tables"`
}

type Plan struct {
	Key      string             `json:"key"`
	Label    string             `json:"label"`
	Features []string           `json:"features"`
	Limits   map[string]float64 `json:"limits"`
}

// RateLimit is how many requests each user may make; zero is without limit.
type RateLimit struct {
	PerMinute int `json:"perMinute"`
	Burst     int `json:"burst"`
}

// Limit says what one limit of a plan counts: the tenant's members, or the rows
// of an entity (all of them, or those created this month).
type Limit struct {
	Key      string `json:"key"`
	Counts   string `json:"counts"` // users | rows
	Label    string `json:"label"`
	Entity   string `json:"entity"`
	PerMonth bool   `json:"perMonth"`
	Created  string `json:"created"` // column holding when a row was created
}

type Role struct {
	Name    string            `json:"name"`
	Label   string            `json:"label"`
	IsAdmin bool              `json:"isAdmin"`
	Grants  map[string]string `json:"grants"`
}

// CtxParam says what a named SQL parameter in a compiled expression stands for.
type CtxParam struct {
	Kind string `json:"kind"` // context | role | permission
	Name string `json:"name"`
}

type Enum struct {
	Values []EnumValue `json:"values"`
}

type EnumValue struct {
	Value string `json:"value"`
	Label string `json:"label"`
	Tone  string `json:"tone"`
}

func (e *Enum) find(value string) (EnumValue, bool) {
	if e != nil {
		for _, v := range e.Values {
			if v.Value == value {
				return v, true
			}
		}
	}
	return EnumValue{}, false
}

type Entity struct {
	Name    string               `json:"name"`
	Table   string               `json:"table"`
	Label   string               `json:"label"`
	Plural  string               `json:"plural"`
	Key     string               `json:"key"`
	KeyGen  string               `json:"keyGen"` // uuid | auto | natural
	Display string               `json:"display"`
	Fields  []*Field             `json:"fields"`
	Tenant  string               `json:"tenant"` // column; empty unless rows are isolated by column
	State   string               `json:"state"`
	Machine string               `json:"machine"`
	Audited bool                 `json:"audited"`
	Search  []string             `json:"search"`
	Access  map[string]RowAccess `json:"access"`
	Stamps  map[string]string    `json:"stamps"` // column -> actor | team | department
	Detail  string               `json:"detail"` // route showing one record, if any

	fields map[string]*Field
}

func (e *Entity) field(name string) *Field { return e.fields[name] }

func (e *Entity) has(name string) bool { return e.fields[name] != nil }

func (e *Entity) column(name string) string {
	if f := e.fields[name]; f != nil {
		return f.Column
	}
	return ""
}

func (e *Entity) fieldByColumn(column string) *Field {
	for _, f := range e.Fields {
		if f.Column == column || (f.CurrencyColumn != "" && f.CurrencyColumn == column) {
			return f
		}
	}
	return nil
}

// sorted is what rows are ordered and compared by. Text puts "9" after "10".
func (f *Field) sorted() string {
	column := "t." + quote(f.Column)
	switch {
	case f.Wide:
		return "CAST(" + column + " AS REAL)"
	case f.Kind == "string" || f.Kind == "text":
		return column + " COLLATE NOCASE"
	}
	return column
}

type RowAccess struct {
	Scope map[string]string `json:"scope"` // own | team | department -> column
	Rules []string          `json:"rules"` // SQL predicates over the row (alias t) and the actor
}

type Field struct {
	Name            string   `json:"name"`
	Column          string   `json:"column"`
	Label           string   `json:"label"`
	Kind            string   `json:"kind"`
	Origin          string   `json:"origin"`
	Required        bool     `json:"required"`
	Nullable        bool     `json:"nullable"`
	ReadOnly        bool     `json:"readOnly"`
	Immutable       bool     `json:"immutable"`
	Enum            string   `json:"enum"`
	Ref             string   `json:"ref"`
	Format          string   `json:"format"`
	Pattern         string   `json:"pattern"`
	MinLength       *int     `json:"minLength"`
	MaxLength       *int     `json:"maxLength"`
	Min             *float64 `json:"min"`
	Max             *float64 `json:"max"`
	MinDate         string   `json:"minDate"`
	MaxDate         string   `json:"maxDate"`
	Scale           int      `json:"scale"`
	Precision       int      `json:"precision"`
	Wide            bool     `json:"wide"` // a decimal kept as text, having more digits than a float
	Default         any      `json:"default"`
	Hint            string   `json:"hint"`
	Placeholder     string   `json:"placeholder"`
	CurrencyColumn  string   `json:"currencyColumn"`
	DefaultCurrency string   `json:"defaultCurrency"`
	Currencies      []string `json:"currencies"`
	Read            string   `json:"read"`   // permission needed to see it, beyond reading the record
	Write           string   `json:"write"`  // permission needed to set it, beyond writing the record
	User            bool     `json:"user"`   // holds who did something: the id of a user, shown by name
	Redact          bool     `json:"redact"` // a change to it is logged without its values
	Hidden          bool     `json:"hidden"` // can be set, and is never sent: writeOnly or secret
	Unit            string   `json:"unit"`   // what a duration counts: ms | seconds | minutes | hours | days

	pattern *regexp.Regexp // Pattern, ready for use
}

// prepare reads what the field is checked by, once. A rule that cannot be read
// stops the program: an application that quietly did without it would accept anything.
func (f *Field) prepare() error {
	if f.Pattern == "" {
		return nil
	}
	pattern, err := regexp.Compile(f.Pattern)
	if err != nil {
		return fmt.Errorf("the pattern %q cannot be used: %w", f.Pattern, err)
	}
	f.pattern = pattern
	return nil
}

type Auth struct {
	Kind       string `json:"kind"` // public | authenticated | permission | expression
	Permission string `json:"permission"`
	Feature    string `json:"feature"`
	Rule       string `json:"rule"`
}

type Action struct {
	ID     string      `json:"id"`
	Kind   string      `json:"kind"`
	Entity string      `json:"entity"`
	Auth   Auth        `json:"auth"`
	RowOp  string      `json:"rowOp"`
	Fields []ActionArg `json:"fields"` // what a create or update accepts
}

type ActionArg struct {
	Field    string `json:"field"`
	Required bool   `json:"required"`
}

// APIOperation is how an action is reached over the JSON API. Its id is the action's.
type APIOperation struct {
	ID         string        `json:"id"`
	Kind       string        `json:"kind"`
	Method     string        `json:"method"`
	Path       string        `json:"path"` // with {param} segments, at most one of them
	Status     int           `json:"status"`
	Unserved   bool          `json:"unserved"`
	Reads      string        `json:"reads"` // the action deciding what the caller may read of the record
	Output     []APIProperty `json:"output"`
	Input      []APIProperty `json:"input"`
	Version    string        `json:"version"` // body | header, or empty
	List       *APIListing   `json:"list"`
	Transition string        `json:"transition"`
}

type APIProperty struct {
	Name     string      `json:"name"`
	Field    string      `json:"field"`
	Required bool        `json:"required"`
	Lookup   Lookup      `json:"lookup"`
	Include  *APIInclude `json:"include"` // a nested record, instead of a field
}

// APIInclude nests the records whose Match field equals the outer record's From field.
type APIInclude struct {
	Entity string        `json:"entity"`
	Match  string        `json:"match"`
	From   string        `json:"from"`
	Many   bool          `json:"many"`
	Max    int           `json:"max"` // 0 is all of them
	Lookup Lookup        `json:"lookup"`
	Output []APIProperty `json:"output"`
}

type APIListing struct {
	Style    string    `json:"style"` // cursor | offset; empty when not paged
	Size     int       `json:"size"`
	Max      int       `json:"max"`
	Sort     *SortSpec `json:"sort"`
	Sortable []string  `json:"sortable"`
	Filters  []string  `json:"filters"`
	Search   bool      `json:"search"`
}

type Machine struct {
	Entity      string        `json:"entity"`
	States      []State       `json:"states"`
	Transitions []*Transition `json:"transitions"`
}

type State struct {
	Name       string   `json:"name"`
	Label      string   `json:"label"`
	Tone       string   `json:"tone"`
	LockFields []string `json:"lockFields"`
	ReadOnly   bool     `json:"readOnly"`
}

func (m *Machine) state(name string) *State {
	for i := range m.States {
		if m.States[i].Name == name {
			return &m.States[i]
		}
	}
	return nil
}

func (m *Machine) transition(action string) *Transition {
	for _, t := range m.Transitions {
		if t.Action == action {
			return t
		}
	}
	return nil
}

type Transition struct {
	Action        string       `json:"action"`
	Label         string       `json:"label"`
	Tone          string       `json:"tone"`
	From          []string     `json:"from"`
	To            string       `json:"to"`
	Guard         string       `json:"guard"`
	GuardAsks     bool         `json:"guardAsks"` // it reads what the form asks for, so a page cannot answer it
	GuardMessage  string       `json:"guardMessage"`
	Confirm       string       `json:"confirm"`
	RequireReason bool         `json:"requireReason"`
	Inputs        []*Field     `json:"inputs"`
	Sets          []Assignment `json:"sets"`
	Asserts       []Assertion  `json:"asserts"`
}

type Assignment struct {
	Column string `json:"column"`
	SQL    string `json:"sql"`
}

type Assertion struct {
	SQL     string `json:"sql"`
	Code    string `json:"code"`
	Status  int    `json:"status"` // what the API answers with
	Message string `json:"message"`
}

type Route struct {
	Name       string `json:"name"`
	Path       string `json:"path"` // net/http pattern, e.g. /tickets/{id}
	View       string `json:"view"`
	Permission string `json:"permission"`
	Public     bool   `json:"public"`
	HasID      bool   `json:"hasId"`
}

type NavGroup struct {
	Label string    `json:"label"`
	Items []NavItem `json:"items"`
}

type NavItem struct {
	Label      string `json:"label"`
	Route      string `json:"route"`
	Permission string `json:"permission"`
}

type View struct {
	Name      string `json:"name"`
	Kind      string `json:"kind"` // list | detail | form
	Title     string `json:"title"`
	Entity    string `json:"entity"`
	Operation string `json:"operation"`

	// Action ids the view relies on; empty when the resource does not offer one.
	List    string `json:"list"`
	Get     string `json:"get"`
	Create  string `json:"create"`
	Update  string `json:"update"`
	Archive string `json:"archive"`
	Restore string `json:"restore"`
	Delete  string `json:"delete"`
	History string `json:"history"`

	Fields     []ViewField       `json:"fields"`
	Conditions map[string]string `json:"conditions"` // key -> SQL, evaluated per record
	Triggers   []Trigger         `json:"triggers"`

	// list
	Search   bool              `json:"search"`
	Filters  []string          `json:"filters"`
	Sortable []string          `json:"sortable"`
	Sort     *SortSpec         `json:"sort"`
	PageSize int               `json:"pageSize"`
	RowRoute string            `json:"rowRoute"`
	Lookups  map[string]Lookup `json:"lookups"`

	// detail
	TitleField    string            `json:"titleField"`
	SubtitleField string            `json:"subtitleField"`
	StatusField   string            `json:"statusField"`
	Machine       string            `json:"machine"`
	Transitions   map[string]string `json:"transitions"` // transition action -> action id
	Related       []Related         `json:"related"`

	// form
	Form    []FormField `json:"form"`
	Success string      `json:"success"`
	Cancel  string      `json:"cancel"`
}

type ViewField struct {
	Field string `json:"field"`
	Link  string `json:"link"` // route the value links to, if any
}

type SortSpec struct {
	Field string `json:"field"`
	Desc  bool   `json:"desc"`
}

// Lookup says where the choices for a reference come from.
type Lookup struct {
	Entity string `json:"entity"`
	Action string `json:"action"` // list action deciding which records the actor may pick; may be empty
	Label  string `json:"label"`  // field shown to the user
}

type Trigger struct {
	ID         string `json:"id"`
	Permission string `json:"permission"`
	When       string `json:"when"`  // condition key, or empty
	Needs      string `json:"needs"` // row operation the actor must be allowed on this record, or empty
	Route      string `json:"route"`
}

type Related struct {
	ID         string      `json:"id"`
	Entity     string      `json:"entity"`
	ForeignKey string      `json:"foreignKey"` // column on the related table
	Action     string      `json:"action"`     // list action deciding visibility
	Fields     []ViewField `json:"fields"`
}

type FormField struct {
	Field  string `json:"field"`
	Widget string `json:"widget"` // input | textarea | select | radio | checkbox | money
}

type Check struct {
	Field   string `json:"field"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// loadModels reads the model once per client. What the server decides (entities,
// roles, access, actions) is the same in each; the client's own part (views,
// routes, menu) is laid over it. A single application gives one model.
func loadModels() ([]*Model, error) {
	var system struct {
		Clients []json.RawMessage `json:"clients"`
	}
	if err := json.Unmarshal(modelJSON, &system); err != nil {
		return nil, fmt.Errorf("app.model.json: %w", err)
	}
	if len(system.Clients) == 0 {
		system.Clients = []json.RawMessage{json.RawMessage("{}")}
	}
	var models []*Model
	for _, client := range system.Clients {
		m, err := loadModel(client)
		if err != nil {
			return nil, fmt.Errorf("app.model.json: %w", err)
		}
		models = append(models, m)
	}
	return models, nil
}

func loadModel(client json.RawMessage) (*Model, error) {
	var m Model
	if err := json.Unmarshal(modelJSON, &m); err != nil {
		return nil, err
	}
	m.system = m.App.Name
	if err := json.Unmarshal(client, &m); err != nil {
		return nil, err
	}
	for name, route := range m.Details {
		if e := m.Entities[name]; e != nil {
			e.Detail = route
		}
	}
	m.routes = map[string]*Route{}
	for _, r := range m.Routes {
		m.routes[r.Name] = r
	}
	m.roles = map[string]*Role{}
	for _, r := range m.Roles {
		m.roles[r.Name] = r
	}
	var problems []error
	for _, name := range slices.Sorted(maps.Keys(m.Entities)) {
		e := m.Entities[name]
		e.fields = map[string]*Field{}
		for _, f := range e.Fields {
			e.fields[f.Name] = f
			if err := f.prepare(); err != nil {
				problems = append(problems, fmt.Errorf("the field %s of %s: %w", f.Name, name, err))
			}
		}
	}
	for _, name := range slices.Sorted(maps.Keys(m.Machines)) {
		for _, t := range m.Machines[name].Transitions {
			for _, f := range t.Inputs {
				if err := f.prepare(); err != nil {
					problems = append(problems, fmt.Errorf("the input %s of %s in %s: %w", f.Name, t.Action, name, err))
				}
			}
		}
	}
	if len(problems) > 0 {
		return nil, errors.Join(problems...)
	}
	return &m, nil
}

// msg returns the text for a message key in the application's locale.
func (m *Model) msg(key string, args ...any) string {
	text, ok := m.Messages[key]
	if !ok {
		return key
	}
	if len(args) > 0 {
		return fmt.Sprintf(text, args...)
	}
	return text
}

// seats is how many members the plan allows, or zero when it sets no such limit.
func (m *Model) seats(plan *Plan) int {
	for _, l := range m.Limits {
		if l.Counts == "users" {
			return int(plan.Limits[l.Key])
		}
	}
	return 0
}

func (m *Model) plan(key string) *Plan {
	for i := range m.Plans {
		if m.Plans[i].Key == key {
			return &m.Plans[i]
		}
	}
	return nil
}
