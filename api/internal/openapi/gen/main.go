// Command gen writes openapi.json from openapi.yaml; run it with
// `go generate ./internal/openapi` (it works in that directory).
package main

import (
	"log"
	"os"

	"pmapp/internal/openapi/gen/convert"
)

func main() {
	src, err := os.ReadFile("openapi.yaml")
	if err != nil {
		log.Fatal(err)
	}
	out, err := convert.ToJSON(src)
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile("openapi.json", out, 0o644); err != nil {
		log.Fatal(err)
	}
}
