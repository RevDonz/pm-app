package httpx_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/httpx"
)

func TestWriteErrorShape(t *testing.T) {
	rec := httptest.NewRecorder()
	httpx.WriteError(rec, &httpx.Error{Status: 422, Code: "invalid_x", Message: "Pesan"})
	assert.Equal(t, 422, rec.Code)
	assert.JSONEq(t, `{"error":{"code":"invalid_x","message":"Pesan"}}`, rec.Body.String())
}

func TestDecodeJSON(t *testing.T) {
	type in struct {
		A string `json:"a"`
	}
	req := func(body string) *http.Request {
		return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
	}
	var v in
	require.Nil(t, httpx.DecodeJSON(req(`{"a":"x"}`), &v))
	assert.Equal(t, "x", v.A)

	e := httpx.DecodeJSON(req(`{"a":"x","b":1}`), &v)
	require.NotNil(t, e)
	assert.Equal(t, 400, e.Status)
	assert.Equal(t, "invalid_json", e.Code)

	e = httpx.DecodeJSON(req(`{"a":`), &v)
	require.NotNil(t, e)
	assert.Equal(t, "invalid_json", e.Code)

	big := `{"a":"` + strings.Repeat("x", 1<<20) + `"}`
	e = httpx.DecodeJSON(req(big), &v)
	require.NotNil(t, e)
	assert.Equal(t, 413, e.Status)
	assert.Equal(t, "payload_too_large", e.Code)
}

// One semantics: DecodeJSON is ReadBody + DecodeJSONBytes, so 413 and 400
// are decided the same way wherever a handler reads its body.
func TestDecodeJSONIsReadBodyThenDecode(t *testing.T) {
	type v struct {
		A int `json:"a"`
	}
	req := func(body string) *http.Request {
		return httptest.NewRequest("POST", "/", strings.NewReader(body))
	}
	for _, body := range []string{
		`{"a":1}`, `{"a":1} trailing`, `{`, `{"b":1}`, `[]`, ``,
		`{"a":1}` + strings.Repeat(" ", 1<<20), // a valid value inside an oversized body
		strings.Repeat("x", 1<<20+1),
	} {
		var x, y v
		e1 := httpx.DecodeJSON(req(body), &x)
		raw, e2 := httpx.ReadBody(req(body))
		if e2 == nil {
			e2 = httpx.DecodeJSONBytes(raw, &y)
		}
		assert.Equal(t, e2, e1, "%.20q", body)
		assert.Equal(t, y, x, "%.20q", body)
	}
	assert.Equal(t, "payload_too_large", httpx.DecodeJSON(req(`{"a":1}`+strings.Repeat(" ", 1<<20)), &struct{ A int }{}).Code,
		"the whole body is bounded, not just the first value")
}

func TestRateKeyGroupsAnIPv6Site(t *testing.T) {
	for ip, want := range map[string]string{
		"203.0.113.7":          "203.0.113.7",
		"::ffff:203.0.113.7":   "203.0.113.7",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"2001:db8:1:2::1":      "2001:db8:1:2::/64",
		"fe80::1%eth0":         "fe80::/64",
		"not an address":       "not an address",
	} {
		assert.Equal(t, want, httpx.RateKey(ip), ip)
	}
}
