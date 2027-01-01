package app

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
)

func TestMeetingSeriesTemplateDefaultModelOptionalFolder(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
	withFolder := meetingSeriesTemplateDefaultModel(meetingworkspace.SeriesTemplateDefault{
		CalendarSeriesID: "series_1",
		TemplateID:       "decisions_actions",
		LengthMode:       meetingworkspace.LengthModeDetailed,
		DefaultFolderID:  "folder_1",
		UpdatedAt:        now,
	})
	if withFolder.DefaultFolderId == nil || *withFolder.DefaultFolderId != "folder_1" {
		t.Fatalf("expected default_folder_id=folder_1, got %+v", withFolder)
	}

	withoutFolder := meetingSeriesTemplateDefaultModel(meetingworkspace.SeriesTemplateDefault{
		CalendarSeriesID: "series_2",
		TemplateID:       "auto",
		LengthMode:       meetingworkspace.LengthModeStandard,
		UpdatedAt:        now,
	})
	if withoutFolder.DefaultFolderId != nil {
		t.Fatalf("expected nil default_folder_id when empty, got %+v", withoutFolder)
	}
}
