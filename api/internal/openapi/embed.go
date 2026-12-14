// Package openapi holds the OpenAPI 3.0.3 document of the token API (spec
// §5.11). openapi.yaml is the source; openapi.json is generated from it and
// embedded.
package openapi

import _ "embed"

// JSON is the document served at GET /api/openapi.json.
//
//go:embed openapi.json
var JSON []byte
