package httpx

import (
	"bytes"
	"encoding/json"
)

// Opt is a JSON request field that tells absent (Set false) from null (Set
// true, Val nil) from a value. It lives here, with DecodeJSON, so every
// handler package can use it (items.Opt is an alias).
type Opt[T any] struct {
	Set bool
	Val *T // nil when the JSON value was null
}

func (o *Opt[T]) UnmarshalJSON(b []byte) error {
	o.Set = true
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		o.Val = nil
		return nil
	}
	var v T
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	o.Val = &v
	return nil
}
