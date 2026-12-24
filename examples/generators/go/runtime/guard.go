package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"modernc.org/sqlite"
)

// What stands between strangers and the parts of the server that are costly
// or worth guessing at. Every client shares one guard: whoever is held back at
// one door is held back at the others.

type guard struct {
	accounts  *limiter // failed sign-ins per address and email, and wrong passwords of someone signed in
	addresses *limiter // failed sign-ins per address, whichever the emails
	signups   *limiter // workspaces created per address
	crowds    *limiter // both, for an address that many may share
	pace      *pacer   // requests per user, when the specification limits them
	hashing   chan struct{}
	setupCode string // asked for when the first workspace is created; empty when there is none to claim
	localOnly bool   // nothing says that others can reach the server, so a visitor on this machine needs no code
	proxied   sync.Once
}

func newGuard(rate RateLimit) *guard {
	const window = 10 * time.Minute
	return &guard{
		accounts: newLimiter(8, window),
		// An office shares one address, so this is far above what one person mistypes.
		addresses: newLimiter(100, window),
		signups:   newLimiter(30, window),
		// More than a crowd does, and far less than a machine can.
		crowds: newLimiter(2000, window),
		pace:   newPacer(rate),
		// Stretching a password takes a processor for a good while. Half of them are left to everyone else.
		hashing: make(chan struct{}, (runtime.NumCPU()+1)/2),
	}
}

// ---------------------------------------------------------------------------
// Attempts, counted in memory
// ---------------------------------------------------------------------------

// throttled says that there have been too many attempts, and when to come back.
type throttled struct{ wait time.Duration }

func (t *throttled) Error() string { return "too many attempts" }

// tooMany reports whether an error is a refusal for trying too often, and says when to try again.
func tooMany(w http.ResponseWriter, err error) bool {
	var limit *throttled
	if !errors.As(err, &limit) {
		return false
	}
	w.Header().Set("Retry-After", strconv.Itoa(int(limit.wait/time.Second)+1))
	return true
}

const maxKeys = 10_000

// A limiter counts attempts per key within a window. Keys are digests, so
// what a stranger types decides nothing about how much memory is used, and
// there are never more of them than maxKeys.
type limiter struct {
	mu     sync.Mutex
	window time.Duration
	max    int
	hits   map[[sha256.Size]byte][]time.Time
}

func newLimiter(max int, window time.Duration) *limiter {
	return &limiter{max: max, window: window, hits: map[[sha256.Size]byte][]time.Time{}}
}

// take counts an attempt before it is made, so that many at once cannot all
// slip under the limit. It returns the attempt's number, or a refusal.
func (l *limiter) take(key string) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now, k := time.Now(), sha256.Sum256([]byte(key))
	hits := l.recent(l.hits[k], now)
	if len(hits) >= l.max {
		return 0, &throttled{wait: hits[0].Add(l.window).Sub(now)}
	}
	if _, known := l.hits[k]; !known && len(l.hits) >= maxKeys {
		l.makeRoom(now)
	}
	l.hits[k] = append(hits, now)
	return len(hits) + 1, nil
}

// release takes back an attempt that turned out not to be one to count.
func (l *limiter) release(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	k := sha256.Sum256([]byte(key))
	if hits := l.hits[k]; len(hits) > 1 {
		l.hits[k] = hits[:len(hits)-1]
	} else {
		delete(l.hits, k)
	}
}

func (l *limiter) recent(hits []time.Time, now time.Time) []time.Time {
	first := slices.IndexFunc(hits, func(t time.Time) bool { return now.Sub(t) < l.window })
	if first < 0 {
		return nil
	}
	return hits[first:]
}

// makeRoom forgets what is out of the window, or else whoever has been quiet the longest.
func (l *limiter) makeRoom(now time.Time) {
	var quiet [sha256.Size]byte
	oldest := now
	for k, hits := range l.hits {
		last := hits[len(hits)-1]
		if now.Sub(last) >= l.window {
			delete(l.hits, k)
		} else if !last.After(oldest) {
			quiet, oldest = k, last
		}
	}
	if len(l.hits) >= maxKeys {
		delete(l.hits, quiet)
	}
}

// A pacer holds each user to a number of requests a minute. Unused requests
// are saved up to the size of the burst.
type pacer struct {
	mu    sync.Mutex
	rate  float64 // requests a second; zero is without limit
	burst float64
	users map[string]allowance
}

type allowance struct {
	left float64
	at   time.Time
}

func newPacer(rate RateLimit) *pacer {
	burst := rate.Burst
	if burst < 1 {
		burst = rate.PerMinute
	}
	return &pacer{rate: float64(rate.PerMinute) / 60, burst: float64(burst), users: map[string]allowance{}}
}

