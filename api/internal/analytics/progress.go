package analytics

import (
	"github.com/google/uuid"

	"pmapp/internal/items"
)

// NoModuleName is the name of the progress row of tasks without a module.
const NoModuleName = "Tanpa modul"

// ModuleInfo is one module of the project.
type ModuleInfo struct {
	ID   uuid.UUID
	Name string
}

// ModuleShare is one row of progress.modules; ModuleID is null for the tasks
// without a module ("Tanpa modul").
type ModuleShare struct {
	ModuleID *uuid.UUID `json:"module_id"`
	Name     string     `json:"name"`
	Done     int        `json:"done"`
	Total    int        `json:"total"`
}

// Progress is the project's progress as of now: done tasks of all tasks.
// Cancelled, intake and deleted tasks are not counted; archived done tasks
// are, so archiving never lowers it. The range and the filter do not apply.
type Progress struct {
	Done    int           `json:"done"`
	Total   int           `json:"total"`
	Modules []ModuleShare `json:"modules"`
}

// progressOf counts Progress over every item of the analytics item set
// (unfiltered; it holds no deleted or intake task). A task in several modules
// counts in each of them. Modules come in the given order, all of them, then
// "Tanpa modul" when it has tasks.
func progressOf(its []items.DTO, category map[uuid.UUID]string, modules []ModuleInfo) Progress {
	out := Progress{Modules: make([]ModuleShare, len(modules), len(modules)+1)}
	at := make(map[uuid.UUID]int, len(modules))
	for i, m := range modules {
		id := m.ID
		out.Modules[i] = ModuleShare{ModuleID: &id, Name: m.Name}
		at[m.ID] = i
	}
	none := ModuleShare{Name: NoModuleName}
	for i := range its {
		cat := category[its[i].StatusID]
		if cat == "" || cat == "cancelled" {
			continue
		}
		done := 0
		if cat == "done" {
			done = 1
		}
		out.Total++
		out.Done += done
		in := false
		for _, id := range its[i].ModuleIDs {
			if j, ok := at[id]; ok {
				out.Modules[j].Total++
				out.Modules[j].Done += done
				in = true
			}
		}
		if !in {
			none.Total++
			none.Done += done
		}
	}
	if none.Total > 0 {
		out.Modules = append(out.Modules, none)
	}
	return out
}
