//go:build darwin

package webaccess

import (
	"bytes"
	"encoding/binary"
	"slices"
	"testing"
)

func buildDarwinProcArgs2(execPath string, args, env []string) []byte {
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.LittleEndian, int32(len(args)))
	buf.WriteString(execPath)
	buf.Write([]byte{0, 0, 0}) // NUL terminator + alignment padding
	for _, arg := range args {
		buf.WriteString(arg)
		buf.WriteByte(0)
	}
	for _, entry := range env {
		buf.WriteString(entry)
		buf.WriteByte(0)
	}
	return buf.Bytes()
}

func TestParseDarwinProcArgsAndMatchesAnonymousBrowserProfile(t *testing.T) {
	profileDir := "/tmp/linger-anon-123"
	flag := "--user-data-dir=" + profileDir

	rawMain := buildDarwinProcArgs2(
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		[]string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"--user-data-dir=" + profileDir,
			"--incognito",
		},
		[]string{"PATH=/usr/bin", "HOME=/Users/test"},
	)
	mainArgs := parseDarwinProcArgs(rawMain)
	wantArgs := []string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"--user-data-dir=" + profileDir,
		"--incognito",
	}
	if !slices.Equal(mainArgs, wantArgs) {
		t.Fatalf("parseDarwinProcArgs() = %q, want %q", mainArgs, wantArgs)
	}
	if !matchesAnonymousBrowserProfile(mainArgs, flag) {
		t.Fatalf("expected main browser process args %q to match %q", mainArgs, flag)
	}

	rawHelper := buildDarwinProcArgs2(
		"/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper",
		[]string{
			"Google Chrome Helper",
			"--type=renderer",
			"--user-data-dir=" + profileDir,
		},
		nil,
	)
	if matchesAnonymousBrowserProfile(parseDarwinProcArgs(rawHelper), flag) {
		t.Fatal("expected renderer helper process with --type= to be rejected")
	}

	rawEnvOnly := buildDarwinProcArgs2(
		"/usr/bin/env",
		[]string{"/usr/bin/env"},
		[]string{"EXTRA=--user-data-dir=" + profileDir},
	)
	if matchesAnonymousBrowserProfile(parseDarwinProcArgs(rawEnvOnly), flag) {
		t.Fatal("expected envp-only mention of profile flag to be ignored")
	}
}
