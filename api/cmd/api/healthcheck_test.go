package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestHealthcheckURL(t *testing.T) {
	assert.Equal(t, "http://127.0.0.1:8781/api/healthz", healthcheckURL(":8781"))
	assert.Equal(t, "http://127.0.0.1:9000/api/healthz", healthcheckURL("0.0.0.0:9000"))
	assert.Equal(t, "http://10.0.0.5:9000/api/healthz", healthcheckURL("10.0.0.5:9000"))
}

func TestHealthcheck(t *testing.T) {
	ok := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"ok":true}`)) }))
	defer ok.Close()
	require.NoError(t, checkHealth(ok.URL+"/api/healthz"))

	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }))
	defer bad.Close()
	err := checkHealth(bad.URL + "/api/healthz")
	require.Error(t, err)
	assert.True(t, strings.Contains(err.Error(), "503"))

	assert.Error(t, checkHealth("http://127.0.0.1:1/api/healthz"))
}
