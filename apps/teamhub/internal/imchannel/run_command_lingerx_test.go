package imchannel

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type commandRooms struct {
	fakeCollab
	runs          []httpapi.RoomRunStatus
	reads         int
	statusErr     error
	controlErr    error
	beforeControl func()
	control       store.GetRoomRunForControlRow
	calls         []roomagent.RunCancelCommand
	outcome       string
}

func (c *commandRooms) RoomRunStatuses(_ context.Context, account, room string) ([]httpapi.RoomRunStatus, error) {
	c.reads++
	if account != "acc_1" || room != "room_channel_wechat" {
		return nil, ErrForbidden
	}
	return c.runs, c.statusErr
}

func (c *commandRooms) RoomRunForControl(_ context.Context, account, room, run string) (store.GetRoomRunForControlRow, error) {
	if c.beforeControl != nil {
		c.beforeControl()
	}
	if account != "acc_1" || room != "room_channel_wechat" || run != "run_1" {
		return store.GetRoomRunForControlRow{}, ErrForbidden
	}
	return c.control, c.controlErr
}

func (c *commandRooms) CancelRun(_ context.Context, cmd roomagent.RunCancelCommand) (roomagent.RunCancelResult, error) {
	c.calls = append(c.calls, cmd)
	if c.outcome == "fail" {
		return roomagent.RunCancelResult{}, errors.New("private provider detail")
	}
	return roomagent.RunCancelResult{RunID: cmd.RunID, Status: c.outcome}, nil
}

func setupCommand() (*Service, *fakeStore, *commandRooms, internalapi.InternalIMChannelRunCommandRequest) {
	st := newFakeStore()
	st.bindings["binding"] = store.ImChannelBinding{
		ID: "binding", TenantID: "ten_1", AccountID: "acc_1", HumanActorID: "act_1",
		Provider: "wechat", Enabled: true, AdapterStateJson: []byte(`{"remote_user_id":"owner"}`),
	}
	r := httpapi.RoomRunStatus{
		RoomId: "room_channel_wechat", RunId: "run_1", Status: httpapi.RoomRunStatusStateActive,
		Agent:     httpapi.RoomRunStatusAgentRef{Id: "act_am", DisplayName: "Linger"},
		CreatedAt: time.Unix(100, 0), EventOrdinal: 7, Usage: &httpapi.RoomRunUsageSummary{TotalTokens: 123},
	}
	c := &commandRooms{
		runs: []httpapi.RoomRunStatus{r},
		control: store.GetRoomRunForControlRow{
			RunID: r.RunId, Status: "running", AgentActorID: r.Agent.Id,
			AgentManagementID: "agent_1", ContextRoomID: pgtype.Text{String: r.RoomId, Valid: true},
		},
		outcome: "cancel_requested",
	}
	return New(st, c, nil, nil, nil, nil), st, c, internalapi.InternalIMChannelRunCommandRequest{Command: internalapi.IMRunStop, SenderExternalId: "owner"}
}

func TestRunCommandOnlyUsesLivePairedOwnerAndRoom(t *testing.T) {
	t.Parallel()
	for _, tc := range []string{"foreign sender", "unpaired", "wrong room", "revoked", "disabled", "unknown command", "rotated during lookup", "wrong context", "foreign agent"} {
		t.Run(tc, func(t *testing.T) {
			t.Parallel()
			svc, st, c, req := setupCommand()
			binding := st.bindings["binding"]
			switch tc {
			case "foreign sender":
				req.SenderExternalId = "other"
			case "unpaired":
				binding.AdapterStateJson = nil
			case "wrong room":
				other := "room_other"
				req.ExpectedRoomId = &other
			case "revoked":
				svc.recordRevokedBinding("binding")
			case "disabled":
				binding.Enabled = false
			case "unknown command":
				req.Command = "delete"
			case "rotated during lookup":
				c.beforeControl = func() { delete(st.bindings, "binding") }
			case "wrong context":
				c.control.ContextRoomID.String = "room_other"
			case "foreign agent":
				c.control.AgentActorID = "other"
			}
			st.bindings["binding"] = binding
			runs, err := svc.ExecuteRunCommand(t.Context(), "binding", req, c)
			if err == nil || len(runs) != 0 || len(c.calls) != 0 {
				t.Fatalf("unexpected access: %v, %v, %v", runs, err, c.calls)
			}
			if tc != "rotated during lookup" && tc != "wrong context" && tc != "foreign agent" && c.reads != 0 {
				t.Fatal("read before authorization")
			}
		})
	}
}

