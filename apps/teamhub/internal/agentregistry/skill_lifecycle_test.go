package agentregistry

import (
	"bytes"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestAuthorizeSkillManifestDeleteFailClosed(t *testing.T) {
	cases := []struct {
		name             string
		identity         store.GetSkillManagementIdentityForUpdateRow
		tenantID         string
		callerActorID    string
		allowTenantAdmin bool
		wantErr          error
	}{
		{
			name: "tenant scope NULL creator fails closed for non-admin",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "tenant", CreatedByActorID: "",
			},
			tenantID: "tenant_acme", callerActorID: "actor_alice", allowTenantAdmin: false,
			wantErr: ErrSkillDeleteForbidden,
		},
		{
			name: "tenant scope NULL creator allowed for tenant admin",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "tenant", CreatedByActorID: "",
			},
			tenantID: "tenant_acme", callerActorID: "actor_admin", allowTenantAdmin: true,
			wantErr: nil,
		},
		{
			name: "tenant scope other creator rejected for non-admin",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "tenant", CreatedByActorID: "actor_alice",
			},
			tenantID: "tenant_acme", callerActorID: "actor_bob", allowTenantAdmin: false,
			wantErr: ErrSkillDeleteForbidden,
		},
		{
			name: "tenant scope empty caller rejected for non-admin",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "tenant", CreatedByActorID: "",
			},
			tenantID: "tenant_acme", callerActorID: "", allowTenantAdmin: false,
			wantErr: ErrSkillDeleteForbidden,
		},
		{
			name: "tenant scope matching creator passes identity check",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "tenant", CreatedByActorID: "actor_alice",
			},
			tenantID: "tenant_acme", callerActorID: "actor_alice", allowTenantAdmin: false,
			wantErr: nil,
		},
		{
			name: "tenant scope other creator allowed for tenant admin",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "tenant", CreatedByActorID: "actor_alice",
			},
			tenantID: "tenant_acme", callerActorID: "actor_admin", allowTenantAdmin: true,
			wantErr: nil,
		},
		{
			name: "owner scope owner allowed",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "owner", OwnerActorID: "actor_alice",
			},
			tenantID: "tenant_acme", callerActorID: "actor_alice", allowTenantAdmin: false,
			wantErr: nil,
		},
		{
			name: "owner scope non-owner returns not found",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_acme", AccessScope: "owner", OwnerActorID: "actor_alice",
			},
			tenantID: "tenant_acme", callerActorID: "actor_bob", allowTenantAdmin: true,
			wantErr: pgx.ErrNoRows,
		},
		{
			name: "platform skill always forbidden",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "platform", AccessScope: "platform",
			},
			tenantID: "tenant_acme", callerActorID: "actor_admin", allowTenantAdmin: true,
			wantErr: ErrSkillDeleteForbidden,
		},
		{
			name: "cross-tenant skill returns not found",
			identity: store.GetSkillManagementIdentityForUpdateRow{
				OwnerKind: "tenant", TenantID: "tenant_other", AccessScope: "tenant", CreatedByActorID: "actor_alice",
			},
			tenantID: "tenant_acme", callerActorID: "actor_alice", allowTenantAdmin: true,
			wantErr: pgx.ErrNoRows,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := authorizeSkillManifestDelete(tc.identity, tc.tenantID, tc.callerActorID, tc.allowTenantAdmin)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("authorizeSkillManifestDelete() err=%v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestCanUnbindAgentOnSkillDelete(t *testing.T) {
	if !canUnbindAgentOnSkillDelete("active", "actor_alice", "actor_alice", false) {
		t.Fatal("non-admin creator must be allowed to unbind own active Agent")
	}
	if canUnbindAgentOnSkillDelete("active", "actor_bob", "actor_alice", false) {
		t.Fatal("non-admin creator must NOT unbind another sponsor's active Agent")
	}
	if canUnbindAgentOnSkillDelete("archived", "actor_bob", "actor_alice", false) {
		t.Fatal("non-admin creator must NOT unbind another sponsor's archived Agent")
	}
	if !canUnbindAgentOnSkillDelete("revoked", "actor_bob", "actor_alice", false) {
		t.Fatal("permanently revoked Agent should not block creator cleanup")
	}
	if !canUnbindAgentOnSkillDelete("active", "actor_bob", "actor_admin", true) {
		t.Fatal("tenant admin must be allowed to unbind any tenant Agent")
	}
	if canUnbindAgentOnSkillDelete("active", "", "", false) {
		t.Fatal("empty caller must fail closed")
	}
}

func TestLocalSkillRequiresScriptConfirmation(t *testing.T) {
	plainPkg := skill.Package{
		Files: []skill.PackageFile{
			{Path: "SKILL.md", Content: []byte("---\nname: plain-notes\ndescription: Plain notes\n---\n\n# Notes\n")},
			{Path: "references/notes.md", Content: []byte("# Notes\n\nExample snippet:\n```sh\n#!/bin/sh\necho hi\n```\n")},
			{Path: "references/scripts.md", Content: []byte("# Script docs\n")},
			{Path: "references/my-scripts/readme.txt", Content: []byte("plain documentation\n")},
			{Path: "assets/data.json", Content: []byte(`{"ok":true}`)},
			{Path: "assets/binary.dat", Content: []byte("#!\x00\x01binary-payload")},
		},
	}
	if localSkillRequiresScriptConfirmation(plainPkg, nil) {
		t.Fatal("plain Skill without scripts should not require script confirmation")
	}
	if !localSkillRequiresScriptConfirmation(plainPkg, []string{"contains_scripts"}) {
		t.Fatal("contains_scripts risk flag must require script confirmation")
	}
	if !localSkillRequiresScriptConfirmation(plainPkg, []string{"contains_executables"}) {
		t.Fatal("contains_executables risk flag must require script confirmation")
	}

	requireCases := []struct {
		name  string
		files []skill.PackageFile
	}{
		{
			name: "lowercase scripts directory",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "scripts/run.sh"},
			},
		},
		{
			name: "case-insensitive Scripts directory",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "Scripts/helper.txt", Content: []byte("plain text\n")},
			},
		},
		{
			name: "nested case-insensitive scripts segment",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/SCRIPTS/helper.txt", Content: []byte("plain text\n")},
			},
		},
		{
			name: "non-scripts .sh with shebang",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/run.sh", Content: []byte("#!/bin/sh\necho hi\n")},
			},
		},
		{
			name: "non-scripts .py without shebang",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "references/setup.py", Content: []byte("print('hi')\n")},
			},
		},
		{
			name: "extensionless shebang script",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/runner", Content: []byte("#!/usr/bin/env bash\necho hi\n")},
			},
		},
		{
			name: "UTF-8 BOM shebang script",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/bom-runner", Content: []byte("\xef\xbb\xbf#!/usr/bin/env python3\nprint(1)\n")},
			},
		},
		{
			name: "large file with shebang prefix",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/large-runner", Content: append([]byte("#!/bin/sh\n"), bytes.Repeat([]byte("a"), 64*1024)...)},
			},
		},
		{
			name: "uppercase runnable extension",
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/DEPLOY.PS1", Content: []byte("Write-Host ok\n")},
			},
		},
	}
	for _, ext := range []string{".sh", ".bash", ".zsh", ".py", ".rb", ".pl", ".js", ".mjs", ".cjs", ".ts", ".ps1", ".bat", ".cmd", ".command"} {
		requireCases = append(requireCases, struct {
			name  string
			files []skill.PackageFile
		}{
			name: "runnable extension " + ext,
			files: []skill.PackageFile{
				{Path: "SKILL.md"},
				{Path: "assets/helper" + ext, Content: []byte("content\n")},
			},
		})
	}
	for _, tc := range requireCases {
		t.Run(tc.name, func(t *testing.T) {
			pkg := skill.Package{Files: tc.files}
			if !localSkillRequiresScriptConfirmation(pkg, nil) {
				t.Fatalf("%s must require script confirmation even when riskFlags is empty", tc.name)
			}
		})
	}
}
