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
	Name         string
	Label        string
	Widget       string // input | textarea | select | radio | checkbox | money
	Type         string // the HTML input type
	Value        string
	Error        string
	Hint         string
	Placeholder  string
	Autocomplete string // what a password manager should put here
	Required     bool
	Checked      bool
	Disabled     bool
	Options      []Option
	MaxLength    int
	MinLength    int
	Min          string
	Max          string
	Step         string
	Currency     string
	Currencies   []Option
	Zone         string // the time zone a date with a time is meant in, when one has been chosen
	Unit         string // what a number counts, such as minutes
	Note         string // something about the control itself, such as a list that has been cut off

	location *time.Location
	withheld bool // something is stored that is never sent, so the control is empty and says so
}

func (s *Server) fieldVM(f *Field, widget string, required bool) *FieldVM {
	vm := &FieldVM{Name: f.Name, Label: f.Label, Widget: widget, Type: "text", Hint: f.Hint, Placeholder: f.Placeholder, Required: required, location: s.cfg.Timezone}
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
		if f.Unit != "" {
			vm.Unit = s.m.msg("unit." + f.Unit)
		}
	case "float":
		vm.Type, vm.Step, vm.Min, vm.Max = "number", "any", number(f.Min), number(f.Max)
	case "decimal":
		vm.Type, vm.Step, vm.Min, vm.Max = "number", strconv.FormatFloat(math.Pow10(-f.Scale), 'f', -1, 64), number(f.Min), number(f.Max)
	case "date":
		vm.Type, vm.Min, vm.Max = "date", f.MinDate, f.MaxDate
	case "datetime":
		vm.Type = "datetime-local"
		if s.cfg.Timezone != time.Local {
			vm.Zone = s.cfg.Timezone.String()
		}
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

// withhold leaves out what is stored of a field that is never shown. A control
// that always has an answer gets a choice for leaving the field as it is.
func (vm *FieldVM) withhold(s *Server, f *Field) {
	vm.withheld, vm.Required = true, false
	vm.Note = s.m.msg("form.withheld")
	switch {
	case f.Kind == "bool":
		vm.Widget = "select"
		vm.Options = []Option{{Label: s.m.msg("form.choose")}, {Value: "1", Label: s.m.msg("value.yes")}, {Value: "0", Label: s.m.msg("value.no")}}
	case f.Kind == "enum" && !offers(vm.Options, ""):
		vm.Options = append([]Option{{Label: s.m.msg("form.choose")}}, vm.Options...)
	}
	vm.fill(f, nil)
}

// fill puts a stored value into the control.
func (vm *FieldVM) fill(f *Field, v any) {
	switch x := v.(type) {
	case nil:
		vm.Value, vm.Checked = "", false
	case bool:
		vm.Checked = x
	case Money:
		vm.Value = amountText(x.Minor)
		vm.Currency = x.Currency
		// A currency no longer among the choices is still this record's.
		if len(f.Currencies) > 0 && !offers(vm.Currencies, x.Currency) {
			vm.Currencies = append(vm.Currencies, Option{Value: x.Currency, Label: x.Currency})
		}
	case float64:
		vm.Value = strconv.FormatFloat(x, 'f', -1, 64)
	case string:
		vm.Value = x
		if f.Kind == "datetime" {
			// A default is stored as the specification has it, often without a fraction. A
			// browser shows what it cannot read as nothing, and sends back nothing.
			vm.Value = ""
			if t, err := time.Parse(time.RFC3339Nano, x); err == nil {
				vm.Value = t.In(vm.location).Format("2006-01-02T15:04")
			}
		}
	default:
		vm.Value = fmt.Sprint(x)
	}
	if f.Kind == "enum" && vm.Value != "" && !offers(vm.Options, vm.Value) {
		vm.Options = append(vm.Options, Option{Value: vm.Value, Label: vm.Value})
	}
	vm.selectValue(vm.Value)
	for i := range vm.Currencies {
		vm.Currencies[i].Selected = vm.Currencies[i].Value == vm.Currency
	}
}

// untouched reports whether a form came back with what the control showed.
// The control may not hold all of the stored value: it has no seconds, and an
// hour that comes twice looks the same both times. What nobody changed is
// therefore not read back at all. A control that was emptied is sent as empty,
// and has changed; one that is not in the form was never the person's to change.
func (vm *FieldVM) untouched(f *Field, form url.Values) bool {
	if vm.withheld {
		return strings.TrimSpace(form.Get(vm.Name)) == ""
	}
	if f.Kind == "bool" {
		return vm.Checked == (form.Get(vm.Name) != "")
	}
	return !form.Has(vm.Name) || vm.shows(f, form.Get(vm.Name), form.Get(vm.Name+".currency"))
}

// shows reports whether the control's value is this one, as a browser sends it.
func (vm *FieldVM) shows(f *Field, text, currency string) bool {
	if f.Kind == "money" && vm.Value != "" && currency != "" && currency != vm.Currency {
		return false
	}
	return vm.sent(vm.Value) == vm.sent(text)
}

// sent is a text as it is once it has been through the control: browsers write
// line breaks their own way, and drop those a control has no room for.
func (vm *FieldVM) sent(text string) string {
	if vm.Widget == "textarea" {
		return strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(text)
	}
	text = strings.NewReplacer("\r", "", "\n", "").Replace(text)
	if vm.Type == "email" || vm.Type == "url" {
		text = strings.TrimSpace(text)
	}
	return text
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
	decimalPattern  = regexp.MustCompile(`^-?\d+(\.\d+)?$`)
	currencyPattern = regexp.MustCompile(`^[A-Z]{3}$`)
	uuidPattern     = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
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
		return raw != "" && raw != "0", ""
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
		if f.pattern != nil && !f.pattern.MatchString(raw) {
			return nil, msg("error.pattern")
		}
		return raw, ""
	case "int":
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return nil, msg("error.number")
		}
		if message := inRange(float64(n)); message != "" {
			return nil, message
		}
		if n > maxExact {
			return nil, msg("error.max", strconv.Itoa(maxExact))
		}
		if n < -maxExact {
			return nil, msg("error.min", strconv.Itoa(-maxExact))
		}
		return n, ""
	case "float":
		n, err := strconv.ParseFloat(strings.ReplaceAll(raw, ",", "."), 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
			return nil, msg("error.number")
		}
		return n, inRange(n)
	case "decimal":
		raw = typedNumber(raw)
		if !decimalPattern.MatchString(raw) {
			return nil, msg("error.number")
		}
		if dot := strings.Index(raw, "."); dot >= 0 && len(raw)-dot-1 > f.Scale {
			return nil, msg("error.decimals", f.Scale)
		}
		text, whole := decimalText(raw, f.Scale)
		if most := f.Precision - f.Scale; whole > most {
			return nil, msg("error.digits", most)
		}
		n, _ := strconv.ParseFloat(raw, 64)
		return text, inRange(n)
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
		// Around a clock change, a time that does not exist or comes twice is read as one of
		// the two it could be. A date without a time knows no zone.
		for _, layout := range []string{"2006-01-02T15:04", "2006-01-02T15:04:05"} {
			if t, err := time.ParseInLocation(layout, raw, s.cfg.Timezone); err == nil {
				return t.UTC().Format(timeLayout), ""
			}
		}
		return nil, msg("error.date")
	case "time":
		if text := timeText(raw); text != "" {
			return text, ""
		}
		return nil, msg("error.invalid")
	case "enum":
		if _, ok := s.m.Enums[f.Enum].find(raw); !ok {
			return nil, msg("error.choice")
		}
		return raw, ""
	case "ref":
		return raw, ""
	case "money":
		raw = typedNumber(raw)
		if !decimalPattern.MatchString(raw) {
			return nil, msg("error.number")
		}
		// Read digit by digit: a float would be a minor unit off for large amounts.
		whole, fraction, _ := strings.Cut(raw, ".")
		if len(fraction) > 2 {
			return nil, msg("error.decimals", 2)
		}
		minor, err := strconv.ParseInt(whole+(fraction + "00")[:2], 10, 64)
		if err != nil {
			return nil, msg("error.number")
		}
		return checkMoney(f, Money{Minor: minor, Currency: strings.ToUpper(firstOf(strings.TrimSpace(form.Get(f.Name+".currency")), f.DefaultCurrency))}, msg)
	}
	return nil, msg("error.unsupported")
}

