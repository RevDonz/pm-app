package csvx_test

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/importer/csvx"
)

func read(t *testing.T, s string) *csvx.Table {
	t.Helper()
	tb, err := csvx.Read(strings.NewReader(s))
	require.NoError(t, err)
	return tb
}

func TestReadStripsBOMAndCRLF(t *testing.T) {
	tb := read(t, "\ufeffID,Title\r\nA-1,Satu\r\nA-2,Dua\r\n")
	assert.Equal(t, []string{"ID", "Title"}, tb.Header)
	require.Len(t, tb.Rows, 2)
	assert.True(t, tb.HasColumn("ID"), "the BOM is not part of the first column name")
	assert.Equal(t, "A-1", tb.Rows[0].Get("ID"))
	assert.Equal(t, "Satu", tb.Rows[0].Get("Title"), "no trailing CR")
	assert.Equal(t, "Dua", tb.Rows[1].Get("Title"))
	assert.Equal(t, 2, tb.Rows[0].Line)
	assert.Equal(t, 3, tb.Rows[1].Line)
	assert.Empty(t, tb.Warnings.List())
}

func TestDelimiterFromHeader(t *testing.T) {
	tb := read(t, "ID;Title;Status\nA-1;Satu, dua;Todo\n")
	assert.Equal(t, []string{"ID", "Title", "Status"}, tb.Header)
	assert.Equal(t, "Satu, dua", tb.Rows[0].Get("Title"))
	assert.Equal(t, "Todo", tb.Rows[0].Get("Status"))

	// A ';' inside a quoted header cell does not count.
	tb = read(t, "\"x;y;z\",Title\n1,a\n")
	assert.Equal(t, []string{"x;y;z", "Title"}, tb.Header)
	assert.Equal(t, "a", tb.Rows[0].Get("Title"))

	// A tie is a comma.
	tb = read(t, "A;B,C\n1;2,3\n")
	assert.Equal(t, []string{"A;B", "C"}, tb.Header)

	// Tab-separated (Google Sheets "TSV", UTF-8); ties prefer ',' then ';'.
	tb = read(t, "Issue key\tSummary\tLabels\nA-1\tSatu, dua\tx;y\n")
	assert.Equal(t, []string{"Issue key", "Summary", "Labels"}, tb.Header)
	assert.Equal(t, "Satu, dua", tb.Rows[0].Get("Summary"))
	assert.Equal(t, "x;y", tb.Rows[0].Get("Labels"))
	tb = read(t, "A\tB;C\n1\t2;3\n")
	assert.Equal(t, []string{"A\tB", "C"}, tb.Header)
}

func TestQuotedMultilineCells(t *testing.T) {
	tb := read(t, "ID,Description\nA-1,\"baris 1\nbaris 2 \"\"kutip\"\"\"\nA-2,x\n")
	require.Len(t, tb.Rows, 2)
	assert.Equal(t, "baris 1\nbaris 2 \"kutip\"", tb.Rows[0].Get("Description"))
	assert.Equal(t, 2, tb.Rows[0].Line)
	assert.Equal(t, 4, tb.Rows[1].Line, "physical line of the record start")
}

func TestRepeatedColumnsCollected(t *testing.T) {
	tb := read(t, "Key,Labels,Labels,Labels,Summary\nA-1,a,,b,S\n")
	r := tb.Rows[0]
	assert.Equal(t, []string{"a", "b"}, r.All("Labels"))
	assert.Equal(t, "a", r.Get("Labels"))
	assert.Equal(t, []string{"a", "b"}, r.All(" labels "), "trimmed, case-insensitive")
	assert.True(t, r.Has("LABELS"))
	assert.True(t, tb.HasColumn("labels"))
	assert.False(t, tb.HasColumn("Sprint"))
	assert.False(t, r.Has("Sprint"))
	assert.Equal(t, "", r.Get("Sprint"))
	assert.Nil(t, r.All("Sprint"))
	assert.Equal(t, []string{"S"}, r.All("Summary"))
}

