package localmodels

import (
	"errors"
	"sync"
)

// ErrStorageMutationBusy reports that a models-folder relocation or another
// Trash/permanent delete currently owns the exclusive storage-mutation
// reservation. Status, preflight, and cancel stay callable meanwhile.
var ErrStorageMutationBusy = errors.New("another local model storage change is in progress")

// storageReservation is the single in-process token serializing destructive
// storage mutations: a folder relocation holds it for its whole lifecycle
// (preflight through cleanup/rollback), and Trash/permanent delete acquires
// it atomically at admission.
type storageReservation struct {
	id uint64
}

var (
	storageReservationMu    sync.Mutex
	storageReservationOwner *storageReservation
	storageReservationSeq   uint64
)

func tryAcquireStorageReservation() *storageReservation {
	storageReservationMu.Lock()
	defer storageReservationMu.Unlock()
	if storageReservationOwner != nil {
		return nil
	}
	storageReservationSeq++
	owner := &storageReservation{id: storageReservationSeq}
	storageReservationOwner = owner
	return owner
}

func (r *storageReservation) release() {
	if r == nil {
		return
	}
	storageReservationMu.Lock()
	defer storageReservationMu.Unlock()
	if storageReservationOwner == r {
		storageReservationOwner = nil
	}
}
