package items

import (
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"pmapp/internal/httpx"
)

// MaxImportRefRunes is the longest import_ref, in characters: the
// work_items_import_ref_len_check of migration 0030 (char_length 1..200).
const MaxImportRefRunes = 200

// ErrInvalidImportRef is NormalizeImportRef's refusal. An importer reports it
// per row (a warning, the row is skipped) or as a 422; Insert answers it with
// ErrImportRef, never a 500.
var ErrInvalidImportRef = errors.New("items: invalid import ref")

// MsgInvalidImportRef is the message of 422 invalid_import_ref. (plan)
const MsgInvalidImportRef = "Kunci impor tidak valid."

// ErrImportRef answers an import ref NormalizeImportRef refuses.
func ErrImportRef() *httpx.Error { return unprocessable("invalid_import_ref", MsgInvalidImportRef) }

// NormalizeImportRef is the stored form of a source's key (G51): spaces
// trimmed; valid UTF-8 without control characters (NUL included), format
// characters (Unicode Cf: bidi overrides, zero-width characters, BOM) or
// line/paragraph separators (U+2028, U+2029), since refs are shown and
// exported later and must look like what they are; 1 to
// MaxImportRefRunes characters; Jira and Linear keys upper-cased ("abc-1"
// and "ABC-1" are one issue there), Trello card ids kept as they are.
// Importers normalise every ref before ImportedRefs and Insert, so the
// duplicate check and the unique index see the same value; Insert and
// ImportedRefs apply it again (it is idempotent). Anything else is
// ErrInvalidImportRef.
func NormalizeImportRef(source, ref string) (string, error) {
	if !utf8.ValidString(ref) {
		return "", ErrInvalidImportRef
	}
	ref = strings.TrimSpace(ref)
	if source == "jira" || source == "linear" {
		ref = strings.ToUpper(ref)
	}
	if ref == "" || utf8.RuneCountInString(ref) > MaxImportRefRunes {
		return "", ErrInvalidImportRef
	}
	for _, r := range ref {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
			return "", ErrInvalidImportRef
		}
	}
	return ref, nil
}