func TestShortAndLongRows(t *testing.T) {
	tb := read(t, "ID,Title,Status\nA-1\nA-2,x,y,extra\n  ,\t, \n")
	require.Len(t, tb.Rows, 2, "a row of blank cells is skipped")
	assert.Equal(t, "", tb.Rows[0].Get("Title"))
	assert.False(t, tb.Rows[0].Has("Title"))
	assert.Equal(t, "y", tb.Rows[1].Get("Status"))
}

func TestNotUTF8Rejected(t *testing.T) {
	_, err := csvx.Read(bytes.NewReader([]byte("ID,Title\nA-1,Caf\xe9\n")))
	assert.ErrorIs(t, err, csvx.ErrNotUTF8)
}

func TestReadDropsNUL(t *testing.T) {
	tb := read(t, "ID,Title\nA-1,a\x00b\n")
	assert.Equal(t, "ab", tb.Rows[0].Get("Title"), "Postgres text cannot hold NUL")
}

func TestBrokenRowReportsLine(t *testing.T) {
	var b strings.Builder
	b.WriteString("ID,Title\n")
	for i := 2; i <= 6; i++ {
		fmt.Fprintf(&b, "A-%d,t%d\n", i, i)
	}
	b.WriteString("A-7,\"tidak ditutup\nA-8,t8\nA-9,t9\n")
	_, err := csvx.Read(strings.NewReader(b.String()))
	var re *csvx.RowError
	require.ErrorAs(t, err, &re)
	assert.Equal(t, 7, re.Line)

	// An unterminated quote in a later cell of a record that started on an
	// earlier line reports the record's line (as encoding/csv's StartLine).
	_, err = csvx.Read(strings.NewReader("ID,Title,Desc\nA-1,\"dua\nbaris\",\"tidak ditutup\nx\n"))
	require.ErrorAs(t, err, &re)
	assert.Equal(t, 2, re.Line)

	// A bare quote inside an unquoted cell.
	_, err = csvx.Read(strings.NewReader("ID,Title\nA-1,ok\nA-2,a\"b\n"))
	require.ErrorAs(t, err, &re)
	assert.Equal(t, 3, re.Line)

	// An empty file or a header-only file without data rows.
	_, err = csvx.Read(strings.NewReader(""))
	require.ErrorIs(t, err, csvx.ErrEmpty)
	tb := read(t, "ID,Title\n")
	assert.Empty(t, tb.Rows)
}

func TestLimits(t *testing.T) {
	var b strings.Builder
	b.WriteString("ID\n")
	for i := 1; i <= csvx.MaxIssues; i++ {
		fmt.Fprintf(&b, "A-%d\n", i)
	}
	tb := read(t, b.String())
	assert.Len(t, tb.Rows, csvx.MaxIssues)
	b.WriteString("A-5001\n")
	_, err := csvx.Read(strings.NewReader(b.String()))
	assert.ErrorIs(t, err, csvx.ErrTooManyIssues)

	cols := make([]string, csvx.MaxColumns)
	for i := range cols {
		cols[i] = fmt.Sprintf("c%d", i)
	}
	read(t, strings.Join(cols, ",")+"\n")
	_, err = csvx.Read(strings.NewReader(strings.Join(append(cols, "c500"), ",") + "\n"))
	assert.ErrorIs(t, err, csvx.ErrTooManyColumns)
	_, err = csvx.Read(strings.NewReader("ID\n" + strings.Repeat("x,", csvx.MaxColumns) + "x\n"))
	assert.ErrorIs(t, err, csvx.ErrTooManyColumns, "a data row is bounded too")

	big := strings.Repeat("é", 70<<10/2)
	tb = read(t, "ID,Description\nA-1,"+big+"\n")
	got := tb.Rows[0].Get("Description")
	assert.LessOrEqual(t, len(got), csvx.MaxCellBytes)
	assert.Greater(t, len(got), csvx.MaxCellBytes-4)
	assert.True(t, utf8.ValidString(got))
	ws := tb.Warnings.List()
	require.Len(t, ws, 1)
	assert.Equal(t, "cell_truncated", ws[0].Code)
	assert.Equal(t, 2, ws[0].Row)

	_, err = csvx.Read(bytes.NewReader(make([]byte, csvx.MaxFileBytes+1)))
	assert.ErrorIs(t, err, csvx.ErrFileTooLarge)
}

