package server

import "pmapp/internal/auth"

// MCPRoutes are the only /api routes the MCP endpoint (internal/mcpserver)
// can reach on behalf of a token: a closed list, without any delete. They are
// TokenRoutes rows, plus creating a page, which REST keeps session only.
var MCPRoutes = []auth.TokenRoute{
	{Method: "GET", Pattern: "/api/projects", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/snapshot", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/items/{id}", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/items/lookup", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/search", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/projects/{id}/pages", Scope: auth.ScopeRead},
	{Method: "GET", Pattern: "/api/pages/{id}", Scope: auth.ScopeRead},
	{Method: "POST", Pattern: "/api/projects/{id}/items", Scope: auth.ScopeWrite},
	{Method: "PATCH", Pattern: "/api/items/{id}", Scope: auth.ScopeWrite},
	{Method: "POST", Pattern: "/api/items/{id}/move", Scope: auth.ScopeWrite},
	{Method: "POST", Pattern: "/api/items/{id}/comments", Scope: auth.ScopeWrite},
	{Method: "POST", Pattern: "/api/projects/{id}/pages", Scope: auth.ScopeWrite},
}
