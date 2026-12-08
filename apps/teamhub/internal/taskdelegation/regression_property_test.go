package taskdelegation

import (
	"context"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"pgregory.net/rapid"
)

func drawValidInvocationID(t *rapid.T, name string) string {
	return "agent-invocation-sha256:" + rapid.StringMatching(`[a-f0-9]{64}`).Draw(t, name)
}

func drawValidActorID(t *rapid.T, name string) string {
	for {
		id := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`).Draw(t, name)
		if id != "self" {
			return id
		}
	}
}

// Regression commits: 6d5838d80
func TestPropertyDispatchInputAndSelfTargetValidation(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		var invID string
		switch rapid.IntRange(0, 3).Draw(t, "invKind") {
		case 0:
			invID = drawValidInvocationID(t, "validInv")
		case 1:
			invID = "agent-invocation-sha256:" + rapid.StringMatching(`[A-F0-9]{64}`).Draw(t, "upperInv")
		case 2:
			invID = "agent-invocation-sha256:" + rapid.StringMatching(`[a-f0-9]{0,63}`).Draw(t, "shortInv")
		default:
			invID = rapid.StringN(0, 90, 90).Draw(t, "arbInv")
		}

		var agentID string
		switch rapid.IntRange(0, 4).Draw(t, "agentKind") {
		case 0:
			padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "selfPadL")
			padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, "selfPadR")
			agentID = padL + "self" + padR
		case 1:
			pad := rapid.SampledFrom([]string{"", " "}).Draw(t, "validAgentPad")
			agentID = pad + drawValidActorID(t, "validAgent") + pad
		case 2:
			agentID = rapid.SampledFrom([]string{"", "   ", "-leading", "_leading", "a/b", "a:b", "a b", "actor\x00x"}).Draw(t, "badAgentSym")
		case 3:
			agentID = "a" + strings.Repeat("b", rapid.IntRange(64, 90).Draw(t, "overAgentLen"))
		default:
			agentID = rapid.StringN(0, 80, 80).Draw(t, "arbAgent")
		}

		var content string
		switch rapid.IntRange(0, 3).Draw(t, "contentKind") {
		case 0:
			content = rapid.SampledFrom([]string{"", " ", "\t\r\n"}).Draw(t, "blankContent")
		case 1:
			content = rapid.StringMatching(`[A-Za-z0-9 ]{1,60}`).Draw(t, "normalContent")
		case 2:
			// Multi-byte UTF-8 near the 20000-rune boundary.
			n := rapid.IntRange(19995, 20005).Draw(t, "boundaryContentRunes")
			content = strings.Repeat("\u4e2d", n)
		default:
			content = "  " + rapid.StringMatching(`[a-z]{1,20}`).Draw(t, "paddedContent") + "  "
		}

		var mode string
		switch rapid.IntRange(0, 3).Draw(t, "modeKind") {
		case 0:
			mode = rapid.SampledFrom([]string{"", "   "}).Draw(t, "emptyMode")
		case 1:
			mode = rapid.SampledFrom([]string{DispatchModeDirect, " direct ", DispatchModeTask, "\ttask\n"}).Draw(t, "validMode")
		default:
			mode = rapid.SampledFrom([]string{"DIRECT", "Task", "async", "self", "room", "invalid"}).Draw(t, "badMode")
		}

		var name string
		switch rapid.IntRange(0, 3).Draw(t, "nameKind") {
		case 0:
			name = ""
		case 1:
			name = rapid.StringMatching(`[A-Za-z0-9 ]{1,50}`).Draw(t, "normalName")
		case 2:
			// Multi-byte UTF-8 near the 120-rune boundary.
			n := rapid.IntRange(118, 125).Draw(t, "boundaryNameRunes")
			name = strings.Repeat("\u4e2d", n)
		default:
			name = "  " + strings.Repeat("n", rapid.IntRange(121, 140).Draw(t, "longName")) + "  "
		}

		input := DispatchInput{
			InvocationID: invID,
			AgentID:      agentID,
			Content:      content,
			Mode:         mode,
			Name:         name,
		}

		trimmedAgent := strings.TrimSpace(agentID)
		trimmedContent := strings.TrimSpace(content)
		trimmedMode := strings.TrimSpace(mode)
		if trimmedMode == "" {
			trimmedMode = DispatchModeDirect
		}
		trimmedName := strings.TrimSpace(name)

		wantValid := invocationPattern.MatchString(invID) &&
			trimmedAgent != "self" &&
			actorIDPattern.MatchString(trimmedAgent) &&
			trimmedContent != "" &&
			utf8.RuneCountInString(trimmedContent) <= 20000 &&
			(trimmedMode == DispatchModeDirect || trimmedMode == DispatchModeTask) &&
			utf8.RuneCountInString(trimmedName) <= 120

		res, err := (*Service)(nil).Dispatch(context.Background(), "token-unused", input)
		if !wantValid {
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("Dispatch(invalid input) err=%v, want ErrInvalid (inv=%q agent=%q mode=%q contentRunes=%d nameRunes=%d)",
					err, invID, agentID, mode, utf8.RuneCountInString(trimmedContent), utf8.RuneCountInString(trimmedName))
			}
			if res != (DispatchResult{}) {
				t.Fatalf("Dispatch(invalid) returned non-zero result: %+v", res)
			}
		} else {
			if !errors.Is(err, ErrUnavailable) {
				t.Fatalf("Dispatch(valid input on nil service) err=%v, want ErrUnavailable", err)
			}
		}
	})
}

var errSpyTxTouched = errors.New("spy tx touched")

type spyErrRow struct{ err error }

func (r spyErrRow) Scan(...any) error { return r.err }

type spyTx struct {
	pgx.Tx
	calls int
}

func (s *spyTx) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	s.calls++
	return pgconn.CommandTag{}, errSpyTxTouched
}

func (s *spyTx) Query(context.Context, string, ...any) (pgx.Rows, error) {
	s.calls++
	return nil, errSpyTxTouched
}

func (s *spyTx) QueryRow(context.Context, string, ...any) pgx.Row {
	s.calls++
	return spyErrRow{err: errSpyTxTouched}
}

// Regression commits: 6d5838d80
func TestPropertyStartForAgentInTxAssigneeIDValidation(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		callerActorID := drawValidActorID(t, "callerActorID")
		auth := agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_prop",
				AgentActorID:   callerActorID,
				AgentID:        "agent_mgmt_1",
				SponsorActorID: "actor_sponsor_1",
			},
			Target: agentauth.Target{Kind: "room", ID: "room_origin_1"},
			RoomID: "room_origin_1",
		}

		name := rapid.StringMatching(`[A-Za-z0-9]{1,40}`).Draw(t, "name")
		req := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9 ]{0,79}`).Draw(t, "req")

		var assignee string
		switch rapid.IntRange(0, 5).Draw(t, "assigneeKind") {
		case 0:
			// Self via empty, "self", or exact callerActorID (with optional whitespace).
			assignee = rapid.SampledFrom([]string{"", "  ", "self", " self ", callerActorID, " " + callerActorID + "\t"}).Draw(t, "selfAlias")
		case 1:
			// Valid non-self specialist ID matching actorIDPattern.
			pad := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "specPad")
			assignee = pad + drawValidActorID(t, "validSpec") + pad
		case 2:
			// Malformed leading character.
			assignee = rapid.SampledFrom([]string{"-actor", "_actor", ".actor", "/actor", ":actor"}).Draw(t, "badLead")
		case 3:
			// Disallowed interior characters (injection / path / control).
			prefix := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(t, "badPrefix")
			badChar := rapid.SampledFrom([]string{"/", "\\", ":", " ", "\x00", ";", "'", "|", ".", "\u4e2d"}).Draw(t, "badChar")
			suffix := rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(t, "badSuffix")
			assignee = prefix + badChar + suffix
		case 4:
			// Oversized ID (> 64 chars).
			assignee = "a" + strings.Repeat("z", rapid.IntRange(64, 120).Draw(t, "overLen"))
		default:
			assignee = rapid.StringN(0, 90, 90).Draw(t, "arbAssignee")
		}

		resolved := resolveTargetAgentID(callerActorID, assignee)
		isInvalidNonSelf := resolved != callerActorID && !actorIDPattern.MatchString(resolved)

		tx := &spyTx{}
		taskID, err := StartForAgentInTx(context.Background(), tx, auth, assignee, name, req, "source_key_1")

		if isInvalidNonSelf {
			if taskID != "" || !errors.Is(err, ErrInvalid) {
				t.Fatalf("StartForAgentInTx(assignee=%q -> resolved=%q) = (%q, %v), want (\"\", ErrInvalid)",
					assignee, resolved, taskID, err)
			}
			if tx.calls != 0 {
				t.Fatalf("StartForAgentInTx touched tx (%d calls) for invalid assignee %q", tx.calls, assignee)
			}
		} else {
			if errors.Is(err, ErrInvalid) {
				t.Fatalf("StartForAgentInTx rejected valid assignee=%q (resolved=%q) with ErrInvalid", assignee, resolved)
			}
			if !errors.Is(err, errSpyTxTouched) || tx.calls != 1 {
				t.Fatalf("expected valid assignee=%q to reach tx lock once, got calls=%d err=%v", assignee, tx.calls, err)
			}
		}
	})
}