func TestWarningsCapped(t *testing.T) {
	var w csvx.Warnings
	for i := 1; i <= 120; i++ {
		w.Add(i, "bad_date", "Tanggal tidak bisa dibaca.")
	}
	l := w.List()
	require.Len(t, l, csvx.MaxWarnings+1)
	assert.Equal(t, 50, l[49].Row)
	last := l[csvx.MaxWarnings]
	assert.Equal(t, 0, last.Row)
	assert.Equal(t, "…dan 70 peringatan lain.", last.Message)

	var few csvx.Warnings
	few.Add(0, "x", "satu")
	assert.Len(t, few.List(), 1)
	var nilW *csvx.Warnings
	assert.Empty(t, nilW.List(), "a nil list reads as empty")
}

func TestExcelResavedSameAsOriginal(t *testing.T) {
	orig := "ID,Title,Labels,Labels\nENG-1,Satu,a,b\nENG-2,\"Dua; tiga\",,c\nENG-3,\"Empat\nlima\",d,\n"
	excel := "\ufeffID; Title ;Labels;Labels\r\nENG-1;Satu;a;b\r\nENG-2;Dua; tiga;;c\r\nENG-3;\"Empat\r\nlima\";d;\r\n"
	// Excel quotes a cell holding the separator; this one does not need it
	// once the separator is ';' — quote it as Excel would.
	excel = strings.Replace(excel, "ENG-2;Dua; tiga;;c", "ENG-2;\"Dua; tiga\";;c", 1)
	a, b := read(t, orig), read(t, excel)
	require.Len(t, b.Rows, len(a.Rows))
	for i := range a.Rows {
		for _, col := range []string{"ID", "Title", "Labels"} {
			assert.Equal(t, a.Rows[i].Get(col), b.Rows[i].Get(col), "row %d %s", i, col)
			assert.Equal(t, a.Rows[i].All(col), b.Rows[i].All(col), "row %d %s", i, col)
		}
	}
	assert.Equal(t, "Empat\nlima", b.Rows[2].Get("Title"), "CRLF inside a quoted cell reads as LF")
}

func TestSafeCellNeutralisesFormulas(t *testing.T) {
	for in, want := range map[string]string{
		"=1+1":     "'=1+1",
		"+62 812":  "'+62 812",
		"-5":       "'-5",
		"@SUM(A1)": "'@SUM(A1)",
		"\t=1":     "'\t=1",
		"\r=1":     "'\r=1",
		"Biasa":    "Biasa",
		"":         "",
		"a=1":      "a=1",
	} {
		assert.Equal(t, want, csvx.SafeCell(in), "%q", in)
	}
}

func FuzzRead(f *testing.F) {
	for _, s := range []string{
		"ID,Title\nA-1,x\n",
		"\ufeffID;Title\r\nA;\"b\r\nc\"\r\n",
		"a,\"b\nc,d\n",
		"Labels,Labels\n,\n x , y \n",
		"\"x;y\",z\n1,2\n",
		"",
		"\x00,\xff\n",
		"ID\n" + strings.Repeat(",", 600) + "\n",
		"\"" + strings.Repeat(",", 600) + "\",B\n1,2\n",
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		tb, err := csvx.Read(bytes.NewReader(data))
		if err != nil {
			var re *csvx.RowError
			if !errors.As(err, &re) && !errors.Is(err, csvx.ErrNotUTF8) && !errors.Is(err, csvx.ErrEmpty) &&
				!errors.Is(err, csvx.ErrTooManyColumns) && !errors.Is(err, csvx.ErrTooManyIssues) && !errors.Is(err, csvx.ErrFileTooLarge) {
				t.Fatalf("unexpected error %v", err)
			}
			return
		}
		for _, h := range tb.Header {
			if !utf8.ValidString(h) || strings.ContainsRune(h, 0) {
				t.Fatalf("header %q", h)
			}
		}
		for _, r := range tb.Rows {
			for _, h := range tb.Header {
				for _, v := range append(r.All(h), r.Get(h)) {
					if !utf8.ValidString(v) || strings.ContainsRune(v, 0) || len(v) > csvx.MaxCellBytes {
						t.Fatalf("cell %q", v)
					}
				}
			}
		}
	})
}

