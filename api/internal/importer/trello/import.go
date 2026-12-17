package trello

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/comments"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/rank"
	"pmapp/internal/richtext"
)

const (
	maxTitleRunes   = 300
	maxLabelRunes   = 50
	maxTextRunes    = 16384 // Trello's own description limit; richtext.DocFromText shrinks further to fit MaxDocBytes
	untitled        = "(tanpa judul)"
	defaultLabelHex = "#5b4cf0"
	// importSource is work_items.import_source of a Trello task (G65).
	importSource = "trello"
)

// labelPalette maps Trello colour names onto the project's label colours.
// Unknown names fall back to defaultLabelHex, the first avatar/chip colour.
var labelPalette = map[string]string{
	"green": "#047857", "yellow": "#9a5506", "orange": "#c2410c", "red": "#b42318",
	"purple": "#7a2e98", "blue": "#1760b8", "sky": "#0e7490", "lime": "#4d7c0f",
	"pink": "#c0284f", "black": "#334155",
}

func invalidMapping() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_mapping", Message: "Pemetaan tidak valid"}
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

// Import runs the whole import inside the caller's transaction. The tx is
// opened with db.WithTx and ctx is the one it passed to fn. Every failure
// before the first insert is an *httpx.Error; anything else rolls back.
func Import(ctx context.Context, tx pgx.Tx, d *events.Dispatcher, user auth.User, projectID uuid.UUID, req Request) (Result, error) {
	if e := projects.RequireWrite(ctx, tx, user, projectID); e != nil {
		return Result{}, e
	}
	board, err := parseBoard(req.Board)
	if errors.Is(err, errTooLarge) {
		return Result{}, unprocessable("import_too_large", "Papan terlalu besar (maksimal 5000 kartu dan 50000 aksi)")
	}
	if err != nil {
		return Result{}, unprocessable("not_trello", "Berkas bukan ekspor papan Trello")
	}
	// A card id that cannot be an import ref (control characters, NUL, over
	// 200 characters) never comes from Trello: the file is refused before
	// anything is written, never a 500 at the insert.
	for i := range board.Cards {
		if board.Cards[i].ID == "" {
			continue
		}
		if board.Cards[i].ref, err = items.NormalizeImportRef(importSource, board.Cards[i].ID); err != nil {
			return Result{}, unprocessable("not_trello", "Berkas bukan ekspor papan Trello")
		}
	}
	q := dbq.New(tx)
	if e := validateMapping(ctx, q, projectID, req); e != nil {
		return Result{}, e
	}

	var archiveStatus *uuid.UUID
	if req.IncludeArchived {
		st, err := projects.StatusByCategory(ctx, q, projectID, "done")
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return Result{}, err
		}
		if err == nil {
			archiveStatus = &st.ID
		}
	}
	lm := newLabelMapper(ctx, q, projectID, req.LabelMode == LabelModeCreate, board.Labels)
	if err := lm.load(); err != nil {
		return Result{}, err
	}

	sortKey, err := q.MaxItemSortKey(ctx, projectID)
	if err != nil {
		return Result{}, err
	}
	commentsByCard := groupComments(board.Actions)
	names := memberNames(board.Members)
	cards := orderedCards(board)
	// Re-import (G51, G65): a card whose id was imported into this project
	// before, deleted task included, is skipped and counted as a duplicate;
	// so is a card id repeated in the file. Tasks imported before Fase 3
	// carry no ref and are not recognised.
	known, err := items.ImportedRefs(ctx, q, projectID, importSource, cardRefs(cards))
	if err != nil {
		return Result{}, err
	}

	var res Result
	for _, c := range cards {
		if c.ref != "" {
			if deleted, dup := known[c.ref]; dup {
				res.Duplicates++
				if deleted {
					res.DuplicatesDeleted++
				}
				continue
			}
		}
		statusID, ok := req.ListMap[c.IDList]
		if !ok || (c.Closed && archiveStatus == nil) {
			res.Skipped++
			continue
		}
		if c.Closed {
			statusID = *archiveStatus
		}
		if sortKey, err = rank.After(sortKey); err != nil {
			return Result{}, fmt.Errorf("trello: sort key: %w", err)
		}
		labelIDs, err := lm.idsFor(c.IDLabels)
		if err != nil {
			return Result{}, err
		}
		item, err := items.Insert(ctx, tx, items.InsertInput{
			ProjectID: projectID, Type: "task", Title: cardTitle(c.Name), StatusID: &statusID, Priority: "none",
			AssigneeIDs: mappedUsers(c.IDMembers, req.MemberMap), LabelIDs: labelIDs, DueDate: dueDate(c.Due),
			Description: richtext.DocFromText(cut(clean(c.Desc), maxTextRunes)), SortKey: sortKey,
			CreatedBy: user.ID, Imported: true, SkipEvent: true,
			ImportSource: sourceOf(c.ref), ImportRef: c.ref,
		})
		if err != nil {
			return Result{}, err
		}
		if c.ref != "" {
			known[c.ref] = false
		}
		res.ImportedItems++
		for _, a := range commentsByCard[c.ID] {
			in := comments.ImportedInput{ItemID: item.ID, Text: cut(clean(a.Data.Text), maxTextRunes), CreatedAt: parseTime(a.Date)}
			if u := req.MemberMap[a.creatorID()]; u != nil {
				in.AuthorUserID = u
			} else {
				in.AuthorLabel = authorLabel(a, names)
			}
			stored, err := comments.InsertImported(ctx, tx, in)
			if err != nil {
				return Result{}, err
			}
			if stored {
				res.ImportedComments++
			}
		}
	}

	if err := audit.Log(ctx, tx, audit.Event{Action: "import.done", ActorID: user.ID, TargetType: "project", TargetID: projectID, ProjectID: projectID,
		Data: map[string]any{"source": "Trello", "count": res.ImportedItems, "skipped": res.Skipped + res.Duplicates, "comments": res.ImportedComments}}); err != nil {
		return Result{}, err
	}
	payload, err := json.Marshal(map[string]int{"imported_items": res.ImportedItems})
	if err != nil {
		return Result{}, err
	}
	if _, err := events.EmitAndNotify(ctx, tx, d, events.Event{
		ProjectID: projectID, Type: events.ProjectResync, ActorUserID: &user.ID, Payload: payload,
	}); err != nil {
		return Result{}, err
	}
	return res, nil
}

