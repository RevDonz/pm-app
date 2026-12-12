package auth

import (
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"

	"pmapp/internal/httpx"
)

// TokenRoute is one row of the token route table (server/routes_token.go,
// spec §5.8.3): a chi route pattern as registered, its method, and the scope
// a token needs for it ("read" or "write"; write includes read).
type TokenRoute struct {
	Method, Pattern, Scope string
}

// TokenPolicy is the token route table, the one place token scopes are
// written. RequireUser consults it for every token principal; a route that
// is not in it is closed to tokens.
type TokenPolicy struct {
	scopes map[string]string // "METHOD pattern" → scope
}

// NewTokenPolicy builds the policy. It panics on an unknown scope or a
// duplicate (method, pattern): the table is static, so that is a programming
// error caught by any test that builds a server.
func NewTokenPolicy(routes []TokenRoute) *TokenPolicy {
	p := &TokenPolicy{scopes: make(map[string]string, len(routes))}
	for _, rt := range routes {
		if rt.Scope != ScopeRead && rt.Scope != ScopeWrite {
			panic(fmt.Sprintf("auth: token route %s %s: unknown scope %q", rt.Method, rt.Pattern, rt.Scope))
		}
		key := rt.Method + " " + rt.Pattern
		if _, dup := p.scopes[key]; dup {
			panic("auth: duplicate token route " + key)
		}
		p.scopes[key] = rt.Scope
	}
	return p
}

// Lookup returns the scope a token needs for method on the exact chi route
// pattern; ok is false when the route is not open to tokens (and always for
// a nil policy).
func (p *TokenPolicy) Lookup(method, pattern string) (scope string, ok bool) {
	if p == nil {
		return "", false
	}
	scope, ok = p.scopes[method+" "+pattern]
	return scope, ok
}

// WithTokenPolicy sets the token route table RequireUser(s) enforces. Call it
// once, before any handler is mounted (server.New); without it every token
// principal is refused (safe default).
func (s *Sessions) WithTokenPolicy(p *TokenPolicy) *Sessions {
	s.tokenPolicy = p
	return s
}

// authorize checks a token request against the table: the chi route pattern
// that matched, and the method.
func (p *TokenPolicy) authorize(g *TokenGrant, r *http.Request) *httpx.Error {
	pattern := ""
	if rc := chi.RouteContext(r.Context()); rc != nil {
		pattern = rc.RoutePattern()
	}
	scope, ok := p.Lookup(r.Method, pattern)
	if !ok {
		return TokenNotAllowed("")
	}
	if scope == ScopeWrite && g.Scope != ScopeWrite {
		return ErrTokenReadOnly()
	}
	return nil
}
