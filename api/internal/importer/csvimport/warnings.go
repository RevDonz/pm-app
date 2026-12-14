package csvimport

import "pmapp/internal/importer/csvx"

// runWarnings collects the warnings of an import run. They are listed before
// the parser's, and the first one of every code before the repeats, so the
// cap (csvx.MaxWarnings) never hides a kind of change the run made behind
// hundreds of parser warnings or of one repeated run warning. The run has
// far fewer codes than the cap.
type runWarnings struct {
	first, repeats csvx.Warnings
	seen           map[string]bool
}

// add records a warning; row is the issue's physical line, or 0 for the file.
func (r *runWarnings) add(row int, code, message string) {
	if !r.seen[code] {
		if r.seen == nil {
			r.seen = map[string]bool{}
		}
		r.seen[code] = true
		r.first.Add(row, code, message)
		return
	}
	r.repeats.Add(row, code, message)
}

// with returns the run's warnings followed by the parser's, never nil.
func (r *runWarnings) with(parser *csvx.Warnings) []csvx.Warning {
	var all csvx.Warnings
	all.Merge(&r.first)
	all.Merge(&r.repeats)
	all.Merge(parser)
	if l := all.List(); l != nil {
		return l
	}
	return []csvx.Warning{}
}
