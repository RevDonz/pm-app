// Package csvx is the bounded CSV reader shared by the Jira and Linear
// importers (spec §5.10.1): UTF-8 only (a BOM is dropped), the separator
// taken from the header line (comma or semicolon), RFC 4180 quotes with line
// breaks inside cells, repeated columns collected as lists, and the limits
// of limits.go enforced while reading.
//
// The grammar is encoding/csv's with FieldsPerRecord = -1 and LazyQuotes =
// false (FuzzReadMatchesEncodingCSV pins the equivalence), but the parser is
// this package's own: it works in place on the file's bytes and keeps each
// cell as two offsets into them, and it stops at the first line with more
// than MaxColumns cells before allocating anything for it. encoding/csv
// copied every record into a new string and grew its buffers by doubling:
// measured 157 MiB for a 19 MiB file of 2.5 million cells, 285 MiB for one
// 20 MiB cell and 157 MiB for a 1 MiB line of commas, over the import's
// 128 MiB memory share. This reader stays within about 2× the file
// (TestPeakAllocationAdversarial).
package csvx

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"pmapp/internal/httpx"
)

// Errors of Read. A broken row is a *RowError.
var (
	// ErrNotUTF8: 422 invalid_csv "Berkas harus CSV UTF-8."
	ErrNotUTF8 = errors.New("csvx: not UTF-8")
	// ErrEmpty: the file has no header line (422 invalid_csv).
	ErrEmpty = errors.New("csvx: empty file")
	// ErrFileTooLarge: more than MaxFileBytes (413 payload_too_large).
	ErrFileTooLarge = errors.New("csvx: file too large")
	// ErrTooManyIssues: more than MaxIssues data rows, or more than
	// maxRecords rows blank ones included (422 import_too_large).
	ErrTooManyIssues = errors.New("csvx: too many rows")
	// ErrTooManyColumns: more than MaxColumns cells in a line (422
	// invalid_csv).
	ErrTooManyColumns = errors.New("csvx: too many columns")
	// ErrTooManyBlankRows: more than maxRecords rows, most of them blank
	// (the ";;;;" rows Excel pads a resaved sheet with; 422 invalid_csv).
	ErrTooManyBlankRows = errors.New("csvx: too many blank rows")
)

// maxRecords bounds the rows read, blank rows (skipped) included, so a file
// of separators alone cannot keep the reader busy (ErrTooManyBlankRows:
// data rows stop at MaxIssues first).
const maxRecords = 2 * MaxIssues

// maxNameRunes caps a column name echoed in a warning.
const maxNameRunes = 40

// RowError is a row the CSV grammar refuses (422 invalid_csv "CSV tidak bisa
// dibaca di baris {n}."). Line is the physical line, counted from 1 with the
// header: where an unterminated quoted cell starts, else where the error is.
// Err is csv.ErrQuote or csv.ErrBareQuote.
type RowError struct {
	Line int
	Err  error
	// unterminated: a quoted cell runs to the end of the file; Line is then
	// the record's start line (encoding/csv's StartLine).
	unterminated bool
}

func (e *RowError) Error() string { return fmt.Sprintf("csvx: line %d: %v", e.Line, e.Err) }

func (e *RowError) Unwrap() error { return e.Err }

// Messages of ErrorResponse; "(plan)" where the spec gives none.
var (
	MsgNotUTF8          = "Berkas harus CSV UTF-8."
	MsgTooManyIssues    = fmt.Sprintf("Berkas terlalu besar (maksimal %d issue).", MaxIssues)
	MsgFileTooLarge     = "Berkas terlalu besar (maks. 20 MB)."
	MsgTooManyColumns   = fmt.Sprintf("Maksimal %d kolom.", MaxColumns) // (plan)
	MsgTooManyBlankRows = fmt.Sprintf("Berkas berisi terlalu banyak baris kosong (maksimal %d baris). "+
		"Hapus baris kosong di akhir berkas lalu coba lagi.", maxRecords) // (plan)
)

