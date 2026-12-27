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

	// Retain all active zones plus at most MaxArchivedZonesRetained newest archived zones.
	active := make([]persistedProjectZone, 0, len(state.Zones))
	archived := make([]persistedProjectZone, 0)
	for _, z := range state.Zones {
		if z.ArchivedAt == nil {
			active = append(active, z)
		} else {
			archived = append(archived, z)
		}
	}
	if len(archived) > MaxArchivedZonesRetained {
		sort.Slice(archived, func(i, j int) bool {
			if !archived[i].UpdatedAt.Equal(archived[j].UpdatedAt) {
				return archived[i].UpdatedAt.After(archived[j].UpdatedAt)
			}
			return archived[i].ZoneID > archived[j].ZoneID
		})
		archived = archived[:MaxArchivedZonesRetained]
	}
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
