package trello

import "encoding/json"

// ParseBoardForTest exposes parseBoard to the external tests.
func ParseBoardForTest(raw json.RawMessage) (Board, error) { return parseBoard(raw) }
