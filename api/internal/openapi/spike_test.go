package openapi_test

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/getkin/kin-openapi/routers"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// §5.11 asks to check first that the validator honours 3.0.3 `nullable`,
// alone and around a $ref (the form the document uses).
func TestSpikeNullableValidates(t *testing.T) {
	doc, err := openapi3.NewLoader().LoadFromData([]byte(`
openapi: 3.0.3
info: {title: t, version: "1"}
paths:
  /x:
    get:
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [s, o]
                properties:
                  s: {type: string, nullable: true}
                  o: {type: object, nullable: true, allOf: [{$ref: "#/components/schemas/O"}]}
components:
  schemas:
    O: {type: object, required: [n], properties: {n: {type: integer}}}
`))
	require.NoError(t, err)
	require.NoError(t, doc.Validate(context.Background()))
	item := doc.Paths.Value("/x")
	route := &routers.Route{Spec: doc, Path: "/x", PathItem: item, Method: http.MethodGet, Operation: item.Get}
	validate := func(body string) error {
		req, err := http.NewRequest(http.MethodGet, "/x", nil)
		require.NoError(t, err)
		return openapi3filter.ValidateResponse(context.Background(), &openapi3filter.ResponseValidationInput{
			RequestValidationInput: &openapi3filter.RequestValidationInput{Request: req, Route: route},
			Status:                 http.StatusOK,
			Header:                 http.Header{"Content-Type": {"application/json"}},
			Body:                   io.NopCloser(strings.NewReader(body)),
		})
	}
	assert.NoError(t, validate(`{"s":null,"o":null}`))
	assert.NoError(t, validate(`{"s":"a","o":{"n":1}}`))
	assert.Error(t, validate(`{"s":1,"o":null}`))
	assert.Error(t, validate(`{"s":null,"o":{"n":"satu"}}`))
}
