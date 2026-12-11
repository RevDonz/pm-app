package httpx_test

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/httpx"
)

func TestOptAbsentNullValue(t *testing.T) {
	var b struct {
		N httpx.Opt[int] `json:"n"`
	}
	require.NoError(t, json.Unmarshal([]byte(`{}`), &b))
	assert.False(t, b.N.Set)
	require.NoError(t, json.Unmarshal([]byte(`{"n":null}`), &b))
	assert.True(t, b.N.Set)
	assert.Nil(t, b.N.Val)
	require.NoError(t, json.Unmarshal([]byte(`{"n":7}`), &b))
	require.NotNil(t, b.N.Val)
	assert.Equal(t, 7, *b.N.Val)
	assert.Error(t, json.Unmarshal([]byte(`{"n":"7"}`), &b))
}
