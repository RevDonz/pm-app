package search

import "github.com/google/uuid"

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
	return newParams(q, projectID, ScopeActive, DefaultLimit).args(user)
}

// SearchPagesArgs returns the arguments searchPagesSQL runs with for q in the
// active scope.
func SearchPagesArgs(user uuid.UUID, q string, projectID *uuid.UUID) []any {
	return pageArgs(user, newParams(q, projectID, ScopeActive, DefaultLimit))
}

// LookupArgs returns the arguments lookupSQL runs with for key.
func LookupArgs(user uuid.UUID, key string) []any {
	k, ok := parseKey(key)
	if !ok {
		panic("search: bad key " + key)
	}
	return []any{user, k.project, k.number}
}

// SetStatementTimeout changes the search transactions' statement_timeout for
// the rest of the test (search tests do not run in parallel).
func SetStatementTimeout(t interface{ Cleanup(func()) }, v string) {
	old := statementTimeout
	statementTimeout = v
	t.Cleanup(func() { statementTimeout = old })
}