func TestRunCommandMissingRowsConflictWithoutCancel(t *testing.T) {
	t.Parallel()
	for _, stage := range []string{"statuses", "control"} {
		t.Run(stage, func(t *testing.T) {
			t.Parallel()
			svc, _, c, req := setupCommand()
			missing := fmt.Errorf("read %s: %w", stage, pgx.ErrNoRows)
			if stage == "statuses" {
				req.Command = internalapi.IMRunStatus
				c.statusErr = missing
			} else {
				c.controlErr = missing
			}
			runs, err := svc.ExecuteRunCommand(t.Context(), "binding", req, c)
			if !errors.Is(err, ErrConflict) || len(runs) != 0 || len(c.calls) != 0 {
				t.Fatalf("expected conflict without dispatch, got %v, %v, %v", runs, err, c.calls)
			}
		})
	}
}

func TestRunCommandSummariesAndSingleScopedStop(t *testing.T) {
	t.Parallel()
	svc, _, c, req := setupCommand()
	queued, other, done, replied, foreign := c.runs[0], c.runs[0], c.runs[0], c.runs[0], c.runs[0]
	q := true
	queued.Queued = &q
	queued.RunId = "queued"
	queued.CreatedAt = time.Unix(200, 0)
	queued.Usage = nil
	other.RoomId = "room_other"
	done.Status = httpapi.RoomRunStatusStateCompleted
	replied.Replied = true
	foreign.Agent.Id = "other"
	c.runs = append([]httpapi.RoomRunStatus{queued, other, done, replied, foreign}, c.runs...)
	req.Command = internalapi.IMRunStatus
	runs, err := svc.ExecuteRunCommand(t.Context(), "binding", req, c)
	if err != nil || len(runs) != 2 || runs[0].Phase != "queued" || runs[0].TotalTokens != nil || runs[1].EventOrdinal != 7 || *runs[1].TotalTokens != 123 || len(c.calls) != 0 {
		t.Fatalf("status %+v, %v", runs, err)
	}
	req.Command = internalapi.IMRunStop
	for range 2 {
		runs, err = svc.ExecuteRunCommand(t.Context(), "binding", req, c)
		if err != nil || len(runs) != 1 || *runs[0].StopStatus != "cancel_requested" {
			t.Fatalf("stop %+v, %v", runs, err)
		}
	}
	if len(c.calls) != 2 || c.calls[0] != c.calls[1] || c.calls[0].RunID != "run_1" || c.calls[0].RequestID == "" || c.calls[0].AgentID != "agent_1" || c.calls[0].RoomID != "room_channel_wechat" {
		t.Fatalf("unstable stop target %+v", c.calls)
	}
}

func TestRunCommandIdleDelayedTerminalAndGatewayFailure(t *testing.T) {
	t.Parallel()
	for _, tc := range []string{"empty", "no room", "stale", "terminal", "unavailable", "fail", "unknown", "canceled", "already_terminal"} {
		t.Run(tc, func(t *testing.T) {
			t.Parallel()
			svc, st, c, req := setupCommand()
			var gateway roomagent.RunManagement = c
			want := ""
			switch tc {
			case "empty":
				c.runs = nil
			case "no room":
				st.channelRooms = nil
			case "stale":
				sent := time.Unix(99, 0)
				req.SentAt = &sent
			case "terminal":
				c.control.Status = "succeeded"
				want = "already_terminal"
			case "unavailable":
				gateway = nil
				want = "unavailable"
			case "unknown", "fail":
				c.outcome = tc
				want = "unconfirmed"
			default:
				c.outcome = tc
				want = tc
			}
			runs, err := svc.ExecuteRunCommand(t.Context(), "binding", req, gateway)
			if err != nil {
				t.Fatal(err)
			}
			if want == "" {
				if len(runs) != 0 || len(c.calls) != 0 {
					t.Fatalf("unexpected stop: %v", runs)
				}
			} else if len(runs) != 1 || string(*runs[0].StopStatus) != want {
				t.Fatalf("want %s, got %+v", want, runs)
			}
		})
	}
}
