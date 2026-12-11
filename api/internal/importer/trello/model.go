// Package trello imports a Trello board export (JSON) into a project: cards
// become items, labels and comments come along, and open boards reload via a
// single project.resync event.
package trello

import (
	"bytes"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
)

const (
	// MaxBodyBytes is the request body limit of the import endpoint.
	MaxBodyBytes = 20 << 20
	// MaxCards is the most cards one import accepts.
	MaxCards = 5000

	LabelModeCreate = "create"
	LabelModeSkip   = "skip"
)

// Request is the POST /api/projects/{id}/import/trello body.
type Request struct {
	Board           json.RawMessage       `json:"board"`
	ListMap         map[string]uuid.UUID  `json:"list_map"`   // Trello list id -> status id
	MemberMap       map[string]*uuid.UUID `json:"member_map"` // Trello member id -> user id, or null
	LabelMode       string                `json:"label_mode"`
	IncludeArchived bool                  `json:"include_archived"`
}

// Result is the response body. Duplicates counts cards already imported
// into the project (same card id, G65), soft-deleted tasks included;
// DuplicatesDeleted is the deleted part of them. Neither is in Skipped.
type Result struct {
	ImportedItems     int `json:"imported_items"`
	ImportedComments  int `json:"imported_comments"`
	Skipped           int `json:"skipped"`
	Duplicates        int `json:"duplicates"`
	DuplicatesDeleted int `json:"duplicates_deleted"`
}

var errNotTrello = errors.New("trello: not a board export")

// Board is the part of a Trello export the importer reads; other fields are
// ignored. Lists and Cards stay nil when absent from the JSON.
type Board struct {
	Lists   []List   `json:"lists"`
	Cards   []Card   `json:"cards"`
	Labels  []Label  `json:"labels"`
	Members []Member `json:"members"`
	Actions []Action `json:"actions"`
}

type List struct {
	ID  string  `json:"id"`
	Pos float64 `json:"pos"`
}

type Card struct {
	ID        string   `json:"id"`
	IDList    string   `json:"idList"`
	Name      string   `json:"name"`
	Desc      string   `json:"desc"`
	Closed    bool     `json:"closed"`
	Pos       float64  `json:"pos"`
	Due       *string  `json:"due"`
	IDMembers []string `json:"idMembers"`
	IDLabels  []string `json:"idLabels"`

	// ref is ID as items.NormalizeImportRef stores it (set by Import), or ""
	// for a card without an id.
	ref string
}

type Label struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color"`
}

type Member struct {
	ID       string `json:"id"`
	FullName string `json:"fullName"`
	Username string `json:"username"`
}

type Action struct {
	Type            string `json:"type"`
	Date            string `json:"date"`
	IDMemberCreator string `json:"idMemberCreator"`
	Data            struct {
		Text string `json:"text"`
		Card struct {
			ID string `json:"id"`
		} `json:"card"`
	} `json:"data"`
	MemberCreator struct {
		ID       string `json:"id"`
		FullName string `json:"fullName"`
		Username string `json:"username"`
	} `json:"memberCreator"`
}

var errTooLarge = errors.New("trello: board too large")

// Element caps, checked while streaming so an oversized array is rejected
// before its elements are allocated.
const (
	maxLists   = 1000
	maxLabels  = 1000
	maxMembers = 1000
	maxActions = 50000
	maxPerCard = 1000 // comments imported per card; extras are dropped
)

// parseBoard stream-decodes the export, checks that it looks like one and
// enforces the element caps (errTooLarge). Memory stays bounded by the caps
// plus the raw body, never by the number of elements in the input.
func parseBoard(raw json.RawMessage) (Board, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return Board{}, errNotTrello
	}
	var b Board
	for dec.More() {
		tok, err := dec.Token()
		key, ok := tok.(string)
		if err != nil || !ok {
			return Board{}, errNotTrello
		}
		switch key {
		case "lists":
			err = decodeArray(dec, &b.Lists, maxLists)
		case "cards":
			err = decodeArray(dec, &b.Cards, MaxCards)
		case "labels":
			err = decodeArray(dec, &b.Labels, maxLabels)
		case "members":
			err = decodeArray(dec, &b.Members, maxMembers)
		case "actions":
			err = decodeArray(dec, &b.Actions, maxActions)
		default:
			var skip json.RawMessage
			err = dec.Decode(&skip)
		}
		if err != nil {
			if errors.Is(err, errTooLarge) {
				return Board{}, err
			}
			return Board{}, errNotTrello
		}
	}
	if b.Lists == nil || b.Cards == nil {
		return Board{}, errNotTrello
	}
	return b, nil
}

// decodeArray reads a JSON array (or null, which leaves *dst nil) element by
// element, failing with errTooLarge as soon as it holds more than limit.
func decodeArray[T any](dec *json.Decoder, dst *[]T, limit int) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok == nil {
		return nil
	}
	if tok != json.Delim('[') {
		return errNotTrello
	}
	out := []T{}
	for dec.More() {
		if len(out) >= limit {
			return errTooLarge
		}
		var v T
		if err := dec.Decode(&v); err != nil {
			return err
		}
		out = append(out, v)
	}
	if _, err := dec.Token(); err != nil {
		return err
	}
	*dst = out
	return nil
}
