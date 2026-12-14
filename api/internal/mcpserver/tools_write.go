package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"pmapp/internal/items"
	"pmapp/internal/pages"
	"pmapp/internal/richtext"
)

type createTaskIn struct {
	Project     string   `json:"project" jsonschema:"project key or id"`
	Title       string   `json:"title"`
	Description string   `json:"description,omitempty" jsonschema:"plain text; a blank line starts a new paragraph"`
	Type        string   `json:"type,omitempty" jsonschema:"task (default) or bug"`
	Priority    string   `json:"priority,omitempty" jsonschema:"none (default), low, medium, high or urgent"`
	Status      string   `json:"status,omitempty" jsonschema:"status name, id or category; not one that closes a task"`
	Assignees   []string `json:"assignees,omitempty" jsonschema:"me, handles, full names or user ids"`
	DueDate     string   `json:"due_date,omitempty" jsonschema:"YYYY-MM-DD"`
	StartDate   string   `json:"start_date,omitempty" jsonschema:"YYYY-MM-DD"`
}

type updateTaskIn struct {
	Task      string    `json:"task" jsonschema:"task key (e.g. ABC-12) or id"`
	Status    string    `json:"status,omitempty" jsonschema:"status name, id or category"`
	DueDate   *string   `json:"due_date,omitempty" jsonschema:"YYYY-MM-DD; an empty string removes the date; omit or null keeps it"`
	StartDate *string   `json:"start_date,omitempty" jsonschema:"YYYY-MM-DD; an empty string removes the date; omit or null keeps it"`
	Assignees *[]string `json:"assignees,omitempty" jsonschema:"the complete new list (me, handles, full names or ids); empty removes all; omit to keep it"`
}

type addCommentIn struct {
	Task string `json:"task" jsonschema:"task key or id"`
	Text string `json:"text" jsonschema:"plain text; visible to the team, never sent to a requester"`
}

type createPageIn struct {
	Project  string `json:"project" jsonschema:"project key or id, or general for a page outside any project"`
	Title    string `json:"title"`
	ParentID string `json:"parent_id,omitempty" jsonschema:"make it a sub-page of this top-level page"`
}

// docOf is text as a rich text document, refusing more than a tool may write:
// too long, or too large once stored (many short lines). Never cut.
func docOf(text string) (any, error) {
	if utf8.RuneCountInString(text) <= maxWriteChars {
		if doc, whole := richtext.WholeDocFromText(text); whole {
			return doc, nil
		}
	}
	return nil, fmt.Errorf("too_long: at most %d characters, fewer with very many short lines", maxWriteChars)
}

// dateArg is the value of a date argument for PATCH: "" clears.
func dateArg(name, v string) (any, error) {
	if v == "" {
		return nil, nil
	}
	if _, err := time.Parse(time.DateOnly, v); err != nil {
		return nil, fmt.Errorf("invalid_date: %s must be YYYY-MM-DD", name)
	}
	return v, nil
}

// datePtr is a dateArg value as the item carries dates.
func datePtr(v any) *string {
	if d, ok := v.(string); ok {
		return &d
	}
	return nil
}

