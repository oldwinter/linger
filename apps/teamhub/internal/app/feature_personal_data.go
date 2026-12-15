package app

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalinsight"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

// registerPersonalData builds Personal Insights and the Personal Profile and
// routes imported mail into the Wiki.
func (a *App) registerPersonalData(cfg config.Config, deps Deps, models *roomagent.ModelCallClient) {
	personalInsightGenerator := deps.PersonalInsight
	if personalInsightGenerator == nil && models != nil {
		personalInsightGenerator = personalinsight.NewHTTPGenerator(models, config.ProfileGenerationTimeout)
	}
	a.personalInsightsGenerate = personalInsightGenerator != nil
	a.personalInsights = personalinsight.New(a.pool, personalInsightGenerator, personalinsight.Options{})
	personalProfileGenerator := deps.PersonalProfile
	if personalProfileGenerator == nil && models != nil {
		personalProfileGenerator = personalprofile.NewHTTPGenerator(models, config.ProfileGenerationTimeout)
	}
	a.accountProfiles = account.NewProfileService(a.pool)
	documents := a.documents
	profileOptions := personalprofile.Options{
		External: a.externalSources, AppImportProviderCallBudget: cfg.ExternalApps.AppImportProviderCallBudget,
		Wiki:                   a.documents,
		EnqueuePersonalInsight: a.personalInsights.Enqueue,
	}
	a.personalProfile = personalprofile.New(a.pool, a.artifacts, personalProfileGenerator, profileOptions)
	a.externalSources.SetMailImport(func(ctx context.Context, source externalsource.MailWikiSource) error {
		_, err := documents.UpsertMailWikiSource(ctx, document.UpsertWikiSourceInput{
			TenantID: source.TenantID, OwnerActorID: source.OwnerActorID, SourceKey: source.SourceKey,
			Filename: source.Filename, Content: source.Content,
		})
		return err
	}, func(ctx context.Context, tx pgx.Tx, imported externalsource.MailImported) error {
		return document.QueueMailWikiInit(ctx, tx, document.MailWikiInitArgs{
			TenantID: imported.TenantID, OwnerActorID: imported.OwnerActorID,
			ConnectionID: imported.ConnectionID, Revision: imported.Revision,
		})
	})
}

// AddPersonalProfileWorkers registers the Personal Profile job workers, for a
// caller that runs them on a River client of its own instead of StartWorkers.
func (a *App) AddPersonalProfileWorkers(workers *river.Workers) {
	personalprofile.AddJobWorkers(workers, a.personalProfile)
}

// AddPersonalInsightWorkers registers the Personal Insight job worker, for a
// caller that runs it on a River client of its own instead of StartWorkers.
func (a *App) AddPersonalInsightWorkers(workers *river.Workers) {
	personalinsight.AddJobWorkers(workers, a.personalInsights)
}
