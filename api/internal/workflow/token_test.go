package workflow_test

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/items"
	"pmapp/internal/rank"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/workflow"
)

// tokenEnv: the api with member Budi and his write token for project P.
type tokenEnv struct {
	*apienv.Env
	Budi uuid.UUID
	Tok  string
}

func newTokenEnv(t *testing.T) *tokenEnv {
	t.Helper()
	e := apienv.New(t, "TOK", nil)
	budi := e.User("budi@x.test", "Budi", "member")
	return &tokenEnv{Env: e, Budi: budi, Tok: testutil.InsertAPIToken(t, e.Pool, budi, testutil.TokenOpts{})}
}

func (e *tokenEnv) requesterTask(title string) items.DTO {
	e.T.Helper()
	return e.CreateIn(e.P, fmt.Sprintf(`{"title":%q,"requester_name":"Sari","requester_email":"sari@kantor.id"}`, title))
}

// snapshot is what a refused move must leave untouched.
type snapshot struct {
	outbox, version, seq int
	status               uuid.UUID
}

func (e *tokenEnv) snap(itemID uuid.UUID) snapshot {
	e.T.Helper()
	it := e.Load(itemID)
	return snapshot{
		outbox:  e.Count(`SELECT count(*) FROM email_outbox WHERE item_id = $1`, itemID),
		version: int(it.Version),
		seq:     e.Count(`SELECT event_seq::int FROM projects WHERE id = $1`, e.P.ID),
		status:  it.StatusID,
	}
}

func (e *tokenEnv) tokenMove(itemID, to uuid.UUID, extra string) (int, string, string) {
	e.T.Helper()
	body := fmt.Sprintf(`{"status_id":%q%s}`, to, extra)
	rec := e.DoToken("POST", "/api/items/"+itemID.String()+"/move", body, e.Tok)
	if rec.Code >= 400 {
		er := apienv.ErrOf(e.T, rec)
		return rec.Code, er.Code, er.Message
	}
	return rec.Code, "", ""
}

const msgMoveEmail = "Perubahan status ini mengirim email ke pemohon. Lakukan lewat aplikasi."

func TestTokenMoveQueuingRequesterEmailIsForbidden(t *testing.T) {
	e := newTokenEnv(t)
	for _, c := range []struct {
		name, category, extra string
	}{
		{"to awaiting", "awaiting_confirmation", ""},
		{"done redirected to awaiting", "done", ""},
		{"cancelled, notify by default", "cancelled", ""},
		{"cancelled, notify explicit", "cancelled", `,"notify_requester":true`},
	} {
		it := e.requesterTask(c.name)
		before := e.snap(it.ID)
		code, errc, msg := e.tokenMove(it.ID, e.Status(c.category), c.extra)
		assert.Equal(t, http.StatusForbidden, code, c.name)
		assert.Equal(t, "token_not_allowed", errc, c.name)
		assert.Equal(t, msgMoveEmail, msg, c.name)
		assert.Equal(t, before, e.snap(it.ID), "%s: nothing written", c.name)
	}
}

func TestTokenMoveWithoutEmailAllowed(t *testing.T) {
	e := newTokenEnv(t)
	plain := e.Create("Tanpa pemohon")
	code, _, msg := e.tokenMove(plain.ID, e.Status("done"), "")
	assert.Equal(t, http.StatusOK, code, msg)
	assert.Equal(t, "done", e.Category(plain.ID))

	closed := e.requesterTask("Tutup tanpa konfirmasi")
	code, _, msg = e.tokenMove(closed.ID, e.Status("done"), `,"close_without_confirmation_reason":"selesai di telepon"`)
	assert.Equal(t, http.StatusOK, code, msg)
	assert.Equal(t, "done", e.Category(closed.ID))

	quiet := e.requesterTask("Batal diam-diam")
	code, _, msg = e.tokenMove(quiet.ID, e.Status("cancelled"), `,"notify_requester":false`)
	assert.Equal(t, http.StatusOK, code, msg)
	assert.Equal(t, "cancelled", e.Category(quiet.ID))

	started := e.requesterTask("Mulai dikerjakan")
	code, _, msg = e.tokenMove(started.ID, e.Status("started"), "")
	assert.Equal(t, http.StatusOK, code, msg)

	assert.Zero(t, e.Count(`SELECT count(*) FROM email_outbox`), "no requester email at all")
}

// requesterMails counts the requester-facing outbox rows of an item.
func requesterMails(ctx context.Context, t *testing.T, tx pgx.Tx, itemID uuid.UUID) int {
	t.Helper()
	var n int
	require.NoError(t, tx.QueryRow(ctx, `SELECT count(*) FROM email_outbox WHERE item_id = $1
	    AND kind IN ('awaiting_confirmation','developer_reply','cancelled')`, itemID).Scan(&n))
	return n
}