func validateMapping(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, req Request) *httpx.Error {
	if req.LabelMode != LabelModeCreate && req.LabelMode != LabelModeSkip {
		return invalidMapping()
	}
	sts, err := q.ListStatuses(ctx, projectID)
	if err != nil {
		return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
	}
	known := make(map[uuid.UUID]bool, len(sts))
	for _, s := range sts {
		known[s.ID] = true
	}
	for _, id := range req.ListMap {
		if !known[id] {
			return invalidMapping()
		}
	}
	var want []uuid.UUID
	seen := map[uuid.UUID]bool{}
	for _, u := range req.MemberMap {
		if u != nil && !seen[*u] {
			seen[*u] = true
			want = append(want, *u)
		}
	}
	if len(want) > 0 {
		ok, err := q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: projectID, UserIds: want})
		if err != nil {
			return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
		}
		if len(ok) != len(want) {
			return invalidMapping()
		}
	}
	return nil
}

// orderedCards lists the cards by list position, then card position. Stable,
// so equal positions keep export order.
func orderedCards(b Board) []Card {
	listPos := make(map[string]float64, len(b.Lists))
	for _, l := range b.Lists {
		listPos[l.ID] = l.Pos
	}
	out := append([]Card(nil), b.Cards...)
	sort.SliceStable(out, func(i, j int) bool {
		li, lj := listPos[out[i].IDList], listPos[out[j].IDList]
		if li != lj {
			return li < lj
		}
		if out[i].IDList != out[j].IDList { // equal list positions: keep each list contiguous
			return out[i].IDList < out[j].IDList
		}
		return out[i].Pos < out[j].Pos
	})
	return out
}

// cardRefs lists the cards' refs, for one ImportedRefs lookup.
func cardRefs(cards []Card) []string {
	out := make([]string, 0, len(cards))
	for _, c := range cards {
		if c.ref != "" {
			out = append(out, c.ref)
		}
	}
	return out
}

// sourceOf is the import source of a card: none for a card without an id
// (not a real export; it imports as before, without a ref).
func sourceOf(ref string) string {
	if ref == "" {
		return ""
	}
	return importSource
}

func mappedUsers(trelloIDs []string, m map[string]*uuid.UUID) []uuid.UUID {
	var out []uuid.UUID
	for _, id := range trelloIDs {
		if u := m[id]; u != nil {
			out = append(out, *u)
		}
	}
	return out
}

func (a Action) creatorID() string {
	if a.IDMemberCreator != "" {
		return a.IDMemberCreator
	}
	return a.MemberCreator.ID
}

