package server

import (
	"fmt"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// PasswordLimiter throttles requests that carry a track password, per client.
//
// Checking a password is deliberately expensive, and nothing else stops a
// client from guessing as fast as it can send requests — at the admin
// password, or at every private track at once via the list endpoint. Requests
// without a password never check one, so they are never throttled.
//
// It is a token bucket: each client may make `burst` password requests at
// once, refilled at `rate` per second.
type PasswordLimiter struct {
	applies    func(*http.Request) bool // which requests cost a token
	message    string                   // what a throttled client is told
	rate       float64
	burst      float64
	trustProxy bool
	now        func() time.Time // replaceable in tests

	mu      sync.Mutex
	buckets map[string]*bucket
}

type bucket struct {
	tokens float64
	last   time.Time
}

// maxBuckets bounds memory: past this many clients, idle ones are dropped,
// then whichever was seen longest ago.
const maxBuckets = 4096

// NewPasswordLimiter allows `burst` password requests per client, refilling at
// one every `every`. With trustProxy set, the client is taken from the
// X-Forwarded-For / X-Real-IP headers a reverse proxy adds — only enable that
// behind a proxy you control, since clients can otherwise forge them.
func NewPasswordLimiter(burst int, every time.Duration, trustProxy bool) *PasswordLimiter {
	return &PasswordLimiter{
		applies:    func(r *http.Request) bool { return r.Header.Get("X-Track-Password") != "" },
		message:    "too many password attempts — wait a moment and try again",
		rate:       1 / every.Seconds(),
		burst:      float64(burst),
		trustProxy: trustProxy,
		now:        time.Now,
		buckets:    map[string]*bucket{},
	}
}

// NewAnonymousWriteLimiter limits the requests a PasswordLimiter lets through
// free: those with no password. Wrapped around saves, it stops a script from
// hammering tracks that anyone may edit.
func NewAnonymousWriteLimiter(burst int, every time.Duration, trustProxy bool) *PasswordLimiter {
	l := NewPasswordLimiter(burst, every, trustProxy)
	l.applies = func(r *http.Request) bool { return r.Header.Get("X-Track-Password") == "" }
	l.message = "too many saves in a row — wait a moment and try again"
	return l
}

// Wrap applies the limit to a handler.
func (l *PasswordLimiter) Wrap(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !l.applies(r) {
			h(w, r)
			return
		}
		ok, wait := l.allow(l.clientKey(r))
		if !ok {
			w.Header().Set("Retry-After", fmt.Sprint(int(math.Ceil(wait.Seconds()))))
			writeError(w, http.StatusTooManyRequests, l.message)
			return
		}
		h(w, r)
	}
}

// allow takes a token for key, reporting how long to wait if none is left.
func (l *PasswordLimiter) allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()

	b, found := l.buckets[key]
	if !found {
		if len(l.buckets) >= maxBuckets {
			l.dropIdle(now)
		}
		if len(l.buckets) >= maxBuckets {
			l.dropOldest()
		}
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	b.tokens = math.Min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
}

// dropIdle forgets clients whose bucket has refilled: they are
// indistinguishable from a client never seen before. Caller holds l.mu.
func (l *PasswordLimiter) dropIdle(now time.Time) {
	for k, b := range l.buckets {
		if b.tokens+now.Sub(b.last).Seconds()*l.rate >= l.burst {
			delete(l.buckets, k)
		}
	}
}

// dropOldest forgets the client seen longest ago. Caller holds l.mu.
func (l *PasswordLimiter) dropOldest() {
	oldest, found := "", false
	for k, b := range l.buckets {
		if !found || b.last.Before(l.buckets[oldest].last) {
			oldest, found = k, true
		}
	}
	delete(l.buckets, oldest)
}

func (l *PasswordLimiter) clientKey(r *http.Request) string {
	if l.trustProxy {
		// Only the last X-Forwarded-For entry can be believed: it is the
		// address our own proxy saw and added. Everything before it arrived
		// from the client, who could put a new address there on every request
		// and never be limited. Some proxies add a second header rather than
		// extending the first, so take the last header too.
		if xff := r.Header.Values("X-Forwarded-For"); len(xff) > 0 {
			last := xff[len(xff)-1]
			if ip := strings.TrimSpace(last[strings.LastIndex(last, ",")+1:]); ip != "" {
				return addrKey(ip)
			}
		}
		if ip := strings.TrimSpace(r.Header.Get("X-Real-IP")); ip != "" {
			return addrKey(ip)
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return addrKey(host)
}

// addrKey is the part of an address that identifies a client. One IPv6
// customer normally holds a whole /64 and can use a new address from it for
// every request, so the /64 counts as one client.
func addrKey(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	a = a.Unmap()
	if a.Is4() {
		return a.String()
	}
	p, err := a.WithZone("").Prefix(64)
	if err != nil {
		return ip
	}
	return p.String()
}
