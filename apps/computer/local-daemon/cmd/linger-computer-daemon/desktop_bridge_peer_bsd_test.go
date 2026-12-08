//go:build darwin || freebsd || dragonfly

package main

import (
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestValidateDesktopPeerXucred(t *testing.T) {
	if err := validateDesktopPeerXucred(nil, 501); err == nil {
		t.Fatal("expected error for nil Xucred")
	}

	wrongVersion := &unix.Xucred{
		Version: desktopBridgeXucredVersion + 1,
		Uid:     501,
	}
	if err := validateDesktopPeerXucred(wrongVersion, 501); err == nil || !strings.Contains(err.Error(), "version") {
		t.Fatalf("expected version mismatch error, got %v", err)
	}

	wrongUID := &unix.Xucred{
		Version: desktopBridgeXucredVersion,
		Uid:     502,
	}
	if err := validateDesktopPeerXucred(wrongUID, 501); err == nil || !strings.Contains(err.Error(), "UID") {
		t.Fatalf("expected UID mismatch error, got %v", err)
	}

	// Ensure unsigned UID comparison does not wrap high uint32 values into negative ints.
	highUID := &unix.Xucred{
		Version: desktopBridgeXucredVersion,
		Uid:     ^uint32(0),
	}
	if err := validateDesktopPeerXucred(highUID, -1); err == nil {
		t.Fatal("expected error when comparing max uint32 UID against negative EUID")
	}

	valid := &unix.Xucred{
		Version: desktopBridgeXucredVersion,
		Uid:     501,
	}
	if err := validateDesktopPeerXucred(valid, 501); err != nil {
		t.Fatalf("expected valid Xucred to pass, got %v", err)
	}
}
