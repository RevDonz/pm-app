package csvx_test

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"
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
