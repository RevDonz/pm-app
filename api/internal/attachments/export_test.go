package attachments

import (
	"io"
	"testing"
	"time"
)

// JPEGOrientation exposes the Exif orientation reader.
func JPEGOrientation(r io.Reader) int { return jpegOrientation(r) }

// HoldDecodeSlots takes every decode slot and shortens the wait for one to
// wait, as if DecodeSlots other images were being decoded. The returned
// func gives the slots back and restores DecodeWait.
func HoldDecodeSlots(t *testing.T, wait time.Duration) func() {
	t.Helper()
	for range cap(decodeSem) {
		decodeSem <- struct{}{}
	}
	decodeWait = wait
	return func() {
		for range cap(decodeSem) {
			<-decodeSem
		}
		decodeWait = DecodeWait
	}
}
