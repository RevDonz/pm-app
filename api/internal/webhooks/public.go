package webhooks

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
)

// The public payload v1 (spec §5.9.7, G43, G44, G94). Two sets of structs
// keep it closed. The in* types read the few keys we need from a stored event
// payload, which also holds what must never leave (the requester's name and
// email, comment bodies, the completion note); every other key, known or
// new, is dropped by the decoder. The Public* types are what is sent, built
// field by field. A stored payload is never copied, embedded or forwarded,
// and testdata/public_keys.json pins every key.

// Schema names the payload version.
const Schema = "pm.webhook.v1"

const (
	typePing = "webhook.ping"
	typeGap  = "webhook.gap"

	// maxBodyText is the most bytes of a comment's text.
	maxBodyText = 16 << 10
)

// Envelope is the body of every delivery. Seq is null for webhook.ping and
// the end of the gap for webhook.gap.
type Envelope struct {
	Schema     string        `json:"schema"`
	ID         string        `json:"id"` // X-PM-Delivery
	Type       string        `json:"type"`
	Seq        *int64        `json:"seq"`
	OccurredAt time.Time     `json:"occurred_at"`
	Project    PublicProject `json:"project"`
	Actor      PublicActor   `json:"actor"`
	Data       any           `json:"data"`
}

// PublicProject is the webhook's project, with its current name.
type PublicProject struct {
	ID   uuid.UUID `json:"id"`
	Key  string    `json:"key"`
	Name string    `json:"name"`
}

// PublicActor is who acted, also a comment's author: a member with id and
// name (via "api" through a token), or only the type for the requester and
// the system.
type PublicActor struct {
	Type string     `json:"type"`
	ID   *uuid.UUID `json:"id,omitempty"`
	Name *string    `json:"name,omitempty"`
	Via  string     `json:"via,omitempty"`
}

// PublicRef is an id with its current name, null when it was deleted.
type PublicRef struct {
	ID   uuid.UUID `json:"id"`
	Name *string   `json:"name"`
}

type publicStatusRef struct {
	ID       uuid.UUID `json:"id"`
	Name     *string   `json:"name"`
	Category *string   `json:"category"`
}

