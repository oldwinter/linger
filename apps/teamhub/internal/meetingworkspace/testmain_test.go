package meetingworkspace

import (
	"os"
	"testing"

	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

var meetingWorkspacePostgresSuite testdb.Suite

func TestMain(m *testing.M) {
	os.Exit(meetingWorkspacePostgresSuite.Run(m))
}
