// Package csvx is the bounded CSV reader shared by the Jira and Linear
// importers (spec §5.10.1): UTF-8 only (a BOM is dropped), the separator
// taken from the header line (comma or semicolon), RFC 4180 quotes with line
// breaks inside cells, repeated columns collected as lists, and the limits
// of limits.go enforced while reading.
package csvx

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Errors of Read. A broken row is a *RowError.
var (
	// ErrNotUTF8: 422 invalid_csv "Berkas harus CSV UTF-8."
	ErrNotUTF8 = errors.New("csvx: not UTF-8")
	// ErrEmpty: the file has no header line (422 invalid_csv).
	ErrEmpty = errors.New("csvx: empty file")
	// ErrFileTooLarge: more than MaxFileBytes (413 payload_too_large).
	ErrFileTooLarge = errors.New("csvx: file too large")
	// ErrTooManyIssues: more than MaxIssues data rows (422 import_too_large).
	ErrTooManyIssues = errors.New("csvx: too many rows")
	// ErrTooManyColumns: more than MaxColumns cells in a line.
	ErrTooManyColumns = errors.New("csvx: too many columns")
)

// RowError is a row the CSV grammar refuses (422 invalid_csv "CSV tidak bisa
// dibaca di baris {n}."). Line is the physical line, counted from 1 with the
// header: where an unterminated quoted cell starts, else where the error is.
type RowError struct {
	Line int
	Err  error
}

func (e *RowError) Error() string { return fmt.Sprintf("csvx: line %d: %v", e.Line, e.Err) }

func (e *RowError) Unwrap() error { return e.Err }

// Table is a read CSV file. Header holds the trimmed column names in file
// order (repeated names included); Rows the data rows that are not blank.
type Table struct {
	Header   []string
	Rows     []Row
	Warnings *Warnings
	idx      map[string][]int
}

// Row is one data row. Line is the physical line where it starts.
type Row struct {
	Line  int
	cells []string
	idx   map[string][]int
}

// key is how a column name is matched: trimmed, case-insensitive.
func key(col string) string { return strings.ToLower(strings.TrimSpace(col)) }

// HasColumn reports whether the header has the column.
func (t *Table) HasColumn(col string) bool {
	_, ok := t.idx[key(col)]
	return ok
}

// All returns every non-empty value of the column, repeated or not, in file
// order, each trimmed; nil when there is none.
func (r Row) All(col string) []string {
	var out []string
	for _, i := range r.idx[key(col)] {
		if i < len(r.cells) {
			if v := strings.TrimSpace(r.cells[i]); v != "" {
				out = append(out, v)
			}
		}
	}
	return out
}

// Get returns the first non-empty value of the column, trimmed, or "".
func (r Row) Get(col string) string {
	for _, i := range r.idx[key(col)] {
		if i < len(r.cells) {
			if v := strings.TrimSpace(r.cells[i]); v != "" {
				return v
			}
		}
	}
	return ""
}

// Has reports whether the row has a non-empty value in the column.
func (r Row) Has(col string) bool { return r.Get(col) != "" }

var bom = []byte("\uFEFF")