func TestPlanMatchesTransitionEmails(t *testing.T) {
	e := newTokenEnv(t)
	actor := items.Actor{UserID: &e.UID, Label: "Admin", Kind: "member"}
	reason := "ditutup lewat telepon"
	off := false
	on := true
	type tc struct {
		name  string
		item  func() items.DTO
		input func(it items.DTO) workflow.MoveInput
		want  bool
	}
	move := func(category string) func(items.DTO) workflow.MoveInput {
		return func(it items.DTO) workflow.MoveInput {
			return workflow.MoveInput{ItemID: it.ID, ToStatusID: e.Status(category), Actor: actor}
		}
	}
	cases := []tc{
		{"awaiting", func() items.DTO { return e.requesterTask("a") }, move("awaiting_confirmation"), true},
		{"done-redirect", func() items.DTO { return e.requesterTask("b") }, move("done"), true},
		{"done-closed", func() items.DTO { return e.requesterTask("c") }, func(it items.DTO) workflow.MoveInput {
			in := move("done")(it)
			in.CloseWithoutConfirmationReason = &reason
			return in
		}, false},
		{"cancel notify on", func() items.DTO { return e.requesterTask("d") }, func(it items.DTO) workflow.MoveInput {
			in := move("cancelled")(it)
			in.NotifyRequesterOnCancel = &on
			return in
		}, true},
		{"cancel notify off", func() items.DTO { return e.requesterTask("e") }, func(it items.DTO) workflow.MoveInput {
			in := move("cancelled")(it)
			in.NotifyRequesterOnCancel = &off
			return in
		}, false},
		{"reorder", func() items.DTO { return e.requesterTask("f") }, func(it items.DTO) workflow.MoveInput {
			key, err := rank.After(it.SortKey)
			require.NoError(t, err)
			return workflow.MoveInput{ItemID: it.ID, ToStatusID: it.StatusID, SortKey: key, Actor: actor}
		}, false},
		{"open→open", func() items.DTO { return e.requesterTask("g") }, move("started"), false},
		{"requester-less done", func() items.DTO { return e.Create("h") }, move("done"), false},
	}
	for _, c := range cases {
		it := c.item()
		in := c.input(it)
		require.NoError(t, db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
			plan, err := e.WF.PlanMove(ctx, tx, in)
			require.NoError(t, err, c.name)
			before := requesterMails(ctx, t, tx, it.ID)
			_, err = e.WF.Move(ctx, tx, in)
			require.NoError(t, err, c.name)
			queued := requesterMails(ctx, t, tx, it.ID) > before
			assert.Equal(t, queued, plan.QueuesRequesterEmail, "%s: plan vs emails queued", c.name)
			assert.Equal(t, c.want, plan.QueuesRequesterEmail, c.name)
			return nil
		}), c.name)
	}
}

// The plan writes nothing: same locks and rules as Move, no row changed.
func TestPlanMoveWritesNothing(t *testing.T) {
	e := newTokenEnv(t)
	it := e.requesterTask("Rencana saja")
	before := e.snap(it.ID)
	actor := items.Actor{UserID: &e.UID, Label: "Admin", Kind: "member"}
	require.NoError(t, db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		plan, err := e.WF.PlanMove(ctx, tx, workflow.MoveInput{ItemID: it.ID, ToStatusID: e.Status("done"), Actor: actor})
		require.NoError(t, err)
		assert.True(t, plan.QueuesRequesterEmail)
		assert.Equal(t, e.Status("awaiting_confirmation"), plan.TargetStatusID, "done is redirected to awaiting")
		return nil
	}))
	assert.Equal(t, before, e.snap(it.ID))
	assert.Zero(t, e.Count(`SELECT count(*) FROM confirmations WHERE item_id = $1`, it.ID))
}

func TestSessionPathsUnchanged(t *testing.T) {
	e := newTokenEnv(t)
	it := e.requesterTask("Lewat aplikasi")
	rec := e.Move(it.ID, e.Status("awaiting_confirmation"), nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE item_id = $1 AND kind = 'awaiting_confirmation'`, it.ID))

	gone := e.requesterTask("Dibatalkan lewat aplikasi")
	rec = e.Move(gone.ID, e.Status("cancelled"), nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE item_id = $1 AND kind = 'cancelled'`, gone.ID))

	// a session move records the plain name; a token move records "(API)"
	plain := e.Create("Label")
	rec = e.Move(plain.ID, e.Status("started"), nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "Admin", *apienv.LastActivity(e.Activities(plain.ID)).ActorLabel)
	code, _, msg := e.tokenMove(plain.ID, e.Status("done"), "")
	require.Equal(t, http.StatusOK, code, msg)
	last := apienv.LastActivity(e.Activities(plain.ID))
	assert.Equal(t, "Budi (API)", *last.ActorLabel)
	assert.Equal(t, e.Budi, *last.ActorUserID)
}
