package opscanvas

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"
)

type persistedProjectZone struct {
	ZoneID         string        `json:"zoneId"`
	AccountID      string        `json:"accountId"`
	HumanActorID   string        `json:"humanActorId"`
	OperationID    string        `json:"operationId,omitempty"`
	Title          string        `json:"title"`
	Color          string        `json:"color,omitempty"`
	SharedWikiRefs []ZoneWikiRef `json:"sharedWikiRefs"`
	MemberRoomIDs  []string      `json:"memberRoomIds"`
	MemberAgentIDs []string      `json:"memberAgentIds"`
	Paused         bool          `json:"paused"`
	PausedAt       *time.Time    `json:"pausedAt,omitempty"`
	ArchivedAt     *time.Time    `json:"archivedAt,omitempty"`
	CreatedAt      time.Time     `json:"createdAt"`
	UpdatedAt      time.Time     `json:"updatedAt"`
}

type persistedProjectZonesState struct {
	SchemaVersion int                    `json:"schemaVersion"`
	TenantID      string                 `json:"tenantId"`
	Zones         []persistedProjectZone `json:"zones"`
}

func (s *sidecarStore) projectZonesPath(tenantID string) string {
	sum := sha256.Sum256([]byte("project-zones\x00" + tenantID))
	return filepath.Join(s.root, "project-zones", hex.EncodeToString(sum[:])+".json")
}

// withZoneLock serializes both concurrent goroutines in this process and
// concurrent TeamHub processes accessing tenantID's project-zones sidecar file.
func (s *sidecarStore) withZoneLock(tenantID string, fn func() error) error {
	if s == nil {
		return fn()
	}
	mu := s.pathMutex("project-zones:" + tenantID)
	mu.Lock()
	defer mu.Unlock()
	if s.root == "" {
		return fn()
	}
	return withExclusiveFileLock(s.projectZonesPath(tenantID), fn)
}

func (s *sidecarStore) readZonesStateUnlocked(tenantID string) (persistedProjectZonesState, error) {
	empty := persistedProjectZonesState{
		SchemaVersion: 1,
		TenantID:      tenantID,
		Zones:         []persistedProjectZone{},
	}
	if s == nil || s.root == "" {
		return empty, nil
	}
	raw, err := os.ReadFile(s.projectZonesPath(tenantID))
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return persistedProjectZonesState{}, fmt.Errorf("read ops canvas project zones: %w", err)
	}
	var env persistedProjectZonesState
	if err := json.Unmarshal(raw, &env); err != nil {
		return persistedProjectZonesState{}, fmt.Errorf("decode ops canvas project zones: %w", err)
	}
	if env.TenantID != tenantID {
		return empty, nil
	}
	if env.Zones == nil {
		env.Zones = []persistedProjectZone{}
	}
	return env, nil
}

func (s *sidecarStore) writeZonesStateUnlocked(tenantID string, state persistedProjectZonesState) error {
	if s == nil || s.root == "" {
		return nil
	}
	state.SchemaVersion = 1
	state.TenantID = tenantID
	if state.Zones == nil {
		state.Zones = []persistedProjectZone{}
	}

	// Retain all active zones plus bounded archived zones with per-account caps
	// so one account archiving zones cannot evict another account's archive history.
	active := make([]persistedProjectZone, 0, len(state.Zones))
	archivedByAccount := make(map[string][]persistedProjectZone)
	for _, z := range state.Zones {
		if z.ArchivedAt == nil {
			active = append(active, z)
		} else {
			archivedByAccount[z.AccountID] = append(archivedByAccount[z.AccountID], z)
		}
	}
	archived := retainArchivedZonesFairly(archivedByAccount, MaxArchivedZonesRetainedPerAccount, MaxArchivedZonesRetained)
	combined := make([]persistedProjectZone, 0, len(active)+len(archived))
	combined = append(combined, active...)
	combined = append(combined, archived...)
	sort.Slice(combined, func(i, j int) bool {
		if !combined[i].CreatedAt.Equal(combined[j].CreatedAt) {
			return combined[i].CreatedAt.Before(combined[j].CreatedAt)
		}
		return combined[i].ZoneID < combined[j].ZoneID
	})
	state.Zones = combined

	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode ops canvas project zones: %w", err)
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic0600(s.projectZonesPath(tenantID), encoded)
}

