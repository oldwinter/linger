package clitools

import "testing"

func assertChildGone(t *testing.T, _ string) { t.Skip("POSIX process group") }
