package store

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestWorkItem3135SQLInvariants(t *testing.T) {
	t.Parallel()

	rawRegCreatedByRe := regexp.MustCompile(`\b(?:registration|task_registration|reg)\.created_by_actor_id\b`)
	coalesceRe := regexp.MustCompile(`COALESCE\((?:registration|task_registration|reg)\.user_artifact_owner_actor_id,\s*(?:registration|task_registration|reg)\.represented_human_actor_id,\s*(?:registration|task_registration|reg)\.created_by_actor_id\)`)

	for _, name := range []string{
		"work_item.sql",
		"work_item_hierarchy.sql",
		"work_item_room.sql",
		"work_item_acceptance.sql",
		"needs_you_inbox.sql",
	} {
		t.Run(name, func(t *testing.T) {
			rawBytes, err := os.ReadFile(filepath.Join("queries", name))
			if err != nil {
				t.Fatalf("read queries/%s: %v", name, err)
			}
			for lineNum, line := range strings.Split(string(rawBytes), "\n") {
				trimmed := strings.TrimSpace(line)
				if strings.HasPrefix(trimmed, "--") {
					continue
				}
				if !rawRegCreatedByRe.MatchString(trimmed) {
					continue
				}
				if !coalesceRe.MatchString(trimmed) {
					t.Fatalf("queries/%s:%d references agent_registrations.created_by_actor_id outside canonical effective-owner COALESCE: %s", name, lineNum+1, trimmed)
				}
			}
		})
	}

	t.Run("GetWorkItemSubtreeMaxDepth is cycle-safe and depth-bounded", func(t *testing.T) {
		for _, want := range []string{
			"WITH RECURSIVE subtree",
			"s.depth <= 32",
			"NOT (child.id = ANY(s.visited))",
			"child.parent_work_item_id IS NOT NULL",
		} {
			if !strings.Contains(getWorkItemSubtreeMaxDepth, want) {
				t.Fatalf("getWorkItemSubtreeMaxDepth missing %q:\n%s", want, getWorkItemSubtreeMaxDepth)
			}
		}
	})

	t.Run("Human hierarchy visibility queries enforce canonical effective owner and room participation", func(t *testing.T) {
		for name, sqlText := range map[string]string{
			"ListVisibleWorkItemSummariesByIDsForHuman":          listVisibleWorkItemSummariesByIDsForHuman,
			"ListVisibleChildWorkItemSummariesByParentsForHuman": listVisibleChildWorkItemSummariesByParentsForHuman,
		} {
			for _, want := range []string{
				"AND kind = 'human'",
				"room_actor_participating(task_access_room.id, caller.id)",
				"task_room.deletion_started_at IS NULL",
				"task_access_room.parent_room_id IS NULL",
				"task_access_room.deletion_started_at IS NULL",
				"COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = caller.id",
			} {
				if !strings.Contains(sqlText, want) {
					t.Fatalf("%s missing %q:\n%s", name, want, sqlText)
				}
			}
		}
	})
}
