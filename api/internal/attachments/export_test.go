package attachments

import (
	"image"
	"io"
	"testing"
	"time"
)

// JPEGOrientation exposes the Exif orientation reader.
func JPEGOrientation(r io.Reader) int { return jpegOrientation(r) }

// JPEGProgressive exposes the frame-type half of the JPEG marker walk.
func JPEGProgressive(r io.Reader) bool { return scanJPEG(r).progressive }

// DecodeCost exposes the decode memory estimate.
func DecodeCost(cfg image.Config, format string, progressive, interlaced bool, webp int) int64 {
	return decodeCost(cfg, format, progressive, interlaced, webpKind(webp))
}

// The webpKind values.
const (
	WebPLossy       = int(webpLossy)
	WebPLossless    = int(webpLossless)
	WebPTransformed = int(webpTransformed)
)

// WebPKind exposes the WebP classification.
func WebPKind(r io.ReadSeeker) int { return int(webpKindOf(r)) }

// DecodesStarted is the number of full decodes begun so far.
func DecodesStarted() int64 { return decodesStarted.Load() }

// HoldDecodeBudget takes the whole decode budget and shortens the wait for
// it to wait, as if large images were being decoded. The returned func
// gives the budget back and restores DecodeWait.
func HoldDecodeBudget(t *testing.T, wait time.Duration) func() {
	t.Helper()
	if !decodeSem.TryAcquire(DecodeBudget) {
		t.Fatal("decode budget is in use")
	}
	decodeWait = wait
	return func() {
		decodeSem.Release(DecodeBudget)
		decodeWait = DecodeWait
	}
}
