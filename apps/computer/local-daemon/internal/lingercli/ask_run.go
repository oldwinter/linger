package lingercli

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

const askPollInterval = 400 * time.Millisecond

// Only surface TeamHub's public failure summary, never account or profile metadata.
type askRunFailure struct {
	Code          string `json:"code"`
	Detail        string `json:"detail,omitempty"`
	QuotaResetsAt string `json:"quota_resets_at,omitempty"`
}

type askRunError struct {
	Code       string         `json:"code"`
	Message    string         `json:"message"`
	RunID      string         `json:"run_id"`
	Failure    *askRunFailure `json:"failure,omitempty"`
	StopReason string         `json:"stop_reason,omitempty"`
}

func (e *askRunError) Error() string { return e.Code + ": " + e.Message }

// The message-filtered presentation endpoint includes unrelated active runs,
// but only returns terminal runs associated with the requested message. The
// room-wide run-statuses endpoint can still show yesterday's failure.
func pollAskRun(ctx context.Context, sess *APISession, path, roomID, agentID string) (*askRunError, bool) {
	// This lookup is optional on older servers. Bound it to one poll interval
	// so an unavailable status endpoint cannot starve message polling.
	statusCtx, cancel := context.WithTimeout(ctx, askPollInterval)
	defer cancel()
	code, body, err := sess.DoJSON(statusCtx, http.MethodGet, path, nil, nil)
	if code != http.StatusOK || err != nil {
		return nil, code != http.StatusNotFound && code != http.StatusMethodNotAllowed
	}
	var page struct {
		Items []struct {
			ID         string         `json:"run_id"`
			RoomID     string         `json:"room_id"`
			Status     string         `json:"status"`
			Replied    bool           `json:"replied"`
			Ordinal    int64          `json:"event_ordinal"`
			Failure    *askRunFailure `json:"failure"`
			StopReason string         `json:"stop_reason"`
			Agent      struct {
				ID string `json:"id"`
			} `json:"agent"`
		} `json:"items"`
	}
	if json.Unmarshal(body, &page) != nil {
		return nil, true
	}
	for _, run := range page.Items {
		if run.ID == "" || run.RoomID != roomID || run.Agent.ID != agentID || run.Replied {
			continue
		}
		switch run.Status {
		case "aborted", "failed", "canceled", "cancelled":
		default:
			continue
		}
		// TeamHub exposes both cancellation and failure as "aborted". When
		// neither diagnostic is projected, recover the final event by ordinal.
		if run.Status == "aborted" && run.Failure == nil && run.StopReason == "" && run.Ordinal > 0 {
			run.Status, run.Failure = askStoppedEvent(statusCtx, sess, roomID, run.ID, run.Ordinal)
			if run.Status == "completed" {
				continue
			}
		}
		result := &askRunError{
			Code:       "AGENT_RUN_FAILED",
			Message:    fmt.Sprintf("Agent run %s failed", run.ID),
			RunID:      run.ID,
			Failure:    run.Failure,
			StopReason: run.StopReason,
		}
		if run.Status == "canceled" || run.Status == "cancelled" ||
			(run.Status == "aborted" && run.Failure == nil && run.StopReason != "") {
			result.Code = "AGENT_RUN_CANCELLED"
			result.Message = fmt.Sprintf("Agent run %s was cancelled", run.ID)
		}
		if failure := run.Failure; failure != nil {
			result.Message += ": " + failure.Code
			if failure.Detail != "" {
				result.Message += " (" + failure.Detail + ")"
			}
			if failure.QuotaResetsAt != "" {
				result.Message += " (quota resets at " + failure.QuotaResetsAt + ")"
			}
		} else if run.StopReason != "" {
			result.Message += ": " + run.StopReason
		}
		return result, true
	}
	return nil, true
}

func askStoppedEvent(ctx context.Context, sess *APISession, roomID, runID string, ordinal int64) (string, *askRunFailure) {
	path := fmt.Sprintf("/v0/rooms/%s/runs/%s/runtime-presentation-events?after=%d&limit=1",
		escapePathSegment(roomID), escapePathSegment(runID), ordinal-1)
	code, body, err := sess.DoJSON(ctx, http.MethodGet, path, nil, nil)
	var page struct {
		Items []struct {
			Event struct {
				Type    string         `json:"type"`
				Status  string         `json:"status"`
				Outcome string         `json:"outcome"`
				Failure *askRunFailure `json:"failure"`
			} `json:"event"`
		} `json:"items"`
	}
	if err == nil && code == http.StatusOK && json.Unmarshal(body, &page) == nil && len(page.Items) == 1 {
		event := page.Items[0].Event
		if event.Type == "status.changed" && event.Status == "stopped" {
			return event.Outcome, event.Failure
		}
	}
	return "aborted", nil
}
