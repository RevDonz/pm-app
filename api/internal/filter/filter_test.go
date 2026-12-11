package filter_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
	"pmapp/internal/filter"
	"pmapp/internal/items"
	"pmapp/internal/testutil"
	"pmapp/internal/wib"
)

func TestParseStrictRejectsUnknownAndBadValues(t *testing.T) {
	const okUUID = "0190a000-0000-7000-8000-0000000000a1"
	bad := map[string]string{
		"unknown filter field":   `{"v":1,"filters":{"colour":[]}}`,
		"unknown top-level":      `{"v":1,"filters":{},"sort":"x"}`,
		"unknown date field":     `{"v":1,"filters":{"due":{"preset":"today","when":"x"}}}`,
		"v 2":                    `{"v":2,"filters":{}}`,
		"v missing":              `{"filters":{}}`,
		"v not an int":           `{"v":"1","filters":{}}`,
		"due preset yesterday":   `{"v":1,"filters":{"due":{"preset":"yesterday"}}}`,
		"start preset overdue":   `{"v":1,"filters":{"start":{"preset":"overdue"}}}`,
		"preset and range":       `{"v":1,"filters":{"due":{"preset":"today","from":"2026-12-01"}}}`,
		"bad date":               `{"v":1,"filters":{"due":{"from":"2026-13-01"}}}`,
		"short date":             `{"v":1,"filters":{"start":{"to":"2026-1-01"}}}`,
		"from after to":          `{"v":1,"filters":{"due":{"from":"2026-12-31","to":"2026-12-01"}}}`,
		"category finished":      `{"v":1,"filters":{"categories":["finished"]}}`,
		"intake accepted":        `{"v":1,"filters":{"intake_states":["accepted"]}}`,
		"type epic":              `{"v":1,"filters":{"type":["epic"]}}`,
		"priority sangat":        `{"v":1,"filters":{"priority":["sangat"]}}`,
		"requester maybe":        `{"v":1,"filters":{"requester":"maybe"}}`,
		"malformed label uuid":   `{"v":1,"filters":{"label_ids":["abc"]}}`,
		"label none":             `{"v":1,"filters":{"label_ids":["none"]}}`,
		"uppercase uuid":         `{"v":1,"filters":{"status_ids":["0190A000-0000-7000-8000-0000000000A1"]}}`,
		"braced uuid":            `{"v":1,"filters":{"module_ids":["{` + okUUID + `}"]}}`,
		"malformed assignee":     `{"v":1,"filters":{"assignee_ids":["saya"]}}`,
		"cycle bad word":         `{"v":1,"filters":{"cycle_ids":["latest"]}}`,
		"module current":         `{"v":1,"filters":{"module_ids":["current"]}}`,
		"type not a list":        `{"v":1,"filters":{"type":"bug"}}`,
		"trailing data":          `{"v":1,"filters":{}} {}`,
		"not json":               `nope`,
		"null":                   `null`,
		"intake state uppercase": `{"v":1,"filters":{"intake_states":["Pending"]}}`,
		"key Type":               `{"v":1,"filters":{"Type":["bug"]}}`,
		"key V":                  `{"V":1,"filters":{}}`,
		"key FILTERS":            `{"v":1,"FILTERS":{"type":["bug"]}}`,
		"key Preset":             `{"v":1,"filters":{"due":{"Preset":"today"}}}`,
		"key From in start":      `{"v":1,"filters":{"start":{"From":"2026-12-01"}}}`,
		"duplicate other case":   `{"v":1,"filters":{"type":["bug"],"Type":[]}}`,
		"duplicate same key":     `{"v":1,"filters":{"type":["bug"],"type":["task"]}}`,
		"duplicate top-level v":  `{"v":1,"v":1,"filters":{}}`,
		"duplicate in due":       `{"v":1,"filters":{"due":{"from":"2026-12-01","from":"2026-12-02"}}}`,
		"filters not an object":  `{"v":1,"filters":[]}`,
		"due not an object":      `{"v":1,"filters":{"due":"today"}}`,
	}
	for name, raw := range bad {
		t.Run(name, func(t *testing.T) {
			if _, err := filter.Parse([]byte(raw)); !errors.Is(err, filter.ErrInvalid) {
				t.Fatalf("Parse(%s) err = %v, want ErrInvalid", raw, err)
			}
		})
	}

	good := []string{
		`{"v":1,"filters":{}}`,
		`{"v":1}`,
		`{"v":1,"filters":{"assignee_ids":["me","none","` + okUUID + `"],"label_ids":["` + okUUID + `"],"type":["task","bug","feature"],` +
			`"priority":["none","low","medium","high","urgent"],"q":"  login ","status_ids":["` + okUUID + `"],` +
			`"categories":["backlog","unstarted","started","review","awaiting_confirmation","done","cancelled"],` +
			`"cycle_ids":["current","none","` + okUUID + `"],"module_ids":["none","` + okUUID + `"],` +
			`"due":{"preset":"overdue"},"start":{"from":"2026-12-01","to":"2026-12-31"},"requester":"with",` +
			`"intake_states":["pending","snoozed","declined"]}}`,
		`{"v":1,"filters":{"due":{"preset":"none"},"start":{"preset":"this_week"},"requester":"without"}}`,
		`{"v":1,"filters":{"due":{"from":"2026-12-01"},"start":{"to":"2026-12-01"}}}`,
		`{"v":1,"filters":{"due":{"from":"2026-12-01","to":"2026-12-01"}}}`,
		`{"v":1,"filters":{"due":{},"start":null,"type":null,"q":""}}`,
	}
	for _, raw := range good {
		if _, err := filter.Parse([]byte(raw)); err != nil {
			t.Errorf("Parse(%s) = %v, want nil", raw, err)
		}
	}

	e := filter.ErrInvalidFilter()
	if e.Status != http.StatusUnprocessableEntity || e.Code != "invalid_filter" || e.Message != "Filter tidak valid." {
		t.Fatalf("ErrInvalidFilter() = %+v", e)
	}
}