// MsgBrokenRow is the message of a *RowError (and of ErrEmpty, line 1).
func MsgBrokenRow(line int) string { return fmt.Sprintf("CSV tidak bisa dibaca di baris %d.", line) }

// ErrorResponse maps an error of Read to its API error (spec §5.10.1), or
// nil when err is none of them (an internal error).
func ErrorResponse(err error) *httpx.Error {
	unprocessable := func(code, msg string) *httpx.Error {
		return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
	}
	var re *RowError
	var mb *http.MaxBytesError
	switch {
	case errors.As(err, &re):
		return unprocessable("invalid_csv", MsgBrokenRow(re.Line))
	case errors.Is(err, ErrNotUTF8):
		return unprocessable("invalid_csv", MsgNotUTF8)
	case errors.Is(err, ErrEmpty):
		return unprocessable("invalid_csv", MsgBrokenRow(1))
	case errors.Is(err, ErrTooManyColumns):
		return unprocessable("invalid_csv", MsgTooManyColumns)
	case errors.Is(err, ErrTooManyBlankRows):
		return unprocessable("invalid_csv", MsgTooManyBlankRows)
	case errors.Is(err, ErrTooManyIssues):
		return unprocessable("import_too_large", MsgTooManyIssues)
	case errors.Is(err, ErrFileTooLarge), errors.As(err, &mb):
		return &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Message: MsgFileTooLarge}
	}
	return nil
}

// Table is a read CSV file. Header holds the column names in file order
// (repeated names included), trimmed and without format characters; Rows
// the data rows that are not blank.
type Table struct {
	Header   []string
	Rows     []Row
	Warnings *Warnings
	idx      map[string][]int
	data     []byte // the file, decoded in place; cells point into it
}

// Row is one data row. Line is the physical line where it starts.
type Row struct {
	Line int
	offs []uint32 // start, end of each cell (trimmed) in t.data
	t    *Table
}

// key is how a column name is matched: trimmed, case-insensitive.
func key(col string) string { return strings.ToLower(strings.TrimSpace(col)) }

// HasColumn reports whether the header has the column.
func (t *Table) HasColumn(col string) bool {
	_, ok := t.idx[key(col)]
	return ok
}

func (r Row) cell(i int) []byte {
	if r.t == nil || 2*i+1 >= len(r.offs) {
		return nil
	}
	return r.t.data[r.offs[2*i]:r.offs[2*i+1]]
}

// All returns every non-empty value of the column, repeated or not, in file
// order, each trimmed; nil when there is none.
func (r Row) All(col string) []string {
	if r.t == nil {
		return nil
	}
	var out []string
	for _, i := range r.t.idx[key(col)] {
		if c := r.cell(i); len(c) > 0 {
			out = append(out, string(c))
		}
	}
	return out
}

// Get returns the first non-empty value of the column, trimmed, or "".
func (r Row) Get(col string) string {
	if r.t == nil {
		return ""
	}
	for _, i := range r.t.idx[key(col)] {
		if c := r.cell(i); len(c) > 0 {
			return string(c)
		}
	}
	return ""
}

// Has reports whether the row has a non-empty value in the column.
func (r Row) Has(col string) bool {
	if r.t == nil {
		return false
	}
	for _, i := range r.t.idx[key(col)] {
		if len(r.cell(i)) > 0 {
			return true
		}
	}
	return false
}

// Each calls fn with every non-empty value of the column, in file order,
// until fn returns false. v is a view into the file: valid only during the
// call and never to be modified; convert it with string(v) to keep it. Each
// allocates nothing, so a parser can bound what it keeps from a row of up
// to MaxColumns repeated cells without paying for the rest.
func (r Row) Each(col string, fn func(v []byte) bool) {
	if r.t == nil {
		return
	}
	for _, i := range r.t.idx[key(col)] {
		if c := r.cell(i); len(c) > 0 && !fn(c[:len(c):len(c)]) {
			return
		}
	}
}

