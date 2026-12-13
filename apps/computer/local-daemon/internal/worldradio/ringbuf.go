package worldradio

import (
	"math"
	"sync"
)

const (
	// DefaultRingBufferMaxBytes caps volatile audio memory at 1 MiB (zero disk writes).
	DefaultRingBufferMaxBytes = 1024 * 1024
	// MaxRingBufferSeconds enforces the <=15 second sliding RAM retention cap.
	MaxRingBufferSeconds = 15.0
	// minBitrateRingBufferBytes avoids collapsing the ring buffer for tiny bitrates.
	minBitrateRingBufferBytes = 16 * 1024
)

// RingBuffer is a thread-safe, strictly volatile RAM-only circular audio
// buffer bounded by MaxBytes (default 1 MiB) and <=15 seconds when bitrate is
// known. It never writes to disk and explicitly zeroes its backing slice on
// ZeroAndReset.
type RingBuffer struct {
	mu       sync.Mutex
	data     []byte
	maxBytes int
	capLimit int
	head     int
	size     int
}

// NewRingBuffer allocates a volatile circular buffer with maxBytes capacity
// (clamped to DefaultRingBufferMaxBytes if <= 0 or > DefaultRingBufferMaxBytes).
func NewRingBuffer(maxBytes int) *RingBuffer {
	if maxBytes <= 0 || maxBytes > DefaultRingBufferMaxBytes {
		maxBytes = DefaultRingBufferMaxBytes
	}
	return &RingBuffer{
		data:     make([]byte, maxBytes),
		maxBytes: maxBytes,
		capLimit: maxBytes,
	}
}

// ConfigureBitrate adjusts the active sliding window to <= 15 seconds for
// bitrateKbps while never exceeding MaxBytes.
func (b *RingBuffer) ConfigureBitrate(bitrateKbps int) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if bitrateKbps <= 0 {
		b.capLimit = b.maxBytes
		return
	}
	// bytes = bitrateKbps * 1000 / 8 * 15 = bitrateKbps * 1875
	target := int(float64(bitrateKbps) * 1000.0 / 8.0 * MaxRingBufferSeconds)
	if target < minBitrateRingBufferBytes {
		target = minBitrateRingBufferBytes
	}
	if target > b.maxBytes {
		target = b.maxBytes
	}
	b.capLimit = target
	if b.size > b.capLimit {
		excess := b.size - b.capLimit
		b.head = (b.head + excess) % b.maxBytes
		b.size = b.capLimit
	}
}

// Write appends p into the circular buffer, overwriting the oldest bytes once
// the active limit is reached.
func (b *RingBuffer) Write(p []byte) (int, error) {
	if b == nil || len(p) == 0 {
		return len(p), nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	limit := b.capLimit
	if limit <= 0 || limit > b.maxBytes {
		limit = b.maxBytes
	}

	written := len(p)
	if len(p) >= limit {
		// Only the final `limit` bytes survive.
		p = p[len(p)-limit:]
		clear(b.data)
		copy(b.data, p)
		b.head = 0
		b.size = len(p)
		return written, nil
	}

	// Advance head if adding p exceeds limit.
	if overflow := b.size + len(p) - limit; overflow > 0 {
		b.head = (b.head + overflow) % b.maxBytes
		b.size -= overflow
	}

	tail := (b.head + b.size) % b.maxBytes
	firstPart := b.maxBytes - tail
	if firstPart >= len(p) {
		copy(b.data[tail:], p)
	} else {
		copy(b.data[tail:], p[:firstPart])
		copy(b.data[0:], p[firstPart:])
	}
	b.size += len(p)
	return written, nil
}

// Snapshot returns a newly allocated copy of the buffered bytes in
// chronological order (oldest to newest).
func (b *RingBuffer) Snapshot() []byte {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.size == 0 {
		return nil
	}
	out := make([]byte, b.size)
	firstPart := b.maxBytes - b.head
	if firstPart >= b.size {
		copy(out, b.data[b.head:b.head+b.size])
	} else {
		copy(out, b.data[b.head:])
		copy(out[firstPart:], b.data[:b.size-firstPart])
	}
	return out
}

// Len returns the current number of buffered bytes.
func (b *RingBuffer) Len() int {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.size
}

// DurationSeconds estimates the buffered audio duration in seconds for
// bitrateKbps, capped at MaxRingBufferSeconds (15.0s).
func (b *RingBuffer) DurationSeconds(bitrateKbps int) float64 {
	if b == nil || bitrateKbps <= 0 {
		return 0
	}
	b.mu.Lock()
	n := b.size
	b.mu.Unlock()
	if n == 0 {
		return 0
	}
	secs := (float64(n) * 8.0) / (float64(bitrateKbps) * 1000.0)
	if secs > MaxRingBufferSeconds {
		secs = MaxRingBufferSeconds
	}
	return math.Round(secs*100) / 100
}

// ZeroAndReset explicitly zeroes the entire backing memory slice and resets
// read/write cursors. Called on station switch, stop, air-gap trip, or close.
func (b *RingBuffer) ZeroAndReset() {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	clear(b.data)
	b.head = 0
	b.size = 0
}
