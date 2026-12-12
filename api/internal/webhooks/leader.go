package webhooks

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// lockLeader is the advisory key of the delivery worker's leader, registered
// in internal/jobs/prune.go.
const lockLeader int64 = 0x706d_0007

// leaderTimeout bounds each statement on the leader's connection.
const leaderTimeout = 5 * time.Second

// leader is the session lock that makes this process the only one that
// delivers. It lives as long as its connection, which the leader keeps out of
// the pool for its whole term: one of pool_max_conns (20 in production) is
// permanently taken.
type leader struct{ conn *pgxpool.Conn }

// elect tries to become the leader; nil when another process leads or the
// database is not reachable.
func (w *Worker) elect(ctx context.Context) *leader {
	actx, cancel := context.WithTimeout(ctx, leaderTimeout)
	defer cancel()
	conn, err := w.pool.Acquire(actx)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("webhook worker: acquire the leader connection", "err", err)
		}
		return nil
	}
	var got bool
	if err := conn.QueryRow(actx, `SELECT pg_try_advisory_lock($1)`, lockLeader).Scan(&got); err != nil {
		if ctx.Err() == nil {
			slog.Warn("webhook worker: leader lock", "err", err)
		}
		(&leader{conn}).discard() // the lock may have been taken
		return nil
	}
	if !got {
		conn.Release()
		return nil
	}
	return &leader{conn}
}

// check asks the leader's session for a sign of life. An error means the
// session, and the lock with it, is gone or may be.
func (l *leader) check(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, leaderTimeout)
	defer cancel()
	_, err := l.conn.Exec(ctx, `SELECT 1`)
	return err
}

// release gives the lock back, also when the term's context has ended. A
// connection that cannot unlock is closed: it must not return to the pool
// with the lock.
func (l *leader) release() {
	ctx, cancel := context.WithTimeout(context.Background(), leaderTimeout)
	defer cancel()
	if _, err := l.conn.Exec(ctx, `SELECT pg_advisory_unlock($1)`, lockLeader); err != nil {
		l.discard()
		return
	}
	l.conn.Release()
}

func (l *leader) discard() {
	ctx, cancel := context.WithTimeout(context.Background(), leaderTimeout)
	defer cancel()
	_ = l.conn.Conn().Close(ctx)
	l.conn.Release() // the pool destroys a closed connection
}
