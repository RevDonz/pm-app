package webhooks

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/events"
)

// SigningSecrets are the secrets a delivery at now is signed with: the
// current one and, until prevUntil, the one before the last rotation (G42).
// An expired prev is never used, whether or not housekeeping cleared it.
func SigningSecrets(secret string, prev *string, prevUntil *time.Time, now time.Time) []string {
	out := []string{secret}
	if prev != nil && *prev != "" && prevUntil != nil && now.Before(*prevUntil) {
		out = append(out, *prev)
	}
	return out
}

// Sign returns the X-PM-Signature value (spec §5.9.5):
// t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>, one v1 per secret in
// the given order (the new one first). t is the time of this attempt, so a
// retry is signed again.
func Sign(secrets []string, t time.Time, body []byte) string {
	ts := strconv.FormatInt(t.Unix(), 10)
	var b strings.Builder
	b.WriteString("t=" + ts)
	for _, s := range secrets {
		m := hmac.New(sha256.New, []byte(s))
		m.Write([]byte(ts + "."))
		m.Write(body)
		b.WriteString(",v1=" + hex.EncodeToString(m.Sum(nil)))
	}
	return b.String()
}

// DeliveryID is the X-PM-Delivery of an event (G92):
// <webhook>.<seq>.<8 hex of sha256(project_id ‖ seq ‖ created_at)>, with the
// id as 16 raw bytes, the seq as 8 bytes big-endian and the time as RFC 3339
// nano in UTC. It is the same on every retry, and differs when a seq is used
// again for another event after a database restore.
func DeliveryID(webhookID uuid.UUID, e events.Event) string {
	h := sha256.New()
	h.Write(e.ProjectID[:])
	h.Write(binary.BigEndian.AppendUint64(nil, uint64(e.Seq)))
	h.Write([]byte(e.CreatedAt.UTC().Format(time.RFC3339Nano)))
	return fmt.Sprintf("%s.%d.%s", webhookID, e.Seq, hex.EncodeToString(h.Sum(nil)[:4]))
}

// GapDeliveryID is the X-PM-Delivery of the webhook.gap that ends at toSeq.
func GapDeliveryID(webhookID uuid.UUID, toSeq int64) string {
	return fmt.Sprintf("%s.gap.%d", webhookID, toSeq)
}

// PingDeliveryID is the X-PM-Delivery of a webhook.ping.
func PingDeliveryID(webhookID, id uuid.UUID) string {
	return fmt.Sprintf("%s.ping.%s", webhookID, id)
}
