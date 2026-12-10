// Package trello imports a Trello board export (JSON) into a project: cards
// become items, labels and comments come along, and open boards reload via a
// single project.resync event.
package trello

import (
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

// Result is the response body.
type Result struct {
	ImportedItems    int `json:"imported_items"`
	ImportedComments int `json:"imported_comments"`
	Skipped          int `json:"skipped"`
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

// parseBoard decodes the export and checks that it looks like one.
func parseBoard(raw json.RawMessage) (Board, error) {
	var b Board
	if err := json.Unmarshal(raw, &b); err != nil || b.Lists == nil || b.Cards == nil {
		return Board{}, errNotTrello
	}
	return b, nil
}
