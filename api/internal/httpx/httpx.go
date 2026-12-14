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

// DecodeJSON reads a single JSON value (max 1 MiB, unknown fields rejected)
// into dst: ReadBody, then DecodeJSONBytes, so every handler has one
// semantics for 413 payload_too_large and 400 invalid_json.
func DecodeJSON(r *http.Request, dst any) *Error {
	b, e := ReadBody(r)
	if e != nil {
		return e
	}
	return DecodeJSONBytes(b, dst)
}

// ReadBody reads the request body (max 1 MiB): 413 payload_too_large beyond
// it, 400 invalid_json when it cannot be read.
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

// DecodeJSONBytes decodes a body read by ReadBody: a single JSON value,
// unknown fields rejected. Field names match case-insensitively (encoding/json),
// so a rule about a field must look at what was decoded, never at raw keys.
func DecodeJSONBytes(b []byte, dst any) *Error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return ErrInvalidJSON()
	}
	return nil
}

// ErrPayloadTooLarge is 413 payload_too_large: a body over the endpoint's
// limit.
func ErrPayloadTooLarge() *Error {
	return &Error{Status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Message: "Permintaan terlalu besar"}
}

// ErrRateLimited is 429 rate_limited with the general message.
func ErrRateLimited() *Error {
	return &Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."}
}

// ErrInvalidJSON is 400 invalid_json: a body that is not valid JSON or has
// a field the endpoint does not know.
func ErrInvalidJSON() *Error {
	return &Error{Status: http.StatusBadRequest, Code: "invalid_json", Message: "Format JSON tidak valid"}
}
