package notify

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestItemLinkPointsIntoTheComments(t *testing.T) {
	const task = "https://pm.test/p/BIL?item=BIL-1"
	assert.Equal(t, task+"#komentar", itemLink("https://pm.test", "BIL", "BIL-1", []byte(`{"comment_id":"0190"}`)))
	for _, data := range []string{"", "null", `"x"`, `{}`, `{"to":"Done"}`, `{"comment_id":""}`} {
		assert.Equal(t, task, itemLink("https://pm.test", "BIL", "BIL-1", []byte(data)), "data %q", data)
	}
}