func retainArchivedZonesFairly(
	byAccount map[string][]persistedProjectZone,
	perAccountCap int,
	tenantCap int,
) []persistedProjectZone {
	if len(byAccount) == 0 || perAccountCap <= 0 || tenantCap <= 0 {
		return nil
	}
	accountIDs := make([]string, 0, len(byAccount))
	total := 0
	for accID, list := range byAccount {
		sort.Slice(list, func(i, j int) bool {
			if !list[i].UpdatedAt.Equal(list[j].UpdatedAt) {
				return list[i].UpdatedAt.After(list[j].UpdatedAt)
			}
			return list[i].ZoneID > list[j].ZoneID
		})
		if len(list) > perAccountCap {
			list = list[:perAccountCap]
		}
		byAccount[accID] = list
		accountIDs = append(accountIDs, accID)
		total += len(list)
	}
	sort.Strings(accountIDs)

	if total <= tenantCap {
		out := make([]persistedProjectZone, 0, total)
		for _, accID := range accountIDs {
			out = append(out, byAccount[accID]...)
		}
		return out
	}

	// Select round-robin by recency tier across accounts so every account keeps
	// its newest archived zones before any single account takes extra capacity.
	out := make([]persistedProjectZone, 0, tenantCap)
	for tier := 0; len(out) < tenantCap; tier++ {
		tierCandidates := make([]persistedProjectZone, 0, len(accountIDs))
		for _, accID := range accountIDs {
			list := byAccount[accID]
			if tier < len(list) {
				tierCandidates = append(tierCandidates, list[tier])
			}
		}
		if len(tierCandidates) == 0 {
			break
		}
		sort.Slice(tierCandidates, func(i, j int) bool {
			if !tierCandidates[i].UpdatedAt.Equal(tierCandidates[j].UpdatedAt) {
				return tierCandidates[i].UpdatedAt.After(tierCandidates[j].UpdatedAt)
			}
			return tierCandidates[i].ZoneID > tierCandidates[j].ZoneID
		})
		remaining := tenantCap - len(out)
		if len(tierCandidates) > remaining {
			tierCandidates = tierCandidates[:remaining]
		}
		out = append(out, tierCandidates...)
	}
	return out
}

func (p persistedProjectZone) toDomain(tenantID string) ProjectZone {
	refs := make([]ZoneWikiRef, len(p.SharedWikiRefs))
	for i, r := range p.SharedWikiRefs {
		r.ReadOnly = true
		refs[i] = r
	}
	rooms := make([]string, len(p.MemberRoomIDs))
	copy(rooms, p.MemberRoomIDs)
	agents := make([]string, len(p.MemberAgentIDs))
	copy(agents, p.MemberAgentIDs)

	z := ProjectZone{
		ZoneID:         p.ZoneID,
		TenantID:       tenantID,
		AccountID:      p.AccountID,
		HumanActorID:   p.HumanActorID,
		OperationID:    p.OperationID,
		Title:          p.Title,
		Color:          p.Color,
		SharedWikiRefs: refs,
		MemberRoomIDs:  rooms,
		MemberAgentIDs: agents,
		Paused:         p.Paused,
		CreatedAt:      p.CreatedAt.UTC(),
		UpdatedAt:      p.UpdatedAt.UTC(),
	}
	if p.PausedAt != nil {
		ts := p.PausedAt.UTC()
		z.PausedAt = &ts
	}
	if p.ArchivedAt != nil {
		ts := p.ArchivedAt.UTC()
		z.ArchivedAt = &ts
	}
	z.MountedSlotCount = computeZoneMountedSlotCount(z)
	return z
}