// groupComments keeps at most maxPerCard comments per card (export order);
// the rest are dropped silently.
func groupComments(actions []Action) map[string][]Action {
	out := map[string][]Action{}
	for _, a := range actions {
		if a.Type == "commentCard" && a.Data.Card.ID != "" && strings.TrimSpace(a.Data.Text) != "" && len(out[a.Data.Card.ID]) < maxPerCard {
			out[a.Data.Card.ID] = append(out[a.Data.Card.ID], a)
		}
	}
	for _, l := range out {
		sort.SliceStable(l, func(i, j int) bool { return parseTime(l[i].Date).Before(parseTime(l[j].Date)) })
	}
	return out
}

func memberNames(ms []Member) map[string]string {
	out := make(map[string]string, len(ms))
	for _, m := range ms {
		if n := strings.TrimSpace(m.FullName); n != "" {
			out[m.ID] = n
		} else {
			out[m.ID] = m.Username
		}
	}
	return out
}

func authorLabel(a Action, names map[string]string) string {
	n := strings.TrimSpace(clean(a.MemberCreator.FullName))
	if n == "" {
		n = names[a.creatorID()]
	}
	if n == "" {
		n = a.MemberCreator.Username
	}
	if n = cut(strings.TrimSpace(clean(n)), maxLabelRunes); n == "" {
		n = "Trello"
	}
	return n + " (Trello)"
}

func parseTime(s string) time.Time {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC()
	}
	return time.Now().UTC()
}

var jakarta = func() *time.Location {
	if l, err := time.LoadLocation("Asia/Jakarta"); err == nil {
		return l
	}
	return time.FixedZone("WIB", 7*3600)
}()

// dueDate is the calendar date of due in Asia/Jakarta, or nil when absent or unparsable.
func dueDate(due *string) *time.Time {
	if due == nil {
		return nil
	}
	t, err := time.Parse(time.RFC3339Nano, *due)
	if err != nil {
		return nil
	}
	t = t.In(jakarta)
	d := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
	return &d
}

// clean drops NUL, which Postgres text and jsonb reject.
func clean(s string) string { return strings.ReplaceAll(s, "\x00", "") }

func cut(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}

func cardTitle(name string) string {
	t := strings.TrimSpace(cut(strings.TrimSpace(clean(name)), maxTitleRunes))
	if t == "" {
		return untitled
	}
	return t
}

// labelMapper resolves Trello label ids to project label ids, creating
// project labels lazily (only for cards that are actually imported).
type labelMapper struct {
	ctx       context.Context
	q         *dbq.Queries
	projectID uuid.UUID
	create    bool
	trello    map[string]Label
	byName    map[string]uuid.UUID // lower-cased name -> project label id
}

func newLabelMapper(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, create bool, ls []Label) *labelMapper {
	m := &labelMapper{ctx: ctx, q: q, projectID: projectID, create: create, trello: map[string]Label{}, byName: map[string]uuid.UUID{}}
	for _, l := range ls {
		m.trello[l.ID] = l
	}
	return m
}

func (m *labelMapper) load() error {
	if !m.create {
		return nil
	}
	existing, err := m.q.ListLabels(m.ctx, m.projectID)
	if err != nil {
		return err
	}
	for _, l := range existing {
		m.byName[strings.ToLower(l.Name)] = l.ID
	}
	return nil
}

func (m *labelMapper) idsFor(trelloIDs []string) ([]uuid.UUID, error) {
	if !m.create {
		return nil, nil
	}
	var out []uuid.UUID
	for _, tid := range trelloIDs {
		l, ok := m.trello[tid]
		if !ok {
			continue
		}
		name := cut(strings.TrimSpace(clean(l.Name)), maxLabelRunes)
		if name == "" {
			name = strings.TrimSpace(clean(l.Color))
		}
		if name == "" {
			continue
		}
		key := strings.ToLower(name)
		id, ok := m.byName[key]
		if !ok {
			var err error
			if id, err = uuid.NewV7(); err != nil {
				return nil, err
			}
			color, ok := labelPalette[strings.ToLower(l.Color)]
			if !ok {
				color = defaultLabelHex
			}
			if _, err := m.q.CreateLabel(m.ctx, dbq.CreateLabelParams{ID: id, ProjectID: m.projectID, Name: name, Color: color}); err != nil {
				return nil, fmt.Errorf("trello: create label: %w", err)
			}
			m.byName[key] = id
		}
		out = append(out, id)
	}
	return out, nil
}
