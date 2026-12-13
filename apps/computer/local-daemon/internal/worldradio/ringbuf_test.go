package worldradio

import (
	"bytes"
	"sync"
	"testing"
)

func TestRingBufferWraparoundAndZeroAndReset(t *testing.T) {
	rb := NewRingBuffer(10)
	_, _ = rb.Write([]byte("123456"))
	if got := string(rb.Snapshot()); got != "123456" {
		t.Fatalf("snapshot = %q, want 123456", got)
	}
	_, _ = rb.Write([]byte("7890abcd"))
	if got := string(rb.Snapshot()); got != "567890abcd" {
		t.Fatalf("wrapped snapshot = %q, want 567890abcd", got)
	}
	// Oversized write keeps only the final MaxBytes bytes.
	_, _ = rb.Write([]byte("0123456789XYZ"))
	if got := string(rb.Snapshot()); got != "3456789XYZ" {
		t.Fatalf("oversized write snapshot = %q, want 3456789XYZ", got)
	}

	rb.ZeroAndReset()
	if rb.Len() != 0 || len(rb.Snapshot()) != 0 {
		t.Fatalf("expected empty buffer after ZeroAndReset, len=%d", rb.Len())
	}
	for i, b := range rb.data {
		if b != 0 {
			t.Fatalf("backing memory byte %d was not zeroed: %d", i, b)
		}
	}
}

func TestRingBufferBitrate15SecondCapAndConcurrency(t *testing.T) {
	rb := NewRingBuffer(DefaultRingBufferMaxBytes)
	rb.ConfigureBitrate(128) // 128 kbps * 15s = 240,000 bytes
	chunk := bytes.Repeat([]byte{0x5a}, 60_000)
	for range 6 {
		_, _ = rb.Write(chunk)
	}
	if rb.Len() != 240_000 {
		t.Fatalf("len = %d, want 240000 (15s at 128 kbps)", rb.Len())
	}
	if dur := rb.DurationSeconds(128); dur != 15.0 {
		t.Fatalf("DurationSeconds(128) = %v, want 15.0", dur)
	}

	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				_, _ = rb.Write([]byte("audio-frame-bytes"))
				_ = rb.Snapshot()
				_ = rb.DurationSeconds(128)
			}
		}()
	}
	rb.ZeroAndReset()
	wg.Wait()
}
