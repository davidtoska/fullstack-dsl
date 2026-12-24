package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"time"
	_ "time/tzdata" // zone names also work in an image without zone files
)

// Config is how one installation is run: everything that is decided where the
// application is deployed and not in the specification.
type Config struct {
	Addr string
	DB   string
	// PublicURL is the origin people use, such as https://desk.example.com, without a trailing slash.
	PublicURL string
	// SecureCookies is set by the flag, and always when PublicURL is https.
	SecureCookies bool
	APIOrigins    []string
	// TrustedProxies are the only senders whose X-Forwarded-* headers are believed.
	TrustedProxies []netip.Prefix
	SetupToken     string
	// Timezone is the zone times are shown and read in. Never nil.
	Timezone        *time.Location
	LogFormat       string // text | json
	ShutdownTimeout time.Duration

	timezoneSet bool
	version     bool
}

// parseConfig reads the flags. Every flag takes its default from the
// environment (-public-url from APP_PUBLIC_URL), and a flag given wins. What
// is left of the arguments is the command to run instead of serving.
func parseConfig(args []string, output io.Writer) (*Config, []string, error) {
	c := &Config{Timezone: time.Local}
	var origins, proxies, zone string
	flags := flag.NewFlagSet("app", flag.ContinueOnError)
	flags.SetOutput(output)
	flags.StringVar(&c.Addr, "addr", "127.0.0.1:8080", "address to listen on")
	flags.StringVar(&c.DB, "db", "app.db", "path of the SQLite database file (created if missing)")
	flags.StringVar(&c.PublicURL, "public-url", "", "the address people use, such as https://desk.example.com; with https, cookies are only sent over HTTPS")
	flags.BoolVar(&c.SecureCookies, "secure-cookies", false, "only send cookies over HTTPS, also without an https -public-url")
	flags.StringVar(&origins, "api-origins", "", "comma-separated origins, such as https://app.example.com, whose pages may call the JSON API")
	flags.StringVar(&proxies, "trusted-proxies", "", "comma-separated addresses or networks, such as 127.0.0.1 or 10.0.0.0/8, whose X-Forwarded-For is believed")
	flags.StringVar(&c.SetupToken, "setup-token", "", "the code that is asked for when the first workspace is created; better given as APP_SETUP_TOKEN")
	flags.StringVar(&zone, "timezone", "", "time zone that times are shown and read in, such as Europe/Oslo (default the server's own)")
	flags.StringVar(&c.LogFormat, "log-format", "text", "text or json")
	flags.DurationVar(&c.ShutdownTimeout, "shutdown-timeout", 8*time.Second, "how long requests in progress may take to finish when the program is stopped")
	flags.BoolVar(&c.version, "version", false, "print the version and exit")
	flags.Usage = func() {
		fmt.Fprint(output, `Usage: app [flags] [command]

Without a command the application is served. Commands:
  backup FILE            write a consistent copy of the database, also while the application runs
  migrate [flags]        bring the database to this version's schema; see "app migrate -h"
  reset-password EMAIL   give a member a new password, which is printed

Every flag can also be set in the environment: -public-url as APP_PUBLIC_URL.

`)
		flags.PrintDefaults()
	}

	var err error
	flags.VisitAll(func(f *flag.Flag) {
		name := "APP_" + strings.ToUpper(strings.ReplaceAll(f.Name, "-", "_"))
		if value := os.Getenv(name); value != "" && f.Name != "version" && err == nil {
			if setErr := flags.Set(f.Name, value); setErr != nil {
				err = fmt.Errorf("%s: %w", name, setErr)
			}
		}
	})
	if err != nil {
		return nil, nil, err
	}
	if err := flags.Parse(args); err != nil {
		return nil, nil, err
	}

	if c.PublicURL != "" {
		u, err := url.Parse(c.PublicURL)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || strings.Trim(u.Path, "/") != "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
			return nil, nil, fmt.Errorf("public-url: %q is not an address such as https://desk.example.com", c.PublicURL)
		}
		c.PublicURL = u.Scheme + "://" + u.Host
		c.SecureCookies = c.SecureCookies || u.Scheme == "https"
	}
	c.APIOrigins = splitList(origins)
	for _, origin := range c.APIOrigins {
		if err := http.NewCrossOriginProtection().AddTrustedOrigin(origin); err != nil {
			return nil, nil, fmt.Errorf("api-origins: %w", err)
		}
	}
	for _, text := range splitList(proxies) {
		prefix, err := netip.ParsePrefix(text)
		if err != nil {
			addr, addrErr := netip.ParseAddr(text)
			if addrErr != nil {
				return nil, nil, fmt.Errorf("trusted-proxies: %q is neither an address nor a network such as 10.0.0.0/8", text)
			}
			prefix = netip.PrefixFrom(addr, addr.BitLen())
		}
		c.TrustedProxies = append(c.TrustedProxies, prefix.Masked())
	}
	if zone != "" {
		if c.Timezone, err = time.LoadLocation(zone); err != nil {
			return nil, nil, fmt.Errorf("timezone: %q is not a time zone such as Europe/Oslo", zone)
		}
		c.timezoneSet = true
	}
	if c.LogFormat != "text" && c.LogFormat != "json" {
		return nil, nil, fmt.Errorf("log-format: %q is neither text nor json", c.LogFormat)
	}
	if c.ShutdownTimeout <= 0 {
		return nil, nil, errors.New("shutdown-timeout must be positive")
	}
	return c, flags.Args(), nil
}

func splitList(text string) []string {
	var out []string
	for _, part := range strings.Split(text, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

// loopback reports whether only this machine can reach the address listened on.
func (c *Config) loopback() bool {
	host, _, err := net.SplitHostPort(c.Addr)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}
