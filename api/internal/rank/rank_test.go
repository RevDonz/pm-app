package rank

import (
	"encoding/json"
	"errors"
	"os"
	"sort"
	"testing"
)

type vector struct {
	A    string `json:"a"`
	B    string `json:"b"`
	Want string `json:"want"`
}

func TestBetweenMatchesJSVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vs []vector
	if err := json.Unmarshal(raw, &vs); err != nil {
		t.Fatal(err)
	}
	if len(vs) < 300 {
		t.Fatalf("expected at least 300 vectors, got %d", len(vs))
	}
	var invalid int
	for _, v := range vs {
		got, err := Between(v.A, v.B)
		if v.Want == "ERR" {
			invalid++
			if !errors.Is(err, ErrInvalid) {
				t.Errorf("Between(%q, %q) = %q, %v; want ErrInvalid", v.A, v.B, got, err)
			}
			continue
		}
		if err != nil || got != v.Want {
			t.Errorf("Between(%q, %q) = %q, %v; want %q", v.A, v.B, got, err, v.Want)
		}
	}
	if invalid < 5 {
		t.Fatalf("expected at least 5 invalid vectors, got %d", invalid)
	}
}

func TestAfterIsBetweenWithNoUpperBound(t *testing.T) {
	for _, a := range []string{"", "a0", "az", "Zz"} {
		want, err1 := Between(a, "")
		got, err2 := After(a)
		if err1 != nil || err2 != nil || got != want {
			t.Errorf("After(%q) = %q, %v; want %q", a, got, err2, want)
		}
	}
}

// The JS library silently swaps a > b; the server treats it as invalid.
func TestBetweenRejectsDescendingPair(t *testing.T) {
	if _, err := Between("a1", "a0"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	}
}

func TestBetweenRejectsForeignCharacters(t *testing.T) {
	for _, k := range []string{"a1-", "a1é", "a 1", "a1\x00"} {
		if _, err := Between(k, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("Between(%q, \"\") err = %v, want ErrInvalid", k, err)
		}
	}
}

func TestBetweenAlwaysSortsStrictlyBetween(t *testing.T) {
	keys := []string{"a0"}
	for i := 0; i < 200; i++ {
		// insert in the middle of the two oldest neighbours repeatedly
		sort.Strings(keys)
		j := (i * 7) % len(keys)
		var lo, hi string
		lo = keys[j]
		if j+1 < len(keys) {
			hi = keys[j+1]
		}
		k, err := Between(lo, hi)
		if err != nil {
			t.Fatalf("Between(%q, %q): %v", lo, hi, err)
		}
		if k <= lo || (hi != "" && k >= hi) {
			t.Fatalf("Between(%q, %q) = %q not strictly between", lo, hi, k)
		}
		keys = append(keys, k)
	}
}
