package openapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"
)

// Handler serves the document.
func Handler() http.Handler {
	return http.HandlerFunc(serve)
}

// defaultName is the app name written in openapi.yaml.
const defaultName = "Flow"

// named is the document titled after appName (APP_NAME; "" = the default).
func named(appName string) []byte {
	if appName == "" || appName == defaultName {
		return JSON
	}
	quoted, _ := json.Marshal(appName) // a string never fails
	inner := string(quoted[1 : len(quoted)-1])
	doc := JSON
	for _, s := range []string{`"title": "%s API"`, `API %s untuk`} {
		doc = bytes.Replace(doc, []byte(fmt.Sprintf(s, defaultName)), []byte(fmt.Sprintf(s, inner)), 1)
	}
	return doc
}

func write(w http.ResponseWriter, doc []byte) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "private, max-age=300")
	_, _ = w.Write(doc) // a client that went away
}

func serve(w http.ResponseWriter, _ *http.Request) { write(w, JSON) }

// Mount registers GET /openapi.json on r (the /api router) behind
// requireUser: a session or a read token. The document is titled appName.
func Mount(r chi.Router, requireUser func(http.Handler) http.Handler, appName string) {
	doc := named(appName)
	r.With(requireUser).Get("/openapi.json", func(w http.ResponseWriter, _ *http.Request) { write(w, doc) })
}
