package process

import "sync"

var (
	cachedHostRAMOnce  sync.Once
	cachedHostRAMBytes int64
)

// HostPhysicalRAMBytes returns total physical RAM in bytes using zero-fork OS
// calls, cached after first read. Returns 0 when unavailable.
func HostPhysicalRAMBytes() int64 {
	cachedHostRAMOnce.Do(func() {
		cachedHostRAMBytes = readHostPhysicalRAMBytes()
	})
	return cachedHostRAMBytes
}
