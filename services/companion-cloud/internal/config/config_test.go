package config

import "testing"

func TestDefaultQuotas(t *testing.T) {
	quotas := DefaultQuotas()

	syncQ := quotas[PlanCompanionSync]
	if syncQ.StorageQuotaBytes != 10*1024*1024*1024 {
		t.Fatalf("companion_sync storage = %d, want 10 GiB", syncQ.StorageQuotaBytes)
	}
	if syncQ.MaxDevices != 5 || syncQ.HistoryDays != 90 {
		t.Fatalf("companion_sync devices/history = %d/%d, want 5/90", syncQ.MaxDevices, syncQ.HistoryDays)
	}

	proQ := quotas[PlanCompanionPro]
	if proQ.StorageQuotaBytes != 50*1024*1024*1024 {
		t.Fatalf("companion_pro storage = %d, want 50 GiB", proQ.StorageQuotaBytes)
	}
	if proQ.MaxDevices != 10 || proQ.HistoryDays != 365 || proQ.MaxGardens != 3 || !proQ.CustomDomain {
		t.Fatalf("unexpected companion_pro quota: %+v", proQ)
	}

	selfQ := quotas[PlanSelfHosted]
	if selfQ.StorageQuotaBytes != Unlimited || selfQ.MaxDevices != int(Unlimited) || selfQ.HistoryDays != int(Unlimited) || selfQ.MaxGardens != int(Unlimited) {
		t.Fatalf("self_hosted must be unlimited: %+v", selfQ)
	}
}

func TestConfigValidate(t *testing.T) {
	cfg := DefaultConfig()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("default self-hosted config should validate: %v", err)
	}
	if cfg.DatabaseURL == "" {
		t.Fatal("expected default SQLite database URL")
	}
	if cfg.MaxGardenFiles != 1000 || cfg.MaxGardenFileBytes != 16*1024*1024 {
		t.Fatalf("unexpected default garden limits: files=%d file_bytes=%d", cfg.MaxGardenFiles, cfg.MaxGardenFileBytes)
	}

	cloudCfg := DefaultConfig()
	cloudCfg.Mode = ModeCloud
	if err := cloudCfg.Validate(); err == nil {
		t.Fatal("cloud mode without database URL should fail validation")
	}
	cloudCfg.DatabaseURL = "postgres://user:pass@localhost:5432/companion"
	if err := cloudCfg.Validate(); err != nil {
		t.Fatalf("cloud mode with postgres URL should validate: %v", err)
	}
}
