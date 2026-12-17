package analytics_test

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/db/dbq"
	"pmapp/internal/filter"
	"pmapp/internal/items"
)

// notLoaded are the items.DTO fields LoadProjectForAnalytics leaves at zero,
// because neither filter.Match nor Compute reads them. (Requester is loaded
// with its Email only; leanOf does that part.)
var notLoaded = []string{"HasDescription", "DescriptionRev", "SortKey", "CreatedBy", "Bug", "Version", "UpdatedAt",
	"IntakeState", "IntakeSnoozedUntil", "ParentID", "AttachmentCount", "IsPublic", "Requesters"}

// leanOf is d as LoadProjectForAnalytics would return it.
func leanOf(d items.DTO) items.DTO {
	v := reflect.ValueOf(&d).Elem()
	for _, f := range notLoaded {
		v.FieldByName(f).SetZero()
	}
	if d.Requester.HasEmail() {
		d.Requester = &items.Requester{Email: d.Requester.Email}
	} else {
		d.Requester = nil
	}
	return d
}

// fullOf is d with every notLoaded field set to a non-zero value.
func fullOf(t *testing.T, d items.DTO) items.DTO {
	t.Helper()
	accepted, day, id := "accepted", "2026-12-01", newID()
	d.HasDescription, d.DescriptionRev, d.SortKey, d.CreatedBy, d.Version, d.UpdatedAt = true, 3, "a0", id, 7, now
	d.IntakeState, d.IntakeSnoozedUntil, d.ParentID, d.AttachmentCount = &accepted, &day, &id, 2
	d.IsPublic = true
	d.Requesters = []items.RequesterEntry{{Name: "Rina", Email: "rina@x.test"}}
	d.Bug = &items.Bug{Severity: &accepted}
	if d.Requester == nil {
		d.Requester = &items.Requester{}
	}
	d.Requester = &items.Requester{Name: "Rina", Email: d.Requester.Email, Confirmation: &items.Confirmation{}, LastEmail: &items.LastEmail{}}
	for _, f := range notLoaded {
		require.False(t, reflect.ValueOf(d).FieldByName(f).IsZero(), "fullOf sets %s", f)
	}
	return d
}

// leanFixture fills a project with an overdue, a rich (every column and child
// kind), a name-only-requester, an archived and an accepted item, which are
// the analytics item set, plus a pending, a deleted and another project's item.
func leanFixture(e *env) (p, plain, rich, nameOnly, arch, acc uuid.UUID) {
	e.t.Helper()
	p = e.project("LN", "Ramping", false)
	other := e.project("LO", "Lain", false)
	u := e.user("rina", "member")
	label, mod, cy := newID(), newID(), newID()
	e.exec(`INSERT INTO labels (id, project_id, name, color) VALUES ($1, $2, 'backend', '#111111')`, label, p)
	e.exec(`INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, 'API', $3)`, mod, p, e.admin)
	e.exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1, $2, 'S1', '2026-12-07', '2026-12-20', $3)`, cy, p, e.admin)
	plain = e.item(p, "backlog", now, "due_date = '2026-12-01'") // overdue
	// rich has every column and child set, so a field read by mistake, or not
	// read, shows up in the comparisons.
	rich = e.item(p, "started", now.Add(-time.Hour), `type = 'bug', priority = 'high', description = '{"type":"doc"}', description_text = 'x',
		description_rev = 3, due_date = '2026-12-20', start_date = '2026-12-10', estimate_points = 5, requester_name = 'Rina',
		requester_email = 'rina@x.test', bug_severity = 'major', version = 7, parent_id = $2, cycle_id = $3, share_token = 'x', share_token_hash = sha256('x')`, plain, cy)
	e.exec(`INSERT INTO item_requesters (id, item_id, name, email, position) VALUES ($1, $2, 'Rina', 'rina@x.test', 0)`, newID(), rich)
	e.assign(rich, e.admin, u)
	e.exec(`INSERT INTO work_item_labels (item_id, label_id) VALUES ($1, $2)`, rich, label)
	e.exec(`INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2)`, rich, mod)
	e.exec(`INSERT INTO confirmations (id, item_id, round, status, expires_at) VALUES ($1, $2, 1, 'pending', now())`, newID(), rich)
	e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key)
		VALUES ($1, $2, $3, $4, 'a.txt', 'text/plain', 1, decode(repeat('00', 32), 'hex'), 'key-1')`, newID(), p, rich, e.admin)
	nameOnly = e.item(p, "review", now, "requester_name = 'Tanpa email'")
	arch = e.item(p, "done", now, "archived_at = $2", now)
	acc = e.item(p, "unstarted", now, "intake_state = 'accepted'")
	for _, it := range []uuid.UUID{arch, e.item(p, "backlog", now, "intake_state = 'pending'"), e.item(p, "done", now, "deleted_at = $2", now), e.item(other, "done", now, "")} {
		e.assign(it, u)
	}
	return p, plain, rich, nameOnly, arch, acc
}

