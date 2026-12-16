package app

import (
	"context"
	"errors"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

type routineExternalDeliveryAdapter struct {
	externalChannels *externalchannel.Service
	composioClient   *composio.Client
}

func (d *routineExternalDeliveryAdapter) DeliverToExternalChannel(
	ctx context.Context,
	tenantID, _ string,
	route reminder.ExternalDeliveryRoute,
	text string,
) (reminder.ExternalDeliveryReceipt, error) {
	if route.UseBindingBotToken && d.externalChannels != nil {
		receipt, err := d.externalChannels.PostSlackBotChannelMessageWithIdempotency(
			ctx,
			tenantID,
			route.BindingID,
			route.BindingAgentActorID,
			route.ExternalChannelID,
			text,
			route.IdempotencyKey,
		)
		if err != nil {
			return reminder.ExternalDeliveryReceipt{}, err
		}
		return reminder.ExternalDeliveryReceipt{
			ExternalMessageID: receipt.ExternalMessageID,
			BotActorID:        receipt.BotActorID,
		}, nil
	}
	if route.UpstreamConnectionID != "" && d.composioClient != nil {
		posted, err := d.composioClient.PostSlackChannelMessageWithMetadata(ctx, route.UpstreamConnectionID, route.ExternalChannelID, text, route.IdempotencyKey)
		if err != nil {
			return reminder.ExternalDeliveryReceipt{}, err
		}
		return reminder.ExternalDeliveryReceipt{
			ExternalMessageID: posted.Ts,
			BotActorID:        route.BotActorID,
		}, nil
	}
	return reminder.ExternalDeliveryReceipt{}, errors.New("no configured outbound channel transport for external delivery")
}

func (d *routineExternalDeliveryAdapter) DeliverToLinearIssue(
	ctx context.Context,
	tenantID, _ string,
	route reminder.ExternalDeliveryRoute,
	issueIdentifier, body string,
) (reminder.ExternalDeliveryReceipt, error) {
	if route.UpstreamConnectionID != "" && d.composioClient != nil {
		commentID, err := d.composioClient.CreateLinearIssueComment(ctx, route.UpstreamConnectionID, issueIdentifier, body)
		if err != nil {
			return reminder.ExternalDeliveryReceipt{}, err
		}
		return reminder.ExternalDeliveryReceipt{
			ExternalMessageID: commentID,
			BotActorID:        route.BotActorID,
		}, nil
	}
	if route.UseBindingBotToken && d.externalChannels != nil {
		receipt, err := d.externalChannels.PostLinearBotIssueComment(
			ctx,
			tenantID,
			route.BindingID,
			route.BindingAgentActorID,
			issueIdentifier,
			body,
		)
		if err != nil {
			return reminder.ExternalDeliveryReceipt{}, err
		}
		return reminder.ExternalDeliveryReceipt{
			ExternalMessageID: receipt.ExternalMessageID,
			BotActorID:        receipt.BotActorID,
		}, nil
	}
	return reminder.ExternalDeliveryReceipt{}, errors.New("no configured Linear transport for external delivery")
}

func (a *App) registerRoutineExternalDelivery(runtimeState *agentruntimestate.Service) {
	if a.reminders == nil {
		return
	}
	a.reminders.SetExternalDeliveryDispatcher(&routineExternalDeliveryAdapter{
		externalChannels: a.externalChannels,
		composioClient:   a.composioClient,
	}, &a.activity.ledger)
	if runtimeState != nil {
		runtimeState.SetRoutineExternalDeliveryEnqueuer(a.reminders.EnqueueExternalDeliveryTx)
	}
}