// TestParseCapsSizes: ruling F33, every list at most 100 entries and q at
// most 200 characters (counted as Unicode code points).
func TestParseCapsSizes(t *testing.T) {
	ids := func(n int) string {
		out := make([]string, n)
		for i := range out {
			out[i] = `"` + uuid.Must(uuid.NewV7()).String() + `"`
		}
		return "[" + strings.Join(out, ",") + "]"
	}
	words := func(n int, w string) string {
		return "[" + strings.TrimSuffix(strings.Repeat(`"`+w+`",`, n), ",") + "]"
	}
	q := func(s string) string { b, _ := json.Marshal(s); return string(b) }
	for _, field := range []string{"assignee_ids", "label_ids", "status_ids", "cycle_ids", "module_ids"} {
		ok := `{"v":1,"filters":{"` + field + `":` + ids(100) + `}}`
		if _, err := filter.Parse([]byte(ok)); err != nil {
			t.Errorf("%s with 100 ids: %v", field, err)
		}
		bad := `{"v":1,"filters":{"` + field + `":` + ids(101) + `}}`
		if _, err := filter.Parse([]byte(bad)); !errors.Is(err, filter.ErrInvalid) {
			t.Errorf("%s with 101 ids: err = %v, want ErrInvalid", field, err)
		}
	}
	for field, w := range map[string]string{"type": "bug", "priority": "low", "categories": "done", "intake_states": "pending"} {
		if _, err := filter.Parse([]byte(`{"v":1,"filters":{"` + field + `":` + words(100, w) + `}}`)); err != nil {
			t.Errorf("%s with 100 values: %v", field, err)
		}
		if _, err := filter.Parse([]byte(`{"v":1,"filters":{"` + field + `":` + words(101, w) + `}}`)); !errors.Is(err, filter.ErrInvalid) {
			t.Errorf("%s with 101 values: err = %v, want ErrInvalid", field, err)
		}
	}
	for _, tc := range []struct {
		q    string
		want bool
	}{
		{strings.Repeat("a", 200), true},
		{strings.Repeat("a", 201), false},
		{strings.Repeat("é", 200), true}, // 400 bytes, 200 characters
		{strings.Repeat("é", 201), false},
	} {
		_, err := filter.Parse([]byte(`{"v":1,"filters":{"q":` + q(tc.q) + `}}`))
		if (err == nil) != tc.want {
			t.Errorf("q of %d characters: err = %v, want ok=%v", len([]rune(tc.q)), err, tc.want)
		}
	}
}

