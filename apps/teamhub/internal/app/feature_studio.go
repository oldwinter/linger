package app

import "github.com/simplexai-labs/linger/apps/teamhub/internal/studio"

// liveStudioService constructs the read-only Live Studio projection service
// from the composition root's database pool and Needs You inbox dependency.
func (a *App) liveStudioService() *studio.Service {
	return studio.New(a.pool, a.needsYouInbox, a.logger)
}
