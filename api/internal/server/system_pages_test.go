package server_test

// "Halaman umum": pages outside any project live in one hidden system project.
// Its pages work like any project's; nothing else of it is a project.

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/notify"
	"pmapp/internal/projects"
	"pmapp/internal/testutil/apienv"
)

var sys = "/api/projects/" + projects.SystemID.String()

func newPage(e *apienv.Env, body string) uuid.UUID {
	e.T.Helper()
	rec := e.Do("POST", sys+"/pages", body, e.C)
	require.Equal(e.T, 201, rec.Code, rec.Body.String())
	var out struct {
		Page struct {
			ID uuid.UUID `json:"id"`
		} `json:"page"`
	}
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Page.ID
}

func TestEveryMemberReadsAndWritesGeneralPages(t *testing.T) {
	e := apienv.New(t, "BIL", nil)
	e.User("m@x.test", "Mira", "member")
	m := e.Login("m@x.test")

	rec := e.Do("POST", sys+"/pages", `{"title":"Notulen"}`, m)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	mine := newPage(e, `{"title":"Panduan"}`) // the admin's
	require.Equal(t, 201, e.Do("POST", sys+"/pages", `{"title":"Lampiran","parent_id":"`+mine.String()+`"}`, m).Code)
	require.Equal(t, 200, e.Do("GET", sys+"/pages", "", m).Code)
	require.Equal(t, 200, e.Do("PATCH", "/api/pages/"+mine.String(), `{"title":"Panduan klien"}`, m).Code)
	require.Equal(t, 200, e.Do("GET", "/api/pages/"+mine.String(), "", m).Code)
	require.Equal(t, 200, e.Do("GET", sys+"/snapshot", "", m).Code)

	// Deleting and sharing keep the creator-or-admin rules.
	assert.Equal(t, 403, e.Do("DELETE", "/api/pages/"+mine.String(), "", m).Code)
	assert.Equal(t, 403, e.Do("POST", "/api/pages/"+mine.String()+"/share", "", m).Code)
	// It has a sub-page, which must be confirmed first, here too.
	share := e.Do("POST", "/api/pages/"+mine.String()+"/share", "", e.C)
	require.Equal(t, 409, share.Code, share.Body.String())
	var asked struct {
		Subpages []struct {
			ID string `json:"id"`
		} `json:"subpages"`
	}
	require.NoError(t, json.Unmarshal(share.Body.Bytes(), &asked))
	require.Len(t, asked.Subpages, 1)
	require.Equal(t, 200, e.Do("POST", "/api/pages/"+mine.String()+"/share", `{"confirmed_subpage_ids":["`+asked.Subpages[0].ID+`"]}`, e.C).Code)
	require.Equal(t, 200, e.Do("DELETE", "/api/pages/"+mine.String()+"/share", "", e.C).Code)
	require.Equal(t, 204, e.Do("DELETE", "/api/pages/"+mine.String(), "", e.C).Code)
	require.Equal(t, 200, e.Do("GET", sys+"/pages/trash", "", m).Code)
	require.Equal(t, 200, e.Do("POST", "/api/pages/"+mine.String()+"/restore", "", e.C).Code)
}

func TestTheSystemProjectIsNoProject(t *testing.T) {
	e := apienv.New(t, "BIL", nil)
	ctx := context.Background()

	for _, path := range []string{"/api/projects", "/api/projects?archived=1", "/api/analytics/overview"} {
		rec := e.Do("GET", path, "", e.C)
		require.Equal(t, 200, rec.Code, path)
		assert.NotContains(t, rec.Body.String(), projects.SystemID.String(), path)
	}

	other := e.User("m@x.test", "Mira", "member")
	var done string
	require.NoError(t, e.Pool.QueryRow(ctx, `SELECT id::text FROM statuses WHERE project_id = $1 AND category = 'done'`, projects.SystemID).Scan(&done))
	refused := []struct{ method, path, body string }{
		{"POST", sys + "/items", `{"title":"x"}`},
		{"PATCH", sys, `{"name":"Lain"}`},
		{"PATCH", sys, `{"is_private":true}`},
		{"POST", sys + "/archive", ""},
		{"POST", sys + "/unarchive", ""},
		{"POST", sys + "/members", `{"user_id":"` + other.String() + `"}`},
		{"DELETE", sys + "/members/" + e.UID.String(), ""},
		{"POST", sys + "/labels", `{"name":"a","color":"#000000"}`},
		{"POST", sys + "/statuses", `{"name":"Baru","category":"started","color":"#000000"}`},
		{"POST", sys + "/cycles", `{"name":"S1","start_date":"2030-01-01","end_date":"2030-01-08"}`},
		{"POST", sys + "/modules", `{"name":"M"}`},
		{"POST", sys + "/views", `{"name":"V","scope":"personal","layout":"board","filter":{"v":1}}`},
		{"POST", sys + "/views", `{"name":"V","scope":"shared","layout":"board","filter":{"v":1}}`},
		{"POST", sys + "/archive-closed", `{"status_id":"` + done + `"}`},
		{"POST", sys + "/import/trello", `{"board":{"lists":[],"cards":[]}}`},
		{"GET", sys + "/analytics", ""},
	}
	state := func() (s string) {
		require.NoError(t, e.Pool.QueryRow(ctx, `SELECT concat_ws('/', p.name, p.is_private, p.archived_at, p.item_seq, p.event_seq,
			(SELECT count(*) FROM work_items WHERE project_id = p.id), (SELECT count(*) FROM labels WHERE project_id = p.id),
			(SELECT count(*) FROM statuses WHERE project_id = p.id), (SELECT count(*) FROM project_members WHERE project_id = p.id),
			(SELECT count(*) FROM cycles WHERE project_id = p.id), (SELECT count(*) FROM modules WHERE project_id = p.id),
			(SELECT count(*) FROM saved_views WHERE project_id = p.id))
			FROM projects p WHERE p.id = $1`, projects.SystemID).Scan(&s))
		return s
	}
	before := state()
	for _, r := range refused {
		rec := e.Do(r.method, r.path, r.body, e.C)
		assert.Equal(t, 403, rec.Code, "%s %s: %s", r.method, r.path, rec.Body.String())
		assert.Equal(t, "system_project", apienv.ErrOf(t, rec).Code, "%s %s", r.method, r.path)
	}
	assert.Equal(t, before, state())
}

