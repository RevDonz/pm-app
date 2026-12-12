package attachments

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif" // registered for image.Decode/DecodeConfig
	"image/jpeg"
	_ "image/png"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"golang.org/x/sync/semaphore"

	"pmapp/internal/storage"
)

// decodeSem holds the bytes of the full decodes running in the process,
// at most DecodeBudget.
var decodeSem = semaphore.NewWeighted(DecodeBudget)

// decodeWait is DecodeWait; tests shorten it.
var decodeWait = DecodeWait

// decodesStarted counts full decodes begun (tests check a skip).
var decodesStarted atomic.Int64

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
// a previewable image within MaxPixels whose estimated decode memory
// (decodeCost) fits DecodeBudget, decodes it holding that many bytes of the
// decode semaphore and renders its thumbnail. Ordinary failures (not an
// image, too many pixels, over the budget, no room within decodeWait, a
// decode error) leave the attachment plain with a nil error. The size is set
// whenever the header was read and is within MaxPixels. A panic anywhere
// (header, Exif, decode, scaling) is returned as an error: the caller
// removes the blob and refuses the upload.
func inspect(ctx context.Context, st storage.Store, key, contentType string) (pv preview, err error) {
	defer func() {
		if p := recover(); p != nil {
			pv, err = preview{}, fmt.Errorf("attachments: inspect panic: %v", p)
		}
	}()
	if !previewable[contentType] {
		return preview{}, nil
	}
	f, err := st.Open(ctx, key)
	if err != nil {
		slog.Warn("attachments: open for preview", "err", err)
		return preview{}, nil
	}
	defer f.Close()
	cfg, format, err := image.DecodeConfig(f)
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > MaxPixels {
		return preview{}, nil
	}
	var progressive, interlaced bool
	webp := webpLossy
	orientation := 1
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return preview{}, nil
	}
	switch format {
	case "jpeg":
		m := scanJPEG(f)
		orientation, progressive = m.orientation, m.progressive
	case "png":
		interlaced = pngInterlaced(f)
	case "webp":
		webp = webpKindOf(f)
	}
	w, h := int32(cfg.Width), int32(cfg.Height) //nolint:gosec // ≤ MaxPixels
	if orientation >= 5 {
		w, h = h, w
	}
	out := preview{width: &w, height: &h}

	cost := decodeCost(cfg, format, progressive, interlaced, webp)
	if cost > DecodeBudget {
		slog.Info("attachments: image too costly to decode, stored without preview", "format", format, "bytes", cost)
		return out, nil
	}
	if !acquireDecode(ctx, cost) {
		slog.Info("attachments: no decode budget in time, stored without preview")
		return out, nil
	}
	defer decodeSem.Release(cost)
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return out, nil
	}
	thumb, err := renderThumb(f, orientation)
	if err != nil {
		slog.Info("attachments: no preview", "content_type", contentType, "err", err)
		return out, nil
	}
	out.thumb = thumb
	return out, nil
}

// decodeCost estimates the peak bytes a full decode of an image holds: the
// decoded pixels (bytesPerPixel of its color model), plus for a progressive
// JPEG the DCT coefficients the decoder keeps for every block of every
// component (int32 per sample: 4 bytes per pixel per component), and twice
// the pixels for an interlaced PNG (the passes and the final image). The
// thumbnail's few MB are left out.
//
// Two cases hold more than the result: a baseline CMYK JPEG (applyBlack keeps
// the four decoded planes next to the CMYK image: ≈ 8 bytes per pixel, plus
// the coefficients when progressive) and a lossless WebP that declares
// transforms (color indexing keeps the index image and the expanded one:
// ≈ 8 bytes per pixel; the bitstream's later transforms cannot be read
// without decoding it, so any transform counts). webp says which.
func decodeCost(cfg image.Config, format string, progressive, interlaced bool, webp webpKind) int64 {
	px := int64(cfg.Width) * int64(cfg.Height)
	bpp := bytesPerPixel(cfg.ColorModel)
	switch {
	case format == "jpeg" && cfg.ColorModel == color.CMYKModel:
		bpp = 8
	case format == "webp" && webp == webpTransformed:
		bpp = 8 // whatever DecodeConfig reports: a VP8X wrapper hides the VP8L image behind a YCbCr config
	case format == "webp" && webp == webpLossless:
		bpp = 4
	}
	cost := px * bpp
	if format == "jpeg" && progressive {
		cost += px * 4 * components(cfg.ColorModel)
	}
	if format == "png" && interlaced {
		cost *= 2
	}
	return cost
}

