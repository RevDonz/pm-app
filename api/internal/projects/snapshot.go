package projects

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
)

// ItemLoader loads one array of the snapshot (items, intake, relations, ...)
// inside the snapshot's tx. The owning packages provide them (projects cannot
// import items and the Fase 2 packages).
type ItemLoader func(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error)

// Loaders fill the snapshot's arrays. A nil loader leaves its array empty.
type Loaders struct {
	Items     ItemLoader // the board's items (lean DTOs)
	Intake    ItemLoader // pending and snoozed intake items (lean DTOs)
	Relations ItemLoader // relations whose items are both not deleted
	Cycles    ItemLoader // every cycle of the project
	Modules   ItemLoader
	Views     ItemLoader // shared saved views only
	Pages     ItemLoader // live pages, metadata only (protocol 4)
}

// Snapshot is what a board loads before applying realtime events. The arrays
// after Members are filled by Loaders, in the same tx as everything else, and
// are always arrays (never null), so a client reads [] as "none".
type Snapshot struct {
	Project   Project  `json:"project"`
	Statuses  []Status `json:"statuses"`
	Labels    []Label  `json:"labels"`
	Members   []Member `json:"members"`
	Items     []any    `json:"items"`
	Intake    []any    `json:"intake"`
	Relations []any    `json:"relations"`
	Cycles    []any    `json:"cycles"`
	Modules   []any    `json:"modules"`
	Views     []any    `json:"views"`
	Pages     []any    `json:"pages"`
	Seq       int64    `json:"seq"`
	Protocol  int      `json:"protocol"` // events.ProtocolVersion
}

// load runs l, or returns [] when l is nil or returns nil.
func (l ItemLoader) load(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	if l == nil {
		return []any{}, nil
	}
	out, err := l(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []any{}
	}
	return out, nil
}

// LoadSnapshot reads the whole snapshot in one REPEATABLE READ transaction, so
// seq matches the data. The private-project check runs in the same tx.
func LoadSnapshot(ctx context.Context, pool *pgxpool.Pool, user auth.User, projectID uuid.UUID, l Loaders) (*Snapshot, *httpx.Error) {
	var snap *Snapshot
	err := db.WithTxIso(ctx, pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := Require(ctx, q, user, projectID); e != nil {
			return e
		}
		p, err := q.GetProject(ctx, projectID)
		if err != nil {
			return err
		}
		sts, err := q.ListStatuses(ctx, projectID)
		if err != nil {
			return err
		}
		lbs, err := q.ListLabels(ctx, projectID)
		if err != nil {
			return err
		}
		members, err := listMembers(ctx, q, p.IsPrivate, projectID)
		if err != nil {
			return err
		}
		seq, err := q.GetProjectEventSeq(ctx, projectID)
		if err != nil {
			return err
		}
		s := &Snapshot{Project: toProject(p), Members: members, Seq: seq, Protocol: events.ProtocolVersion,
			Statuses: make([]Status, len(sts)), Labels: make([]Label, len(lbs))}
		for _, a := range []struct {
			dst  *[]any
			load ItemLoader
		}{
			{&s.Items, l.Items}, {&s.Intake, l.Intake}, {&s.Relations, l.Relations},
			{&s.Cycles, l.Cycles}, {&s.Modules, l.Modules}, {&s.Views, l.Views}, {&s.Pages, l.Pages},
		} {
			if *a.dst, err = a.load.load(ctx, q, projectID); err != nil {
				return err
			}
		}
		for i, st := range sts {
			s.Statuses[i] = Status{ID: st.ID, Name: st.Name, Category: st.Category, Position: st.Position, Color: st.Color}
		}
		for i, l := range lbs {
			s.Labels[i] = toLabel(l)
		}
		snap = s
		return nil
	})
	if err != nil {
		var he *httpx.Error
		if errors.As(err, &he) {
			return nil, he
		}
		return nil, internalErr()
	}
	return snap, nil
}

// listMembers returns every active user for a public project and the active
// project_members for a private one.
func listMembers(ctx context.Context, q *dbq.Queries, private bool, projectID uuid.UUID) ([]Member, error) {
	out := []Member{}
	if private {
		rows, err := q.ListProjectMemberUsers(ctx, projectID)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			out = append(out, Member{ID: r.ID, Name: r.Name, Handle: r.Handle, AvatarColor: r.AvatarColor, Role: r.Role})
		}
		return out, nil
	}
	rows, err := q.ListActiveUsersForSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		out = append(out, Member{ID: r.ID, Name: r.Name, Handle: r.Handle, AvatarColor: r.AvatarColor, Role: r.Role})
	}
	return out, nil
}