// Tasks can only be there after a rollback to the previous image, which shows
// the system project as an ordinary one. They stay out of sight afterwards.
func TestTasksOfAnOldImageStayOutOfSight(t *testing.T) {
	e := apienv.New(t, "BIL", nil)
	ctx := context.Background()
	system := func(on bool) {
		_, err := e.Pool.Exec(ctx, `UPDATE projects SET is_system = $2, created_by = $3 WHERE id = $1`, projects.SystemID, on, e.UID)
		require.NoError(t, err)
	}
	system(false)
	rec := e.Do("POST", sys+"/items", `{"title":"zebra liar","assignee_ids":["`+e.UID.String()+`"]}`, e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var it items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &it))
	system(true)
	require.NoError(t, db.WithTx(ctx, e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		return notify.New(nil, mail.NewRenderer("pm-app", apienv.BaseURL), apienv.BaseURL).
			Create(ctx, tx, notify.Input{UserIDs: []uuid.UUID{e.UID}, ItemID: it.ID, Kind: notify.KindAssigned, Actor: items.Actor{Label: "Orang"}})
	}))

	for _, scope := range []string{"active", "archived", "intake"} {
		rec = e.Do("GET", "/api/search?q=zebra&scope="+scope, "", e.C)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		assert.NotContains(t, rec.Body.String(), "zebra liar", scope)
	}
	assert.Equal(t, 404, e.Do("GET", "/api/items/lookup?key="+it.Key, "", e.C).Code)
	rec = e.Do("POST", "/api/items/"+it.ID.String()+"/requester/resend", "", e.C)
	assert.Equal(t, 403, rec.Code, rec.Body.String())
	assert.Equal(t, "system_project", apienv.ErrOf(t, rec).Code)
	rec = e.Do("GET", "/api/notifications", "", e.C)
	require.Equal(t, 200, rec.Code)
	assert.NotContains(t, rec.Body.String(), "zebra liar")
	rec = e.Do("GET", "/api/notifications/unread-count", "", e.C)
	assert.Contains(t, rec.Body.String(), `0`)
}

// Search hits, inbox rows and mention emails lead to /pages/{id}: the system
// project's key is "" for the client.
func TestGeneralPageLinksCarryNoProjectKey(t *testing.T) {
	e := apienv.New(t, "BIL", nil)
	ctx := context.Background()
	mira := e.User("m@x.test", "Mira", "member")
	id := newPage(e, `{"title":"Pengumuman zebra"}`)

	rec := e.Do("GET", "/api/search?q=zebra", "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var found struct {
		Pages []struct {
			Project struct{ Key, Name string } `json:"project"`
		} `json:"pages"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &found))
	require.Len(t, found.Pages, 1)
	assert.Equal(t, "", found.Pages[0].Project.Key)
	assert.Equal(t, "Halaman umum", found.Pages[0].Project.Name)

	require.NoError(t, db.WithTx(ctx, e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		_, _, err := notify.New(nil, mail.NewRenderer("pm-app", apienv.BaseURL), apienv.BaseURL).CreatePage(ctx, tx, notify.PageInput{
			PageID: id, ProjectID: projects.SystemID, ProjectKey: "HALUMUM", PageTitle: "Pengumuman zebra",
			UserIDs: []uuid.UUID{mira}, EmailUserIDs: []uuid.UUID{mira}, Actor: items.Actor{UserID: &e.UID},
		})
		return err
	}))
	var text, html string
	require.NoError(t, e.Pool.QueryRow(ctx, `SELECT text, html FROM email_outbox WHERE to_email = 'm@x.test'`).Scan(&text, &html))
	assert.Contains(t, text, apienv.BaseURL+"/pages/"+id.String())
	assert.NotContains(t, text+html, "HALUMUM")

	rec = e.Do("GET", "/api/notifications", "", e.Login("m@x.test"))
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"project_key":""`)
	assert.Contains(t, rec.Body.String(), id.String())
}
