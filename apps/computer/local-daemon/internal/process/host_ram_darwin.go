//go:build darwin

package process

import (
	"encoding/binary"
	"math"

	"golang.org/x/sys/unix"
)

func readHostPhysicalRAMBytes() int64 {
	raw, err := unix.SysctlRaw("hw.memsize")
	if err != nil {
		return 0
	}
	var v uint64
	switch len(raw) {
	case 8:
		v = binary.LittleEndian.Uint64(raw)
	case 4:
		v = uint64(binary.LittleEndian.Uint32(raw))
	default:
		return 0
	}
	if v == 0 || v > math.MaxInt64 {
		return 0
	}
	return int64(v)
}
