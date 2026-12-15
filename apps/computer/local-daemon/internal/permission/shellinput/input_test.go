package shellinput

import (
	"slices"
	"testing"
)

func TestParse(t *testing.T) {
	for _, tc := range []struct {
		command, input, cwd string
		want                []string
		valid               bool
	}{
		{"pwd", `{"command":"pwd","cmd":"pwd"}`, "", []string{"pwd"}, true},
		{"", `{"CommandLine":"cat notes.txt","working_directory":"docs"}`, "docs", []string{"cat notes.txt"}, true},
		{"pwd", `{"script":"other"}`, "", []string{"pwd", "other"}, false},
		{"pwd", `{"shell_command":7}`, "", []string{"pwd"}, false},
		{"", "plain text", "", []string{"plain text"}, false},
	} {
		commands, cwd, valid := Parse(tc.command, tc.input)
		if !slices.Equal(commands, tc.want) || cwd != tc.cwd || valid != tc.valid {
			t.Errorf("Parse(%q, %q) = %v, %q, %t", tc.command, tc.input, commands, cwd, valid)
		}
	}
}