// bytesPerPixel is the size of one decoded pixel in model m; unknown models
// count as 4 (RGBA).
func bytesPerPixel(m color.Model) int64 {
	if _, ok := m.(color.Palette); ok { // first: a Palette is not comparable
		return 1
	}
	switch m {
	case color.GrayModel, color.AlphaModel:
		return 1
	case color.Gray16Model, color.Alpha16Model:
		return 2
	case color.YCbCrModel:
		return 3
	case color.CMYKModel, color.NYCbCrAModel:
		return 4
	case color.RGBA64Model, color.NRGBA64Model:
		return 8
	}
	return 4
}

// components is the number of JPEG components of model m.
func components(m color.Model) int64 {
	if _, ok := m.(color.Palette); ok {
		return 1
	}
	switch m {
	case color.GrayModel:
		return 1
	case color.CMYKModel:
		return 4
	}
	return 3
}

// webpKind classifies a WebP by what its full decode holds.
type webpKind int

const (
	// webpLossy is VP8 (YCbCr, plus an alpha plane): the config's model is right.
	webpLossy webpKind = iota
	// webpLossless is VP8L without transforms: the NRGBA result, 4 B/px.
	webpLossless
	// webpTransformed is VP8L declaring a transform (color indexing keeps
	// the index image next to the expanded one): ≈ 8 B/px.
	webpTransformed
)

// webpKindOf walks the RIFF chunks to the image chunk. DecodeConfig is not
// trusted for this: for a VP8X file it answers YCbCr/NYCbCrA without looking
// at the VP8L chunk inside, while the decode yields NRGBA. For VP8L it reads
// the first bit after the header (a transform follows); later transforms
// cannot be read without decoding, so any transform counts. A file it
// cannot parse answers webpTransformed, the conservative side.
func webpKindOf(r io.ReadSeeker) webpKind {
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return webpTransformed
	}
	var riff [12]byte
	if _, err := io.ReadFull(r, riff[:]); err != nil || string(riff[:4]) != "RIFF" || string(riff[8:]) != "WEBP" {
		return webpTransformed
	}
	for range 16 { // a handful of chunks (VP8X, ICCP, ALPH...) precede the image
		var ch [8]byte
		if _, err := io.ReadFull(r, ch[:]); err != nil {
			return webpTransformed
		}
		size := int64(binary.LittleEndian.Uint32(ch[4:]))
		switch string(ch[:4]) {
		case "VP8 ":
			return webpLossy
		case "VP8L":
			var b [6]byte
			if _, err := io.ReadFull(r, b[:]); err != nil || b[0] != 0x2f {
				return webpTransformed
			}
			if b[5]&1 != 0 {
				return webpTransformed
			}
			return webpLossless
		}
		if _, err := r.Seek(size+size&1, io.SeekCurrent); err != nil {
			return webpTransformed
		}
	}
	return webpTransformed
}

// pngInterlaced reads the interlace method of a PNG's IHDR (signature 8,
// length 4, type 4, then width, height, depth, colour type, compression,
// filter, interlace).
func pngInterlaced(r io.Reader) bool {
	var hdr [29]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return true // unknown: the conservative answer
	}
	return hdr[28] != 0
}

// ReserveMemory takes n bytes of the decode budget (DecodeBudget, shared
// with image previews) for another memory-heavy job, the CSV import (spec
// §5.10.1), waiting at most wait. ok is false when there was no room in
// time; otherwise release returns the bytes and must be called once.
func ReserveMemory(ctx context.Context, n int64, wait time.Duration) (release func(), ok bool) {
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	if n > DecodeBudget || decodeSem.Acquire(ctx, n) != nil {
		return func() {}, false
	}
	var once sync.Once
	return func() { once.Do(func() { decodeSem.Release(n) }) }, true
}

// acquireDecode takes n bytes of the decode budget, waiting at most
// decodeWait.
func acquireDecode(ctx context.Context, n int64) bool {
	ctx, cancel := context.WithTimeout(ctx, decodeWait)
	defer cancel()
	return decodeSem.Acquire(ctx, n) == nil
}

// renderThumb decodes the image (the first frame of a GIF) and returns its
// JPEG thumbnail: longest side at most ThumbMaxSide (never scaled up), on
// white (JPEG has no alpha), turned by the Exif orientation. inspect
// recovers a panic.
func renderThumb(r io.Reader, orientation int) ([]byte, error) {
	decodesStarted.Add(1)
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
