package localmodels

import (
	"slices"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// jobsAtReadStartLocked clones the supervised jobs a status read can already
// reflect. Comparing the clone with l.jobs when the read lands shows which
// jobs ended, were replaced, or appeared while the read was in flight.
// It runs with mu held.
func (l *Library) jobsAtReadStartLocked() map[string]*job {
	if len(l.jobs) == 0 {
		return nil
	}
	started := make(map[string]*job, len(l.jobs))
	for id, running := range l.jobs {
		started[id] = running
	}
	return started
}

// keepRowsForJobsChangedDuringReadLocked keeps the row this Library already
// published for a model whose supervised job was running when the status read
// started and is gone or replaced when it lands, or that has a job now and
// had none when the read started. That read cannot report the transition, so
// applying its row would roll the model back until the read that follows the
// transition. A read that begins after the transition applies it, so
// cancellations, removals, failed resets and new download rounds still land.
// It returns every model ID whose row was restored from l.current so the
// co-published metadata marks those restored rows stale until a fresh read
// confirms their identity and storage. It runs with mu held.
func (l *Library) keepRowsForJobsChangedDuringReadLocked(snapshot *wire.LocalModelsSnapshot, started map[string]*job) []string {
	if snapshot == nil || !snapshot.Available || l.current == nil || !l.current.Available {
		return nil
	}
	var restored []string
	keep := func(id string) {
		from := slices.IndexFunc(l.current.Models, func(model wire.LocalModel) bool { return model.ID == id })
		to := slices.IndexFunc(snapshot.Models, func(model wire.LocalModel) bool { return model.ID == id })
		if from < 0 || to < 0 {
			return
		}
		row := l.current.Models[from]
		row.Download = cloneDownloadProgress(row.Download)
		if probing := snapshot.Models[to].ConcurrencyProbing; probing != nil {
			row.ConcurrencyProbing = probing
		}
		snapshot.Models[to] = row
		restored = append(restored, id)
	}
	for id, runningAtStart := range started {
		if l.jobs[id] != runningAtStart {
			keep(id)
		}
	}
	for id := range l.jobs {
		if _, known := started[id]; !known {
			keep(id)
		}
	}
	return restored
}
