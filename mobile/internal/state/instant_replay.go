package state

import (
	"errors"
	"strconv"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// ReplayEvent is the entire input vocabulary. Ref is a case-local ordinal,
// never a server id. The runner has no host, client, cache, stream or outbox.
type ReplayEvent struct {
	MS   int    `json:"ms"`
	Kind string `json:"kind"`
	Ref  int    `json:"ref"`
}

type ReplayCase struct {
	Expected int           `json:"expected"`
	Events   []ReplayEvent `json:"events"`
}

type ReplayRun struct {
	Source   string `json:"source"`
	Version  string `json:"version"`
	Executed int64  `json:"executed"`
	Counts   []int  `json:"counts"`
}

func (c ReplayCase) Validate() error {
	invalid := errors.New("invalid replay sequence")
	if c.Expected != 1 || len(c.Events) < 3 || len(c.Events) > 64 {
		return invalid
	}
	a, b := c.Events[0].Kind, c.Events[1].Kind
	if a == "offline" {
		switch b {
		case "not_sent", "rejected":
			if len(c.Events) != 3 {
				return invalid
			}
		case "send", "queue_requested", "unconfirmed", "accepted":
		default:
			return invalid
		}
	} else if a != "accepted" || b != "offline" {
		return invalid
	}
	if c.Events[2].Kind != "online" {
		return invalid
	}
	last, highest := 0, 0
	for i, event := range c.Events {
		if event.MS < last || event.MS > 300000 || (i == 0 && event.MS != 0) {
			return invalid
		}
		last = event.MS
		if i < 3 {
			if event.Ref != 0 {
				return invalid
			}
			continue
		}
		if event.Kind != "seen" || event.Ref < 1 || event.Ref > highest+1 {
			return invalid
		}
		highest = max(highest, event.Ref)
	}
	return nil
}

// ReplayRoomMessages invokes the same projection used by send acknowledgements
// and outbox drains. Offline/send/online provide context, never an instruction.
func ReplayRoomMessages(c ReplayCase, version string) (ReplayRun, error) {
	if err := c.Validate(); err != nil {
		return ReplayRun{}, err
	}
	isolated := AppStore{roomMessages: make(map[string][]api.Message)}
	run := ReplayRun{Source: "mobile/upsertRoomMessageLocked", Version: version, Executed: time.Now().UnixMilli()}
	for _, event := range c.Events {
		if event.Kind == "seen" {
			isolated.upsertRoomMessageLocked("local", api.Message{ID: strconv.Itoa(event.Ref)})
		}
		run.Counts = append(run.Counts, len(isolated.roomMessages["local"]))
	}
	return run, nil
}
