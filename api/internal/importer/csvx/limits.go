package csvx

// Limits of a Jira or Linear CSV import (spec §5.10.1). The reader enforces
// the file, issue, column and cell limits; the parsers and the runner
// enforce the rest.
const (
	// MaxFileBytes is the largest CSV file: 413 payload_too_large above it.
	MaxFileBytes = 20 << 20
	// MaxBodyBytes is the largest request body (the file plus the
	// multipart envelope and the mapping JSON).
	MaxBodyBytes = 21 << 20
	// MaxIssues is the most data rows: 422 import_too_large above it.
	MaxIssues = 5000
	// MaxColumns is the most cells in the header or any row.
	MaxColumns = 500
	// MaxCellBytes is the longest cell; a longer one is cut on a rune
	// boundary with the warning cell_truncated.
	MaxCellBytes = 64 << 10
	// MaxComments is the most comments of one file; MaxCommentsPerIssue of
	// one issue (the rest dropped with a warning).
	MaxComments         = 20000
	MaxCommentsPerIssue = 1000
	// MaxStatuses, MaxPeople and MaxLabels bound the distinct values a
	// preview lists and a mapping carries.
	MaxStatuses = 200
	MaxPeople   = 1000
	MaxLabels   = 1000
	// MaxWarnings is how many warnings are listed; the rest are summed up
	// in one last warning.
	MaxWarnings = 50
)
