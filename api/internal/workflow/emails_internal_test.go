package workflow

import (
	"strings"
	"testing"
)

// The throttle's log line identifies a recipient by a hash, never the
// address: stable, case-insensitive, 12 hex characters.
func TestRecipientHash(t *testing.T) {
	h := recipientHash("Sari@Kantor.id")
	if len(h) != 12 || strings.ContainsAny(h, "@.") {
		t.Fatalf("recipientHash = %q", h)
	}
	if h != recipientHash(" sari@kantor.id ") {
		t.Fatal("the hash must ignore case and surrounding spaces")
	}
	if h == recipientHash("budi@kantor.id") {
		t.Fatal("different addresses, same hash")
	}
}
