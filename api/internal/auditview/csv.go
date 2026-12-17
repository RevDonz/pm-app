package auditview

import (
	"context"
	"encoding/csv"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/auth"
	"pmapp/internal/httpx"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/wib"
)

// cell makes one value safe for a spreadsheet: a leading = + - @ TAB or CR is
// neutralised (csvx.SafeCell) and line breaks become spaces.
func cell(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' {
			return ' '
		}
		return r
	}, s)
	return csvx.SafeCell(s)
}

func stamp(t time.Time) string { return t.In(wib.Loc).Format("2006-01-02 15:04:05") }

// startCSV writes the headers and the byte order mark Excel needs to read the
// file as UTF-8.
func startCSV(w http.ResponseWriter, name string, header []string) *csv.Writer {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+"-"+time.Now().In(wib.Loc).Format("20060102-150405")+`.csv"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("\xEF\xBB\xBF"))
	cw := csv.NewWriter(w)
	_ = cw.Write(header)
	return cw
}

// export pages through the rows in batches and writes each as it arrives, up
// to MaxExportRows. When more rows match, the file ends with one note row, so
// whoever opens it knows it is cut.
func (h *Handlers) export(w http.ResponseWriter, r *http.Request, tab, name string, header []string,
	page func(ctx context.Context, f filter, n int) (rows [][]string, last *cursor, err error)) {
	f, e := parseFilter(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	user, _ := auth.UserFrom(r.Context())
	h.logAccess(r.Context(), user, "audit.exported", tab)
	f.curAt, f.curID = nil, nil
	cw := startCSV(w, name, header)
	flush := func() {
		cw.Flush()
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
	}
	written := 0
	for {
		n := min(exportBatch, MaxExportRows-written)
		if n == 0 { // at the limit: is there more?
			rows, _, err := page(r.Context(), f, 1)
			if err == nil && len(rows) > 0 {
				_ = cw.Write([]string{"(dibatasi " + strconv.Itoa(MaxExportRows) + " baris; persempit filter untuk melihat sisanya)"})
			}
			break
		}
		rows, last, err := page(r.Context(), f, n)
		if err != nil {
			_ = cw.Write([]string{"(EKSPOR TIDAK LENGKAP: terjadi kesalahan)"})
			break
		}
		for _, row := range rows {
			for i := range row {
				row[i] = cell(row[i])
			}
			_ = cw.Write(row)
		}
		written += len(rows)
		flush()
		if len(rows) < n {
			break
		}
		f.curAt, f.curID = &last.at, &last.id
	}
	flush()
}

type cursor struct {
	at time.Time
	id uuid.UUID
}

func (h *Handlers) eventsCSV(w http.ResponseWriter, r *http.Request) {
	h.export(w, r, "aktivitas", "audit-aktivitas",
		[]string{"Waktu (WIB)", "Siapa", "Aksi", "Kode aksi", "Target", "Keterangan", "Sumber"},
		func(ctx context.Context, f filter, n int) ([][]string, *cursor, error) {
			rows, err := queryEvents(ctx, h.pool, f, n)
			if err != nil || len(rows) == 0 {
				return nil, nil, err
			}
			out := make([][]string, len(rows))
			for i, e := range rows {
				target := e.Target.Label
				if e.Target.ItemKey != "" {
					target = e.Target.ItemKey + " " + target
				}
				out[i] = []string{stamp(e.At), e.Actor, e.Label, e.Action, target, e.Detail, e.Source}
			}
			last := rows[len(rows)-1]
			return out, &cursor{at: last.At, id: uuid.MustParse(last.ID)}, nil
		})
}

func (h *Handlers) emailsCSV(w http.ResponseWriter, r *http.Request) {
	h.export(w, r, "email", "audit-email-keluar",
		[]string{"Waktu (WIB)", "Jenis", "Penerima", "Subjek", "Status", "Percobaan", "Kesalahan terakhir", "Task"},
		func(ctx context.Context, f filter, n int) ([][]string, *cursor, error) {
			rows, err := queryEmails(ctx, h.pool, f, n)
			if err != nil || len(rows) == 0 {
				return nil, nil, err
			}
			out := make([][]string, len(rows))
			for i, e := range rows {
				out[i] = []string{stamp(e.At), e.Kind, e.To, e.Subject, e.Status, strconv.Itoa(e.Attempts), e.LastError, e.TaskKey}
			}
			last := rows[len(rows)-1]
			return out, &cursor{at: last.At, id: uuid.MustParse(last.ID)}, nil
		})
}
