package csvx

// SeparatorForTest exposes separator to the differential fuzz test.
var SeparatorForTest = separator

// MaxRecordsForTest is maxRecords.
const MaxRecordsForTest = maxRecords

// CellsForTest returns every cell of the row in file order (trimmed).
func (r Row) CellsForTest() []string {
	out := make([]string, len(r.offs)/2)
	for i := range out {
		out[i] = string(r.cell(i))
	}
	return out
}

// UnterminatedForTest reports whether the error is a quoted cell running to
// the end of the file.
func (e *RowError) UnterminatedForTest() bool { return e.unterminated }