// TestLoadProjectForAnalyticsIsLean: the analytics item set of one project
// (archived and accepted included; not pending, deleted or another
// project's), each item exactly its full DTO minus notLoaded.
func TestLoadProjectForAnalyticsIsLean(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	p, plain, rich, nameOnly, arch, acc := leanFixture(e)
	q := dbq.New(e.pool)
	got, err := items.LoadProjectForAnalytics(ctx, q, p)
	require.NoError(t, err)
	byID := map[uuid.UUID]items.DTO{}
	for _, d := range got {
		byID[d.ID] = d
	}
	require.Len(t, got, 5)
	for _, id := range []uuid.UUID{plain, rich, nameOnly, arch, acc} {
		full, err := items.Load(ctx, q, id)
		require.NoError(t, err)
		g := byID[id]
		require.True(t, full.CreatedAt.Equal(g.CreatedAt))
		assert.Equal(t, leanOf(full), g)
		if id == rich {
			v := reflect.ValueOf(full)
			for _, f := range reflect.VisibleFields(v.Type()) {
				if f.IsExported() && f.Name != "ArchivedAt" && !strings.HasPrefix(f.Name, "Intake") {
					assert.False(t, v.FieldByIndex(f.Index).IsZero(), "the rich item sets %s", f.Name)
				}
			}
		}
	}
	empty, err := items.LoadProjectForAnalytics(ctx, q, e.project("LE", "Kosong", false))
	require.NoError(t, err)
	assert.Equal(t, []items.DTO{}, empty)
}

// TestComputeNeedsOnlyLoadedFields: Compute gives the same report for the
// items as LoadProjectForAnalytics loads them and for their full DTOs with
// every dropped field set, so Compute cannot start to read a dropped field
// unnoticed.
func TestComputeNeedsOnlyLoadedFields(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	p, _, rich, _, arch, _ := leanFixture(e)
	q := dbq.New(e.pool)
	lean, err := items.LoadProjectForAnalytics(ctx, q, p)
	require.NoError(t, err)
	full := make([]items.DTO, len(lean))
	for i, d := range lean {
		f, err := items.Load(ctx, q, d.ID)
		require.NoError(t, err)
		full[i] = fullOf(t, f)
	}
	in := analytics.Input{Users: map[uuid.UUID]string{e.admin: "admin"}, Range: dayRange("2026-12-01", "2026-12-12"), Today: wibDate("2026-12-12"),
		History: []analytics.HistoryRow{
			{ID: newID(), ItemID: rich, Category: "cancelled", At: now.Add(-50 * time.Hour)},
			{ID: newID(), ItemID: rich, Category: "started", At: now.Add(-40 * time.Hour)},
			{ID: newID(), ItemID: arch, Category: "done", At: now.Add(-30 * time.Hour)},
		},
		Ctx: filter.Ctx{MeID: e.admin, Today: wibDate("2026-12-12"), Category: map[uuid.UUID]string{}}}
	sts, err := q.ListStatuses(ctx, p)
	require.NoError(t, err)
	for _, s := range sts {
		in.Statuses = append(in.Statuses, analytics.StatusInfo{ID: s.ID, Name: s.Name, Category: s.Category})
		in.Ctx.Category[s.ID] = s.Category
	}
	lbs, err := q.ListLabels(ctx, p)
	require.NoError(t, err)
	for _, l := range lbs {
		in.Labels = append(in.Labels, analytics.LabelInfo{ID: l.ID, Name: l.Name, Color: l.Color})
	}
	for _, tc := range []struct {
		filters string
		want    analytics.Totals
	}{
		{`{}`, analytics.Totals{Open: 4, Overdue: 1, Created: 5, Done: 1, Cancelled: 1}},
		{`{"type":["bug"],"assignee_ids":["me"],"requester":"with"}`, analytics.Totals{Open: 1, Created: 1, Cancelled: 1}},
	} {
		in.Spec, err = filter.Parse([]byte(`{"v":1,"filters":` + tc.filters + `}`))
		require.NoError(t, err)
		in.Items = full
		want := analytics.Compute(in)
		in.Items = lean
		assert.Equal(t, want, analytics.Compute(in), tc.filters)
		assert.Equal(t, tc.want, want.Totals, tc.filters)
		assert.Len(t, want.ByLabel, 1, tc.filters)
		assert.NotEmpty(t, want.ByAssignee, tc.filters)
	}
}

// TestFilterNeedsOnlyLoadedFields: on the shared filter vectors, Match gives
// the same answer for an item as LoadProjectForAnalytics loads it. A filter
// key that starts to read a dropped field fails here through its vectors, and
// a new key fails until the vectors cover it: each key of the spec
// (intake_states aside, which analytics clears) must have a vector whose item
// matches and one whose item does not because of that key.
func TestFilterNeedsOnlyLoadedFields(t *testing.T) {
	raw, err := os.ReadFile("../filter/testdata/cases.json")
	require.NoError(t, err)
	var cases []parityVector
	require.NoError(t, json.Unmarshal(raw, &cases))
	type seen struct{ yes, no bool }
	keys := map[string]*seen{}
	ft := reflect.TypeFor[filter.Filters]()
	for i := range ft.NumField() {
		if n := ft.Field(i).Name; n != "IntakeStates" {
			keys[n] = &seen{}
		}
	}
	for _, c := range cases {
		item, spec, ctx := c.decode(t)
		spec.Filters.IntakeStates = nil
		if item.IntakeState != nil && *item.IntakeState != "accepted" {
			continue // never in the analytics item set
		}
		item.ArchivedAt = nil // R6, as Compute does
		want := filter.Match(item, spec, ctx)
		full := fullOf(t, item)
		assert.Equal(t, want, filter.Match(full, spec, ctx), "%s: with every dropped field set", c.Name)
		assert.Equal(t, want, filter.Match(leanOf(full), spec, ctx), "%s: as loaded", c.Name)
		v := reflect.ValueOf(spec.Filters)
		for n, s := range keys {
			if v.FieldByName(n).IsZero() {
				continue
			}
			if want {
				s.yes = true
				continue
			}
			without := spec
			reflect.ValueOf(&without.Filters).Elem().FieldByName(n).SetZero()
			s.no = s.no || filter.Match(item, without, ctx)
		}
	}
	for n, s := range keys {
		assert.True(t, s.yes && s.no, "filter key %s needs a matching and a non-matching vector in filter/testdata/cases.json", n)
	}
}
