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