// Count returns how many rows have a non-empty value in the column.
func (t *Table) Count(col string) int {
	ix := t.idx[key(col)]
	n := 0
	for _, r := range t.Rows {
		for _, i := range ix {
			if len(r.cell(i)) > 0 {
				n++
				break
			}
		}
	}
	return n
}

// CleanName makes a name from the file fit to keep and show (a status, a
// person, a label, a module): control and line/paragraph separator
// characters become spaces, format characters (Unicode Cf: bidi, zero
// width, BOM) are dropped, runs of spaces collapse to one, and the result
// is trimmed and cut to max runes.
func CleanName(s string, max int) string {
	var b strings.Builder
	space, n := false, 0
	for _, r := range s {
		switch {
		case unicode.Is(unicode.Cf, r):
			continue
		case unicode.IsControl(r) || unicode.In(r, unicode.Zl, unicode.Zp) || unicode.IsSpace(r):
			space = true
			continue
		}
		if n == max {
			break
		}
		if space && b.Len() > 0 {
			if n+1 == max {
				break
			}
			b.WriteByte(' ')
			n++
		}
		space = false
		b.WriteRune(r)
		n++
	}
	return b.String()
}

var bom = []byte("\uFEFF")

// Read reads a whole CSV file of at most MaxFileBytes. The input must be
// UTF-8 (ErrNotUTF8); a leading BOM is dropped and NUL characters are
// removed (Postgres text cannot hold them). The separator is ',' or ';',
// whichever the header line holds more of outside quotes (a tie is ',').
// Rows may be shorter or longer than the header (missing cells read as
// empty, extra cells are ignored); a row of blank cells is skipped. Cells
// are trimmed; a cell longer than MaxCellBytes is cut on a rune boundary
// with the warning cell_truncated. An error of r itself (e.g.
// *http.MaxBytesError) is returned as it is.
func Read(r io.Reader) (*Table, error) {
	data, err := readAll(r)
	if err != nil {
		return nil, err
	}
	data = bytes.TrimPrefix(data, bom)
	if !utf8.Valid(data) {
		return nil, ErrNotUTF8
	}
	data = dropNUL(data)
	return parse(data)
}

// readAll reads at most MaxFileBytes into one buffer, sized from r's length
// when r knows it (bytes.Reader, strings.Reader, bytes.Buffer), else grown
// by doubling.
func readAll(r io.Reader) ([]byte, error) {
	size := 512 << 10
	if l, ok := r.(interface{ Len() int }); ok {
		size = l.Len() + 1
	}
	size = min(size, MaxFileBytes+1)
	buf := make([]byte, 0, size)
	for {
		if len(buf) == cap(buf) {
			if len(buf) > MaxFileBytes {
				return nil, ErrFileTooLarge
			}
			next := make([]byte, len(buf), min(2*cap(buf), MaxFileBytes+1))
			copy(next, buf)
			buf = next
		}
		n, err := r.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if len(buf) > MaxFileBytes {
			return nil, ErrFileTooLarge
		}
		if errors.Is(err, io.EOF) {
			return buf, nil
		}
		if err != nil {
			return nil, err
		}
	}
}

// dropNUL removes NUL bytes in place.
func dropNUL(data []byte) []byte {
	if bytes.IndexByte(data, 0) < 0 {
		return data
	}
	n := 0
	for _, b := range data {
		if b != 0 {
			data[n] = b
			n++
		}
	}
	return data[:n]
}

// separator counts ',', ';' and TAB outside quotes on the header line (up
// to the first line break outside quotes) and returns the most frequent;
// ties prefer ',' then ';'. The spec names comma and semicolon (Jira, Linear
// and Excel in Indonesian locales); TAB is accepted too because a UTF-8 TSV
// (Google Sheets "Download → TSV") would otherwise read as one column.
func separator(data []byte) byte {
	inQuotes := false
	commas, semis, tabs := 0, 0, 0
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
		case '\t':
			if !inQuotes {
				tabs++
			}
		}
	}
	switch {
	case commas >= semis && commas >= tabs:
		return ','
	case semis >= tabs:
		return ';'
	}
	return '\t'
}