type publicItem struct {
	ID             uuid.UUID       `json:"id"`
	Key            string          `json:"key"`
	Number         int32           `json:"number"`
	Type           string          `json:"type"`
	Title          string          `json:"title"`
	Status         publicStatusRef `json:"status"`
	Priority       string          `json:"priority"`
	Assignees      []PublicRef     `json:"assignees"`
	Labels         []PublicRef     `json:"labels"`
	StartDate      *string         `json:"start_date"`
	DueDate        *string         `json:"due_date"`
	EstimatePoints *int            `json:"estimate_points"`
	ParentID       *uuid.UUID      `json:"parent_id"`
	CycleID        *uuid.UUID      `json:"cycle_id"`
	ModuleIDs      []uuid.UUID     `json:"module_ids"`
	HasRequester   bool            `json:"has_requester"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
	Version        int64           `json:"version"`
	URL            string          `json:"url"`
}

type publicItemDeleted struct {
	ID     uuid.UUID `json:"id"`
	Key    *string   `json:"key"` // null: the task's row is gone
	Reason string    `json:"reason"`
}

// publicComment has body_truncated with a text, or body_omitted with a null
// one (a requester's comment, or one sent to the requester; G94).
type publicComment struct {
	ID            uuid.UUID   `json:"id"`
	ItemID        uuid.UUID   `json:"item_id"`
	ItemKey       string      `json:"item_key"`
	Author        PublicActor `json:"author"`
	BodyText      *string     `json:"body_text"`
	BodyTruncated *bool       `json:"body_truncated,omitempty"`
	BodyOmitted   string      `json:"body_omitted,omitempty"`
	CreatedAt     time.Time   `json:"created_at"`
	EditedAt      *time.Time  `json:"edited_at"`
}

type publicID struct {
	ID uuid.UUID `json:"id"`
}

type publicItemChild struct {
	ID     uuid.UUID `json:"id"`
	ItemID uuid.UUID `json:"item_id"`
}

type publicRelation struct {
	ID         uuid.UUID `json:"id"`
	Kind       string    `json:"kind"`
	FromItemID uuid.UUID `json:"from_item_id"`
	ToItemID   uuid.UUID `json:"to_item_id"`
}

type publicAttachment struct {
	ID          uuid.UUID `json:"id"`
	ItemID      uuid.UUID `json:"item_id"`
	FileName    string    `json:"file_name"`
	ContentType string    `json:"content_type"`
	SizeBytes   int64     `json:"size_bytes"`
	URL         string    `json:"url"` // needs a read token
}

type publicStatus struct {
	ID       uuid.UUID `json:"id"`
	Name     string    `json:"name"`
	Category string    `json:"category"`
	Position int32     `json:"position"`
}

type publicLabel struct {
	ID    uuid.UUID `json:"id"`
	Name  string    `json:"name"`
	Color string    `json:"color"`
}

type publicCycle struct {
	ID        uuid.UUID `json:"id"`
	ProjectID uuid.UUID `json:"project_id"`
	Name      string    `json:"name"`
	Goal      *string   `json:"goal"`
	StartDate string    `json:"start_date"`
	EndDate   string    `json:"end_date"`
	Version   int64     `json:"version"`
	CreatedAt time.Time `json:"created_at"`
}

type publicModule struct {
	ID          uuid.UUID  `json:"id"`
	ProjectID   uuid.UUID  `json:"project_id"`
	Name        string     `json:"name"`
	Description *string    `json:"description"`
	Lead        *PublicRef `json:"lead"`
	StartDate   *string    `json:"start_date"`
	TargetDate  *string    `json:"target_date"`
	Version     int64      `json:"version"`
	CreatedAt   time.Time  `json:"created_at"`
}

type publicPage struct {
	ID       uuid.UUID  `json:"id"`
	Title    string     `json:"title"`
	ParentID *uuid.UUID `json:"parent_id"`
	URL      string     `json:"url"`
}

type publicProjectState struct {
	ID       uuid.UUID `json:"id"`
	Key      string    `json:"key"`
	Name     string    `json:"name"`
	Archived bool      `json:"archived"`
}

type publicResync struct {
	Reason *string `json:"reason"`
}

// present reads only whether a key has a value, never the value.
type present bool

func (p *present) UnmarshalJSON(b []byte) error {
	*p = string(b) != "null"
	return nil
}

// The stored payloads, reduced to the keys the public ones need: items.DTO,
// comments.Comment, relations.DTO, the attachment payloads, projects.Status,
// Label and Project, cycles.Cycle, modules.DTO, and pages.Meta of Fase 3b.
type (
	inItem struct {
		ID             uuid.UUID   `json:"id"`
		ProjectID      uuid.UUID   `json:"project_id"`
		Number         int32       `json:"number"`
		Key            string      `json:"key"`
		Type           string      `json:"type"`
		Title          string      `json:"title"`
		StatusID       uuid.UUID   `json:"status_id"`
		Priority       string      `json:"priority"`
		AssigneeIDs    []uuid.UUID `json:"assignee_ids"`
		LabelIDs       []uuid.UUID `json:"label_ids"`
		StartDate      *string     `json:"start_date"`
		DueDate        *string     `json:"due_date"`
		EstimatePoints *int        `json:"estimate_points"`
		ParentID       *uuid.UUID  `json:"parent_id"`
		CycleID        *uuid.UUID  `json:"cycle_id"`
		ModuleIDs      []uuid.UUID `json:"module_ids"`
		Requester      present     `json:"requester"`
		CreatedAt      time.Time   `json:"created_at"`
		UpdatedAt      time.Time   `json:"updated_at"`
		Version        int64       `json:"version"`
	}
	inItemDeleted struct {
		ID     uuid.UUID `json:"id"`
		Reason string    `json:"reason"`
	}
	inComment struct {
		ID           uuid.UUID  `json:"id"`
		ItemID       uuid.UUID  `json:"item_id"`
		Kind         string     `json:"kind"`
		AuthorUserID *uuid.UUID `json:"author_user_id"`
		BodyText     string     `json:"body_text"`
		ToRequester  bool       `json:"to_requester"`
		CreatedAt    time.Time  `json:"created_at"`
		EditedAt     *time.Time `json:"edited_at"`
	}
	inID struct {
		ID uuid.UUID `json:"id"`
	}
	inItemChild struct {
		ID     uuid.UUID `json:"id"`
		ItemID uuid.UUID `json:"item_id"`
	}
	inRelation struct {
		ID         uuid.UUID `json:"id"`
		ProjectID  uuid.UUID `json:"project_id"` // relation.created only
		Kind       string    `json:"kind"`
		FromItemID uuid.UUID `json:"from_item_id"`
		ToItemID   uuid.UUID `json:"to_item_id"`
	}
	inAttachment struct {
		Attachment struct {
			ID          uuid.UUID `json:"id"`
			ItemID      uuid.UUID `json:"item_id"`
			FileName    string    `json:"file_name"`
			ContentType string    `json:"content_type"`
			SizeBytes   int64     `json:"size_bytes"`
		} `json:"attachment"`
	}
	inStatuses struct {
		Statuses []struct {
			ID       uuid.UUID `json:"id"`
			Name     string    `json:"name"`
			Category string    `json:"category"`
			Position int32     `json:"position"`
		} `json:"statuses"`
	}
	inLabel struct {
		ID        uuid.UUID `json:"id"`
		ProjectID uuid.UUID `json:"project_id"`
		Name      string    `json:"name"`
		Color     string    `json:"color"`
	}
	inCycle struct {
		ID        uuid.UUID `json:"id"`
		ProjectID uuid.UUID `json:"project_id"`
		Name      string    `json:"name"`
		Goal      *string   `json:"goal"`
		StartDate string    `json:"start_date"`
		EndDate   string    `json:"end_date"`
		Version   int64     `json:"version"`
		CreatedAt time.Time `json:"created_at"`
	}
	inModule struct {
		ID          uuid.UUID  `json:"id"`
		ProjectID   uuid.UUID  `json:"project_id"`
		Name        string     `json:"name"`
		Description *string    `json:"description"`
		LeadUserID  *uuid.UUID `json:"lead_user_id"`
		StartDate   *string    `json:"start_date"`
		TargetDate  *string    `json:"target_date"`
		Version     int64      `json:"version"`
		CreatedAt   time.Time  `json:"created_at"`
	}
	inPage struct {
		ID        uuid.UUID  `json:"id"`
		ProjectID uuid.UUID  `json:"project_id"`
		Title     string     `json:"title"`
		ParentID  *uuid.UUID `json:"parent_id"`
		Fields    []string   `json:"fields"` // page.updated only
	}
	inProject struct {
		ID         uuid.UUID `json:"id"`
		Key        string    `json:"key"`
		Name       string    `json:"name"`
		ArchivedAt present   `json:"archived_at"`
	}
	inResync struct {
		Reason        string  `json:"reason"`
		ImportedItems present `json:"imported_items"` // an import: no reason
	}
)

var (
	// errSkip: the skip rules hold the event back.
	errSkip = errors.New("webhooks: event not forwarded")
	// errMalformed: the stored payload is not what its type promises. It
	// wraps nothing, so no content of the payload can reach a log.
	errMalformed = errors.New("webhooks: malformed event payload")
)

// Outcome is what Build made of an event. The cursor moves past Skip and
// Unreadable, without a POST; only a Send has a body.
type Outcome int

const (
	// Skip: this webhook does not forward the event. The type is not in
	// EventTypesV1 or not selected, or a skip rule of spec §5.9.7 applies.
	Skip Outcome = iota
	// Send: the body is to be delivered.
	Send
	// Unreadable: the event should perhaps have been sent, but its payload is
	// not what its type promises, or building it panicked. Retrying could
	// never help and the queue behind it must move on, so it is skipped too,
	// but the worker records it in the delivery log for the owner to see.
	Unreadable
)

// Build maps a stored event to the body of one delivery; eventTypes nil is
// every type. err is a database failure: the event is not decided, so the
// cursor stays and the worker tries again later. An Unreadable event is
// logged here, by its identity only.
//
// Values come from the event, as they were when it happened. Only names
// (status, label, member, project) are looked up now, null when deleted.
func Build(ctx context.Context, q *dbq.Queries, baseURL string, webhookID uuid.UUID, eventTypes []string, e events.Event) (body []byte, out Outcome, err error) {
	if !slices.Contains(EventTypesV1, e.Type) || (eventTypes != nil && !slices.Contains(eventTypes, e.Type)) {
		return nil, Skip, nil
	}
	unreadable := func(level slog.Level, msg string) ([]byte, Outcome, error) {
		slog.Log(ctx, level, "webhook event skipped: "+msg, "webhook_id", webhookID, "project_id", e.ProjectID, "seq", e.Seq, "type", e.Type)
		return nil, Unreadable, nil
	}
	defer func() {
		if r := recover(); r != nil { // its value may quote the payload
			body, out, err = unreadable(slog.LevelError, fmt.Sprintf("panic (%T)", r))
		}
	}()
	b := builder{ctx: ctx, q: q, baseURL: baseURL, e: e}
	p, err := q.GetWebhookProjectRef(ctx, e.ProjectID)
	if err != nil {
		return nil, Skip, fmt.Errorf("webhooks: build: project: %w", err)
	}
	b.project = PublicProject{ID: p.ID, Key: p.Key, Name: p.Name}
	data, err := b.data()
	switch {
	case errors.Is(err, errSkip):
		return nil, Skip, nil
	case errors.Is(err, errMalformed):
		return unreadable(slog.LevelWarn, "malformed payload")
	case err != nil:
		return nil, Skip, fmt.Errorf("webhooks: build %s: %w", e.Type, err)
	}
	actor, err := b.actor()
	if err != nil {
		return nil, Skip, fmt.Errorf("webhooks: build: actor: %w", err)
	}
	body, err = json.Marshal(Envelope{Schema: Schema, ID: DeliveryID(webhookID, e), Type: e.Type, Seq: &e.Seq,
		OccurredAt: e.CreatedAt.UTC(), Project: b.project, Actor: actor, Data: data})
	if err != nil { // a time out of JSON's range
		return unreadable(slog.LevelWarn, "malformed payload")
	}
	return body, Send, nil
}

// BuildPing is the body of a webhook.ping.
func BuildPing(ctx context.Context, q *dbq.Queries, webhookID, projectID, pingID uuid.UUID, at time.Time) ([]byte, error) {
	return synthetic(ctx, q, projectID, Envelope{ID: PingDeliveryID(webhookID, pingID), Type: typePing, OccurredAt: at.UTC(),
		Data: struct {
			Message string `json:"message"`
		}{"pong"}})
}

// BuildGap is the body of a webhook.gap: the events from … to were not
// delivered (reason pruned, restore or skipped).
func BuildGap(ctx context.Context, q *dbq.Queries, webhookID, projectID uuid.UUID, from, to int64, reason string, at time.Time) ([]byte, error) {
	return synthetic(ctx, q, projectID, Envelope{ID: GapDeliveryID(webhookID, to), Type: typeGap, Seq: &to, OccurredAt: at.UTC(),
		Data: struct {
			FromSeq int64  `json:"from_seq"`
			ToSeq   int64  `json:"to_seq"`
			Reason  string `json:"reason"`
		}{from, to, reason}})
}

func synthetic(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, env Envelope) ([]byte, error) {
	p, err := q.GetWebhookProjectRef(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("webhooks: build %s: %w", env.Type, err)
	}
	env.Schema, env.Project = Schema, PublicProject{ID: p.ID, Key: p.Key, Name: p.Name}
	env.Actor = PublicActor{Type: events.ActorSystem}
	return json.Marshal(env)
}

// builder makes one event's data.
type builder struct {
	ctx     context.Context
	q       *dbq.Queries
	baseURL string
	e       events.Event
	project PublicProject
}

// decode reads the event's payload into an in* struct.
func decode[T any](b builder) (T, error) {
	var v *T
	if err := json.Unmarshal(b.e.Payload, &v); err != nil || v == nil {
		var zero T
		return zero, errMalformed
	}
	return *v, nil
}

// need reports malformed unless every id is set.
func need(ids ...uuid.UUID) error {
	if slices.Contains(ids, uuid.Nil) {
		return errMalformed
	}
	return nil
}

// own is need plus: the payload says it is of the event's project.
func (b builder) own(projectID uuid.UUID, ids ...uuid.UUID) error {
	if projectID != b.e.ProjectID {
		return errMalformed
	}
	return need(ids...)
}

func (b builder) data() (any, error) {
	switch b.e.Type {
	case events.ItemCreated, events.ItemUpdated:
		return b.item()
	case events.ItemDeleted:
		return b.itemDeleted()
	case events.CommentCreated, events.CommentUpdated:
		return b.comment()
	case events.CommentDeleted:
		return b.commentDeleted()
	case events.RelationCreated:
		return b.relation()
	case events.RelationDeleted:
		return b.relationDeleted()
	case events.AttachmentCreated:
		return b.attachment()
	case events.AttachmentDeleted:
		in, err := decode[inItemChild](b)
		if err == nil {
			err = need(in.ID, in.ItemID)
		}
		if err == nil {
			_, err = b.boardItems(in.ItemID)
		}
		return publicItemChild(in), err
	case events.StatusUpdated:
		return b.statuses()
	case events.LabelCreated, events.LabelUpdated:
		in, err := decode[inLabel](b)
		if err == nil {
			err = b.own(in.ProjectID, in.ID)
		}
		return publicLabel{ID: in.ID, Name: in.Name, Color: in.Color}, err
	case events.CycleCreated, events.CycleUpdated:
		in, err := decode[inCycle](b)
		if err == nil {
			err = b.own(in.ProjectID, in.ID)
		}
		return publicCycle{ID: in.ID, ProjectID: in.ProjectID, Name: in.Name, Goal: in.Goal,
			StartDate: in.StartDate, EndDate: in.EndDate, Version: in.Version, CreatedAt: in.CreatedAt}, err
	case events.ModuleCreated, events.ModuleUpdated:
		return b.module()
	case events.LabelDeleted, events.CycleDeleted, events.ModuleDeleted, pageDeleted:
		in, err := decode[inID](b)
		if err == nil {
			err = need(in.ID)
		}
		return publicID(in), err
	case pageCreated, pageUpdated, pageRestored:
		return b.page()
	case events.ProjectUpdated:
		in, err := decode[inProject](b)
		if err == nil {
			err = b.own(in.ID)
		}
		return map[string]publicProjectState{"project": {ID: in.ID, Key: in.Key, Name: in.Name, Archived: bool(in.ArchivedAt)}}, err
	case events.ProjectResync:
		return b.resync()
	}
	return nil, errSkip // in EventTypesV1 without a mapping: never forwarded
}

func (b builder) item() (any, error) {
	in, err := decode[inItem](b)
	if err != nil {
		return nil, err
	}
	if err := b.own(in.ProjectID, in.ID, in.StatusID); err != nil {
		return nil, err
	}
	if in.Key == "" {
		return nil, errMalformed
	}
	status := publicStatusRef{ID: in.StatusID}
	switch s, err := b.q.GetWebhookStatusRef(b.ctx, dbq.GetWebhookStatusRefParams{ProjectID: b.e.ProjectID, ID: in.StatusID}); {
	case err == nil:
		status.Name, status.Category = &s.Name, &s.Category
	case !errors.Is(err, pgx.ErrNoRows):
		return nil, err
	}
	users, err := b.userNames(in.AssigneeIDs...)
	if err != nil {
		return nil, err
	}
	labels := map[uuid.UUID]string{}
	if len(in.LabelIDs) > 0 {
		rows, err := b.q.ListWebhookLabelNames(b.ctx, dbq.ListWebhookLabelNamesParams{ProjectID: b.e.ProjectID, Ids: in.LabelIDs})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			labels[r.ID] = r.Name
		}
	}
	modules := in.ModuleIDs
	if modules == nil {
		modules = []uuid.UUID{}
	}
	return map[string]publicItem{"item": {
		ID: in.ID, Key: in.Key, Number: in.Number, Type: in.Type, Title: in.Title, Status: status, Priority: in.Priority,
		Assignees: refs(in.AssigneeIDs, users), Labels: refs(in.LabelIDs, labels),
		StartDate: in.StartDate, DueDate: in.DueDate, EstimatePoints: in.EstimatePoints,
		ParentID: in.ParentID, CycleID: in.CycleID, ModuleIDs: modules, HasRequester: bool(in.Requester),
		CreatedAt: in.CreatedAt, UpdatedAt: in.UpdatedAt, Version: in.Version,
		URL: b.url("p", b.project.Key) + "?item=" + url.QueryEscape(in.Key),
	}}, nil
}

func (b builder) itemDeleted() (any, error) {
	in, err := decode[inItemDeleted](b)
	if err != nil {
		return nil, err
	}
	if err := need(in.ID); err != nil {
		return nil, err
	}
	out := publicItemDeleted{ID: in.ID, Reason: events.ReasonDeleted} // also an older event without a reason
	if in.Reason == events.ReasonArchived {
		out.Reason = events.ReasonArchived
	}
	rows, err := b.itemRefs(b.e.CreatedAt, in.ID)
	if err != nil {
		return nil, err
	}
	if len(rows) > 0 {
		out.Key = &rows[0].Key
	}
	return out, nil
}

func (b builder) comment() (any, error) {
	in, err := decode[inComment](b)
	if err != nil {
		return nil, err
	}
	if err := need(in.ID, in.ItemID); err != nil {
		return nil, err
	}
	if in.Kind == "system" {
		return nil, errSkip
	}
	// An edit is judged by the comment's own time: after the item was accepted
	// it must not send a text of its Intake period. The edit's seq says nothing
	// about whether the comment or the accept was first when the two raced
	// (see ListWebhookItemRefs), so an accept up to a minute before the comment
	// holds it back too.
	at := b.e.CreatedAt
	if in.CreatedAt.Before(at) {
		at = in.CreatedAt.Add(-time.Minute)
	}
	keys, err := b.boardItemsAt(at, in.ItemID)
	if err != nil {
		return nil, err
	}
	out := publicComment{ID: in.ID, ItemID: in.ItemID, ItemKey: keys[in.ItemID], CreatedAt: in.CreatedAt, EditedAt: in.EditedAt}
	switch {
	case in.Kind == "requester":
		out.Author, out.BodyOmitted = PublicActor{Type: events.ActorRequester}, "requester"
	case in.Kind == "member" && in.AuthorUserID != nil:
		if out.Author, err = b.member(*in.AuthorUserID); err != nil {
			return nil, err
		}
		if in.ToRequester {
			out.BodyOmitted = "to_requester"
			break
		}
		text, cut := truncate(in.BodyText, maxBodyText)
		out.BodyText, out.BodyTruncated = &text, &cut
	default:
		return nil, errMalformed
	}
	return map[string]publicComment{"comment": out}, nil
}

func (b builder) commentDeleted() (any, error) {
	in, err := decode[inItemChild](b)
	if err != nil {
		return nil, err
	}
	if err := need(in.ID, in.ItemID); err != nil {
		return nil, err
	}
	if _, err := b.boardItems(in.ItemID); err != nil {
		return nil, err
	}
	kind, err := b.q.GetWebhookCommentKind(b.ctx, dbq.GetWebhookCommentKindParams{ID: in.ID, ProjectID: b.e.ProjectID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && kind == "system") {
		return nil, errSkip
	}
	if err != nil {
		return nil, err
	}
	return publicItemChild(in), nil
}

func (b builder) relation() (any, error) {
	in, err := decode[inRelation](b)
	if err != nil {
		return nil, err
	}
	if err := b.own(in.ProjectID, in.ID, in.FromItemID, in.ToItemID); err != nil {
		return nil, err
	}
	if _, err := b.boardItems(in.FromItemID, in.ToItemID); err != nil {
		return nil, err
	}
	return publicRelation{ID: in.ID, Kind: in.Kind, FromItemID: in.FromItemID, ToItemID: in.ToItemID}, nil
}

func (b builder) relationDeleted() (any, error) {
	in, err := decode[inRelation](b)
	if err != nil {
		return nil, err
	}
	// An event of a Fase 2 image names no items. One may be in Intake, so it
	// is malformed here.
	if err := need(in.ID, in.FromItemID, in.ToItemID); err != nil {
		return nil, err
	}
	if _, err := b.boardItems(in.FromItemID, in.ToItemID); err != nil {
		return nil, err
	}
	return publicID{ID: in.ID}, nil
}

func (b builder) attachment() (any, error) {
	p, err := decode[inAttachment](b)
	if err != nil {
		return nil, err
	}
	in := p.Attachment
	if err := need(in.ID, in.ItemID); err != nil {
		return nil, err
	}
	if _, err := b.boardItems(in.ItemID); err != nil {
		return nil, err
	}
	return publicAttachment{ID: in.ID, ItemID: in.ItemID, FileName: in.FileName, ContentType: in.ContentType, SizeBytes: in.SizeBytes,
		URL: b.url("api", "attachments", in.ID.String())}, nil
}

func (b builder) statuses() (any, error) {
	in, err := decode[inStatuses](b)
	if err != nil {
		return nil, err
	}
	if len(in.Statuses) == 0 { // a project always has statuses
		return nil, errMalformed
	}
	out := make([]publicStatus, len(in.Statuses))
	for i, s := range in.Statuses {
		if err := need(s.ID); err != nil {
			return nil, err
		}
		out[i] = publicStatus{ID: s.ID, Name: s.Name, Category: s.Category, Position: s.Position}
	}
	return map[string][]publicStatus{"statuses": out}, nil
}

func (b builder) module() (any, error) {
	in, err := decode[inModule](b)
	if err != nil {
		return nil, err
	}
	if err := b.own(in.ProjectID, in.ID); err != nil {
		return nil, err
	}
	out := publicModule{ID: in.ID, ProjectID: in.ProjectID, Name: in.Name, Description: in.Description,
		StartDate: in.StartDate, TargetDate: in.TargetDate, Version: in.Version, CreatedAt: in.CreatedAt}
	if in.LeadUserID != nil {
		names, err := b.userNames(*in.LeadUserID)
		if err != nil {
			return nil, err
		}
		out.Lead = &refs([]uuid.UUID{*in.LeadUserID}, names)[0]
	}
	return out, nil
}

func (b builder) page() (any, error) {
	in, err := decode[inPage](b)
	if err != nil {
		return nil, err
	}
	if err := b.own(in.ProjectID, in.ID); err != nil {
		return nil, err
	}
	if b.e.Type == pageUpdated && !slices.Contains(in.Fields, "title") && !slices.Contains(in.Fields, "parent") {
		return nil, errSkip
	}
	return map[string]publicPage{"page": {ID: in.ID, Title: in.Title, ParentID: in.ParentID,
		URL: b.url("p", b.project.Key, "pages", in.ID.String())}}, nil
}

// reasonCode is the form of every resync reason the api emits.
var reasonCode = regexp.MustCompile(`^[a-z_]{1,40}$`)

func (b builder) resync() (any, error) {
	in, err := decode[inResync](b)
	if err != nil {
		return nil, err
	}
	if in.Reason == "" && bool(in.ImportedItems) {
		in.Reason = "import"
	}
	if !reasonCode.MatchString(in.Reason) {
		return publicResync{}, nil // the message is "fetch again", whatever the reason
	}
	return publicResync{Reason: &in.Reason}, nil
}

// boardItems returns the keys of the items an event is about, and errSkip
// when one was in Intake at the time of the event, is there now, was when it
// was deleted, or is unknown in the event's project.
func (b builder) boardItems(ids ...uuid.UUID) (map[uuid.UUID]string, error) {
	return b.boardItemsAt(b.e.CreatedAt, ids...)
}

// itemRefs reads the items' keys and whether at falls in their Intake period.
func (b builder) itemRefs(at time.Time, ids ...uuid.UUID) ([]dbq.ListWebhookItemRefsRow, error) {
	return b.q.ListWebhookItemRefs(b.ctx, dbq.ListWebhookItemRefsParams{ProjectID: b.e.ProjectID, Ids: ids,
		At: pgtype.Timestamptz{Time: at, Valid: true}, Seq: b.e.Seq})
}

func (b builder) boardItemsAt(at time.Time, ids ...uuid.UUID) (map[uuid.UUID]string, error) {
	rows, err := b.itemRefs(at, ids...)
	if err != nil {
		return nil, err
	}
	keys := make(map[uuid.UUID]string, len(rows))
	for _, r := range rows {
		if r.InIntake {
			return nil, errSkip
		}
		keys[r.ID] = r.Key
	}
	for _, id := range ids {
		if _, ok := keys[id]; !ok {
			return nil, errSkip
		}
	}
	return keys, nil
}

func (b builder) actor() (PublicActor, error) {
	switch {
	case b.e.ActorKind == events.ActorRequester:
		return PublicActor{Type: events.ActorRequester}, nil
	case b.e.ActorKind == events.ActorMember && b.e.ActorUserID != nil:
		a, err := b.member(*b.e.ActorUserID)
		if b.e.ActorVia == events.ViaAPI {
			a.Via = events.ViaAPI
		}
		return a, err
	}
	return PublicActor{Type: events.ActorSystem}, nil
}

func (b builder) member(id uuid.UUID) (PublicActor, error) {
	names, err := b.userNames(id)
	a := PublicActor{Type: events.ActorMember, ID: &id}
	if n, ok := names[id]; ok {
		a.Name = &n
	}
	return a, err
}

func (b builder) userNames(ids ...uuid.UUID) (map[uuid.UUID]string, error) {
	out := make(map[uuid.UUID]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := b.q.ListWebhookUserNames(b.ctx, ids)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.ID] = r.Name
	}
	return out, nil
}

// refs pairs ids with their names, in the event's order; never nil.
func refs(ids []uuid.UUID, names map[uuid.UUID]string) []PublicRef {
	out := make([]PublicRef, len(ids))
	for i, id := range ids {
		out[i].ID = id
		if n, ok := names[id]; ok {
			out[i].Name = &n
		}
	}
	return out
}

func (b builder) url(segments ...string) string {
	u := b.baseURL
	for _, s := range segments {
		u += "/" + url.PathEscape(s)
	}
	return u
}

// truncate cuts s to at most max bytes on a rune boundary.
func truncate(s string, max int) (string, bool) {
	if len(s) <= max {
		return s, false
	}
	for max > 0 && !utf8.RuneStart(s[max]) {
		max--
	}
	return s[:max], true
}
