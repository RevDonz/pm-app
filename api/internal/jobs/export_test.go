package jobs

import "context"

// Tick runs one scheduled tick of j.
func Tick(r *Runner, ctx context.Context, j Job) { r.tick(ctx, j) }
