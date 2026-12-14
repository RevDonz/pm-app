package search

import (
	"github.com/google/uuid"

	"pmapp/internal/auth"
)

// Exported for search_test (an external package: it drives the server, which
// imports search).
var (
	SearchSQL      = searchSQL
	SearchPagesSQL = searchPagesSQL
	PagesPlanner   = pagesPlanner
	LookupSQL      = lookupSQL
	AnyWord        = anyWord
)

// SearchArgs returns the arguments searchSQL runs with for q (trimmed and
// validated like the handler does) in the active scope.
func SearchArgs(user uuid.UUID, q string, projectID *uuid.UUID) []any {
	return SearchArgsFor(auth.User{ID: user}, q, projectID)
}

// SearchArgsFor is SearchArgs for any principal (a token too).
func SearchArgsFor(p auth.User, q string, projectID *uuid.UUID) []any {
	return newParams(q, projectID, ScopeActive, DefaultLimit).args(p)
}

// SearchPagesArgs returns the arguments searchPagesSQL runs with for q in the
// active scope.
func SearchPagesArgs(user uuid.UUID, q string, projectID *uuid.UUID) []any {
	return SearchPagesArgsFor(auth.User{ID: user}, q, projectID)
}

// SearchPagesArgsFor is SearchPagesArgs for any principal.
func SearchPagesArgsFor(p auth.User, q string, projectID *uuid.UUID) []any {
	return pageArgs(p, newParams(q, projectID, ScopeActive, DefaultLimit))
}

// LookupArgs returns the arguments lookupSQL runs with for key, for a session.
func LookupArgs(user uuid.UUID, key string) []any {
	return LookupArgsFor(auth.User{ID: user}, key)
}

// LookupArgsFor is LookupArgs for any principal.
func LookupArgsFor(p auth.User, key string) []any {
	k, ok := parseKey(key)
	if !ok {
		panic("search: bad key " + key)
	}
	return lookupArgs(p, k)
}

// SetStatementTimeout changes the search transactions' statement_timeout for
// the rest of the test (search tests do not run in parallel).
func SetStatementTimeout(t interface{ Cleanup(func()) }, v string) {
	old := statementTimeout
	statementTimeout = v
	t.Cleanup(func() { statementTimeout = old })
}
