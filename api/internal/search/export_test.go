package search

import "github.com/google/uuid"

// Exported for search_test (an external package: it drives the server, which
// imports search).
const (
	SearchSQL = searchSQL
	LookupSQL = lookupSQL
)

// SearchArgs returns the arguments searchSQL runs with for q (trimmed and
// validated like the handler does) in the active scope.
func SearchArgs(user uuid.UUID, q string, projectID *uuid.UUID) []any {
	return newParams(q, projectID, ScopeActive, DefaultLimit).args(user)
}

// LookupArgs returns the arguments lookupSQL runs with for key.
func LookupArgs(user uuid.UUID, key string) []any {
	k, ok := parseKey(key)
	if !ok {
		panic("search: bad key " + key)
	}
	return []any{user, k.project, k.number}
}
