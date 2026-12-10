package jobs

import (
	"context"
	"log/slog"
	"runtime/debug"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Job is one periodic task. LockID is its pg advisory lock key.
type Job struct {
	Name     string
	LockID   int64
	Interval time.Duration
	Run      func(ctx context.Context) error
}

// Runner runs jobs on their intervals. Every tick first takes a session-level
// pg_try_advisory_lock on a dedicated connection; a container that does not
// get it skips the tick because another one is running that job.
type Runner struct {
	pool *pgxpool.Pool
	jobs []Job
	// StartDelay is the wait before each job's first run (default 5s).
	StartDelay time.Duration
}

// NewRunner returns a Runner for jobs.
func NewRunner(pool *pgxpool.Pool, jobs []Job) *Runner {
	return &Runner{pool: pool, jobs: jobs, StartDelay: 5 * time.Second}
}

// Run starts every job and returns once ctx is cancelled and they all stopped.
func (r *Runner) Run(ctx context.Context) {
	done := make(chan struct{})
	for _, j := range r.jobs {
		go func() {
			defer func() { done <- struct{}{} }()
			r.loop(ctx, j)
		}()
	}
	for range r.jobs {
		<-done
	}
}

func (r *Runner) loop(ctx context.Context, j Job) {
	timer := time.NewTimer(r.StartDelay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		r.tick(ctx, j)
		timer.Reset(j.Interval)
	}
}

// tick runs j once if its advisory lock is free. It never panics and never
// returns an error: failures are logged.
func (r *Runner) tick(ctx context.Context, j Job) {
	conn, err := r.pool.Acquire(ctx)
	if err != nil {
		if ctx.Err() == nil {
			slog.Error("jobs: acquire connection", "job", j.Name, "err", err)
		}
		return
	}
	var got bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, j.LockID).Scan(&got); err != nil {
		if ctx.Err() == nil {
			slog.Error("jobs: advisory lock, discarding connection", "job", j.Name, "err", err)
		}
		// The lock may or may not have been taken: never return this session
		// to the pool, or a held lock would outlive the tick.
		_ = conn.Conn().Close(context.WithoutCancel(ctx))
		conn.Release()
		return
	}
	if !got {
		slog.Debug("jobs: skipped, another instance holds the lock", "job", j.Name)
		conn.Release()
		return
	}
	defer func() {
		// Unlock even when ctx is cancelled. If it fails the session still
		// holds the lock: close the connection so the server drops it.
		uctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, err := conn.Exec(uctx, `SELECT pg_advisory_unlock($1)`, j.LockID); err != nil {
			slog.Error("jobs: advisory unlock, discarding connection", "job", j.Name, "err", err)
			_ = conn.Conn().Close(uctx)
		}
		conn.Release()
	}()
	r.safeRun(ctx, j)
}

func (r *Runner) safeRun(ctx context.Context, j Job) {
	defer func() {
		if p := recover(); p != nil {
			slog.Error("jobs: panic", "job", j.Name, "panic", p, "stack", string(debug.Stack()))
		}
	}()
	if err := j.Run(ctx); err != nil && ctx.Err() == nil {
		slog.Error("jobs: failed", "job", j.Name, "err", err)
	}
}
