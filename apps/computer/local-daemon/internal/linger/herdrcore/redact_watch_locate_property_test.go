package herdrcore

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"pgregory.net/rapid"
)

func genPropANSISequence(t *rapid.T, label string) string {
	switch rapid.IntRange(0, 6).Draw(t, label+"_kind") {
	case 0:
		// Standard CSI/SGR sequence: ESC [ params intermediates final
		param := rapid.SampledFrom([]string{"", "0", "31", "1;32;40", "?25", "38;5;196"}).Draw(t, label+"_csi_p")
		final := rapid.SampledFrom([]string{"m", "K", "H", "J", "h", "l"}).Draw(t, label+"_csi_f")
		return "\x1b[" + param + final
	case 1:
		// 8-bit C1 CSI (U+009B -> 0xC2 0x9B).
		param := rapid.SampledFrom([]string{"", "0", "31;1", "2"}).Draw(t, label+"_c1_p")
		final := rapid.SampledFrom([]string{"m", "K", "J"}).Draw(t, label+"_c1_f")
		return "\u009b" + param + final
	case 2:
		// OSC terminated by BEL (0x07).
		body := rapid.StringMatching(`[A-Za-z0-9;:/ _-]{0,16}`).Draw(t, label+"_osc_bel")
		return "\x1b]" + body + "\x07"
	case 3:
		// OSC/DCS/SOS/PM/APC terminated by ST (ESC \) or C1 ST (U+009C).
		intro := rapid.SampledFrom([]string{"]", "P", "X", "^", "_"}).Draw(t, label+"_str_in")
		body := rapid.StringMatching(`[A-Za-z0-9;:/ _-]{0,16}`).Draw(t, label+"_str_b")
		term := rapid.SampledFrom([]string{"\x1b\\", "\u009c"}).Draw(t, label+"_str_t")
		return "\x1b" + intro + body + term
	case 4:
		// G0-G3 character set designator.
		sel := rapid.SampledFrom([]string{"(", ")", "*", "+"}).Draw(t, label+"_cs_s")
		fin := rapid.SampledFrom([]string{"B", "0", "A"}).Draw(t, label+"_cs_f")
		return "\x1b" + sel + fin
	case 5:
		// 2-byte ESC sequence.
		return "\x1b" + rapid.SampledFrom([]string{"7", "8", "c", "D", "M", "="}).Draw(t, label+"_esc2")
	default:
		// Parameterless CSI.
		return "\x1b[m"
	}
}

func genPropSecretToken(t *rapid.T, label string) string {
	switch rapid.IntRange(0, 5).Draw(t, label+"_sec_kind") {
	case 0:
		return "sk-" + rapid.StringMatching(`[A-Za-z0-9]{24,36}`).Draw(t, label+"_sk")
	case 1:
		return "AKIA" + rapid.StringMatching(`[A-Z0-9]{16}`).Draw(t, label+"_akia")
	case 2:
		return "ghp_" + rapid.StringMatching(`[A-Za-z0-9]{24,32}`).Draw(t, label+"_ghp")
	case 3:
		return "glpat-" + rapid.StringMatching(`[A-Za-z0-9_-]{24,30}`).Draw(t, label+"_glpat")
	case 4:
		return "xoxb-" + rapid.StringMatching(`[A-Za-z0-9-]{16,28}`).Draw(t, label+"_xoxb")
	default:
		return "AIza" + rapid.StringMatching(`[A-Za-z0-9_-]{35}`).Draw(t, label+"_aiza")
	}
}

func propInterleaveANSI(t *rapid.T, token, label string) string {
	nSplits := rapid.IntRange(1, 4).Draw(t, label+"_splits")
	var b strings.Builder
	pos := 0
	for i := range nSplits {
		if pos >= len(token) {
			break
		}
		cut := rapid.IntRange(pos, len(token)).Draw(t, fmt.Sprintf("%s_cut_%d", label, i))
		b.WriteString(token[pos:cut])
		b.WriteString(genPropANSISequence(t, fmt.Sprintf("%s_ansi_%d", label, i)))
		pos = cut
	}
	b.WriteString(token[pos:])
	return b.String()
}

