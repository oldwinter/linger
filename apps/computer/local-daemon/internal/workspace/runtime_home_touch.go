package workspace

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

func touchRuntimeHome(homePath string) {
	if homePath == "" {
		return
	}
	beginRuntimeHomeTouch(homePath)
	defer endRuntimeHomeTouch(homePath)
	now := time.Now()
	_ = os.Chtimes(homePath, now, now)
}

// runtimeHomeTouches counts in-flight Chtimes against a managed home. Close
// and TempDir removal can otherwise race a parked resident's lease release,
// which touches the home after the caller has already returned.
var (
	runtimeHomeTouchMu sync.Mutex
	runtimeHomeTouches = map[string]*runtimeHomeTouch{}
)

type runtimeHomeTouch struct {
	n    int
	done chan struct{}
}

func beginRuntimeHomeTouch(homePath string) {
	runtimeHomeTouchMu.Lock()
	touch := runtimeHomeTouches[homePath]
	if touch == nil {
		touch = &runtimeHomeTouch{}
		runtimeHomeTouches[homePath] = touch
	}
	if touch.n == 0 && touch.done != nil {
		touch.done = nil
	}
	touch.n++
	runtimeHomeTouchMu.Unlock()
}

func endRuntimeHomeTouch(homePath string) {
	runtimeHomeTouchMu.Lock()
	touch := runtimeHomeTouches[homePath]
	if touch == nil || touch.n == 0 {
		runtimeHomeTouchMu.Unlock()
		return
	}
	touch.n--
	if touch.n == 0 {
		if touch.done != nil {
			close(touch.done)
			touch.done = nil
		}
		delete(runtimeHomeTouches, homePath)
	}
	runtimeHomeTouchMu.Unlock()
}

// WaitRuntimeHomeIdle blocks until every in-flight touch of homePath that
// started before the call has finished. A touch that starts later does not
// extend the wait. An empty path returns immediately.
func WaitRuntimeHomeIdle(homePath string) {
	homePath = strings.TrimSpace(homePath)
	if homePath == "" {
		return
	}
	homePath = filepath.Clean(homePath)
	runtimeHomeTouchMu.Lock()
	touch := runtimeHomeTouches[homePath]
	if touch == nil || touch.n == 0 {
		runtimeHomeTouchMu.Unlock()
		return
	}
	if touch.done == nil {
		touch.done = make(chan struct{})
	}
	done := touch.done
	runtimeHomeTouchMu.Unlock()
	<-done
}
