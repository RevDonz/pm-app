package attachments

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
)

// tagOrientation is the TIFF tag of the Exif orientation in IFD0.
const tagOrientation = 0x0112

// jpegMeta is what the marker walk learns before the image data.
type jpegMeta struct {
	orientation int  // Exif orientation 1–8; 1 when absent or malformed
	progressive bool // a progressive frame (SOF2/6/10/14), or no frame header found
}

// jpegOrientation returns the Exif orientation (1–8) of the JPEG read from
// r, or 1 (upright) when there is none or anything is malformed.
func jpegOrientation(r io.Reader) int { return scanJPEG(r).orientation }

// scanJPEG walks the JPEG markers read from r up to the frame header (SOFn)
// and returns the Exif orientation of the first Exif APP1 segment and
// whether the frame is progressive. A progressive decode keeps every DCT
// coefficient (4 bytes per pixel per component) besides the image, so the
// decode budget needs to know. When no frame header is found before the
// data, the end or a malformed segment, progressive is true (the
// conservative answer). It reads at most MaxFileBytes; only APP1 segments
// (at most 64 KiB each) are held in memory, others are skipped, and every
// Exif offset is bounds-checked, so hostile input never panics.
func scanJPEG(r io.Reader) jpegMeta {
	meta := jpegMeta{orientation: 1, progressive: true}
	exifSeen := false
	br := bufio.NewReader(io.LimitReader(r, MaxFileBytes+1))
	var soi [2]byte
	if _, err := io.ReadFull(br, soi[:]); err != nil || soi != [2]byte{0xFF, 0xD8} {
		return meta
	}
	for {
		b, err := br.ReadByte()
		if err != nil || b != 0xFF {
			return meta
		}
		m, err := br.ReadByte()
		for err == nil && m == 0xFF { // fill bytes
			m, err = br.ReadByte()
		}
		if err != nil {
			return meta
		}
		switch {
		case m == 0x01 || (m >= 0xD0 && m <= 0xD8): // standalone markers
			continue
		case m == 0xDA || m == 0xD9: // image data or end before any frame header
			return meta
		}
		var lb [2]byte
		if _, err := io.ReadFull(br, lb[:]); err != nil {
			return meta
		}
		n := int(binary.BigEndian.Uint16(lb[:]))
		if n < 2 {
			return meta
		}
		if isSOF(m) {
			meta.progressive = m == 0xC2 || m == 0xC6 || m == 0xCA || m == 0xCE
			return meta // Exif comes before the frame header
		}
		if m != 0xE1 || exifSeen { // only the first Exif APP1 is read
			if _, err := br.Discard(n - 2); err != nil {
				return meta
			}
			continue
		}
		seg := make([]byte, n-2) // at most 64 KiB
		if _, err := io.ReadFull(br, seg); err != nil {
			return meta
		}
		if tiff, ok := bytes.CutPrefix(seg, []byte("Exif\x00\x00")); ok {
			exifSeen = true
			meta.orientation = tiffOrientation(tiff)
		}
		// Another APP1 (XMP): keep looking.
	}
}

// isSOF reports a start-of-frame marker: C0–CF except DHT (C4), JPG (C8)
// and DAC (CC).
func isSOF(m byte) bool {
	return m >= 0xC0 && m <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC
}

// tiffOrientation reads the orientation entry of IFD0 of a TIFF header.
func tiffOrientation(t []byte) int {
	if len(t) < 8 {
		return 1
	}
	var bo binary.ByteOrder
	switch string(t[:2]) {
	case "II":
		bo = binary.LittleEndian
	case "MM":
		bo = binary.BigEndian
	default:
		return 1
	}
	if bo.Uint16(t[2:4]) != 42 {
		return 1
	}
	off := uint64(bo.Uint32(t[4:8]))
	if off < 8 || off+2 > uint64(len(t)) {
		return 1
	}
	count := int(bo.Uint16(t[off : off+2]))
	p := int(off) + 2
	for i := 0; i < count; i++ {
		e := p + 12*i
		if e+12 > len(t) {
			return 1
		}
		if bo.Uint16(t[e:e+2]) != tagOrientation {
			continue
		}
		// SHORT, one value, stored in the first two bytes of the value field.
		if bo.Uint16(t[e+2:e+4]) != 3 || bo.Uint32(t[e+4:e+8]) != 1 {
			return 1
		}
		v := int(bo.Uint16(t[e+8 : e+10]))
		if v < 1 || v > 8 {
			return 1
		}
		return v
	}
	return 1
}