func (p *pacer) take(user string) error {
	if p.rate <= 0 {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	saved := func(a allowance) float64 { return min(p.burst, a.left+now.Sub(a.at).Seconds()*p.rate) }
	left := p.burst
	if a, known := p.users[user]; known {
		left = saved(a)
	} else if len(p.users) >= maxKeys {
		for id, a := range p.users {
			if saved(a) >= p.burst { // the same as never having been here
				delete(p.users, id)
			}
		}
	}
	if left < 1 {
		return &throttled{wait: time.Duration((1 - left) / p.rate * float64(time.Second))}
	}
	p.users[user] = allowance{left: left - 1, at: now}
	return nil
}

// ---------------------------------------------------------------------------
// Password hashing, a few at a time
// ---------------------------------------------------------------------------

// errBusy means that the server cannot take this on right now, and may in a moment.
var errBusy = errors.New("the server is busy")

// busy reports whether an error is about the load on the server and not about the request.
func busy(err error) bool {
	var failure *sqlite.Error
	if errors.As(err, &failure) {
		code := failure.Code() & 0xff
		return code == 5 || code == 6 // SQLITE_BUSY, SQLITE_LOCKED
	}
	return errors.Is(err, errBusy) || errors.Is(err, context.Canceled)
}

// retrySoon is the Retry-After of an answer from a busy server, in seconds.
const retrySoon = "5"

// turn waits for a processor to hash with. Nobody waits for long: a queue
// without an end would be the same problem in another place.
func (g *guard) turn(ctx context.Context) (done func(), err error) {
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	select {
	case g.hashing <- struct{}{}:
		return func() { <-g.hashing }, nil
	case <-timeout.C:
	case <-ctx.Done():
	}
	return nil, errBusy
}

func (g *guard) hash(ctx context.Context, password string) (string, error) {
	done, err := g.turn(ctx)
	if err != nil {
		return "", err
	}
	defer done()
	return hashPassword(password)
}

func (g *guard) verify(ctx context.Context, stored, password string) (bool, error) {
	done, err := g.turn(ctx)
	if err != nil {
		return false, err
	}
	defer done()
	return verifyPassword(stored, password), nil
}

// newPassword makes up a password that can be read aloud: no letter looks like a digit.
func newPassword(minLength int) (string, error) {
	const letters = "abcdefghjkmnpqrstuvwxyz23456789"
	var out strings.Builder
	b := make([]byte, 1)
	for n := 0; n < 20 || out.Len() < minLength; {
		if _, err := rand.Read(b); err != nil {
			return "", err
		}
		if int(b[0]) >= 256/len(letters)*len(letters) {
			continue // would make some letters likelier than others
		}
		if n > 0 && n%5 == 0 {
			out.WriteByte('-')
		}
		out.WriteByte(letters[int(b[0])%len(letters)])
		n++
	}
	return out.String(), nil
}

// ---------------------------------------------------------------------------
// Who is asking
// ---------------------------------------------------------------------------

// clientIP is the address a request comes from. A proxy's word for it is
// taken only when the proxy is one of those configured, and then only for the
// last address that is not itself such a proxy: everything before that was
// written by the client.
func (s *Server) clientIP(r *http.Request) netip.Addr {
	peer := parseIP(r.RemoteAddr)
	if !s.trustsProxy(peer) {
		return peer
	}
	client := peer
	hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	for _, hop := range slices.Backward(hops) {
		addr := parseIP(strings.TrimSpace(hop))
		if !addr.IsValid() {
			break
		}
		client = addr
		if !s.trustsProxy(addr) {
			break
		}
	}
	return client
}

func (s *Server) trustsProxy(addr netip.Addr) bool {
	return slices.ContainsFunc(s.cfg.TrustedProxies, func(p netip.Prefix) bool { return p.Contains(addr) })
}

// parseIP reads an address, with or without a port.
func parseIP(text string) netip.Addr {
	if host, _, err := net.SplitHostPort(text); err == nil {
		text = host
	}
	addr, _ := netip.ParseAddr(strings.Trim(text, "[]"))
	return addr.Unmap().WithZone("")
}

// origin is what attempts are counted by. An IPv6 client has a whole /64 to
// choose addresses from, so that is one origin. Shared means that everyone
// arrives from the same address, behind a proxy the server was not told
// about: the usual limit per address would then shut all of them out together,
// so a much higher one is used. There is always one, since anyone on a private
// network can send the header.
func (s *Server) origin(r *http.Request) (name string, shared bool) {
	addr := s.clientIP(r)
	peer := parseIP(r.RemoteAddr)
	if r.Header.Get("X-Forwarded-For") != "" && !s.trustsProxy(peer) && (peer.IsLoopback() || peer.IsPrivate()) {
		shared = true
		s.guard.proxied.Do(func() {
			slog.Warn("requests arrive through a proxy that is not in -trusted-proxies, so sign-ins and signups per address have only a very high limit", "proxy", peer.String())
		})
	}
	if addr.Is6() {
		if prefix, err := addr.Prefix(64); err == nil {
			return prefix.String(), shared
		}
	}
	return addr.String(), shared
}

// direct reports whether a request comes from this machine and went through
// nothing on the way. A proxy that was not configured gives itself away by the
// name people used, or by the headers it adds.
func direct(r *http.Request) bool {
	for _, header := range []string{"Forwarded", "Via", "X-Real-Ip", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
		if r.Header.Get(header) != "" {
			return false
		}
	}
	host := r.Host
	if name, _, err := net.SplitHostPort(host); err == nil {
		host = name
	}
	return parseIP(r.RemoteAddr).IsLoopback() && (strings.EqualFold(host, "localhost") || parseIP(host).IsLoopback())
}

// ---------------------------------------------------------------------------
// The security log: who signed in, and who changed whose access
// ---------------------------------------------------------------------------

type securityEvent struct {
	Tenant string
	Actor  string // who did it; empty when nobody was signed in
	Target string // whose account it is about
	Event  string // message "security.<Event>"
	Detail string
}

// securityLogDays is how long entries are kept. They hold addresses, which are not to be kept for ever.
const securityLogDays = 365

// record writes to the security log, in the transaction of what it is about.
// A failed sign-in is not written: anyone could then fill the disk. The server
// log has them, and the table gets one entry when an account is throttled.
func (s *Server) record(ctx context.Context, db execer, r *http.Request, e securityEvent) error {
	table := quote(s.m.Identity.Tables["securityLog"])
	if _, err := db.ExecContext(ctx, fmt.Sprintf(`DELETE FROM %s WHERE "occurred_at" < strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ', 'now', '-%d days')`, table, securityLogDays)); err != nil {
		return err
	}
	address := ""
	if r != nil {
		if addr := s.clientIP(r); addr.IsValid() {
			address = addr.String()
		}
	}
	_, err := db.ExecContext(ctx, `INSERT INTO `+table+` ("tenant_id", "actor_id", "target_id", "event", "detail", "address") VALUES (?, ?, ?, ?, ?, ?)`,
		optional(e.Tenant), optional(e.Actor), optional(e.Target), e.Event, optional(e.Detail), optional(address))
	return err
}

type SecurityVM struct {
	At      string
	Event   string
	Actor   string
	Target  string
	Detail  string
	Address string
}

type SecurityPage struct {
	Page
	Entries []SecurityVM
	Next    string
	Days    int
}

const securityPageSize = 100

// securityPage shows administrators what happened to the workspace's accounts, newest first.
func (s *Server) securityPage(w http.ResponseWriter, r *http.Request, a *Actor) {
	if !a.Admin {
		s.fail(w, r, a, http.StatusForbidden, nil)
		return
	}
	page := SecurityPage{Page: s.base(w, r, a, s.m.msg("security.title")), Days: securityLogDays}
	t := s.m.Identity.Tables
	before, err := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	if err != nil {
		before = 1 << 62
	}
	rows, err := s.db.QueryContext(r.Context(), `
		SELECT l."id", l."occurred_at", l."event", COALESCE(l."detail", ''), COALESCE(l."address", ''), COALESCE(a."display_name", ''), COALESCE(u."display_name", '')
		FROM `+quote(t["securityLog"])+` AS l
		LEFT JOIN `+quote(t["users"])+` AS a ON a."id" = l."actor_id"
		LEFT JOIN `+quote(t["users"])+` AS u ON u."id" = l."target_id"
		WHERE l."tenant_id" = ? AND l."id" < ? ORDER BY l."id" DESC LIMIT ?`, a.TenantID, before, securityPageSize+1)
	if err != nil {
		s.fail(w, r, a, http.StatusInternalServerError, err)
		return
	}
	defer rows.Close()
	last := int64(0)
	for rows.Next() {
		var id int64
		var e SecurityVM
		if err := rows.Scan(&id, &e.At, &e.Event, &e.Detail, &e.Address, &e.Actor, &e.Target); err != nil {
			s.fail(w, r, a, http.StatusInternalServerError, err)
			return
		}
		if len(page.Entries) == securityPageSize {
			page.Next = r.URL.Path + "?before=" + strconv.FormatInt(last, 10)
			break
		}
		last = id
		e.At, e.Event = s.formatTime(e.At), s.m.msg("security."+e.Event)
		page.Entries = append(page.Entries, e)
	}
	if err := rows.Err(); err != nil {
		s.fail(w, r, a, http.StatusInternalServerError, err)
		return
	}
	s.render(w, http.StatusOK, "security", page)
}
