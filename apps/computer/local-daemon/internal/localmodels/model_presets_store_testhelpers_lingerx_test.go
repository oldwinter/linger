package localmodels

// Test-only convenience wrappers for legacy rollback regression assertions.
// Production code always uses SetWithTx / DeleteWithTx / SnapshotAndClearWithTx
// so active rollback transaction tracking is explicitly closed on settlement.

func (s *ModelPresetStore) SetWithRollback(
	modelID string,
	preset ModelPreset,
	caps ModelPresetCapabilities,
) (ModelPreset, []string, func() error, error) {
	saved, clamped, rb, _, err := s.setInternal(modelID, preset, caps, true)
	return saved, clamped, func() error {
		_, rbErr := rb()
		return rbErr
	}, err
}

func (s *ModelPresetStore) DeleteWithRollback(modelID string) (bool, func() error, error) {
	clearedIDs, rb, _, err := s.deleteInternal(modelID, true)
	return len(clearedIDs) > 0, func() error {
		_, rbErr := rb()
		return rbErr
	}, err
}

func (s *ModelPresetStore) SnapshotAndClearWithIDs(modelID string) (clearedIDs []string, restore func() error, err error) {
	clearedIDs, rb, _, err := s.deleteInternal(modelID, true)
	return clearedIDs, func() error {
		_, rbErr := rb()
		return rbErr
	}, err
}
