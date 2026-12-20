package config

import "testing"

func TestMaxRunningTasksConfig(t *testing.T) {
	clearTeamHubEnvironment(t)
	cfg, err := Load(func(c *Config) {
		c.DatabaseURL = "postgres://test.example/teamhub"
	})
	if err != nil {
		t.Fatalf("Load default: %v", err)
	}
	if DefaultMaxRunningTasks != 30 {
		t.Fatalf("DefaultMaxRunningTasks = %d, want 30", DefaultMaxRunningTasks)
	}
	if cfg.MaxRunningTasks != DefaultMaxRunningTasks {
		t.Fatalf("default MaxRunningTasks = %d, want %d", cfg.MaxRunningTasks, DefaultMaxRunningTasks)
	}

	for _, tc := range []struct {
		raw  string
		want int
	}{
		{raw: "1", want: 1},
		{raw: "25", want: 25},
		{raw: " 42 ", want: 42},
		{raw: "100", want: 100},
	} {
		t.Setenv("TEAMHUB_MAX_RUNNING_TASKS", tc.raw)
		loaded, err := Load(func(c *Config) {
			c.DatabaseURL = "postgres://test.example/teamhub"
		})
		if err != nil || loaded.MaxRunningTasks != tc.want {
			t.Fatalf("TEAMHUB_MAX_RUNNING_TASKS=%q got %d err=%v, want %d", tc.raw, loaded.MaxRunningTasks, err, tc.want)
		}
	}

	for _, bad := range []string{"0", "-1", "-30", "101", "999", "30.5", "abc"} {
		t.Setenv("TEAMHUB_MAX_RUNNING_TASKS", bad)
		if _, err := Load(func(c *Config) {
			c.DatabaseURL = "postgres://test.example/teamhub"
		}); err == nil {
			t.Fatalf("TEAMHUB_MAX_RUNNING_TASKS=%q must fail validation", bad)
		}
	}

	// Explicit caller edits outside 1..100 must also fail validation.
	t.Setenv("TEAMHUB_MAX_RUNNING_TASKS", "")
	for _, bad := range []int{-5, 0, 101} {
		if _, err := Load(func(c *Config) {
			c.DatabaseURL = "postgres://test.example/teamhub"
			c.MaxRunningTasks = bad
		}); err == nil {
			t.Fatalf("edit MaxRunningTasks=%d must fail validation", bad)
		}
	}
}
