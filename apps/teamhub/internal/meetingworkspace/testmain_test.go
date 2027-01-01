package meetingworkspace

import (
	"os"
	"sync"
	"testing"

	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

var (
	meetingWorkspacePostgresSuite testdb.Suite
	testMainCleanupsMu            sync.Mutex
	testMainCleanups              []func()
)

// RegisterTestMainCleanupForTest registers a package cleanup hook executed
// after meetingWorkspacePostgresSuite.Run finishes.
func RegisterTestMainCleanupForTest(fn func()) {
	testMainCleanupsMu.Lock()
	testMainCleanups = append(testMainCleanups, fn)
	testMainCleanupsMu.Unlock()
}

func TestMain(m *testing.M) {
	code := meetingWorkspacePostgresSuite.Run(m)
	testMainCleanupsMu.Lock()
	cleanups := append([]func(){}, testMainCleanups...)
	testMainCleanupsMu.Unlock()
	for i := len(cleanups) - 1; i >= 0; i-- {
		cleanups[i]()
	}
	os.Exit(code)
}