func TestParseKeepsV1Meaning(t *testing.T) {
	me := uuid.MustParse("0190a000-0000-7000-8000-00000000000a")
	other := "0190a000-0000-7000-8000-00000000000b"
	labelA := "0190a000-0000-7000-8000-0000000000a1"
	// Exactly what the Fase 1.1 web builds (EMPTY_FILTER and a full one).
	empty := `{"v":1,"filters":{"assignee_ids":[],"label_ids":[],"type":[],"priority":[],"q":""}}`
	full := `{"v":1,"filters":{"assignee_ids":["me","` + other + `"],"label_ids":["` + labelA + `"],"type":["bug"],"priority":["high","urgent"],"q":"login"}}`
	for _, raw := range []string{empty, full} {
		s, err := filter.Parse([]byte(raw))
		if err != nil {
			t.Fatalf("Parse(%s): %v", raw, err)
		}
		out, err := json.Marshal(s)
		if err != nil {
			t.Fatal(err)
		}
		if !jsonEqual(t, out, []byte(raw)) {
			t.Fatalf("v1 spec changed on the way through:\n in: %s\nout: %s", raw, out)
		}
	}

	s, err := filter.Parse([]byte(full))
	if err != nil {
		t.Fatal(err)
	}
	ctx := filter.Ctx{MeID: me, Today: wib.Today(time.Now())}
	base := items.DTO{Key: "BIL-142", Type: "bug", Title: "Perbaiki login", Priority: "high",
		LabelIDs: []uuid.UUID{uuid.MustParse(labelA)}, AssigneeIDs: []uuid.UUID{me}}
	if !filter.Match(base, s, ctx) {
		t.Fatal("full v1 spec: want match")
	}
	for name, mut := range map[string]func(d *items.DTO){
		"other type":     func(d *items.DTO) { d.Type = "task" },
		"other priority": func(d *items.DTO) { d.Priority = "low" },
		"no label":       func(d *items.DTO) { d.LabelIDs = nil },
		"not mine":       func(d *items.DTO) { d.AssigneeIDs = []uuid.UUID{uuid.Must(uuid.NewV7())} },
		"title misses":   func(d *items.DTO) { d.Title = "Perbaiki logout"; d.Key = "BIL-1" },
	} {
		d := base
		mut(&d)
		if filter.Match(d, s, ctx) {
			t.Errorf("%s: want no match", name)
		}
	}
	e, _ := filter.Parse([]byte(empty))
	if !filter.Match(items.DTO{Key: "X-1", Title: "apa saja"}, e, ctx) {
		t.Fatal("empty v1 spec: want match")
	}
}

func TestDecodeIgnoresUnknownFields(t *testing.T) {
	raw := `{"v":1,"sort":{"key":"due"},"filters":{"type":["bug"],"colour":["red"],"due":{"preset":"today","when":"x"},"future":{"a":1}}}`
	if _, err := filter.Parse([]byte(raw)); !errors.Is(err, filter.ErrInvalid) {
		t.Fatalf("Parse must reject unknown fields, got %v", err)
	}
	s, err := filter.Decode([]byte(raw))
	if err != nil {
		t.Fatalf("Decode: %v", err)
	}
	if !reflect.DeepEqual(s.Filters.Type, []string{"bug"}) || s.Filters.Due == nil || s.Filters.Due.Preset != "today" {
		t.Fatalf("Decode lost known fields: %+v", s)
	}
	// Unknown values of known fields are kept (they match nothing or do not filter); a wrong version or shape is still an error.
	if _, err := filter.Decode([]byte(`{"v":1,"filters":{"type":["epic"],"due":{"preset":"yesterday"}}}`)); err != nil {
		t.Fatalf("Decode unknown values: %v", err)
	}
	for _, raw := range []string{`{"v":2,"filters":{}}`, `{"filters":{}}`, `{"v":1,"filters":{"type":"bug"}}`, `nope`} {
		if _, err := filter.Decode([]byte(raw)); !errors.Is(err, filter.ErrInvalid) {
			t.Errorf("Decode(%s) err = %v, want ErrInvalid", raw, err)
		}
	}
}

