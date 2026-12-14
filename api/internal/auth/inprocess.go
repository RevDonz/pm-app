package auth

import "context"

type inProcessKey struct{}

type inProcess struct {
	user   User
	policy *TokenPolicy
}

// InProcess marks ctx for a request the api makes to its own routes on behalf
// of u, a token principal that TokenGate.Authenticate already let in (the MCP
// endpoint). Such a request is not authenticated or counted again; it reaches
// only the routes of policy, with the scope u's token has. The key is private,
// so no request from outside can carry the mark.
func InProcess(ctx context.Context, u User, policy *TokenPolicy) context.Context {
	return context.WithValue(ctx, inProcessKey{}, inProcess{user: u, policy: policy})
}

func inProcessFrom(ctx context.Context) (inProcess, bool) {
	in, ok := ctx.Value(inProcessKey{}).(inProcess)
	return in, ok
}