// Commit bb37a450b: herdrcore-ansi-strip-and-secret-redaction.
func TestPropertyStripANSIAndRedactSecretsbb37a450b(t *testing.T) {
	t.Run("stripANSI_idempotent_and_preserves_lines_after_unterminated_osc_dcs", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Part 1: Arbitrary mixed strings (including raw ESC and C1 CSI) must make stripANSI idempotent.
			var sb strings.Builder
			nParts := rapid.IntRange(0, 8).Draw(t, "n_parts")
			for i := range nParts {
				switch rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("pk_%d", i)) {
				case 0:
					sb.WriteString(genPropANSISequence(t, fmt.Sprintf("a_%d", i)))
				case 1:
					sb.WriteString(rapid.String().Draw(t, fmt.Sprintf("s_%d", i)))
				case 2:
					// Unterminated OSC/DCS/SOS/PM/APC sequence.
					intro := rapid.SampledFrom([]string{"]", "P", "X", "^", "_"}).Draw(t, fmt.Sprintf("u_%d", i))
					sb.WriteString("\x1b" + intro + rapid.StringMatching(`[a-z0-9;]{0,12}`).Draw(t, fmt.Sprintf("ub_%d", i)))
				default:
					sb.WriteString("\x1b")
				}
			}
			input := sb.String()
			once := stripANSI(input)
			twice := stripANSI(once)
			if once != twice {
				t.Fatalf("stripANSI not idempotent: input=%q once=%q twice=%q", input, once, twice)
			}

			// Part 2: Unterminated OSC/DCS/SOS/PM/APC followed by newline + safe text must preserve the next line.
			intro := rapid.SampledFrom([]string{"]", "P", "X", "^", "_"}).Draw(t, "unterm_intro")
			prefix := rapid.StringMatching(`[A-Za-z0-9 _-]{0,16}`).Draw(t, "prefix")
			garbage := rapid.StringMatching(`[A-Za-z0-9;:/ _-]{0,20}`).Draw(t, "garbage")
			afterLine := rapid.StringMatching(`[A-Za-z0-9 _.,:-]{1,24}`).Draw(t, "after_line")
			combined := prefix + "\x1b" + intro + garbage + "\n" + afterLine
			stripped := stripANSI(combined)
			want := prefix + "\n" + afterLine
			if stripped != want {
				t.Fatalf("unterminated OSC/DCS swallowed next line: got %q, want %q", stripped, want)
			}
		})
	})

	t.Run("secret_split_by_ansi_still_redacted_and_tail_bounded", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			secret := genPropSecretToken(t, "tok")
			obfuscated := propInterleaveANSI(t, secret, "obf")
			before := rapid.StringMatching(`[A-Za-z0-9 _-]{0,20}`).Draw(t, "before")
			after := rapid.StringMatching(`[A-Za-z0-9 _-]{0,20}`).Draw(t, "after")
			line := before + " " + obfuscated + " " + after

			redactedSecret := RedactSecrets(line)
			if strings.Contains(redactedSecret, secret) {
				t.Fatalf("RedactSecrets leaked ANSI-split secret %q in %q (raw=%q)", secret, redactedSecret, line)
			}

			redactedTail := Redact(line)
			if strings.Contains(redactedTail, secret) {
				t.Fatalf("Redact leaked ANSI-split secret %q in %q", secret, redactedTail)
			}
			if !utf8.ValidString(redactedTail) || len(redactedTail) > maxTailBytes {
				t.Fatalf("Redact output invalid UTF-8 or exceeded maxTailBytes: valid=%v len=%d",
					utf8.ValidString(redactedTail), len(redactedTail))
			}
		})
	})

	t.Run("redact_large_multibyte_output_utf8_and_bounded", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Build large valid UTF-8 multi-line text using ASCII and escaped non-ASCII runes.
			unit := rapid.SampledFrom([]string{
				"line with ascii text 0123456789\n",
				"multibyte \u00e9\u00fc\u4e2d\u6587\u3042\u03b1\n",
				"\x1b[31mcolored \u4e2d\u6587\x1b[0m line\n",
				"no-newline-\u4e2d\u6587-chunk-",
			}).Draw(t, "unit")
			reps := rapid.IntRange(1, 600).Draw(t, "reps")
			text := strings.Repeat(unit, reps)
			out := Redact(text)
			if len(out) > maxTailBytes {
				t.Fatalf("Redact len=%d exceeds maxTailBytes=%d", len(out), maxTailBytes)
			}
			if !utf8.ValidString(out) {
				t.Fatalf("Redact produced invalid UTF-8")
			}
		})
	})
}