// Read reads a whole CSV file of at most MaxFileBytes. The input must be
// UTF-8 (ErrNotUTF8); a leading BOM is dropped and NUL characters are
// removed (Postgres text cannot hold them). The separator is ',' or ';',
// whichever the header line holds more of outside quotes (a tie is ',').
// Rows may be shorter or longer than the header (missing cells read as
// empty, extra cells are ignored); a row of blank cells is skipped. A cell
// longer than MaxCellBytes is cut on a rune boundary with the warning
// cell_truncated. An error of r itself (e.g. *http.MaxBytesError) is
// returned as it is.
func Read(r io.Reader) (*Table, error) {
	data, err := io.ReadAll(io.LimitReader(r, MaxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > MaxFileBytes {
		return nil, ErrFileTooLarge
	}
	data = bytes.TrimPrefix(data, bom)
	if !utf8.Valid(data) {
		return nil, ErrNotUTF8
	}
	if bytes.IndexByte(data, 0) >= 0 {
		data = bytes.ReplaceAll(data, []byte{0}, nil)
	}

	cr := csv.NewReader(bytes.NewReader(data))
	cr.Comma = separator(data)
	cr.FieldsPerRecord = -1
	cr.ReuseRecord = true
	cr.LazyQuotes = false

	t := &Table{Warnings: &Warnings{}, idx: map[string][]int{}}
	head, err := cr.Read()
	if errors.Is(err, io.EOF) {
		return nil, ErrEmpty
	}
	if err != nil {
		return nil, rowError(err)
	}
	if len(head) > MaxColumns {
		return nil, ErrTooManyColumns
	}
	t.Header = make([]string, len(head))
	for i, h := range head {
		t.Header[i] = strings.TrimSpace(t.cell(1, "", h))
		k := key(t.Header[i])
		t.idx[k] = append(t.idx[k], i)
	}
	for {
		rec, err := cr.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, rowError(err)
		}
		if len(rec) > MaxColumns {
			return nil, ErrTooManyColumns
		}
		if blank(rec) {
			continue
		}
		if len(t.Rows) == MaxIssues {
			return nil, ErrTooManyIssues
		}
		line, _ := cr.FieldPos(0)
		cells := make([]string, len(rec))
		for i, c := range rec {
			name := ""
			if i < len(t.Header) {
				name = t.Header[i]
			}
			cells[i] = t.cell(line, name, c)
		}
		t.Rows = append(t.Rows, Row{Line: line, cells: cells, idx: t.idx})
	}
	return t, nil
}

// cell bounds one cell to MaxCellBytes, cut on a rune boundary, and warns.
func (t *Table) cell(line int, col, c string) string {
	if len(c) <= MaxCellBytes {
		return c
	}
	n := MaxCellBytes
	for n > 0 && !utf8.RuneStart(c[n]) {
		n--
	}
	what := "Isi sel"
	if col != "" {
		what = "Isi kolom " + col
	}
	t.Warnings.Add(line, "cell_truncated", what+" terlalu panjang dan dipotong.")
	return c[:n]
}

// separator counts ',' and ';' outside quotes on the header line (up to the
// first line break outside quotes).
func separator(data []byte) rune {
	inQuotes := false
	commas, semis := 0, 0
scan:
	for _, b := range data {
		switch b {
		case '"':
			inQuotes = !inQuotes
		case '\n':
			if !inQuotes {
				break scan
			}
		case ',':
			if !inQuotes {
				commas++
			}
		case ';':
			if !inQuotes {
				semis++
			}
		}
	}
	if semis > commas {
		return ';'
	}
	return ','
}

func blank(rec []string) bool {
	for _, c := range rec {
		if strings.TrimSpace(c) != "" {
			return false
		}
	}
	return true
}

// rowError turns an encoding/csv parse error into a *RowError.
func rowError(err error) error {
	var pe *csv.ParseError
	if !errors.As(err, &pe) {
		return err
	}
	line := pe.Line
	if errors.Is(pe.Err, csv.ErrQuote) && pe.StartLine > 0 {
		line = pe.StartLine
	}
	return &RowError{Line: line, Err: pe.Err}
}

// Warning is one import warning (preview and result "warnings").
type Warning struct {
	Row     int    `json:"row,omitempty"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Warnings collects warnings, keeping the first MaxWarnings; the zero value
// is ready to use. It is not safe for concurrent use.
type Warnings struct {
	list    []Warning
	dropped int
}

// Add records a warning; row is the physical line, or 0 for the file.
func (w *Warnings) Add(row int, code, message string) {
	if len(w.list) < MaxWarnings {
		w.list = append(w.list, Warning{Row: row, Code: code, Message: message})
		return
	}
	w.dropped++
}

// List returns the kept warnings, followed by one summary "…dan {n}
// peringatan lain." when more were added. A nil *Warnings has none.
func (w *Warnings) List() []Warning {
	if w == nil || len(w.list) == 0 {
		return nil
	}
	out := append([]Warning(nil), w.list...)
	if w.dropped > 0 {
		out = append(out, Warning{Code: "more_warnings", Message: "…dan " + groupThousands(w.dropped) + " peringatan lain."})
	}
	return out
}

// groupThousands writes n with Indonesian digit grouping (1.234).
func groupThousands(n int) string {
	s := strconv.Itoa(n)
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte('.')
		}
		b.WriteRune(c)
	}
	return b.String()
}

// SafeCell neutralises a spreadsheet formula (spec L7, the rule for any
// future CSV export): a cell starting with = + - @ TAB or CR gets a leading
// apostrophe. Nothing in Fase 3 writes CSV; previews and results are JSON
// whose names must round-trip unchanged into the mapping (status_map keys),
// so they are never passed through it. Any later writer of CSV built from
// imported data must use it on every cell.
func SafeCell(s string) string {
	if s != "" && strings.IndexByte("=+-@\t\r", s[0]) >= 0 {
		return "'" + s
	}
	return s
}
