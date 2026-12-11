package workflow

import (
	"strings"
	"testing"
)

// The throttle's log line identifies a recipient by a hash of its inbox,
// never the address: stable, 12 hex characters, case and "+tag" folded.
func TestRecipientHash(t *testing.T) {
	h := recipientHash("Sari@Kantor.id")
	if len(h) != 12 || strings.ContainsAny(h, "@.") {
		t.Fatalf("recipientHash = %q", h)
	}
	for _, same := range []string{" sari@kantor.id ", "sari+promo@kantor.id", "SARI+X+Y@KANTOR.ID"} {
		if h != recipientHash(same) {
			t.Fatalf("%q must hash like sari@kantor.id", same)
		}
	}
	if h == recipientHash("budi@kantor.id") {
		t.Fatal("different addresses, same hash")
	}
}

// AppSec L2 round 2: the throttle's inbox key folds case and a "+tag" in the
// local part, and nothing else.
func TestMailKey(t *testing.T) {
	for in, want := range map[string]string{
		"sari@kantor.id":            "sari@kantor.id",
		"Sari+Laporan@Kantor.ID":    "sari@kantor.id",
		"sari+a+b@kantor.id":        "sari@kantor.id",
		"sari.w@kantor.id":          "sari.w@kantor.id",
		"sari@kantor+x.id":          "sari@kantor+x.id",
		" sari+@kantor.id ":         "sari@kantor.id",
		"first.last+tag@sub.org.id": "first.last@sub.org.id",
	} {
		if got := MailKey(in); got != want {
			t.Errorf("MailKey(%q) = %q, want %q", in, got, want)
		}
	}
}