// Commit bb37a450b: herdrcore-watch-event-title-secret-redaction.
func TestPropertyBuildEventRedactionAndBoundsbb37a450b(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		termSecret := genPropSecretToken(t, "term_title")
		statusTitleSecret := genPropSecretToken(t, "status_title")
		statusMsgSecret := genPropSecretToken(t, "status_msg")

		termTitleRaw := propInterleaveANSI(t, termSecret, "tt") + " " + strings.Repeat("\u4e2d", rapid.IntRange(0, 600).Draw(t, "tt_pad"))
		statusTitleRaw := ""
		if rapid.Bool().Draw(t, "has_status_title") {
			statusTitleRaw = propInterleaveANSI(t, statusTitleSecret, "st") + " " + strings.Repeat("\u00e9", rapid.IntRange(0, 600).Draw(t, "st_pad"))
		}
		statusMsgRaw := propInterleaveANSI(t, statusMsgSecret, "sm")

		kindStr := BlockedKindPermission
		progressVal := uint8(rapid.IntRange(0, 100).Draw(t, "prog"))
		status := &Status{
			App:      "claude",
			Kind:     &kindStr,
			Msg:      statusMsgRaw,
			Progress: &progressVal,
			State:    StatusBlocked,
			Title:    statusTitleRaw,
		}

		// Snapshot caller's original Status before buildEvent.
		origMsg := status.Msg
		origTitle := status.Title
		origKind := *status.Kind
		origProgress := *status.Progress

		cwdPad := "/" + strings.Repeat("a\u4e2d", rapid.IntRange(0, 2500).Draw(t, "cwd_pad"))
		terminal := Terminal{
			Address: "local:1",
			Cwd:     cwdPad,
			Title:   termTitleRaw,
			Status:  status,
			Turn:    rapid.Uint64Range(0, 100).Draw(t, "turn"),
		}
		if rapid.Bool().Draw(t, "with_fg") {
			terminal.Foreground = &Foreground{
				Name: "node",
				Cwd:  "/" + strings.Repeat("b\u00e9", rapid.IntRange(0, 2500).Draw(t, "fg_cwd_pad")),
			}
		}

		ev := buildEvent(EventBlocked, terminal)

		// Secrets must never survive in Event.Title, Event.Status.Title, or Event.Status.Msg.
		if strings.Contains(ev.Title, termSecret) || strings.Contains(ev.Title, statusTitleSecret) {
			t.Fatalf("Event.Title leaked secret: %q", ev.Title)
		}
		if ev.Status == nil {
			t.Fatal("Event.Status unexpectedly nil")
		}
		if strings.Contains(ev.Status.Title, statusTitleSecret) {
			t.Fatalf("Event.Status.Title leaked secret: %q", ev.Status.Title)
		}
		if strings.Contains(ev.Status.Msg, statusMsgSecret) {
			t.Fatalf("Event.Status.Msg leaked secret: %q", ev.Status.Msg)
		}

		// Rune bounds enforced.
		if utf8.RuneCountInString(ev.Title) > 500 {
			t.Fatalf("Event.Title rune count=%d > 500", utf8.RuneCountInString(ev.Title))
		}
		if utf8.RuneCountInString(ev.Cwd) > 4096 {
			t.Fatalf("Event.Cwd rune count=%d > 4096", utf8.RuneCountInString(ev.Cwd))
		}

		// Caller's Terminal.Status struct must NEVER be mutated, and pointers must be cloned.
		if terminal.Status.Msg != origMsg || terminal.Status.Title != origTitle ||
			*terminal.Status.Kind != origKind || *terminal.Status.Progress != origProgress {
			t.Fatalf("buildEvent mutated caller Terminal.Status")
		}
		if ev.Status == terminal.Status || ev.Status.Kind == terminal.Status.Kind || ev.Status.Progress == terminal.Status.Progress {
			t.Fatalf("buildEvent aliased caller Status pointers")
		}
		if cloneStatus(nil) != nil {
			t.Fatal("cloneStatus(nil) != nil")
		}
	})
}