// parser reads records from data, decoding quoted cells in place (the
// decoded text is never longer than its quoted form, so it is written over
// it).
type parser struct {
	data []byte
	pos  int
	line int // physical line of pos, from 1
	sep  byte
	offs []uint32 // the current record, reused
}

// next reads one record into p.offs (raw offsets, untrimmed) and returns
// its start line; ok is false at the end of the input.
func (p *parser) next() (line int, ok bool, err error) {
	n := len(p.data)
	// Skip empty lines ("\n", "\r\n", a final "\r"), as encoding/csv does.
	for p.pos < n {
		switch {
		case p.data[p.pos] == '\n':
			p.pos++
			p.line++
			continue
		case p.data[p.pos] == '\r' && (p.pos+1 == n || p.data[p.pos+1] == '\n'):
			p.pos++
			continue
		}
		break
	}
	if p.pos >= n {
		return 0, false, nil
	}
	line = p.line
	p.offs = p.offs[:0]
	for {
		if len(p.offs) == 2*MaxColumns {
			return 0, false, ErrTooManyColumns
		}
		var end bool
		if p.pos < n && p.data[p.pos] == '"' {
			end, err = p.quoted(line)
		} else {
			end, err = p.unquoted()
		}
		if err != nil {
			return 0, false, err
		}
		if end {
			return line, true, nil
		}
	}
}

// unquoted reads a cell up to the separator or the line end.
func (p *parser) unquoted() (end bool, err error) {
	d, n := p.data, len(p.data)
	start := p.pos
	for p.pos < n {
		switch d[p.pos] {
		case '"':
			return false, &RowError{Line: p.line, Err: csv.ErrBareQuote}
		case p.sep:
			p.offs = append(p.offs, uint32(start), uint32(p.pos))
			p.pos++
			return false, nil
		case '\n':
			stop := p.pos
			if stop > start && d[stop-1] == '\r' {
				stop--
			}
			p.offs = append(p.offs, uint32(start), uint32(stop))
			p.pos++
			p.line++
			return true, nil
		}
		p.pos++
	}
	stop := n
	if stop > start && d[stop-1] == '\r' { // a final "\r" is dropped
		stop--
	}
	p.offs = append(p.offs, uint32(start), uint32(stop))
	return true, nil
}

// quoted reads a quoted cell, decoding "" and CRLF in place. recordLine is
// the line of the record, reported when the cell runs to the end of the
// file (a stray quote: the error is where the cell starts at the earliest,
// encoding/csv's StartLine).
func (p *parser) quoted(recordLine int) (end bool, err error) {
	d, n := p.data, len(p.data)
	w := p.pos // the decoded text is written from the opening quote on
	start := w
	p.pos++
	for {
		if p.pos >= n {
			return false, &RowError{Line: recordLine, Err: csv.ErrQuote, unterminated: true}
		}
		c := d[p.pos]
		switch {
		case c == '"' && p.pos+1 < n && d[p.pos+1] == '"':
			d[w] = '"'
			w++
			p.pos += 2
			continue
		case c == '"':
			p.offs = append(p.offs, uint32(start), uint32(w))
			p.pos++
			switch {
			case p.pos >= n:
				return true, nil
			case d[p.pos] == p.sep:
				p.pos++
				return false, nil
			case d[p.pos] == '\n':
				p.pos++
				p.line++
				return true, nil
			case d[p.pos] == '\r' && (p.pos+1 == n || d[p.pos+1] == '\n'):
				p.pos++
				if p.pos < n {
					p.pos++
					p.line++
				}
				return true, nil
			}
			return false, &RowError{Line: p.line, Err: csv.ErrQuote}
		case c == '\r' && p.pos+1 < n && d[p.pos+1] == '\n':
			d[w] = '\n'
			w++
			p.pos += 2
			p.line++
			continue
		case c == '\n':
			p.line++
		}
		d[w] = c
		w++
		p.pos++
	}
}

