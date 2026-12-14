package server

import "pmapp/internal/auth"

// TokenRoutes is the token route table (spec §5.8.3, G63): the only /api
// routes a personal API token may call, with the scope each needs. Patterns
// are chi patterns exactly as registered (routes_token_test.go checks every
// entry against chi.Walk). Every other route, collab and every admin
// endpoint answers a token with 403 token_not_allowed, and /ws, which knows
// only sessions, with 401 (auth.RequireUser,
// auth.NoToken, auth.RequireAdmin, mutation.RequireAdminProject). Scopes are
// written here and nowhere else.
//
// Pages: a token only reads page metadata and content; page writes, history,
// trash, sharing and collab are session only. The general pages (the hidden
// system project) are public to every user, so an all-projects token reads
// them too; a per-project token never does (the system project cannot be
// chosen for a token).
var TokenRoutes = []auth.TokenRoute{
	// read
	{Method: "GET", Pattern: "/api/projects", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/snapshot", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/members", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/items/{id}", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/items/lookup", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/search", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/items/{id}/attachments", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/attachments/{id}", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/cycles/{id}/burndown", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/progress", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/archived", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/pages", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/pages/{id}", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/analytics", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/analytics/overview", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/openapi.json", Scope: auth.ScopeRead},
	// write (includes read)
	{Method: "POST", Pattern: "/api/projects/{id}/items", Scope: auth.ScopeWrite},
	{Method: "PATCH", Pattern: "/api/items/{id}", Scope: auth.ScopeWrite},
	{Method: "POST", Pattern: "/api/items/{id}/move", Scope: auth.ScopeWrite},
	{Method: "POST", Pattern: "/api/items/{id}/comments", Scope: auth.ScopeWrite},
	{Method: "POST", Pattern: "/api/items/{id}/relations", Scope: auth.ScopeWrite},
	{Method: "DELETE", Pattern: "/api/relations/{id}", Scope: auth.ScopeWrite},
}