// Commit 2a2764530: herdrcore-go-session-name-validation.
func TestPropertySessionNameAndSocketPath2a2764530(t *testing.T) {
	isValidSessionSpec := func(s string) bool {
		if len(s) < 1 || len(s) > 128 || s == "." || s == ".." || strings.HasPrefix(s, "-") {
			return false
		}
		if strings.ContainsAny(s, `/\`) {
			return false
		}
		for _, r := range s {
			if unicode.IsControl(r) {
				return false
			}
		}
		return true
	}

	rapid.Check(t, func(t *rapid.T) {
		var rawSession string
		switch rapid.IntRange(0, 8).Draw(t, "sess_case") {
		case 0:
			rawSession = rapid.StringMatching(`[A-Za-z0-9._][A-Za-z0-9._-]{0,30}`).Draw(t, "good")
		case 1:
			rawSession = rapid.SampledFrom([]string{"", ".", "..", "-", "--session", "-x", "  -flag  "}).Draw(t, "special")
		case 2:
			rawSession = "sess" + rapid.SampledFrom([]string{"/", "\\"}).Draw(t, "sep") + "sub"
		case 3:
			// Control runes (C0 and C1 control ranges).
			ctrl := rapid.SampledFrom([]rune{0x00, 0x07, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9b}).Draw(t, "ctrl")
			rawSession = "abc" + string(ctrl) + "def"
		case 4:
			// Length boundary 128 vs 129.
			n := rapid.IntRange(127, 131).Draw(t, "len_b")
			rawSession = strings.Repeat("s", n)
		case 5:
			// Valid non-ASCII Unicode (escaped).
			rawSession = "team-\u4e2d\u6587-\u00e9"
		case 6:
			// Whitespace-padded valid session name.
			rawSession = "  " + rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,16}`).Draw(t, "padded") + " \t"
		default:
			rawSession = rapid.String().Draw(t, "arb")
		}

		if got, want := isValidSessionName(rawSession), isValidSessionSpec(rawSession); got != want {
			t.Fatalf("isValidSessionName(%q) = %v, want %v", rawSession, got, want)
		}

		env := map[string]string{"HC_SESSION": rawSession}
		gotSession := SessionName(env)
		if !isValidSessionName(gotSession) {
			t.Fatalf("SessionName(%q) returned invalid session %q", rawSession, gotSession)
		}
		trimmed := strings.TrimSpace(rawSession)
		if isValidSessionSpec(trimmed) {
			if gotSession != trimmed {
				t.Fatalf("SessionName(%q) = %q, want %q", rawSession, gotSession, trimmed)
			}
		} else if gotSession != DefaultSession {
			t.Fatalf("SessionName(%q) = %q, want DefaultSession %q", rawSession, gotSession, DefaultSession)
		}

		// SocketPath must NEVER return a relative HC_SOCKET override.
		hcSocket := rapid.SampledFrom([]string{
			"", "relative.sock", "./hc.sock", "../escape.sock", "sub/dir/hc.sock",
			"/tmp/custom-hc.sock", "  /var/run/hc.sock  ",
		}).Draw(t, "hc_socket")
		xdgState := rapid.SampledFrom([]string{"", "relative-xdg", "/tmp/xdg-state"}).Draw(t, "xdg")
		homeDir := rapid.SampledFrom([]string{"", "relative-home", "/tmp/home-user"}).Draw(t, "home")

		sockEnv := map[string]string{
			"HC_SESSION":     rawSession,
			"HC_SOCKET":      hcSocket,
			"XDG_STATE_HOME": xdgState,
			"HOME":           homeDir,
		}
		gotSock := SocketPath(sockEnv)
		if gotSock != "" && !filepath.IsAbs(gotSock) {
			t.Fatalf("SocketPath(%+v) returned relative path %q", sockEnv, gotSock)
		}
		trimmedSock := strings.TrimSpace(hcSocket)
		if filepath.IsAbs(trimmedSock) {
			if gotSock != trimmedSock {
				t.Fatalf("SocketPath absolute HC_SOCKET = %q, want %q", gotSock, trimmedSock)
			}
		} else if trimmedSock != "" && gotSock == trimmedSock {
			t.Fatalf("SocketPath accepted relative HC_SOCKET %q", trimmedSock)
		}
	})
}
