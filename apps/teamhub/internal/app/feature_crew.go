package app

import (
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

func (a *App) registerCrew(deps Deps, models *roomagent.ModelCallClient) {
	diagnoser := deps.CrewDiagnoser
	if diagnoser == nil && models != nil {
		diagnoser = crew.NewModelDiagnoser(models, 0)
	}
	a.crew = crew.New(a.pool, a.workItems, diagnoser, a.logger)
	if a.workerContext != nil {
		a.crew.SetParentContext(a.workerContext)
	}
	a.crew.EnableDetachedSyncDiagnosis()
	if deps.CrewClock != nil {
		a.crew.SetClock(deps.CrewClock)
	}
}
