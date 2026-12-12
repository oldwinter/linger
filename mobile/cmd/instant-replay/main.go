// Command instant-replay runs a sanitized finding through this checkout's
// compiled mobile projection. It never starts the application or opens a host.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"runtime/debug"

	"github.com/oldwinter/linger/mobile/internal/state"
)

type receipt struct {
	ID        string           `json:"id"`
	Input     state.ReplayCase `json:"input"`
	Candidate state.ReplayRun  `json:"candidate"`
}

func execute(reader io.Reader, writer io.Writer, version string) error {
	raw, err := io.ReadAll(io.LimitReader(reader, 32769))
	if err != nil || len(raw) > 32768 {
		return errors.New("invalid finding size")
	}
	var finding struct {
		Replay struct {
			ID    string          `json:"id"`
			Input json.RawMessage `json:"input"`
		} `json:"replay"`
	}
	if json.Unmarshal(raw, &finding) != nil || !regexp.MustCompile("^[0-9a-f]{32}$").MatchString(finding.Replay.ID) {
		return errors.New("invalid replay finding")
	}
	out := receipt{ID: finding.Replay.ID}
	dec := json.NewDecoder(bytes.NewReader(finding.Replay.Input))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out.Input); err != nil {
		return errors.New("invalid replay input")
	}
	out.Candidate, err = state.ReplayRoomMessages(out.Input, version)
	if err != nil {
		return err
	}
	return json.NewEncoder(writer).Encode(out)
}

func main() {
	info, _ := debug.ReadBuildInfo()
	version, dirty := "", false
	for _, setting := range info.Settings {
		switch setting.Key {
		case "vcs.revision":
			version = setting.Value
		case "vcs.modified":
			dirty = setting.Value == "true"
		}
	}
	if version == "" || dirty {
		fmt.Fprintln(os.Stderr, "Build in a clean candidate checkout with go build -buildvcs=true.")
		os.Exit(1)
	}
	if err := execute(os.Stdin, os.Stdout, version); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
