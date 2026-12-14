// Package convert turns openapi.yaml into the openapi.json the api embeds.
// Only the go generate program and tests import it, so no YAML parser is
// linked into cmd/api.
package convert

import (
	"bytes"
	"encoding/json"
	"fmt"

	"go.yaml.in/yaml/v3"
)

// ToJSON is the canonical JSON of a YAML document: keys sorted, two-space
// indent, one trailing newline, no HTML escaping.
func ToJSON(src []byte) ([]byte, error) {
	var doc any
	if err := yaml.Unmarshal(src, &doc); err != nil {
		return nil, fmt.Errorf("openapi: parse yaml: %w", err)
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		return nil, fmt.Errorf("openapi: encode json: %w", err)
	}
	return out.Bytes(), nil
}
