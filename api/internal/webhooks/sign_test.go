package webhooks_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"

	"pmapp/internal/events"
	"pmapp/internal/webhooks"
)

func mac(secret, msg string) string {
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte(msg))
	return hex.EncodeToString(h.Sum(nil))
}

func TestSignVerifies(t *testing.T) {
	at := time.Date(2026, 12, 12, 10, 0, 0, 999, time.FixedZone("WIB", 7*3600))
	body := []byte(`{"schema":"pm.webhook.v1"}`)
	msg := fmt.Sprintf("%d.%s", at.Unix(), body)
	baru, lama := webhooks.NewSecret(), webhooks.NewSecret()
	assert.Equal(t, fmt.Sprintf("t=%d,v1=%s", at.Unix(), mac(baru, msg)), webhooks.Sign([]string{baru}, at, body))
	assert.Equal(t, fmt.Sprintf("t=%d,v1=%s,v1=%s", at.Unix(), mac(baru, msg), mac(lama, msg)),
		webhooks.Sign([]string{baru, lama}, at, body), "the new secret first")
	assert.NotEqual(t, webhooks.Sign([]string{baru}, at, body), webhooks.Sign([]string{baru}, at.Add(time.Second), body))
}

// The old secret signs only while its overlap lasts.
func TestSigningSecretsDuringRotation(t *testing.T) {
	now := time.Now()
	lama, empty := "whsec_lama", ""
	until := func(d time.Duration) *time.Time { u := now.Add(d); return &u }
	for name, tc := range map[string]struct {
		prev  *string
		until *time.Time
		want  []string
	}{
		"never rotated":          {nil, nil, []string{"whsec_baru"}},
		"in the overlap":         {&lama, until(time.Minute), []string{"whsec_baru", lama}},
		"at its end":             {&lama, until(0), []string{"whsec_baru"}},
		"after it, not yet gone": {&lama, until(-time.Minute), []string{"whsec_baru"}},
		"no end stored":          {&lama, nil, []string{"whsec_baru"}},
		"an empty old secret":    {&empty, until(time.Minute), []string{"whsec_baru"}},
	} {
		assert.Equal(t, tc.want, webhooks.SigningSecrets("whsec_baru", tc.prev, tc.until, now), name)
	}
}

func TestDeliveryIDStableAndDistinct(t *testing.T) {
	hook, p := uuid.New(), uuid.New()
	e := events.Event{ProjectID: p, Seq: 1234, CreatedAt: time.Date(2026, 12, 12, 3, 4, 5, 123456000, time.UTC)}
	id := webhooks.DeliveryID(hook, e)

	// The format of the plan ruling: project id ‖ seq big-endian ‖ RFC 3339 nano UTC.
	sum := sha256.Sum256([]byte(string(p[:]) + string(binary.BigEndian.AppendUint64(nil, 1234)) + "2026-12-12T03:04:05.123456Z"))
	assert.Equal(t, hook.String()+".1234."+hex.EncodeToString(sum[:4]), id)

	same := e
	same.CreatedAt = e.CreatedAt.In(time.FixedZone("WIB", 7*3600))
	same.Type, same.Payload = "lain", []byte(`{}`)
	assert.Equal(t, id, webhooks.DeliveryID(hook, same), "only who, where and when count")
	restored := e
	restored.CreatedAt = e.CreatedAt.Add(time.Microsecond)
	assert.NotEqual(t, id, webhooks.DeliveryID(hook, restored), "a seq reused after a restore")
	assert.True(t, strings.HasPrefix(webhooks.DeliveryID(hook, restored), hook.String()+".1234."))
	other := e
	other.ProjectID = uuid.New()
	assert.NotEqual(t, id, webhooks.DeliveryID(hook, other))

	ping := uuid.New()
	assert.Equal(t, hook.String()+".gap.99", webhooks.GapDeliveryID(hook, 99))
	assert.Equal(t, hook.String()+".ping."+ping.String(), webhooks.PingDeliveryID(hook, ping))
}