// maxExact is the largest whole number that every program reading the JSON API
// holds exactly. It is far enough from what SQLite can count to for sums.
const maxExact = 1<<53 - 1

// checkMoney holds an amount to the field's limits, however it came in.
func checkMoney(f *Field, m Money, msg func(string, ...any) string) (any, string) {
	if !currencyPattern.MatchString(m.Currency) || (len(f.Currencies) > 0 && !contains(f.Currencies, m.Currency)) {
		return nil, msg("error.choice")
	}
	least, most := int64(-maxExact), int64(maxExact)
	if f.Min != nil {
		least = max(least, int64(*f.Min))
	}
	if f.Max != nil {
		most = min(most, int64(*f.Max))
	}
	if m.Minor < least {
		return nil, msg("error.min", amountText(least))
	}
	if m.Minor > most {
		return nil, msg("error.max", amountText(most))
	}
	return m, ""
}

// amountText writes minor units as an amount: 1250 is "12.50".
func amountText(minor int64) string {
	sign, size := "", uint64(minor)
	if minor < 0 {
		sign, size = "-", -size
	}
	return fmt.Sprintf("%s%d.%02d", sign, size/100, size%100)
}

// typedNumber reads a decimal comma as a point, and ".5" as "0.5".
func typedNumber(raw string) string {
	raw = strings.ReplaceAll(raw, ",", ".")
	if rest, negative := strings.CutPrefix(raw, "-"); negative && strings.HasPrefix(rest, ".") {
		return "-0" + rest
	}
	if strings.HasPrefix(raw, ".") {
		return "0" + raw
	}
	return raw
}

// timeText writes a time of day in the one way it is stored: HH:MM, with the
// seconds only when there are any. It is empty for what is no time of day.
func timeText(raw string) string {
	if len(raw) > len("15:04:05") {
		return ""
	}
	t, err := time.Parse("15:04:05", raw)
	if err != nil {
		if t, err = time.Parse("15:04", raw); err != nil {
			return ""
		}
	}
	if t.Second() == 0 {
		return t.Format("15:04")
	}
	return t.Format("15:04:05")
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// decimalText writes a decimal in the one way it is stored, and counts the
// digits before the point. Those kept as text are only equal when they are
// written alike: "5", "05" and "5.0" all become "5.00".
func decimalText(raw string, scale int) (string, int) {
	number, negative := strings.CutPrefix(raw, "-")
	whole, fraction, _ := strings.Cut(number, ".")
	whole = strings.TrimLeft(whole, "0")
	digits := len(whole)
	text := firstOf(whole, "0")
	if scale > 0 {
		text += "." + fraction + strings.Repeat("0", max(0, scale-len(fraction)))
	}
	if negative && strings.Trim(text, "0.") != "" {
		text = "-" + text
	}
	return text, digits
}
