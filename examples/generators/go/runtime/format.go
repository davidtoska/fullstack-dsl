package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Value is a field of a record, ready to be shown.
type Value struct {
	Text string
	Tone string // semantic tone of an enum value: neutral | info | success | warning | danger
	Href string
	Null bool
	True bool
}

func (s *Server) continental() bool {
	switch strings.SplitN(s.m.App.Locale, "-", 2)[0] {
	case "nb", "nn", "no", "da", "de", "fi":
		return true
	}
	return false
}

func (s *Server) formatDate(iso string) string {
	t, err := time.Parse("2006-01-02", iso)
	if err != nil {
		return iso
	}
	if s.continental() {
		return t.Format("02.01.2006")
	}
	return t.Format("2 Jan 2006")
}

func (s *Server) formatTime(iso string) string {
	t, err := time.Parse(time.RFC3339Nano, iso)
	if err != nil {
		return iso
	}
	t = t.In(s.cfg.Timezone)
	if s.continental() {
		return t.Format("02.01.2006 15:04")
	}
	return t.Format("2 Jan 2006 15:04")
}

func (s *Server) formatMoney(m Money) string {
	amount, negative := strings.CutPrefix(amountText(m.Minor), "-")
	whole, fraction, _ := strings.Cut(amount, ".")
	group, decimal := ",", "."
	if s.continental() {
		group, decimal = "\u00a0", ","
	}
	var b strings.Builder
	for i, digit := range whole {
		if i > 0 && (len(whole)-i)%3 == 0 {
			b.WriteString(group)
		}
		b.WriteRune(digit)
	}
	text := b.String() + decimal + fraction + "\u00a0" + m.Currency
	if negative {
		return "\u2212" + text
	}
	return text
}

// withUnit says what a number counts: "30 minutes", and "1 minute".
func (s *Server) withUnit(number, unit string) string {
	key := "unit." + unit
	if number == "1" || number == "-1" {
		key += ".one"
	}
	return number + "\u00a0" + s.m.msg(key)
}

// display formats one field. References are resolved through labels, keyed by
// target entity and then by id.
func (s *Server) display(f *Field, v any, labels map[string]map[string]string) Value {
	if v == nil {
		return Value{Null: true}
	}
	switch f.Kind {
	case "bool":
		on, _ := v.(bool)
		if on {
			return Value{Text: s.m.msg("value.yes"), True: true}
		}
		return Value{Text: s.m.msg("value.no")}
	case "enum":
		value := fmt.Sprint(v)
		if option, ok := s.m.Enums[f.Enum].find(value); ok {
			return Value{Text: option.Label, Tone: firstOf(option.Tone, "neutral")}
		}
		return Value{Text: value, Tone: "neutral"}
	case "date":
		return Value{Text: s.formatDate(fmt.Sprint(v))}
	case "datetime":
		return Value{Text: s.formatTime(fmt.Sprint(v))}
	case "money":
		if m, ok := v.(Money); ok {
			return Value{Text: s.formatMoney(m)}
		}
	case "ref":
		id := fmt.Sprint(v)
		if label, ok := labels[f.Ref][id]; ok {
			return Value{Text: label}
		}
		return Value{Text: id}
	case "int":
		if f.Unit != "" {
			return Value{Text: s.withUnit(fmt.Sprint(v), f.Unit)}
		}
	case "float":
		if n, ok := v.(float64); ok {
			return Value{Text: strconv.FormatFloat(n, 'f', -1, 64)}
		}
	}
	return Value{Text: fmt.Sprint(v)}
}
