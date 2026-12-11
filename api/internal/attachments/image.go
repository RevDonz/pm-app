package attachments

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/draw"
	_ "image/gif" // registered for image.Decode/DecodeConfig
	"image/jpeg"
	_ "image/png"
	"io"
	"log/slog"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"pmapp/internal/storage"
)

// decodeSem holds one token per running full decode (DecodeSlots at once in
// the process).
var decodeSem = make(chan struct{}, DecodeSlots)

// decodeWait is DecodeWait; tests shorten it.
var decodeWait = DecodeWait

// previewable are the sniffed types that are measured and get a thumbnail.
// SVG is never previewed (and http.DetectContentType reports it as text).
var previewable = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/gif":  true,
	"image/webp": true,
}

// preview is what inspecting a stored image yields: its displayed size and
// the encoded JPEG thumbnail (nil when there is none).
type preview struct {
	width, height *int32
	thumb         []byte
}

// inspect measures the stored blob key of the sniffed contentType and, for
// a previewable image within MaxPixels, decodes it under the decode
// semaphore and renders its thumbnail. Every failure (not an image, too many
// pixels, no slot within decodeWait, a decode error) leaves the attachment
// plain: inspect never fails the upload. The size is set whenever the header
// was read and is within MaxPixels.
func inspect(ctx context.Context, st storage.Store, key, contentType string) preview {
	if !previewable[contentType] {
		return preview{}
	}
	f, err := st.Open(ctx, key)
	if err != nil {
		slog.Warn("attachments: open for preview", "err", err)
		return preview{}
	}
	defer f.Close()
	cfg, _, err := image.DecodeConfig(f)
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > MaxPixels {
		return preview{}
	}
	orientation := 1
	if contentType == "image/jpeg" {
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return preview{}
		}
		orientation = jpegOrientation(f)
	}
	w, h := int32(cfg.Width), int32(cfg.Height) //nolint:gosec // ≤ MaxPixels
	if orientation >= 5 {
		w, h = h, w
	}
	out := preview{width: &w, height: &h}

	if !acquireDecode(ctx) {
		slog.Info("attachments: no decode slot, stored without preview")
		return out
	}
	defer func() { <-decodeSem }()
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return out
	}
	thumb, err := renderThumb(f, orientation)
	if err != nil {
		slog.Info("attachments: no preview", "content_type", contentType, "err", err)
		return out
	}
	out.thumb = thumb
	return out
}

// acquireDecode takes a decode slot, waiting at most decodeWait.
func acquireDecode(ctx context.Context) bool {
	t := time.NewTimer(decodeWait)
	defer t.Stop()
	select {
	case decodeSem <- struct{}{}:
		return true
	case <-t.C:
		return false
	case <-ctx.Done():
		return false
	}
}

// renderThumb decodes the image (the first frame of a GIF) and returns its
// JPEG thumbnail: longest side at most ThumbMaxSide (never scaled up), on
// white (JPEG has no alpha), turned by the Exif orientation. A panic in a
// decoder is turned into an error.
func renderThumb(r io.Reader, orientation int) (thumb []byte, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("decode panic: %v", p)
		}
	}()
	src, _, err := image.Decode(r)
	if err != nil {
		return nil, err
	}
	b := src.Bounds()
	tw, th := fit(b.Dx(), b.Dy(), ThumbMaxSide)
	// A large reduction in one Catmull-Rom pass reads a wide kernel per
	// pixel; an approximate pass to twice the size first keeps it fast.
	if b.Dx() > 4*tw || b.Dy() > 4*th {
		mid := image.NewRGBA(image.Rect(0, 0, 2*tw, 2*th))
		xdraw.ApproxBiLinear.Scale(mid, mid.Bounds(), src, b, xdraw.Src, nil)
		src, b = mid, mid.Bounds()
	}
	dst := image.NewRGBA(image.Rect(0, 0, tw, th))
	draw.Draw(dst, dst.Bounds(), image.White, image.Point{}, draw.Src)
	xdraw.CatmullRom.Scale(dst, dst.Bounds(), src, b, xdraw.Over, nil)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, orient(dst, orientation), &jpeg.Options{Quality: 82}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// fit scales w×h down so the longer side is at most limit, keeping the
// aspect ratio; never up.
func fit(w, h, limit int) (int, int) {
	if w <= limit && h <= limit {
		return w, h
	}
	if w >= h {
		return limit, max(1, (h*limit+w/2)/w)
	}
	return max(1, (w*limit+h/2)/h), limit
}

// orient returns img turned as Exif orientation o says it is displayed
// (1 upright, 2 mirrored, 3 rotated 180°, 4 flipped, 5 transposed, 6 rotated
// 90° clockwise, 7 transversed, 8 rotated 90° counter-clockwise).
func orient(img *image.RGBA, o int) *image.RGBA {
	if o <= 1 || o > 8 {
		return img
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	dw, dh := w, h
	if o >= 5 {
		dw, dh = h, w
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		for x := 0; x < dw; x++ {
			var sx, sy int
			switch o {
			case 2:
				sx, sy = w-1-x, y
			case 3:
				sx, sy = w-1-x, h-1-y
			case 4:
				sx, sy = x, h-1-y
			case 5:
				sx, sy = y, x
			case 6:
				sx, sy = y, h-1-x
			case 7:
				sx, sy = w-1-y, h-1-x
			case 8:
				sx, sy = w-1-y, x
			}
			dst.SetRGBA(x, y, img.RGBAAt(b.Min.X+sx, b.Min.Y+sy))
		}
	}
	return dst
}
