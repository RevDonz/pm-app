package attachments

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
)

// maxExifScan bounds how much of a JPEG is read looking for the Exif
// segment, which cameras put right after SOI (or after a JFIF APP0).
const maxExifScan = 256 << 10

// tagOrientation is the TIFF tag of the Exif orientation in IFD0.
const tagOrientation = 0x0112

// jpegOrientation returns the Exif orientation (1–8) of the JPEG read from
// r, or 1 (upright) when there is none or anything is malformed. It reads at
// most maxExifScan bytes and only the segments before the image data; every
// offset is bounds-checked, so hostile input yields 1, never a panic.
func jpegOrientation(r io.Reader) int {
	br := bufio.NewReader(io.LimitReader(r, maxExifScan))
	var soi [2]byte
	if _, err := io.ReadFull(br, soi[:]); err != nil || soi != [2]byte{0xFF, 0xD8} {
		return 1
	}
	for {
		b, err := br.ReadByte()
		if err != nil || b != 0xFF {
			return 1
		}
		m, err := br.ReadByte()
		for err == nil && m == 0xFF { // fill bytes
			m, err = br.ReadByte()
		}
		if err != nil {
			return 1
		}
		switch {
		case m == 0x01 || (m >= 0xD0 && m <= 0xD8): // standalone markers
			continue
		case m == 0xDA || m == 0xD9: // image data or end: no Exif before it
			return 1
		}
		var lb [2]byte
		if _, err := io.ReadFull(br, lb[:]); err != nil {
			return 1
		}
		n := int(binary.BigEndian.Uint16(lb[:]))
		if n < 2 {
			return 1
		}
		if m != 0xE1 { // not APP1
			if _, err := br.Discard(n - 2); err != nil {
				return 1
			}
			continue
		}
		seg := make([]byte, n-2) // at most 64 KiB
		if _, err := io.ReadFull(br, seg); err != nil {
			return 1
		}
		if tiff, ok := bytes.CutPrefix(seg, []byte("Exif\x00\x00")); ok {
			return tiffOrientation(tiff)
		}
		// Another APP1 (XMP): keep looking.
	}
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
