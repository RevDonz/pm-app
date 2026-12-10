package httpx

import (
	"net/http"
	"strings"
)

// RequireOrigin rejects every request that is not GET, HEAD or OPTIONS unless its
// Origin header equals baseURL (scheme://host[:port]). A missing Origin is rejected
// too. An empty baseURL rejects everything (fail closed).
func RequireOrigin(baseURL string) func(http.Handler) http.Handler {
	want := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method {
			case http.MethodGet, http.MethodHead, http.MethodOptions:
				next.ServeHTTP(w, r)
				return
			}
			if want == "" || r.Header.Get("Origin") != want {
				WriteError(w, &Error{Status: http.StatusForbidden, Code: "bad_origin", Message: "Permintaan ditolak"})
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
