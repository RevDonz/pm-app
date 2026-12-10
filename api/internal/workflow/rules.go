package workflow

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/projects"
)

const (
	maxNoteRunes   = 2000
	maxReasonRunes = 1000
)

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func errInvalidStatus() *httpx.Error { return unprocessable("invalid_status", "Status tidak valid") }
func errInvalidSortKey() *httpx.Error {
	return unprocessable("invalid_sort_key", "Kunci urutan tidak valid")
}
func errRequesterRequired() *httpx.Error {
	return unprocessable("requester_required", items.MsgRequesterRequired)
}

// plan is what the rules decided for one move.
type plan struct {
	target dbq.GetStatusRow
	note   *string // completion note for a new round (member moves only)

	// Member "Tutup tanpa konfirmasi" (rule 3).
	closeReason string

	// Requester or system action on a pending confirmation (rule 6).
	conf            *dbq.LockConfirmationRow
	resolve         string // confirmed, rejected or expired
	resolveActivity string
	activityData    map[string]any
}

// memberPlan applies rules 1–3 to a member move.
func memberPlan(ctx context.Context, q *dbq.Queries, cur dbq.WorkItem, from, to dbq.GetStatusRow, in MoveInput) (plan, error) {
	p := plan{target: to}
	if in.CompletionNote != nil {
		n := strings.TrimSpace(*in.CompletionNote)
		if utf8.RuneCountInString(n) > maxNoteRunes {
			return plan{}, unprocessable("invalid_completion_note", "Catatan untuk pemohon maksimal 2000 karakter")
		}
		if n != "" {
			p.note = &n
		}
	}
	hasEmail := cur.RequesterEmail != nil && *cur.RequesterEmail != ""

	// A drop inside the item's own column is a reorder: no redirect to awaiting,
	// no close reason, no confirmation round and no email.
	if to.ID == cur.StatusID {
		return p, nil
	}

	if in.CloseWithoutConfirmationReason != nil {
		reason := strings.TrimSpace(*in.CloseWithoutConfirmationReason)
		if reason == "" {
			return plan{}, unprocessable("reason_required", "Isi alasan menutup tanpa konfirmasi")
		}
		if utf8.RuneCountInString(reason) > maxReasonRunes {
			return plan{}, unprocessable("invalid_reason", "Alasan maksimal 1000 karakter")
		}
		p.closeReason = reason
		if to.Category != catDone {
			done, err := statusByCategory(ctx, q, cur.ProjectID, catDone)
			if err != nil {
				return plan{}, err
			}
			p.target = done
		}
		return p, nil
	}

	if to.Category == catDone && hasEmail {
		if from.Category == catAwaiting {
			// Rule 1 would redirect to the current column, a silent no-op.
			return plan{}, unprocessable("confirmation_pending",
				"Masih menunggu konfirmasi pemohon. Pilih 'Tutup tanpa konfirmasi' bila ingin menutup sekarang.")
		}
		awaiting, err := statusByCategory(ctx, q, cur.ProjectID, catAwaiting)
		if err != nil {
			return plan{}, err
		}
		p.target = awaiting
	}
	if p.target.Category == catAwaiting && !hasEmail {
		return plan{}, errRequesterRequired()
	}
	return p, nil
}

// actionPlan applies rule 6 to a requester or system action. The expected
// confirmation is locked FOR UPDATE (after the project and item rows) and must
// be this item's pending round, else ErrStale.
func actionPlan(ctx context.Context, q *dbq.Queries, cur dbq.WorkItem, from, to dbq.GetStatusRow, in MoveInput) (plan, error) {
	if in.ExpectConfirmationID == nil {
		return plan{}, errors.New("workflow: requester and system moves need ExpectConfirmationID")
	}
	conf, err := q.LockConfirmation(ctx, dbq.LockConfirmationParams{ID: *in.ExpectConfirmationID, ItemID: cur.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		return plan{}, ErrStale
	}
	if err != nil {
		return plan{}, fmt.Errorf("workflow: lock confirmation: %w", err)
	}
	if conf.Status != "pending" || from.Category != catAwaiting {
		return plan{}, ErrStale
	}
	p := plan{target: to, conf: &conf, activityData: map[string]any{"confirmation_id": conf.ID, "round": conf.Round}}

	switch {
	case in.Actor.Kind == kindSystem:
		if to.Category != catDone {
			return plan{}, errInvalidStatus()
		}
		p.resolve, p.resolveActivity = "expired", "confirmation_expired"
		p.activityData["reason"] = "ditutup otomatis, tidak ada respons pemohon"
	case to.Category == catDone:
		p.resolve, p.resolveActivity = "confirmed", "confirmation_confirmed"
	case to.Category == catStarted || to.Category == catUnstarted:
		assignees, err := q.ListItemAssignees(ctx, []uuid.UUID{cur.ID})
		if err != nil {
			return plan{}, err
		}
		cat := catUnstarted
		if len(assignees) > 0 {
			cat = catStarted
		}
		if p.target, err = statusByCategory(ctx, q, cur.ProjectID, cat); err != nil {
			return plan{}, err
		}
		p.resolve, p.resolveActivity = "rejected", "confirmation_rejected"
	default:
		return plan{}, errInvalidStatus()
	}
	return p, nil
}

func statusByCategory(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, category string) (dbq.GetStatusRow, error) {
	st, err := projects.StatusByCategory(ctx, q, projectID, category)
	if err != nil {
		return dbq.GetStatusRow{}, fmt.Errorf("workflow: %s status: %w", category, err)
	}
	return dbq.GetStatusRow{ID: st.ID, ProjectID: st.ProjectID, Name: st.Name, Category: st.Category}, nil
}
