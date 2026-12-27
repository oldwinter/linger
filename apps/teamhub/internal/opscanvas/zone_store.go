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
	LastPausedAt   *time.Time    `json:"lastPausedAt,omitempty"`
	PauseEpoch     uint64        `json:"pause_epoch,omitempty"`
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

	sorted := make([]persistedProjectZone, len(state.Zones))
	copy(sorted, state.Zones)
	sort.Slice(sorted, func(i, j int) bool {
		if !sorted[i].CreatedAt.Equal(sorted[j].CreatedAt) {
			return sorted[i].CreatedAt.Before(sorted[j].CreatedAt)
		}
		return sorted[i].ZoneID < sorted[j].ZoneID
	})
	state.Zones = sorted

	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode ops canvas project zones: %w", err)
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic0600(s.projectZonesPath(tenantID), encoded)
}

// pruneArchivedZonesForAccount bounds archived zone retention strictly for
// accountID without mutating or evicting any other account's archived zones.
func pruneArchivedZonesForAccount(zones []persistedProjectZone, accountID string, capPerAccount int) []persistedProjectZone {
	if capPerAccount <= 0 || accountID == "" {
		return zones
	}
	other := make([]persistedProjectZone, 0, len(zones))
	ownArchived := make([]persistedProjectZone, 0)
	for _, z := range zones {
		if z.ArchivedAt != nil && z.AccountID == accountID {
			ownArchived = append(ownArchived, z)
		} else {
			other = append(other, z)
		}
	}
	if len(ownArchived) <= capPerAccount {
		return zones
	}
	sort.Slice(ownArchived, func(i, j int) bool {
		if !ownArchived[i].UpdatedAt.Equal(ownArchived[j].UpdatedAt) {
			return ownArchived[i].UpdatedAt.After(ownArchived[j].UpdatedAt)
		}
		return ownArchived[i].ZoneID > ownArchived[j].ZoneID
	})
	ownArchived = ownArchived[:capPerAccount]
	out := make([]persistedProjectZone, 0, len(other)+len(ownArchived))
	out = append(out, other...)
	out = append(out, ownArchived...)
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
		PauseEpoch:     p.PauseEpoch,
		CreatedAt:      p.CreatedAt.UTC(),
		UpdatedAt:      p.UpdatedAt.UTC(),
	}
	if p.PausedAt != nil {
		ts := p.PausedAt.UTC()
		z.PausedAt = &ts
	}
	if p.LastPausedAt != nil {
		ts := p.LastPausedAt.UTC()
		z.LastPausedAt = &ts
	} else if p.PausedAt != nil {
		ts := p.PausedAt.UTC()
		z.LastPausedAt = &ts
	}
	if p.ArchivedAt != nil {
		ts := p.ArchivedAt.UTC()
		z.ArchivedAt = &ts
	}
	z.MountedSlotCount = computeZoneMountedSlotCount(z)
	return z
}
