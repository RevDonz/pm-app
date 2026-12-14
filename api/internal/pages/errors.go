package pages

import (
	"net/http"

	"github.com/google/uuid"

	"pmapp/internal/httpx"
	"pmapp/internal/projects"
)

// Limits (spec §5.6.1, G16).
const (
	// MaxPagesPerProject is the most live pages one project may hold, checked
	// under the project lock (soft-deleted pages do not count).
	MaxPagesPerProject = 1000
	// MaxTitleChars bounds a title after trimming, in characters (runes);
	// 0027 enforces the same with char_length.
	MaxTitleChars = 200
)

// ErrPageNotFound is 404 page_not_found: the one answer, byte for byte, for a
// page that does not exist, is soft-deleted, or belongs to a project hidden
// from the user (G1).
func ErrPageNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "page_not_found", Message: "Halaman tidak ditemukan."}
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func errInvalidPage() *httpx.Error {
	return unprocessable("invalid_page", "Judul halaman maksimal 200 karakter.")
}

func errParentIsSubPage() *httpx.Error {
	return unprocessable("invalid_parent", "Sub-halaman tidak bisa punya sub-halaman.")
}

func errHasSubPages() *httpx.Error {
	return unprocessable("invalid_parent", "Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman.")
}

// errPublicParent: putting a page under a public page publishes it.
func errPublicParent() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "public_parent",
		Message: "Halaman induk ini dibagikan ke publik. Hanya pembuatnya atau admin yang bisa menaruh halaman di bawahnya."}
}

// errPublicMove: the public page is theirs, the page to move under it is not.
func errPublicMove() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "public_move",
		Message: "Halaman ini dibuat orang lain. Hanya pembuatnya atau admin yang bisa memindahkannya ke bawah halaman publik."}
}

// errParentElsewhere also answers a parent that is missing, deleted, or the
// page itself: in every case the parent is not another live page of the
// same project.
func errParentElsewhere() *httpx.Error {
	return unprocessable("invalid_parent", "Induk harus halaman di proyek yang sama.")
}

func errInvalidPosition() *httpx.Error {
	return unprocessable("invalid_position", "Posisi halaman tidak valid.")
}

func errTooManyPages(projectID uuid.UUID) *httpx.Error {
	msg := "Maksimal 1000 halaman per proyek."
	if projectID == projects.SystemID {
		msg = "Maksimal 1000 halaman umum."
	}
	return &httpx.Error{Status: http.StatusConflict, Code: "too_many_pages", Message: msg}
}
