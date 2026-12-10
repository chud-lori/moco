package server

import (
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"moco/internal/auth"
)

const (
	authBurst          = 10
	authRefillInterval = 6 * time.Second
	maxRateBuckets     = 10000
)

// ipRateLimiter is an in-memory token bucket per client IP.
type ipRateLimiter struct {
	mu      sync.Mutex
	buckets map[string]*tokenBucket
	burst   float64
	refill  time.Duration
	now     func() time.Time
}

type tokenBucket struct {
	tokens float64
	last   time.Time
}

func newIPRateLimiter(burst int, refill time.Duration) *ipRateLimiter {
	return &ipRateLimiter{
		buckets: map[string]*tokenBucket{},
		burst:   float64(burst),
		refill:  refill,
		now:     time.Now,
	}
}

func (l *ipRateLimiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= maxRateBuckets {
			l.pruneFull(now)
		}
		b = &tokenBucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	b.tokens = min(l.burst, b.tokens+float64(now.Sub(b.last))/float64(l.refill))
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (l *ipRateLimiter) pruneFull(now time.Time) {
	for key, b := range l.buckets {
		if b.tokens+float64(now.Sub(b.last))/float64(l.refill) >= l.burst {
			delete(l.buckets, key)
		}
	}
}

func (s *Server) rateLimited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authLimiter.allow(clientIP(r)) {
			w.Header().Set("Retry-After", "60")
			writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many attempts, try again in a minute"})
			return
		}
		next(w, r)
	}
}

// writePasswordHashError answers 503 when every Argon2 slot stayed busy, 500 otherwise.
func writePasswordHashError(w http.ResponseWriter, err error) {
	if errors.Is(err, auth.ErrBusy) {
		w.Header().Set("Retry-After", "5")
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "server is busy, try again in a few seconds"})
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "password hashing failed"})
}

// clientIP trusts CF-Connecting-IP, then X-Real-IP, only from a loopback or private peer, i.e. the local nginx.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
		for _, header := range []string{"CF-Connecting-IP", "X-Real-IP"} {
			if real := strings.TrimSpace(r.Header.Get(header)); real != "" {
				return real
			}
		}
	}
	return host
}
