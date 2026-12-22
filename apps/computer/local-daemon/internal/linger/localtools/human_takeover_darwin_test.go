//go:build darwin

package localtools

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func TestRoundFourSharedWindowShareStopTaskIsolatesSameAppAndSharedWindow(t *testing.T) {
	// Case 1: Same app PID 42, different windows (A=501, B=502). Stopping B MUST keep A's watch intact.
	t.Run("sameAppDifferentWindows", func(t *testing.T) {
		m := newTestHumanTakeoverManager(t)
		h := m.humanTakeover
		w := newWindowShareWatcher("fixture", nil)
		m.windowShare = w
		m.operations = map[*operation]bool{}
		for i, id := range []string{"A", "B"} {
			op := &operation{manager: m, label: id}
			op.spec.ScopeID = id
			op.identity.OperationID = id
			op.ensureHumanTakeoverActive()
			defer op.releaseHumanTakeover()
			m.operations[op] = true
			wid := uint32(501 + i)
			m.recordComputerUseWindow(op, 42, "app.demo", "Demo", wid)
			w.watchedByTask[id] = map[uint32]watchedWindow{wid: {taskID: id, pid: 42, windowID: wid, bundleID: "app.demo"}}
		}
		w.rebuildWatchedLocked()

		p := h.KeepControl()
		if _, err := h.ResumeNowWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "device", PauseID: p.PauseID}); err != nil {
			t.Fatal(err)
		}
		if h.IsStoppedFor("A") || !h.IsStoppedFor("B") {
			t.Fatalf("expected only B stopped, got A=%v B=%v", h.IsStoppedFor("A"), h.IsStoppedFor("B"))
		}
		if len(w.watched) != 1 || len(w.watchedByTask["A"]) != 1 || w.watched[501].windowID != 501 {
			t.Fatalf("stopping B cleared A's shared window watch: watched=%+v watchedByTask=%+v", w.watched, w.watchedByTask)
		}
	})

	// Case 2: Same app PID 42, SAME window 501 shared by both A and B.
	// Window 501 MUST remain watched until the LAST task (A) stops.
	t.Run("sameWindowSharedByTwoTasks", func(t *testing.T) {
		m := newTestHumanTakeoverManager(t)
		h := m.humanTakeover
		w := newWindowShareWatcher("fixture", nil)
		m.windowShare = w
		m.operations = map[*operation]bool{}
		for _, id := range []string{"A", "B"} {
			op := &operation{manager: m, label: id}
			op.spec.ScopeID = id
			op.identity.OperationID = id
			op.ensureHumanTakeoverActive()
			defer op.releaseHumanTakeover()
			m.operations[op] = true
			m.recordComputerUseWindow(op, 42, "app.demo", "Demo", 501)
			w.watchedByTask[id] = map[uint32]watchedWindow{501: {taskID: id, pid: 42, windowID: 501, bundleID: "app.demo"}}
		}
		w.rebuildWatchedLocked()

		p := h.KeepControl()
		if _, err := h.ResumeNowWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "B", PauseID: p.PauseID}); err != nil {
			t.Fatal(err)
		}
		if len(w.watched) != 1 || w.watched[501].windowID != 501 {
			t.Fatalf("stopping B prematurely dropped shared window 501 while A is active: watched=%+v", w.watched)
		}

		p2 := h.KeepControl()
		if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p2.PauseID}); err != nil {
			t.Fatal(err)
		}
		if len(w.watched) != 0 {
			t.Fatalf("expected shared window 501 released after final task A stopped, got watched=%+v", w.watched)
		}
	})
}