func (s *server) addWriteTools(srv *mcp.Server) {
	addTool(srv, writeTool("create_task", "Create a task. Assignees are notified, as in the app.", false),
		func(ctx context.Context, in createTaskIn) (any, error) {
			pid, err := s.projectID(ctx, in.Project)
			if err != nil {
				return nil, err
			}
			var doc any
			if strings.TrimSpace(in.Description) != "" {
				if doc, err = docOf(in.Description); err != nil {
					return nil, err
				}
			}
			body := map[string]any{"title": in.Title, "type": in.Type, "priority": in.Priority}
			if in.DueDate != "" {
				body["due_date"] = in.DueDate
			}
			if in.StartDate != "" {
				body["start_date"] = in.StartDate
			}
			if in.Status != "" || len(in.Assignees) > 0 {
				p, err := s.snapshot(ctx, pid)
				if err != nil {
					return nil, err
				}
				if in.Status != "" {
					st, err := statusOf(p.Statuses, in.Status)
					if err != nil {
						return nil, err
					}
					body["status_id"] = st.ID
				}
				if len(in.Assignees) > 0 {
					if body["assignee_ids"], err = usersOf(ctx, p.Members, in.Assignees); err != nil {
						return nil, err
					}
				}
			}
			var made items.DTO
			if err := s.api(ctx, "POST", "/api/projects/"+pid.String()+"/items", body, &made); err != nil {
				return nil, err
			}
			out := map[string]any{"key": made.Key, "id": made.ID, "title": made.Title}
			if doc != nil {
				// The description is a second write, like in the app.
				patch := map[string]any{"description": doc, "expected_description_rev": made.DescriptionRev}
				if err := s.api(ctx, "PATCH", "/api/items/"+made.ID.String(), patch, nil); err != nil {
					return nil, fmt.Errorf("task %s was created, but its description was not saved (do not create it again): %w", made.Key, err)
				}
			}
			return out, nil
		})

	addTool(srv, writeTool("update_task", "Change a task's status, due date, start date and/or assignees. A status change that would email an outside requester is refused: do that in the app.", true),
		func(ctx context.Context, in updateTaskIn) (any, error) {
			if in.Status == "" && in.DueDate == nil && in.StartDate == nil && in.Assignees == nil {
				return nil, errors.New("nothing to change: give status, due_date, start_date or assignees")
			}
			patch := map[string]any{}
			for _, d := range []struct {
				name string
				v    *string
			}{{"due_date", in.DueDate}, {"start_date", in.StartDate}} {
				if d.v == nil {
					continue
				}
				v, err := dateArg(d.name, *d.v)
				if err != nil {
					return nil, err
				}
				patch[d.name] = v
			}
			id, err := s.taskID(ctx, in.Task)
			if err != nil {
				return nil, err
			}
			path := "/api/items/" + id.String()
			var cur struct {
				Item items.DTO `json:"item"`
			}
			if err := s.api(ctx, "GET", path, nil, &cur); err != nil {
				return nil, err
			}
			p, err := s.snapshot(ctx, cur.Item.ProjectID)
			if err != nil {
				return nil, err
			}
			// Everything that can be judged here is, before the first write.
			if in.Assignees != nil {
				ids, err := usersOf(ctx, p.Members, *in.Assignees)
				if err != nil {
					return nil, err
				}
				names := memberNames(p.Members)
				for _, u := range ids {
					if _, member := names[u]; !member && !slices.Contains(cur.Item.AssigneeIDs, u) {
						return nil, fmt.Errorf("unknown user %q: get_project lists the members", u)
					}
				}
				patch["assignee_ids"] = ids
			}
			start, due := cur.Item.StartDate, cur.Item.DueDate
			if v, set := patch["start_date"]; set {
				start = datePtr(v)
			}
			if v, set := patch["due_date"]; set {
				due = datePtr(v)
			}
			if (in.StartDate != nil || in.DueDate != nil) && start != nil && due != nil && *start > *due {
				return nil, fmt.Errorf("invalid_date: start_date %s is after due_date %s", *start, *due)
			}
			after, moved := cur.Item, false
			// The status first: it is the change most likely to be refused.
			if in.Status != "" {
				st, err := statusOf(p.Statuses, in.Status)
				if err != nil {
					return nil, err
				}
				if st.ID != cur.Item.StatusID {
					if err := s.api(ctx, "POST", path+"/move", map[string]any{"status_id": st.ID}, &after); err != nil {
						return nil, err
					}
					moved = true
				}
			}
			if len(patch) > 0 {
				if err := s.api(ctx, "PATCH", path, patch, &after); err != nil {
					if moved {
						return nil, fmt.Errorf("the status was changed, but the other fields were not: %w", err)
					}
					return nil, err
				}
			}
			return describe(after, p), nil
		})

	addTool(srv, writeTool("add_comment", "Comment on a task as yourself. The comment is internal: it is not sent to a requester.", false),
		func(ctx context.Context, in addCommentIn) (any, error) {
			doc, err := docOf(in.Text)
			if err != nil {
				return nil, err
			}
			id, err := s.taskID(ctx, in.Task)
			if err != nil {
				return nil, err
			}
			var made struct {
				ID uuid.UUID `json:"id"`
			}
			// to_requester is never sent: a token cannot email a requester.
			if err := s.api(ctx, "POST", "/api/items/"+id.String()+"/comments", map[string]any{"body": doc}, &made); err != nil {
				return nil, err
			}
			return map[string]any{"comment_id": made.ID}, nil
		})

	addTool(srv, writeTool("create_page", "Create an empty page with a title. Its content is written in the app: this server cannot write page content.", false),
		func(ctx context.Context, in createPageIn) (any, error) {
			pid, err := s.pageProjectID(ctx, in.Project)
			if err != nil {
				return nil, err
			}
			body := map[string]any{"title": in.Title}
			if in.ParentID != "" {
				parent, err := uuid.Parse(strings.TrimSpace(in.ParentID))
				if err != nil {
					return nil, errors.New("invalid_page: parent_id must be a page id")
				}
				body["parent_id"] = parent
			}
			var made struct {
				Page pages.Meta `json:"page"`
			}
			if err := s.api(ctx, "POST", "/api/projects/"+pid.String()+"/pages", body, &made); err != nil {
				return nil, err
			}
			return entryOf(made.Page), nil
		})
}
