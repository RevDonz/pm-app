package comments_test

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

func TestTokenCommentToRequesterForbidden(t *testing.T) {
	e := apienv.New(t, "TOK", nil)
	budi := e.User("budi@x.test", "Budi", "member")
	tok := testutil.InsertAPIToken(t, e.Pool, budi, testutil.TokenOpts{})
	it := e.CreateIn(e.P, `{"title":"Ada pemohon","requester_name":"Sari","requester_email":"sari@kantor.id"}`)
	path := "/api/items/" + it.ID.String() + "/comments"
	doc := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"halo"}]}]}`

	rec := e.DoToken("POST", path, `{"body":`+doc+`,"to_requester":true}`, tok)
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.Equal(t, apienv.APIErr{Code: "token_not_allowed", Message: "Endpoint ini tidak tersedia lewat token API."}, apienv.ErrOf(t, rec))
	assert.Zero(t, e.Count(`SELECT count(*) FROM email_outbox`))
	assert.Zero(t, e.Count(`SELECT count(*) FROM comments`))

	rec = e.DoToken("POST", path, `{"body":`+doc+`,"to_requester":false}`, tok)
	assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	rec = e.DoToken("POST", path, `{"body":`+doc+`}`, tok)
	assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Zero(t, e.Count(`SELECT count(*) FROM email_outbox`))

	// The session path still reaches the requester.
	rec = e.Do("POST", path, `{"body":`+doc+`,"to_requester":true}`, e.C)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE kind = 'developer_reply'`))
}
