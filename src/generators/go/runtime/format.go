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
	t, err := time.Parse(timeLayout, iso)
	if err != nil {
		if t, err = time.Parse(time.RFC3339Nano, iso); err != nil {
			return iso
		}
	}
	if s.continental() {
		return t.Local().Format("02.01.2006 15:04")
	}
	return t.Local().Format("2 Jan 2006 15:04")
}

func (s *Server) formatMoney(m Money) string {
	negative := m.Minor < 0
	if negative {
		m.Minor = -m.Minor
	}
	whole := strconv.FormatInt(m.Minor/100, 10)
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
	text := fmt.Sprintf("%s%s%02d\u00a0%s", b.String(), decimal, m.Minor%100, m.Currency)
	if negative {
		return "\u2212" + text
	}
	return text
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
	case "decimal":
		if n, ok := v.(float64); ok {
			return Value{Text: strconv.FormatFloat(n, 'f', f.Scale, 64)}
		}
		if n, ok := v.(int64); ok {
			return Value{Text: strconv.FormatFloat(float64(n), 'f', f.Scale, 64)}
		}
	case "float":
		if n, ok := v.(float64); ok {
			return Value{Text: strconv.FormatFloat(n, 'f', -1, 64)}
		}
	}
	return Value{Text: fmt.Sprint(v)}
}