func TestValidateIDsExistInProject(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	q := dbq.New(pool)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	id := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }
	user := func(handle string) uuid.UUID {
		u := id()
		exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		      VALUES ($1, $2, $3, $3, 'x', 'member', '#000')`, u, handle+"@filter.test", handle)
		return u
	}
	alice, gone := user("falice"), user("fgone")
	exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, gone)
	own, foreign := id(), id()
	exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1,'FOWN','Own',false,$3), ($2,'FFOR','Foreign',false,$3)`, own, foreign, alice)
	type ids struct{ label, status, cycle, module uuid.UUID }
	seed := func(p uuid.UUID) ids {
		x := ids{id(), id(), id(), id()}
		exec(`INSERT INTO labels (id, project_id, name, color) VALUES ($1,$2,'L','#111')`, x.label, p)
		exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1,$2,'To Do','unstarted',1,'#222')`, x.status, p)
		exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1,$2,'S1','2026-12-14','2026-12-27',$3)`, x.cycle, p, alice)
		exec(`INSERT INTO modules (id, project_id, name, created_by) VALUES ($1,$2,'M',$3)`, x.module, p, alice)
		return x
	}
	o, f := seed(own), seed(foreign)

	spec := func(mut func(fl *filter.Filters)) filter.Spec {
		s := filter.Spec{V: 1}
		mut(&s.Filters)
		return s
	}
	okSpec := spec(func(fl *filter.Filters) {
		fl.AssigneeIDs = []string{"me", "none", alice.String()}
		fl.LabelIDs = []string{o.label.String()}
		fl.StatusIDs = []string{o.status.String()}
		fl.CycleIDs = []string{"current", "none", o.cycle.String()}
		fl.ModuleIDs = []string{"none", o.module.String()}
	})
	if err := filter.Validate(ctx, q, own, okSpec); err != nil {
		t.Fatalf("own ids: %v", err)
	}
	if err := filter.Validate(ctx, q, own, filter.Spec{V: 1}); err != nil {
		t.Fatalf("empty spec: %v", err)
	}
	bad := map[string]filter.Spec{
		"foreign label":      spec(func(fl *filter.Filters) { fl.LabelIDs = []string{o.label.String(), f.label.String()} }),
		"foreign status":     spec(func(fl *filter.Filters) { fl.StatusIDs = []string{f.status.String()} }),
		"foreign cycle":      spec(func(fl *filter.Filters) { fl.CycleIDs = []string{"current", f.cycle.String()} }),
		"foreign module":     spec(func(fl *filter.Filters) { fl.ModuleIDs = []string{f.module.String()} }),
		"deleted label":      spec(func(fl *filter.Filters) { fl.LabelIDs = []string{id().String()} }),
		"deactivated user":   spec(func(fl *filter.Filters) { fl.AssigneeIDs = []string{gone.String()} }),
		"unknown user":       spec(func(fl *filter.Filters) { fl.AssigneeIDs = []string{"me", id().String()} }),
		"malformed label id": spec(func(fl *filter.Filters) { fl.LabelIDs = []string{"abc"} }),
	}
	for name, s := range bad {
		if err := filter.Validate(ctx, q, own, s); !errors.Is(err, filter.ErrInvalid) {
			t.Errorf("%s: Validate = %v, want ErrInvalid", name, err)
		}
	}
	// The foreign project's own ids are fine there.
	if err := filter.Validate(ctx, q, foreign, spec(func(fl *filter.Filters) { fl.LabelIDs = []string{f.label.String()} })); err != nil {
		t.Fatalf("foreign project, its own label: %v", err)
	}
}

