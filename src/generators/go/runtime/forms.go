package main

import (
	"fmt"
	"math"
	"net/mail"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type Option struct {
	Value    string
	Label    string
	Selected bool
}

// FieldVM is one form control, with everything the template needs to draw it.
type FieldVM struct {
	Name        string
	Label       string
	Widget      string // input | textarea | select | radio | checkbox | money
	Type        string // the HTML input type
	Value       string
	Error       string
	Hint        string
	Placeholder string
	Required    bool
	Checked     bool
	Disabled    bool
	Options     []Option
	MaxLength   int
	MinLength   int
	Min         string
	Max         string
	Step        string
	Currency    string
	Currencies  []Option
}

func (s *Server) fieldVM(f *Field, widget string, required bool) *FieldVM {
	vm := &FieldVM{Name: f.Name, Label: f.Label, Widget: widget, Type: "text", Hint: f.Hint, Placeholder: f.Placeholder, Required: required}
	if f.MaxLength != nil {
		vm.MaxLength = *f.MaxLength
	}
	if f.MinLength != nil {
		vm.MinLength = *f.MinLength
	}
	number := func(v *float64) string {
		if v == nil {
			return ""
		}
		return strconv.FormatFloat(*v, 'f', -1, 64)
	}
	switch f.Kind {
	case "string":
		switch f.Format {
		case "email":
			vm.Type = "email"
		case "url":
			vm.Type = "url"
		case "phone":
			vm.Type = "tel"
		}
	case "int":
		vm.Type, vm.Step, vm.Min, vm.Max = "number", "1", number(f.Min), number(f.Max)
	case "float":
		vm.Type, vm.Step, vm.Min, vm.Max = "number", "any", number(f.Min), number(f.Max)
	case "decimal":
		vm.Type, vm.Step, vm.Min, vm.Max = "number", strconv.FormatFloat(math.Pow10(-f.Scale), 'f', -1, 64), number(f.Min), number(f.Max)
	case "date":
		vm.Type, vm.Min, vm.Max = "date", f.MinDate, f.MaxDate
	case "datetime":
		vm.Type = "datetime-local"
	case "time":
		vm.Type = "time"
	case "money":
		vm.Type, vm.Step, vm.Currency = "number", "0.01", f.DefaultCurrency
		for _, c := range f.Currencies {
			vm.Currencies = append(vm.Currencies, Option{Value: c, Label: c})
		}
	case "enum":
		if !required || f.Default == nil {
			vm.Options = append(vm.Options, Option{Label: s.m.msg("form.choose")})
		}
		for _, v := range s.m.Enums[f.Enum].Values {
			vm.Options = append(vm.Options, Option{Value: v.Value, Label: v.Label})
		}
	}
	return vm
}

// fill puts a stored value into the control.
func (vm *FieldVM) fill(f *Field, v any) {
	switch x := v.(type) {
	case nil:
		vm.Value, vm.Checked = "", false
	case bool:
		vm.Checked = x
	case Money:
		vm.Value = strconv.FormatFloat(float64(x.Minor)/100, 'f', 2, 64)
		vm.Currency = x.Currency
	case float64:
		vm.Value = strconv.FormatFloat(x, 'f', -1, 64)
	case string:
		vm.Value = x
		if f.Kind == "datetime" {
			if t, err := time.Parse(timeLayout, x); err == nil {
				vm.Value = t.Local().Format("2006-01-02T15:04")
			}
		}
	default:
		vm.Value = fmt.Sprint(x)
	}
	vm.selectValue(vm.Value)
	for i := range vm.Currencies {
		vm.Currencies[i].Selected = vm.Currencies[i].Value == vm.Currency
	}
}

func (vm *FieldVM) selectValue(value string) {
	for i := range vm.Options {
		vm.Options[i].Selected = vm.Options[i].Value == value
	}
}

// echo puts back what the user typed, so a rejected form keeps its content.
func (vm *FieldVM) echo(form url.Values) {
	vm.Value = form.Get(vm.Name)
	vm.Checked = vm.Value != ""
	vm.selectValue(vm.Value)
	if c := form.Get(vm.Name + ".currency"); c != "" {
		vm.Currency = c
		for i := range vm.Currencies {
			vm.Currencies[i].Selected = vm.Currencies[i].Value == c
		}
	}
}

var (
	decimalPattern = regexp.MustCompile(`^-?\d+(\.\d+)?$`)
	uuidPattern    = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

// parseField reads one field from a submitted form and checks it against the
// field's definition. It returns the value to store, or a message for the user.
// The database enforces the same rules again; this is what makes the feedback kind.
func (s *Server) parseField(f *Field, required bool, form url.Values) (any, string) {
	value, message, _ := s.checkField(f, required, form)
	return value, message
}

// checkField also names what is wrong, for programs to go by.
func (s *Server) checkField(f *Field, required bool, form url.Values) (value any, message, code string) {
	value, message = s.readField(f, required, form, func(key string, args ...any) string {
		code = errorCode(key)
		return s.m.msg(key, args...)
	})
	return value, message, code
}

func (s *Server) readField(f *Field, required bool, form url.Values, msg func(string, ...any) string) (any, string) {
	raw := form.Get(f.Name)
	if f.Kind == "bool" {
		return raw != "", ""
	}
	if f.Kind == "text" {
		raw = strings.ReplaceAll(raw, "\r\n", "\n")
		if strings.TrimSpace(raw) == "" {
			raw = ""
		}
	} else {
		raw = strings.TrimSpace(raw)
	}
	if raw == "" {
		if required {
			return nil, msg("error.required")
		}
		return nil, ""
	}
	inRange := func(v float64) string {
		if f.Min != nil && v < *f.Min {
			return msg("error.min", strconv.FormatFloat(*f.Min, 'f', -1, 64))
		}
		if f.Max != nil && v > *f.Max {
			return msg("error.max", strconv.FormatFloat(*f.Max, 'f', -1, 64))
		}
		return ""
	}

	switch f.Kind {
	case "string", "text", "uuid":
		n := utf8.RuneCountInString(raw)
		if f.MinLength != nil && n < *f.MinLength {
			return nil, msg("error.minLength", *f.MinLength)
		}
		if f.MaxLength != nil && n > *f.MaxLength {
			return nil, msg("error.maxLength", *f.MaxLength)
		}
		switch f.Format {
		case "email":
			if addr, err := mail.ParseAddress(raw); err != nil || addr.Address != raw {
				return nil, msg("error.email")
			}
		case "url":
			if u, err := url.Parse(raw); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				return nil, msg("error.url")
			}
		case "uuid":
			if !uuidPattern.MatchString(raw) {
				return nil, msg("error.invalid")
			}
		}
		if f.Pattern != "" {
			if re, err := regexp.Compile(f.Pattern); err == nil && !re.MatchString(raw) {
				return nil, msg("error.pattern")
			}
		}
		return raw, ""
	case "int":
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return nil, msg("error.number")
		}
		return n, inRange(float64(n))
	case "float":
		n, err := strconv.ParseFloat(strings.ReplaceAll(raw, ",", "."), 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
			return nil, msg("error.number")
		}
		return n, inRange(n)
	case "decimal":
		raw = strings.ReplaceAll(raw, ",", ".")
		if !decimalPattern.MatchString(raw) {
			return nil, msg("error.number")
		}
		if dot := strings.Index(raw, "."); dot >= 0 && len(raw)-dot-1 > f.Scale {
			return nil, msg("error.decimals", f.Scale)
		}
		n, _ := strconv.ParseFloat(raw, 64)
		return raw, inRange(n)
	case "date":
		if _, err := time.Parse("2006-01-02", raw); err != nil {
			return nil, msg("error.date")
		}
		if f.MinDate != "" && raw < f.MinDate {
			return nil, msg("error.min", f.MinDate)
		}
		if f.MaxDate != "" && raw > f.MaxDate {
			return nil, msg("error.max", f.MaxDate)
		}
		return raw, ""
	case "datetime":
		for _, layout := range []string{"2006-01-02T15:04", "2006-01-02T15:04:05"} {
			if t, err := time.ParseInLocation(layout, raw, time.Local); err == nil {
				return t.UTC().Format(timeLayout), ""
			}
		}
		return nil, msg("error.date")
	case "time":
		if _, err := time.Parse("15:04", raw); err != nil {
			return nil, msg("error.invalid")
		}
		return raw, ""
	case "enum":
		if _, ok := s.m.Enums[f.Enum].find(raw); !ok {
			return nil, msg("error.choice")
		}
		return raw, ""
	case "ref":
		return raw, ""
	case "money":
		amount, err := strconv.ParseFloat(strings.ReplaceAll(raw, ",", "."), 64)
		if err != nil || math.IsNaN(amount) || math.IsInf(amount, 0) {
			return nil, msg("error.number")
		}
		currency := strings.ToUpper(firstOf(strings.TrimSpace(form.Get(f.Name+".currency")), f.DefaultCurrency))
		if len(currency) != 3 || (len(f.Currencies) > 0 && !contains(f.Currencies, currency)) {
			return nil, msg("error.choice")
		}
		// Stored exactly, in minor units: an amount that does not fit them is refused, not rounded.
		scaled := amount * 100
		if math.Abs(scaled) > 9e15 {
			return nil, msg("error.number")
		}
		if math.Abs(scaled-math.Round(scaled)) > 1e-6 {
			return nil, msg("error.decimals", 2)
		}
		minor := math.Round(scaled)
		if f.Min != nil && minor < *f.Min {
			return nil, msg("error.min", strconv.FormatFloat(*f.Min/100, 'f', 2, 64))
		}
		if f.Max != nil && minor > *f.Max {
			return nil, msg("error.max", strconv.FormatFloat(*f.Max/100, 'f', 2, 64))
		}
		return Money{Minor: int64(minor), Currency: currency}, ""
	}
	return nil, msg("error.unsupported")
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
