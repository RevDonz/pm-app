package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"pmapp/internal/items"
)

// Sizes of the results, in entries or characters. A result tells where the
// next piece starts (next_offset).
const (
	defaultLimit     = 30
	maxLimit         = 100
	defaultComments  = 20
	maxComments      = 50
	commentChars     = 2000
	descriptionChars = 8000
	pageChars        = 20000
	maxWriteChars    = 20000 // a comment or description written by a tool
)

// pageBounds clamps offset and limit to a list of n entries: the slice
// [from, to) and the next offset (nil: none).
func pageBounds(n, offset, limit, def, most int) (from, to int, next *int) {
	if limit <= 0 {
		limit = def
	}
	limit = min(limit, most)
	from = min(max(offset, 0), n)
	to = min(from+limit, n)
	if to < n {
		next = &to
	}
	return from, to, next
}

// chunk is the piece of s that starts at character offset, at most size
// characters, and where the next one starts (nil: none).
func chunk(s string, offset, size int) (string, *int) {
	r := []rune(s)
	from, to, next := pageBounds(len(r), offset, size, size, size)
	return string(r[from:to]), next
}

// person is a user's name, or the id of one no longer in the member list.
func person(names map[uuid.UUID]string, id uuid.UUID) string {
	if n, ok := names[id]; ok {
		return n
	}
	return id.String()
}

// task is the compact form of a task. It carries no requester name or email:
// only that there is a requester.
type task struct {
	Key            string     `json:"key"`
	ID             uuid.UUID  `json:"id"`
	Title          string     `json:"title"`
	Type           string     `json:"type"`
	Priority       string     `json:"priority"`
	Status         string     `json:"status,omitempty"`
	StatusCategory string     `json:"status_category,omitempty"`
	Assignees      []string   `json:"assignees,omitempty"`
	Labels         []string   `json:"labels,omitempty"`
	StartDate      *string    `json:"start_date"`
	DueDate        *string    `json:"due_date"`
	UpdatedAt      time.Time  `json:"updated_at"`
	HasRequester   bool       `json:"has_requester,omitempty"`
	ArchivedAt     *time.Time `json:"archived_at,omitempty"`
	IntakeState    *string    `json:"intake_state,omitempty"`
}

// taskOf is d without the names that need the project (see describe).
func taskOf(d items.DTO) task {
	return task{Key: d.Key, ID: d.ID, Title: d.Title, Type: d.Type, Priority: d.Priority, StartDate: d.StartDate,
		DueDate: d.DueDate, UpdatedAt: d.UpdatedAt, HasRequester: d.Requester != nil, ArchivedAt: d.ArchivedAt, IntakeState: d.IntakeState}
}

// describe is d with the status, assignee and label names of its project.
func describe(d items.DTO, p snapshot) task {
	t := taskOf(d)
	for _, st := range p.Statuses {
		if st.ID == d.StatusID {
			t.Status, t.StatusCategory = st.Name, st.Category
		}
	}
	names := memberNames(p.Members)
	for _, id := range d.AssigneeIDs {
		t.Assignees = append(t.Assignees, person(names, id))
	}
	for _, id := range d.LabelIDs {
		for _, l := range p.Labels {
			if l.ID == id {
				t.Labels = append(t.Labels, l.Name)
			}
		}
	}
	return t
}

// addTool registers fn: its result goes out as one compact JSON text, its
// error as a tool error the model can read.
func addTool[In any](srv *mcp.Server, tool *mcp.Tool, fn func(context.Context, In) (any, error)) {
	mcp.AddTool(srv, tool, func(ctx context.Context, _ *mcp.CallToolRequest, in In) (_ *mcp.CallToolResult, _ any, err error) {
		// The SDK runs tools on goroutines of its own, where net/http recovers
		// nothing: a panic would end the process.
		defer func() {
			if p := recover(); p != nil {
				slog.Error("mcp: tool panic", "tool", tool.Name, "panic", fmt.Sprint(p))
				err = errors.New("internal: request failed")
			}
		}()
		ctx, cancel := context.WithTimeout(ctx, callTimeout)
		defer cancel()
		out, err := fn(ctx, in)
		if err != nil {
			return nil, nil, err
		}
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(out); err != nil {
			return nil, nil, errors.New("internal: unreadable result")
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(bytes.TrimSpace(b.Bytes()))}}}, nil, nil
	})
}

var closedWorld = func() *bool { b := false; return &b }()

func readTool(name, description string) *mcp.Tool {
	return &mcp.Tool{Name: name, Description: description,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: closedWorld}}
}

// writeTool describes a tool that changes data; overwrites says it replaces
// values that were there.
func writeTool(name, description string, overwrites bool) *mcp.Tool {
	return &mcp.Tool{Name: name, Description: description,
		Annotations: &mcp.ToolAnnotations{DestructiveHint: &overwrites, OpenWorldHint: closedWorld}}
}