// allocDuring returns the bytes allocated (garbage included) while fn runs:
// an upper bound of its peak heap.
func allocDuring(fn func()) uint64 {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	fn()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

func TestWideRowRejectedBeforeParsing(t *testing.T) {
	wide := strings.Repeat(",", 1<<20)
	for name, in := range map[string]string{
		"header":   wide + "\n1\n",
		"data row": "ID,Title\nA-1,x\n" + wide + "\n",
	} {
		data := []byte(in)
		var err error
		n := allocDuring(func() { _, err = csvx.Read(bytes.NewReader(data)) })
		assert.ErrorIs(t, err, csvx.ErrTooManyColumns, name)
		// encoding/csv would allocate the 1M-field record (16 MiB of string
		// headers); the pre-scan stops at column 501.
		assert.Less(t, n, uint64(4<<20), "%s: allocated %d bytes", name, n)
	}
	// Separators inside quotes are not columns.
	tb := read(t, "\""+strings.Repeat(",", 600)+"\",B\n1,2\n")
	assert.Equal(t, "2", tb.Rows[0].Get("B"))
}

func TestPeakAllocationAdversarial(t *testing.T) {
	if testing.Short() {
		t.Skip("builds 20 MiB inputs")
	}
	const budget = 128 << 20 // the import's attachments.ReserveMemory share
	cells := func() []byte {
		// 5000 rows x 500 cells of 7 bytes: the most cells the limits allow
		// in ~20 MiB.
		var b bytes.Buffer
		row := strings.TrimSuffix(strings.Repeat("abcdefg,", csvx.MaxColumns), ",") + "\n"
		b.WriteString(row)
		for b.Len()+len(row) <= csvx.MaxFileBytes && b.Len()/len(row) <= csvx.MaxIssues {
			b.WriteString(row)
		}
		return b.Bytes()
	}()
	bigCell := append(append([]byte("ID,Description\nA-1,\""), bytes.Repeat([]byte("x"), csvx.MaxFileBytes-64)...), "\"\n"...)
	nuls := append([]byte("ID,Title\n"), bytes.Repeat([]byte("A,\x00\n"), (csvx.MaxFileBytes-16)/4)...)
	type input struct {
		data  []byte
		noLen bool // a reader without Len (a multipart part): the buffer grows by doubling
	}
	for name, in := range map[string]input{
		"max cells": {data: cells}, "max cells, no length": {data: cells, noLen: true},
		"one 20 MiB cell": {data: bigCell}, "NUL-heavy": {data: nuls},
	} {
		data := in.data
		var tb *csvx.Table
		var err error
		n := allocDuring(func() {
			var r io.Reader = bytes.NewReader(data)
			if in.noLen {
				r = io.MultiReader(r)
			}
			tb, err = csvx.Read(r)
		})
		if err != nil {
			t.Logf("%s (%d bytes): %v", name, len(data), err)
		}
		t.Logf("%s: input %.1f MiB, allocated %.1f MiB during Read (budget %d MiB)", name,
			float64(len(data))/(1<<20), float64(n)/(1<<20), budget>>20)
		assert.Less(t, n, uint64(budget), name)
		runtime.KeepAlive(tb)
	}
}

func TestBlankRowsBounded(t *testing.T) {
	_, err := csvx.Read(strings.NewReader("ID,Title\n" + strings.Repeat(",\n", 2*csvx.MaxIssues+1)))
	assert.ErrorIs(t, err, csvx.ErrTooManyBlankRows, "blank rows count toward a bound too")
	he := csvx.ErrorResponse(err)
	require.NotNil(t, he)
	assert.Equal(t, "invalid_csv", he.Code)
	assert.Contains(t, he.Message, "baris kosong", "Excel ;;;; padding gets its own message")
	tb := read(t, "ID,Title\n"+strings.Repeat(",\n", 100)+"A-1,x\n")
	assert.Len(t, tb.Rows, 1)
}

func TestHeaderFormatCharsStripped(t *testing.T) {
	tb := read(t, "\u200bSummary,Issue\u00a0key,\ufeffID\nS,K,I\n")
	assert.Equal(t, "Summary", tb.Header[0])
	assert.True(t, tb.HasColumn("Summary"))
	assert.Equal(t, "S", tb.Rows[0].Get("Summary"))
	assert.Equal(t, "I", tb.Rows[0].Get("ID"), "a BOM repeated in a later cell is stripped too")
}

func TestWarningNeverEchoesRawHeader(t *testing.T) {
	name := "\u202eEvil\x07" + strings.Repeat("N", 100)
	tb := read(t, "ID,\""+name+"\"\nA-1,"+strings.Repeat("x", csvx.MaxCellBytes+1)+"\n")
	ws := tb.Warnings.List()
	require.Len(t, ws, 1)
	msg := ws[0].Message
	for _, r := range msg {
		assert.False(t, unicode.IsControl(r) || unicode.Is(unicode.Cf, r), "%q in %q", r, msg)
	}
	assert.Contains(t, msg, "Evil")
	assert.NotContains(t, msg, strings.Repeat("N", 40), "the column name is capped")
	assert.LessOrEqual(t, utf8.RuneCountInString(msg), 100)
}

func TestErrorResponse(t *testing.T) {
	cases := []struct {
		err       error
		status    int
		code, msg string
	}{
		{csvx.ErrNotUTF8, 422, "invalid_csv", "Berkas harus CSV UTF-8."},
		{csvx.ErrEmpty, 422, "invalid_csv", "CSV tidak bisa dibaca di baris 1."},
		{&csvx.RowError{Line: 7}, 422, "invalid_csv", "CSV tidak bisa dibaca di baris 7."},
		{csvx.ErrTooManyColumns, 422, "invalid_csv", "Maksimal 500 kolom."},
		{csvx.ErrTooManyIssues, 422, "import_too_large", "Berkas terlalu besar (maksimal 5000 issue)."},
		{csvx.ErrFileTooLarge, 413, "payload_too_large", "Berkas terlalu besar (maks. 20 MB)."},
		{&http.MaxBytesError{Limit: csvx.MaxBodyBytes}, 413, "payload_too_large", "Berkas terlalu besar (maks. 20 MB)."},
	}
	for _, c := range cases {
		he := csvx.ErrorResponse(fmt.Errorf("wrapped: %w", c.err))
		require.NotNil(t, he, "%v", c.err)
		assert.Equal(t, c.status, he.Status)
		assert.Equal(t, c.code, he.Code)
		assert.Equal(t, c.msg, he.Message)
	}
	assert.Nil(t, csvx.ErrorResponse(errors.New("db down")), "anything else stays an internal error")
}

// FuzzReadMatchesEncodingCSV pins the grammar to encoding/csv with
// FieldsPerRecord = -1 and LazyQuotes = false: whatever encoding/csv
// accepts reads to the same cells (trimmed) and start lines, and whatever
// it refuses is refused.
func FuzzReadMatchesEncodingCSV(f *testing.F) {
	for _, s := range []string{
		"ID,Title\nA-1,x\n", "a;b\n\"c\r\nd\";e\r\n", "a,\"b\"\"c\"\n\n\r\nx,y", "a,b\r", "\"a\"\rb\n",
		"a\r\r\nb\n", " \"a\",b\n", "\"a\"x,b\n", "a,\"b\nc\n", "h\n\"\",\n,,\n",
		"h\n\"a\nb\",\"c\nd", "a\tb\n1\t\"2\"\n", " \u200bID ,X\n1,2\n",
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 || bytes.HasPrefix(data, []byte("\ufeff")) {
			return
		}
		cr := csv.NewReader(bytes.NewReader(data))
		cr.Comma = rune(csvx.SeparatorForTest(data))
		cr.FieldsPerRecord = -1
		var recs [][]string
		var lines []int
		var cerr error
		for {
			rec, err := cr.Read()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				cerr = err
				break
			}
			line, _ := cr.FieldPos(0)
			recs, lines = append(recs, rec), append(lines, line)
		}
		tb, err := csvx.Read(bytes.NewReader(data))
		wide := false
		for _, r := range recs {
			wide = wide || len(r) > csvx.MaxColumns
		}
		if cerr != nil {
			if wide {
				return
			}
			if err == nil {
				t.Fatalf("encoding/csv refused (%v), csvx accepted", cerr)
			}
			var pe *csv.ParseError
			var re *csvx.RowError
			if errors.As(cerr, &pe) && errors.As(err, &re) {
				want := pe.Line
				if re.UnterminatedForTest() {
					want = pe.StartLine
				}
				if re.Line != want || !errors.Is(re.Err, pe.Err) {
					t.Fatalf("csvx %v (unterminated %v), encoding/csv %+v", re, re.UnterminatedForTest(), pe)
				}
			}
			return
		}
		switch {
		case len(recs) == 0:
			if !errors.Is(err, csvx.ErrEmpty) {
				t.Fatalf("empty: %v", err)
			}
			return
		case wide:
			if !errors.Is(err, csvx.ErrTooManyColumns) {
				t.Fatalf("wide: %v", err)
			}
			return
		case len(recs)-1 > csvx.MaxRecordsForTest:
			return
		}
		for _, r := range recs {
			for _, c := range r {
				if len(c) > csvx.MaxCellBytes {
					return // truncated on purpose
				}
			}
		}
		if err != nil {
			t.Fatalf("encoding/csv accepted, csvx: %v", err)
		}
		var want [][]string
		var wantLines []int
		for i, r := range recs[1:] {
			cells := make([]string, len(r))
			blank := true
			for j, c := range r {
				cells[j] = strings.TrimSpace(c)
				blank = blank && cells[j] == ""
			}
			if !blank {
				want, wantLines = append(want, cells), append(wantLines, lines[i+1])
			}
		}
		if len(want) > csvx.MaxIssues {
			return
		}
		if len(tb.Rows) != len(want) {
			t.Fatalf("%d rows, encoding/csv %d", len(tb.Rows), len(want))
		}
		for i, r := range tb.Rows {
			if got := r.CellsForTest(); !equal(got, want[i]) || r.Line != wantLines[i] {
				t.Fatalf("row %d: %q line %d, encoding/csv %q line %d", i, got, r.Line, want[i], wantLines[i])
			}
		}
		if len(tb.Header) != len(recs[0]) {
			t.Fatalf("header %q vs %q", tb.Header, recs[0])
		}
		for i, h := range recs[0] {
			want := strings.TrimSpace(strings.Map(func(r rune) rune {
				if unicode.Is(unicode.Cf, r) {
					return -1
				}
				return r
			}, h))
			if tb.Header[i] != want {
				t.Fatalf("header %d: %q, encoding/csv %q", i, tb.Header[i], want)
			}
		}
	})
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestEachCountAndCleanName(t *testing.T) {
	tb := read(t, "ID,Labels,Labels,Labels\nA-1,a,,b\nA-2,,,\nA-3,c,,\n")
	var got []string
	tb.Rows[0].Each("labels", func(v []byte) bool { got = append(got, string(v)); return true })
	assert.Equal(t, []string{"a", "b"}, got)
	got = nil
	tb.Rows[0].Each("Labels", func(v []byte) bool { got = append(got, string(v)); return false })
	assert.Equal(t, []string{"a"}, got, "stops when fn returns false")
	assert.Equal(t, 2, tb.Count("LABELS"))
	assert.Equal(t, 3, tb.Count("ID"))
	assert.Equal(t, 0, tb.Count("Nope"))
	assert.Equal(t, 0.0, testing.AllocsPerRun(100, func() {
		tb.Rows[0].Each("labels", func([]byte) bool { return true })
	}), "Each allocates nothing")

	assert.Equal(t, "In Progress x", csvx.CleanName("  In\u202e Pro\u200bgress\n\tx ", 100))
	assert.Equal(t, "abc", csvx.CleanName("abcdef", 3))
	assert.Equal(t, "ab", csvx.CleanName("ab cd", 3), "no trailing space at the cut")
	assert.Equal(t, "a b", csvx.CleanName("a\u2028b", 10))
	assert.Equal(t, "", csvx.CleanName("\u200b \x07", 10))
}
