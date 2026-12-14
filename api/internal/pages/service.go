package pages

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/ptrs"
)

// CreateInput is a new page, its title already normalised.
type CreateInput struct {
	Title    string
	ParentID *uuid.UUID
	AfterID  *uuid.UUID
	BeforeID *uuid.UUID
}

// Patch is a metadata change; nil/unset fields are left alone. ParentID set
// to null moves the page to the top level. AfterID/BeforeID position it
// among the siblings of its (new) parent; a parent change without them
// appends it there.
type Patch struct {
	Title    *string // already normalised
	ParentID httpx.Opt[uuid.UUID]
	AfterID  *uuid.UUID
	BeforeID *uuid.UUID
}

func emit(ctx context.Context, tx pgx.Tx, typ string, m Meta, payload any, actor uuid.UUID, cmid string) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: m.ProjectID, Type: typ, EntityID: m.ID, Version: m.Version,
		ClientMutationID: cmid, ActorUserID: &actor, Payload: b,
	})
	return err
}

// mayPlaceUnder reports whether user may put a page under parent. A public
// page takes its sub-pages with it, so under one only its creator or an admin
// may (the same people who may share it). Every path that gives a page a
// parent asks this: Create, Update and Restore. What is under it already stays
// every writer's.
func mayPlaceUnder(user auth.User, parent dbq.GetLivePageParentRow) bool {
	return !parent.IsPublic || user.Role == "admin" || (parent.CreatedBy != nil && *parent.CreatedBy == user.ID)
}

// mayMoveUnder is the rule for a page that exists already, made by creator
// (moved or restored under parent): under a public page it publishes what is
// written there, so besides mayPlaceUnder a member must have made that page
// too. A new, empty sub-page needs mayPlaceUnder only.
func mayMoveUnder(user auth.User, parent dbq.GetLivePageParentRow, creator *uuid.UUID) bool {
	return !parent.IsPublic || user.Role == "admin" || (creator != nil && *creator == user.ID)
}

// movedPage is an existing page that is given a parent.
type movedPage struct {
	id      uuid.UUID
	creator *uuid.UUID
}

// checkParent enforces one level of sub-pages (G16) under the project lock:
// the parent is another live page of the project and is itself top level;
// a page being moved (moved; nil for a new one) must have no live sub-pages;
// and user may put a page there (mayPlaceUnder, then mayMoveUnder for a moved
// one, 403).
func checkParent(ctx context.Context, q *dbq.Queries, projectID, parentID uuid.UUID, moved *movedPage, user auth.User) error {
	if moved != nil && parentID == moved.id {
		return errParentElsewhere()
	}
	p, err := q.GetLivePageParent(ctx, dbq.GetLivePageParentParams{ID: parentID, ProjectID: projectID})
	if errors.Is(err, pgx.ErrNoRows) {
		return errParentElsewhere()
	}
	if err != nil {
		return fmt.Errorf("pages: parent: %w", err)
	}
	if p.ParentID != nil {
		return errParentIsSubPage()
	}
	if moved != nil {
		has, err := q.PageHasLiveChildren(ctx, dbq.PageHasLiveChildrenParams{ProjectID: projectID, ParentID: &moved.id})
		if err != nil {
			return fmt.Errorf("pages: children: %w", err)
		}
		if has {
			return errHasSubPages()
		}
	}
	// A token never publishes anything: under a public page even an empty
	// sub-page shows its title to the world.
	if user.Token != nil && p.IsPublic {
		return auth.TokenNotAllowed("Membuat sub-halaman di bawah halaman publik hanya bisa lewat aplikasi.")
	}
	if !mayPlaceUnder(user, p) {
		return errPublicParent()
	}
	if moved != nil && !mayMoveUnder(user, p, moved.creator) {
		return errPublicMove()
	}
	return nil
}

// Create stores a page and emits page.created (payload Meta). The caller's
// tx took the project lock with mutation.RequireWrite, which serialises the
// page limit, the parent rule and the sibling order.
func Create(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, in CreateInput, user auth.User, cmid string) (Meta, error) {
	actor := user.ID
	q := dbq.New(tx)
	n, err := q.CountLiveProjectPages(ctx, projectID)
	if err != nil {
		return Meta{}, fmt.Errorf("pages: count: %w", err)
	}
	if n >= MaxPagesPerProject {
		return Meta{}, errTooManyPages(projectID)
	}
	if in.ParentID != nil {
		if err := checkParent(ctx, q, projectID, *in.ParentID, nil, user); err != nil {
			return Meta{}, err
		}
	}
	key, err := resolvePosition(ctx, q, projectID, in.ParentID, in.AfterID, in.BeforeID, nil)
	if err != nil {
		return Meta{}, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return Meta{}, err
	}
	r, err := q.InsertPage(ctx, dbq.InsertPageParams{
		ID: id, ProjectID: projectID, ParentID: in.ParentID, Title: in.Title, SortKey: key, CreatedBy: &actor,
	})
	if err != nil {
		return Meta{}, fmt.Errorf("pages: insert: %w", err)
	}
	m := toMeta(r)
	return m, emit(ctx, tx, events.PageCreated, m, m, actor, cmid)
}

// Update applies p to a live page under the project lock: it locks the page
// row, validates, bumps version and emits page.updated with the changed
// fields. A patch that changes nothing returns the current Meta without a
// version bump or event. A missing or deleted page is 404 page_not_found.
func Update(ctx context.Context, tx pgx.Tx, id uuid.UUID, p Patch, user auth.User, cmid string) (Meta, error) {
	actor := user.ID
	q := dbq.New(tx)
	cur, err := q.LockPage(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return Meta{}, ErrPageNotFound()
	}
	if err != nil {
		return Meta{}, fmt.Errorf("pages: lock: %w", err)
	}
	title, parent, key := cur.Title, cur.ParentID, cur.SortKey
	if p.Title != nil {
		title = *p.Title
	}
	if p.ParentID.Set {
		parent = p.ParentID.Val
	}
	parentChanged := !ptrs.Equal(parent, cur.ParentID)
	if parentChanged && parent != nil {
		if err := checkParent(ctx, q, cur.ProjectID, *parent, &movedPage{id: id, creator: cur.CreatedBy}, user); err != nil {
			return Meta{}, err
		}
	}
	if parentChanged || p.AfterID != nil || p.BeforeID != nil {
		if key, err = resolvePosition(ctx, q, cur.ProjectID, parent, p.AfterID, p.BeforeID, &id); err != nil {
			return Meta{}, err
		}
	}
	var fields []string
	if title != cur.Title {
		fields = append(fields, FieldTitle)
	}
	// A move to another parent is always a new position among new siblings,
	// even when the computed key happens to equal the old one.
	if parentChanged {
		fields = append(fields, FieldParent, FieldOrder)
	} else if key != cur.SortKey {
		fields = append(fields, FieldOrder)
	}
	if len(fields) == 0 {
		return toMeta(cur), nil
	}
	r, err := q.UpdatePageMeta(ctx, dbq.UpdatePageMetaParams{ID: id, Title: title, ParentID: parent, SortKey: key, UpdatedBy: &actor})
	if err != nil {
		return Meta{}, fmt.Errorf("pages: update: %w", err)
	}
	m := toMeta(r)
	return m, emit(ctx, tx, events.PageUpdated, m, UpdatedPayload{Meta: m, Fields: fields}, actor, cmid)
}