// TestMatchTodayFollowsWIBMidnight: Ctx.Today is read as a WIB date, so the
// same instant just before and just after 00:00 WIB (17:00 UTC) gives
// Sunday 2026-12-20 and Monday 2026-12-21, however Today's zone is written.
func TestMatchTodayFollowsWIBMidnight(t *testing.T) {
	due := "2026-12-20"
	it := items.DTO{Key: "BIL-1", Title: "x", DueDate: &due}
	before := time.Date(2026, 12, 20, 16, 59, 59, 0, time.UTC) // Sun 23:59:59 WIB
	after := time.Date(2026, 12, 20, 17, 0, 0, 0, time.UTC)    // Mon 00:00 WIB
	spec := func(preset string) filter.Spec {
		return filter.Spec{V: 1, Filters: filter.Filters{Due: &filter.DateFilter{Preset: preset}}}
	}
	for _, tc := range []struct {
		today  time.Time
		preset string
		want   bool
	}{
		{wib.Today(before), "today", true},
		{wib.Today(after), "today", false},
		{wib.Today(before).UTC(), "today", true},
		{wib.Today(after).UTC(), "today", false},
		{wib.Today(before), "overdue", false},
		{wib.Today(after), "overdue", true},
		{wib.Today(before), "this_week", true},
		{wib.Today(after), "this_week", false},
		{time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC), "today", true}, // a DB date column value
	} {
		if got := filter.Match(it, spec(tc.preset), filter.Ctx{Today: tc.today}); got != tc.want {
			t.Errorf("today %s preset %s: got %v, want %v", tc.today, tc.preset, got, tc.want)
		}
	}
}

type vectorCtx struct {
	MeID           string            `json:"me_id"`
	Today          string            `json:"today"`
	CurrentCycleID *string           `json:"current_cycle_id"`
	Category       map[string]string `json:"category"`
}

type vector struct {
	Name string          `json:"name"`
	Item json.RawMessage `json:"item"`
	Spec json.RawMessage `json:"spec"`
	Ctx  vectorCtx       `json:"ctx"`
	Want *bool           `json:"want"`
}

func TestCasesJSON(t *testing.T) {
	raw, err := os.ReadFile("testdata/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var cases []vector
	if err := dec.Decode(&cases); err != nil {
		t.Fatalf("cases.json: %v", err)
	}
	if len(cases) < 60 {
		t.Fatalf("cases.json has %d cases, want >= 60", len(cases))
	}
	seen := map[string]bool{}
	for i, c := range cases {
		if c.Name == "" || seen[c.Name] {
			t.Fatalf("case %d: name %q empty or duplicated", i, c.Name)
		}
		seen[c.Name] = true
		t.Run(c.Name, func(t *testing.T) {
			if c.Want == nil || c.Item == nil || c.Spec == nil {
				t.Fatal("case needs item, spec and want")
			}
			// The item is exactly the wire DTO: known keys only, optional
			// keys absent when empty (ruling F3), so the web reads the same
			// shape it gets from the snapshot.
			var item items.DTO
			idec := json.NewDecoder(bytes.NewReader(c.Item))
			idec.DisallowUnknownFields()
			if err := idec.Decode(&item); err != nil {
				t.Fatalf("item: %v", err)
			}
			back, err := json.Marshal(item)
			if err != nil {
				t.Fatal(err)
			}
			if !jsonEqual(t, back, c.Item) {
				t.Fatalf("item is not in DTO wire form:\n file: %s\n  dto: %s", c.Item, back)
			}
			s, err := filter.Decode(c.Spec)
			if err != nil {
				t.Fatalf("spec: %v", err)
			}
			mc := filter.Ctx{Category: map[uuid.UUID]string{}}
			parseID := func(what, s string) uuid.UUID {
				t.Helper()
				id, err := uuid.Parse(s)
				if err != nil {
					t.Fatalf("ctx.%s %q: %v", what, s, err)
				}
				return id
			}
			if c.Ctx.MeID != "" {
				mc.MeID = parseID("me_id", c.Ctx.MeID)
			}
			if mc.Today, err = wib.Parse(c.Ctx.Today); err != nil {
				t.Fatalf("ctx.today: %v", err)
			}
			if c.Ctx.CurrentCycleID != nil {
				id := parseID("current_cycle_id", *c.Ctx.CurrentCycleID)
				mc.CurrentCycleID = &id
			}
			for k, v := range c.Ctx.Category {
				mc.Category[parseID("category key", k)] = v
			}
			if got := filter.Match(item, s, mc); got != *c.Want {
				t.Fatalf("Match = %v, want %v\nitem: %s\nspec: %s\nctx: %+v", got, *c.Want, c.Item, c.Spec, c.Ctx)
			}
		})
	}
}

func jsonEqual(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatal(err)
	}
	return reflect.DeepEqual(x, y)
}
