// Package httpx holds JSON request/response helpers shared by all handlers.
package httpx

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

const maxBodyBytes = 1 << 20 // 1 MiB

// Error is an API error rendered as {"error":{"code","message"}}.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func WriteError(w http.ResponseWriter, e *Error) {
	WriteJSON(w, e.Status, map[string]any{
		"error": map[string]string{"code": e.Code, "message": e.Message},
	})
}

// DecodeJSON reads a single JSON value (max 1 MiB, unknown fields rejected) into dst.
func DecodeJSON(r *http.Request, dst any) *Error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, maxBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return ErrPayloadTooLarge()
		}
		return ErrInvalidJSON()
	}
	return nil
}

// ReadBody reads the request body (max 1 MiB, as DecodeJSON), so a handler
// can both decode it (DecodeJSONBytes) and inspect its keys (TopLevelKeys).
func ReadBody(r *http.Request) ([]byte, *Error) {
	b, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, maxBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return nil, ErrPayloadTooLarge()
		}
		return nil, ErrInvalidJSON()
	}
	return b, nil
}

// DecodeJSONBytes is DecodeJSON on a body already read by ReadBody: a single
// JSON value, unknown fields rejected.
func DecodeJSONBytes(b []byte, dst any) *Error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return ErrInvalidJSON()
	}
	return nil
}

// TopLevelKeys returns the keys of the JSON object body, whatever their
// values (null and "" included), so a rule can refuse a field's mere
// presence. A body that is not a JSON object is 400 invalid_json.
func TopLevelKeys(body []byte) (map[string]bool, *Error) {
	var obj map[string]json.RawMessage
	if err := json.NewDecoder(bytes.NewReader(body)).Decode(&obj); err != nil || obj == nil {
		return nil, ErrInvalidJSON()
	}
	keys := make(map[string]bool, len(obj))
	for k := range obj {
		keys[k] = true
	}
	return keys, nil
}

// ErrPayloadTooLarge is 413 payload_too_large: a body over the endpoint's
// limit.
func ErrPayloadTooLarge() *Error {
	return &Error{Status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Message: "Permintaan terlalu besar"}
}

// ErrInvalidJSON is 400 invalid_json: a body that is not valid JSON or has
// a field the endpoint does not know.
func ErrInvalidJSON() *Error {
	return &Error{Status: http.StatusBadRequest, Code: "invalid_json", Message: "Format JSON tidak valid"}
}
