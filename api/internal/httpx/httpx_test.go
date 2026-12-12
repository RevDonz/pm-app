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

func TestTopLevelKeys(t *testing.T) {
	keys, e := httpx.TopLevelKeys([]byte(`{"title":"x","requester_email":null,"nested":{"requester_name":"y"},"requester_name":""}`))
	assert.Nil(t, e)
	assert.Equal(t, map[string]bool{"title": true, "requester_email": true, "nested": true, "requester_name": true}, keys)
	for _, bad := range []string{``, `[]`, `"x"`, `null`, `{`, `1`} {
		_, e := httpx.TopLevelKeys([]byte(bad))
		assert.NotNil(t, e, bad)
	}
}
