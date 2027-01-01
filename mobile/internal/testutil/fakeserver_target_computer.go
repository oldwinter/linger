package testutil

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

type fakeTargetComputerField struct {
	seen bool
	id   *string
}

func (f *fakeTargetComputerField) UnmarshalJSON(data []byte) error {
	if f.seen {
		return errors.New("duplicate target_computer_id")
	}
	f.seen = true
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return errors.New("explicit null target_computer_id is forbidden")
	}
	var value string
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	if strings.TrimSpace(value) == "" {
		return errors.New("empty target_computer_id is invalid")
	}
	f.id = &value
	return nil
}

// decodeFakeCreateMessageRequest mirrors TeamHub's createMessage handler:
// unknown fields, explicit null target_computer_id, and duplicate
// target_computer_id keys are all rejected with 400 INVALID_REQUEST.
func decodeFakeCreateMessageRequest(body io.Reader) (api.CreateMessageRequest, error) {
	raw, err := io.ReadAll(body)
	if err != nil {
		return api.CreateMessageRequest{}, err
	}
	if err := rejectDuplicateTargetComputerKey(raw); err != nil {
		return api.CreateMessageRequest{}, err
	}
	var input struct {
		api.CreateMessageRequest
		Target fakeTargetComputerField `json:"target_computer_id"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&input); err != nil {
		return api.CreateMessageRequest{}, err
	}
	req := input.CreateMessageRequest
	if input.Target.id != nil {
		req.TargetComputerID = strings.TrimSpace(*input.Target.id)
	}
	return req, nil
}

func rejectDuplicateTargetComputerKey(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return errors.New("expected JSON object")
	}
	seenTarget := false
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return err
		}
		key, _ := keyTok.(string)
		if key == "target_computer_id" {
			if seenTarget {
				return errors.New("duplicate target_computer_id")
			}
			seenTarget = true
		}
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return err
		}
	}
	return nil
}

func (f *FakeServer) validateTargetComputerForRoom(roomID, targetID string) (status int, code, message string, rejected bool) {
	cleanID := strings.TrimSpace(targetID)
	if cleanID == "" {
		return 0, "", "", false
	}
	f.mu.Lock()
	computers := append([]api.LocalComputer(nil), f.Computers...)
	mismatch := f.TargetComputerMismatchRooms != nil && f.TargetComputerMismatchRooms[roomID]
	f.mu.Unlock()

	var found *api.LocalComputer
	for i := range computers {
		if strings.TrimSpace(computers[i].ComputerID) == cleanID {
			cp := computers[i]
			found = &cp
			break
		}
	}
	if found == nil {
		return http.StatusForbidden, api.ErrCodeTargetComputerUnavailable, "This computer is no longer available. Choose another computer.", true
	}
	if !api.IsLocalComputerAvailable(*found) {
		return http.StatusConflict, api.ErrCodeTargetComputerOffline, "The selected computer is offline. Wait for it to reconnect or choose another computer.", true
	}
	if mismatch {
		return http.StatusConflict, api.ErrCodeTargetComputerMismatch, "Choose a computer that runs the recipient or mention an Agent on the selected computer.", true
	}
	return 0, "", "", false
}

// UseDuplicateNamedComputers configures two deterministic same-named paired
// computers ("MacBook Pro" Online + "MacBook Pro" Offline) for E22/E23 tests.
func (f *FakeServer) UseDuplicateNamedComputers() (onlineID, offlineID string) {
	now := time.Now().UTC()
	darwin := "darwin"
	ver := "0.1.9"
	onlineID = "comp_macbook_alpha001"
	offlineID = "comp_macbook_bravo002"
	f.mu.Lock()
	f.Computers = []api.LocalComputer{
		{
			ComputerID:      onlineID,
			DisplayName:     "MacBook Pro",
			Status:          "online",
			Platform:        &darwin,
			DaemonVersion:   &ver,
			UpgradeRequired: false,
			LastSeenAt:      &now,
			Runtimes:        []api.LocalComputerRuntime{},
			WorkspaceGrants: []api.LocalComputerWorkspaceGrant{},
		},
		{
			ComputerID:      offlineID,
			DisplayName:     "MacBook Pro",
			Status:          "offline",
			Platform:        &darwin,
			DaemonVersion:   &ver,
			UpgradeRequired: false,
			LastSeenAt:      &now,
			Runtimes:        []api.LocalComputerRuntime{},
			WorkspaceGrants: []api.LocalComputerWorkspaceGrant{},
		},
	}
	f.mu.Unlock()
	return onlineID, offlineID
}

// SetComputerStatus updates a FakeServer computer's status and upgrade flag safely.
func (f *FakeServer) SetComputerStatus(computerID, status string, upgradeRequired bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.Computers {
		if f.Computers[i].ComputerID == computerID {
			f.Computers[i].Status = status
			f.Computers[i].UpgradeRequired = upgradeRequired
			return
		}
	}
}

// RemoveComputer removes a computer from FakeServer's paired roster.
func (f *FakeServer) RemoveComputer(computerID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := make([]api.LocalComputer, 0, len(f.Computers))
	for _, c := range f.Computers {
		if c.ComputerID != computerID {
			kept = append(kept, c)
		}
	}
	f.Computers = kept
}

// SetTargetComputerMismatchRoom marks roomID as rejecting explicit target computer
// sends with 409 TARGET_COMPUTER_MISMATCH.
func (f *FakeServer) SetTargetComputerMismatchRoom(roomID string, mismatch bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.TargetComputerMismatchRooms == nil {
		f.TargetComputerMismatchRooms = map[string]bool{}
	}
	if mismatch {
		f.TargetComputerMismatchRooms[roomID] = true
	} else {
		delete(f.TargetComputerMismatchRooms, roomID)
	}
}
