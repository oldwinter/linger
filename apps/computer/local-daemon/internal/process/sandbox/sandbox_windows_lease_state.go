//go:build windows

package sandbox

import (
	"errors"
	"fmt"

	"golang.org/x/sys/windows"
)

type windowsSealLease struct {
	key       windowsSealKey
	fileID    windowsFileIdentity
	hasFileID bool
	path      string
	normPath  string
	isDir     bool
	mode      windowsSealMode
}

type windowsSealedState struct {
	refCount             int
	readOnlyRefs         int
	parentPinRefs        int
	appliedMode          windowsSealMode
	pendingRestore       bool
	deferredByAncestor   bool
	awaitingPeerAncestor bool
	reconcilingReadOnly  bool
	origSDDL             string
	wasProtected         bool
	readOnlySDDL         string
	parentPinSDDL        string
	isDir                bool
	fileID               windowsFileIdentity
	hasFileID            bool
	path                 string
	normPath             string
	aliases              map[string]struct{}
	pinHandle            windows.Handle
	journalDir           string
	journalEntryID       string
	journalOwner         windowsACLLeaseJournalOwner
}

func (s *windowsSealedState) effectiveReadOnlyRefs() int {
	if s.readOnlyRefs > 0 {
		return s.readOnlyRefs
	}
	if s.readOnlyRefs == 0 && s.parentPinRefs == 0 && s.refCount > 0 {
		return s.refCount
	}
	return 0
}

func (s *windowsSealedState) desiredMode() windowsSealMode {
	if s.effectiveReadOnlyRefs() > 0 {
		return windowsSealModeReadOnly
	}
	if s.parentPinRefs > 0 {
		return windowsSealModeParentPin
	}
	return windowsSealModeNone
}

func (s *windowsSealedState) effectiveAppliedMode() windowsSealMode {
	if s.appliedMode != windowsSealModeNone {
		return s.appliedMode
	}
	if s.refCount > 0 || s.pendingRestore || s.deferredByAncestor {
		return windowsSealModeReadOnly
	}
	return windowsSealModeNone
}

func (s *windowsSealedState) blocksDescendants() bool {
	if !s.isDir {
		return false
	}
	if s.effectiveReadOnlyRefs() > 0 || s.awaitingPeerAncestor || s.reconcilingReadOnly {
		return true
	}
	return (s.pendingRestore || s.deferredByAncestor) && s.effectiveAppliedMode() == windowsSealModeReadOnly
}

func (s *windowsSealedState) addRef(mode windowsSealMode) {
	switch mode {
	case windowsSealModeParentPin:
		s.parentPinRefs++
	default:
		s.readOnlyRefs++
	}
	s.refCount = s.readOnlyRefs + s.parentPinRefs
}

func (s *windowsSealedState) releaseRef(mode windowsSealMode) bool {
	switch mode {
	case windowsSealModeParentPin:
		if s.parentPinRefs <= 0 {
			return false
		}
		s.parentPinRefs--
	default:
		if s.readOnlyRefs > 0 {
			s.readOnlyRefs--
		} else if s.parentPinRefs == 0 && s.refCount > 0 {
			s.refCount--
			return true
		} else {
			return false
		}
	}
	s.refCount = s.readOnlyRefs + s.parentPinRefs
	return true
}

func (s *windowsSealedState) transitionTarget(desired windowsSealMode) (sddl string, protected bool, err error) {
	switch desired {
	case windowsSealModeNone:
		return s.origSDDL, s.wasProtected, nil
	case windowsSealModeParentPin:
		if s.parentPinSDDL == "" {
			return "", false, errors.New("missing precomputed parent-pin SDDL for directory")
		}
		return s.parentPinSDDL, true, nil
	default:
		return "", false, fmt.Errorf("unexpected downgrade target mode %d", desired)
	}
}

func (s *windowsSealedState) closePinHandle() {
	if s == nil || s.pinHandle == 0 || s.pinHandle == windows.InvalidHandle {
		return
	}
	_ = windows.CloseHandle(s.pinHandle)
	s.pinHandle = 0
}