// parse reads the header and the rows of data (valid UTF-8, no BOM or NUL).
func parse(data []byte) (*Table, error) {
	t := &Table{Warnings: &Warnings{}, idx: map[string][]int{}, data: data}
	p := &parser{data: data, line: 1, sep: separator(data), offs: make([]uint32, 0, 64)}
	_, ok, err := p.next()
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrEmpty
	}
	t.Header = make([]string, len(p.offs)/2)
	for i := range t.Header {
		a, b := t.bound(1, "", p.offs[2*i], p.offs[2*i+1])
		t.Header[i] = headerName(string(data[a:b]))
		k := key(t.Header[i])
		t.idx[k] = append(t.idx[k], i)
	}
	records := 0
	for {
		line, ok, err := p.next()
		if err != nil {
			return nil, err
		}
		if !ok {
			break
		}
		if records++; records > maxRecords {
			return nil, ErrTooManyBlankRows
		}
		// Bound the cells in the reused scratch; only a row that is not
		// blank gets its own copy.
		blank := true
		for i := 0; i < len(p.offs); i += 2 {
			name := ""
			if i/2 < len(t.Header) {
				name = t.Header[i/2]
			}
			p.offs[i], p.offs[i+1] = t.bound(line, name, p.offs[i], p.offs[i+1])
			if p.offs[i] != p.offs[i+1] {
				blank = false
			}
		}
		if blank {
			continue
		}
		if len(t.Rows) == MaxIssues {
			return nil, ErrTooManyIssues
		}
		t.Rows = append(t.Rows, Row{Line: line, offs: append([]uint32(nil), p.offs...), t: t})
	}
	return t, nil
}

// bound trims a cell and cuts it to MaxCellBytes on a rune boundary, with a
// warning.
func (t *Table) bound(line int, col string, a, b uint32) (uint32, uint32) {
	if int(b-a) > MaxCellBytes {
		cut := int(a) + MaxCellBytes
		for cut > int(a) && !utf8.RuneStart(t.data[cut]) {
			cut--
		}
		b = uint32(cut)
		what := "Isi sel"
		if col != "" {
			what = "Isi kolom " + SafeName(col)
		}
		t.Warnings.Add(line, "cell_truncated", what+" terlalu panjang dan dipotong.")
	}
	c := t.data[a:b]
	trimmed := bytes.TrimSpace(c)
	if len(trimmed) == 0 {
		return a, a
	}
	a += uint32(len(c) - len(bytes.TrimLeftFunc(c, unicode.IsSpace)))
	return a, a + uint32(len(trimmed))
}

// headerName is a column name as matched: trimmed, without format
// characters (Unicode Cf: BOM, zero-width, bidi), which Excel and
// copy-paste leave in headers.
func headerName(s string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s))
}

// SafeName is a column name fit to echo in a warning or a preview: control, format and
// separator characters replaced by '?', at most maxNameRunes runes. Cell
// contents are never echoed.
func SafeName(s string) string {
	var b strings.Builder
	n := 0
	for _, r := range s {
		if n == maxNameRunes {
			b.WriteString("…")
			break
		}
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			r = '?'
		}
		b.WriteRune(r)
		n++
	}
	return b.String()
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

// Merge adds o's warnings after w's, under the same cap: what o keeps beyond
// MaxWarnings, and what it had dropped, counts in the summary. A nil o has
// none.
func (w *Warnings) Merge(o *Warnings) {
	if o == nil {
		return
	}
	for _, x := range o.list {
		w.Add(x.Row, x.Code, x.Message)
	}
	w.dropped += o.dropped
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
// so they are never passed through it. Any later CSV or XLSX writer of
// imported data must be one shared csvx writer that calls it on every cell.
func SafeCell(s string) string {
	if s != "" && strings.IndexByte("=+-@\t\r", s[0]) >= 0 {
		return "'" + s
	}
	return s
}
