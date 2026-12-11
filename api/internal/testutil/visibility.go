package testutil

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// VisFixture is a shared private-project visibility scenario.
type VisFixture struct {
	Public, Private, Flipped                                uuid.UUID
	Member, NonMember, AdminMember, AdminNonMember, Removed uuid.UUID
}

// NewVisFixture builds: Public; Private with members Member and AdminMember
// (Removed was added, then removed); Flipped, created public then made private
// with only AdminMember as member.
func NewVisFixture(t testing.TB, pool *pgxpool.Pool) VisFixture {
	t.Helper()
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("visfixture: %v\n%s", err, sql)
		}
	}
	id := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }
	user := func(handle, role string) uuid.UUID {
		u := id()
		exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		      VALUES ($1, $2, $3, $3, 'x', $4, '#000')`, u, handle+"@vis.test", handle, role)
		return u
	}
	f := VisFixture{
		Public: id(), Private: id(), Flipped: id(),
		Member: user("vmember", "member"), NonMember: user("vnonmember", "member"),
		AdminMember: user("vadminmember", "admin"), AdminNonMember: user("vadminnonmember", "admin"),
		Removed: user("vremoved", "member"),
	}
	exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES
	      ($1,'VPUB','Public',false,$4), ($2,'VPRV','Private',true,$4), ($3,'VFLP','Flipped',false,$4)`,
		f.Public, f.Private, f.Flipped, f.AdminMember)
	for _, u := range []uuid.UUID{f.Member, f.AdminMember, f.Removed} {
		exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1,$2)`, f.Private, u)
	}
	exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, f.Private, f.Removed)
	for _, u := range []uuid.UUID{f.Member, f.AdminMember, f.Removed} {
		exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1,$2)`, f.Flipped, u)
	}
	exec(`UPDATE projects SET is_private = true WHERE id = $1`, f.Flipped)
	exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id <> $2`, f.Flipped, f.AdminMember)
	return f
}

func (f VisFixture) Users() []uuid.UUID {
	return []uuid.UUID{f.Member, f.NonMember, f.AdminMember, f.AdminNonMember, f.Removed}
}

func (f VisFixture) Projects() []uuid.UUID { return []uuid.UUID{f.Public, f.Private, f.Flipped} }

// Expect reports whether user may see project.
func (f VisFixture) Expect(user, project uuid.UUID) bool {
	switch project {
	case f.Public:
		return true
	case f.Private:
		return user == f.Member || user == f.AdminMember
	case f.Flipped:
		return user == f.AdminMember
	}
	return false
}
