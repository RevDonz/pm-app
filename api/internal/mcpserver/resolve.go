package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"

	"github.com/google/uuid"

	"pmapp/internal/auth"
	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/search"
)

// snapshot is the part of GET /api/projects/{id}/snapshot the tools read.
type snapshot struct {
	Project  projects.Project  `json:"project"`
	Statuses []projects.Status `json:"statuses"`
	Labels   []projects.Label  `json:"labels"`
	Members  []projects.Member `json:"members"`
	Items    []items.DTO       `json:"items"`
}

func (s *server) snapshot(ctx context.Context, projectID uuid.UUID) (snapshot, error) {
	var out snapshot
	err := s.api(ctx, "GET", "/api/projects/"+projectID.String()+"/snapshot", nil, &out)
	return out, err
}

// listProjects returns the caller's projects: the active ones, or the
// archived ones.
func (s *server) listProjects(ctx context.Context, archived bool) ([]projects.Project, error) {
	path := "/api/projects"
	if archived {
		path += "?archived=1"
	}
	var out []projects.Project
	err := s.api(ctx, "GET", path, nil, &out)
	return out, err
}

// projectID resolves a project key or id. A key of a project the caller
// cannot see answers like an unknown one; an id is checked by the route that
// takes it.
func (s *server) projectID(ctx context.Context, ref string) (uuid.UUID, error) {
	ref = strings.TrimSpace(ref)
	if id, err := uuid.Parse(ref); err == nil {
		return id, nil
	}
	for _, archived := range []bool{false, true} {
		list, err := s.listProjects(ctx, archived)
		if err != nil {
			return uuid.Nil, err
		}
		for _, p := range list {
			if strings.EqualFold(p.Key, ref) {
				return p.ID, nil
			}
		}
	}
	return uuid.Nil, errors.New("project_not_found: no project with this key or id")
}

// pageProjectID is projectID that also takes "general", the pages outside any
// project.
func (s *server) pageProjectID(ctx context.Context, ref string) (uuid.UUID, error) {
	if strings.EqualFold(strings.TrimSpace(ref), "general") {
		return s.system, nil
	}
	return s.projectID(ctx, ref)
}

// taskID resolves a task key (ABC-12) or id.
func (s *server) taskID(ctx context.Context, ref string) (uuid.UUID, error) {
	ref = strings.TrimSpace(ref)
	if id, err := uuid.Parse(ref); err == nil {
		return id, nil
	}
	var found search.LookupResult
	if err := s.api(ctx, "GET", "/api/items/lookup?key="+url.QueryEscape(ref), nil, &found); err != nil {
		return uuid.Nil, err
	}
	return found.Item.ID, nil
}

// statusOf resolves a status by id, name or category (the first of it).
func statusOf(all []projects.Status, ref string) (projects.Status, error) {
	ref = strings.TrimSpace(ref)
	sorted := slices.Clone(all)
	slices.SortStableFunc(sorted, func(a, b projects.Status) int { return int(a.Position - b.Position) })
	for _, match := range []func(projects.Status) bool{
		func(st projects.Status) bool { return strings.EqualFold(st.ID.String(), ref) },
		func(st projects.Status) bool { return strings.EqualFold(st.Name, ref) },
		func(st projects.Status) bool { return strings.EqualFold(st.Category, ref) },
	} {
		if i := slices.IndexFunc(sorted, match); i >= 0 {
			return sorted[i], nil
		}
	}
	names := make([]string, len(sorted))
	for i, st := range sorted {
		names[i] = fmt.Sprintf("%q (%s)", st.Name, st.Category)
	}
	return projects.Status{}, fmt.Errorf("unknown status %q; use one of: %s", ref, strings.Join(names, ", "))
}

// userOf resolves "me", a user id, a handle or a full name among members.
func userOf(ctx context.Context, members []projects.Member, ref string) (uuid.UUID, error) {
	ref = strings.TrimSpace(ref)
	if strings.EqualFold(ref, "me") {
		u, _ := ctx.Value(callerKey{}).(auth.User)
		return u.ID, nil
	}
	if id, err := uuid.Parse(ref); err == nil {
		return id, nil // the route refuses one who may not be assigned
	}
	handle := strings.TrimPrefix(ref, "@")
	var found []uuid.UUID
	for _, m := range members {
		if strings.EqualFold(m.Handle, handle) {
			return m.ID, nil
		}
		if strings.EqualFold(m.Name, ref) {
			found = append(found, m.ID)
		}
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return uuid.Nil, fmt.Errorf("unknown user %q: get_project lists the members", ref)
	}
	return uuid.Nil, fmt.Errorf("more than one user is named %q: use the handle or id", ref)
}

func usersOf(ctx context.Context, members []projects.Member, refs []string) ([]uuid.UUID, error) {
	out := []uuid.UUID{}
	for _, ref := range refs {
		id, err := userOf(ctx, members, ref)
		if err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, nil
}

// memberNames maps user ids to names.
func memberNames(members []projects.Member) map[uuid.UUID]string {
	out := make(map[uuid.UUID]string, len(members))
	for _, m := range members {
		out[m.ID] = m.Name
	}
	return out
}
