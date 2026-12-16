package reminder

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
)

const (
	slackAuxRecentHistoryLimit = 25
	slackAuxThreadRepliesLimit = 25
	slackAuxMaxTrackedPerChan  = 48
	slackAuxMaxStagedPerChan   = 256
	slackAuxMaxThreadsPerChan  = 64
	slackAuxMaxSeenReactions   = 500
	slackAuxMaxThreadPages     = 4
)

// fetchSlackReactionsAndThreads executes an independent pull pass for Slack
// reactions added to historical (pre-checkpoint) messages and normal
// (non-broadcast) thread replies using independent per-thread cursors and
// persistent EventIDs. Previously tracked messages and active threads outside
// the recent history window are polled BEFORE merging new messages and pruning
// so scrolled-off messages (position 26+) never lose delayed reactions or
// normal thread replies. Caller cursor is never mutated.
func fetchSlackReactionsAndThreads(
	ctx context.Context,
	provider *composio.Client,
	ca string,
	cursor pollCursor,
	incrementalEvents []ListenerEvent,
) ([]ListenerEvent, *slackAuxPollCursor, error) {
	aux := cloneSlackAuxCursor(cursor.SlackAux)
	if aux == nil {
		aux = &slackAuxPollCursor{}
	}
	if aux.BootstrappedChannels == nil {
		aux.BootstrappedChannels = map[string]bool{}
	}
	if aux.ThreadCursors == nil {
		aux.ThreadCursors = map[string]map[string]string{}
	}
	if aux.SeenReactions == nil {
		aux.SeenReactions = map[string]bool{}
	}
	if aux.TrackedMessages == nil {
		aux.TrackedMessages = map[string][]string{}
	}
	if aux.StagedTrackedMessages == nil {
		aux.StagedTrackedMessages = map[string][]string{}
	}

	identity, err := provider.IdentifySlack(ctx, ca)
	if err != nil {
		return nil, aux, err
	}
	channels, err := provider.ListSlackChannels(ctx, ca)
	if err != nil {
		return nil, aux, err
	}
	if len(channels) == 0 {
		return nil, aux, nil
	}
	sortSlackChannelsByID(channels)
	index := 0
	for index < len(channels)-1 && channels[index].ID < aux.ChannelID {
		index++
	}
	channel := channels[index]
	nextChannel := channels[(index+1)%len(channels)].ID
	bootstrapped := aux.BootstrappedChannels[channel.ID]

	// Snapshot previously tracked messages and staged incremental additions for
	// this channel BEFORE merging or pruning so polling other channels never
	// evicts older tracked timestamps before this channel completes its pass.
	previouslyTracked := slices.Clone(aux.TrackedMessages[channel.ID])
	stagedForChan := slices.Clone(aux.StagedTrackedMessages[channel.ID])
	var incrementalChanTs []string
	for _, ev := range incrementalEvents {
		if ev.EventKind == "reaction" && ev.EventID != "" {
			aux.SeenReactions[ev.EventID] = true
		}
		if ev.EventKind == "message" && ev.ChannelID != "" && ev.MessageID != "" {
			if ev.ChannelID == channel.ID {
				incrementalChanTs = append(incrementalChanTs, ev.MessageID)
			} else {
				aux.StagedTrackedMessages[ev.ChannelID] = appendStagedSlackMessage(aux.StagedTrackedMessages[ev.ChannelID], ev.MessageID)
			}
		}
	}

	recentPage, err := provider.ListSlackChannelRecentMessages(ctx, ca, channel.ID, slackAuxRecentHistoryLimit)
	if err != nil {
		return nil, aux, err
	}
	if aux.ThreadCursors[channel.ID] == nil {
		aux.ThreadCursors[channel.ID] = map[string]string{}
	}
	threadMap := aux.ThreadCursors[channel.ID]
	existingThreadRoots := make([]string, 0, len(threadMap))
	for rootTs := range threadMap {
		existingThreadRoots = append(existingThreadRoots, rootTs)
	}
	sort.Strings(existingThreadRoots)

	var events []ListenerEvent
	seenRecentTs := make(map[string]struct{}, len(recentPage.Messages))
	for _, m := range recentPage.Messages {
		if m.Ts != "" {
			seenRecentTs[m.Ts] = struct{}{}
		}
	}

	collectReactions := func(msg composio.SlackMessage) {
		isOwnerMsg := (identity.UserID != "" && strings.EqualFold(strings.TrimSpace(msg.User), strings.TrimSpace(identity.UserID))) ||
			(identity.BotID != "" && strings.EqualFold(strings.TrimSpace(msg.BotID), strings.TrimSpace(identity.BotID)))
		targetAuthor := strings.TrimSpace(msg.User)
		targetBotID := strings.TrimSpace(msg.BotID)
		if targetAuthor == "" {
			targetAuthor = targetBotID
		}
		for _, rx := range msg.Reactions {
			for _, reactor := range rx.Users {
				reactorID := strings.TrimSpace(reactor)
				if reactorID == "" {
					continue
				}
				eventID := channel.ID + ":" + msg.Ts + ":rx:" + rx.Name + ":" + reactorID
				if aux.SeenReactions[eventID] {
					continue
				}
				aux.SeenReactions[eventID] = true
				if !bootstrapped {
					continue
				}
				rxSelf := isSlackOwnerUser(identity, reactorID)
				events = append(events, ListenerEvent{
					Source:         ListenerSlack,
					EventID:        eventID,
					EventKind:      "reaction",
					Channel:        channel.Name,
					ChannelID:      channel.ID,
					WorkspaceID:    identity.TeamID,
					Sender:         reactorID,
					Text:           msg.Text,
					Reaction:       rx.Name,
					IsOnMine:       isOwnerMsg,
					TargetAuthorID: targetAuthor,
					TargetBotID:    targetBotID,
					IsSelfActor:    rxSelf,
					MessageID:      msg.Ts,
					ThreadID:       msg.ThreadTs,
				})
			}
		}
	}

	pollThreadReplies := func(rootTs, latestHint string) error {
		prevReplyTs := threadMap[rootTs]
		if !bootstrapped {
			baseline := latestHint
			if baseline == "" {
				baseline = rootTs
			}
			threadMap[rootTs] = max(prevReplyTs, baseline)
			return nil
		}
		if prevReplyTs != "" && latestHint != "" && latestHint <= prevReplyTs {
			return nil
		}
		newestReply := prevReplyTs
		pageCursor := ""
		for pageNum := 0; pageNum < slackAuxMaxThreadPages; pageNum++ {
			repliesPage, rerr := provider.ListSlackThreadRepliesPage(ctx, ca, channel.ID, rootTs, prevReplyTs, pageCursor, slackAuxThreadRepliesLimit)
			if rerr != nil {
				var accessErr *composio.SlackAccessError
				var apiErr *composio.SlackAPIError
				if errors.As(rerr, &accessErr) {
					return nil
				}
				if errors.As(rerr, &apiErr) && (apiErr.Code == "thread_not_found" || apiErr.Code == "message_not_found") {
					delete(threadMap, rootTs)
					return nil
				}
				return rerr
			}
			for _, rep := range repliesPage.Messages {
				if rep.Ts == "" {
					continue
				}
				collectReactions(rep)
				if rep.Ts == rootTs {
					continue // skip root message itself
				}
				if prevReplyTs != "" && rep.Ts <= prevReplyTs {
					continue
				}
				if rep.Ts > newestReply {
					newestReply = rep.Ts
				}
				isBotRep := rep.Subtype == "bot_message" || strings.TrimSpace(rep.BotID) != ""
				isOwnerRep := identity.UserID != "" && strings.EqualFold(strings.TrimSpace(rep.User), strings.TrimSpace(identity.UserID))
				threadID := rep.ThreadTs
				if threadID == "" {
					threadID = rootTs
				}
				events = append(events, ListenerEvent{
					Source:      ListenerSlack,
					EventID:     channel.ID + ":thread:" + rootTs + ":" + rep.Ts,
					EventKind:   "message",
					Channel:     channel.Name,
					ChannelID:   channel.ID,
					WorkspaceID: identity.TeamID,
					Sender:      rep.User,
					Text:        rep.Text,
					IsMention:   strings.Contains(rep.Text, "<@"+identity.UserID+">"),
					IsSelfActor: isOwnerRep,
					IsBot:       isBotRep,
					BotID:       strings.TrimSpace(rep.BotID),
					MessageID:   rep.Ts,
					ThreadID:    threadID,
				})
			}
			if repliesPage.NextCursor == "" {
				break
			}
			pageCursor = repliesPage.NextCursor
		}
		if newestReply == "" && latestHint != "" {
			newestReply = latestHint
		}
		if newestReply != "" {
			threadMap[rootTs] = max(prevReplyTs, newestReply)
		}
		return nil
	}

	deletedTracked := map[string]struct{}{}
	polledHistoricalThreads := map[string]struct{}{}

	// Step 1: Independently poll delayed reactions on previously tracked,
	// staged, and older incremental messages that already scrolled past
	// recentPage.Messages BEFORE merging or pruning TrackedMessages.
	if bootstrapped {
		historicalCandidates := mergeUniqueSortedStrings(previouslyTracked, stagedForChan, incrementalChanTs)
		for _, trackedTs := range historicalCandidates {
			if _, inRecent := seenRecentTs[trackedTs]; inRecent {
				continue
			}
			msg, rerr := provider.GetSlackMessageReactions(ctx, ca, channel.ID, trackedTs)
			if rerr != nil {
				var accessErr *composio.SlackAccessError
				var apiErr *composio.SlackAPIError
				if errors.As(rerr, &accessErr) {
					continue
				}
				if errors.As(rerr, &apiErr) && apiErr.Code == "message_not_found" {
					deletedTracked[trackedTs] = struct{}{}
					continue
				}
				return nil, aux, rerr
			}
			collectReactions(msg)
			if msg.ReplyCount > 0 || msg.LatestReply != "" {
				polledHistoricalThreads[trackedTs] = struct{}{}
				if err := pollThreadReplies(trackedTs, msg.LatestReply); err != nil {
					return nil, aux, err
				}
			}
		}

		// Step 2: Independently poll stored active thread roots that already
		// scrolled past recentPage.Messages so normal (non-broadcast) replies
		// on older threads are never dropped.
		for _, rootTs := range existingThreadRoots {
			if _, inRecent := seenRecentTs[rootTs]; inRecent {
				continue
			}
			if _, already := polledHistoricalThreads[rootTs]; already {
				continue
			}
			if err := pollThreadReplies(rootTs, ""); err != nil {
				return nil, aux, err
			}
		}
	}

	// Step 3: Process the current recent history page (reactions + active threads).
	recentTracked := make([]string, 0, len(recentPage.Messages))
	for _, m := range recentPage.Messages {
		if m.Ts == "" {
			continue
		}
		recentTracked = append(recentTracked, m.Ts)
		collectReactions(m)
		if m.ReplyCount <= 0 && m.LatestReply == "" {
			continue
		}
		if err := pollThreadReplies(m.Ts, m.LatestReply); err != nil {
			return nil, aux, err
		}
	}

	// Step 4: Merge staged + incremental + recent timestamps and apply
	// controlled pruning ONLY AFTER this channel completed its own aux poll.
	merged := mergeUniqueSortedStrings(previouslyTracked, stagedForChan, incrementalChanTs, recentTracked)
	filtered := merged[:0]
	for _, ts := range merged {
		if _, removed := deletedTracked[ts]; removed {
			continue
		}
		filtered = append(filtered, ts)
	}
	if len(filtered) > slackAuxMaxTrackedPerChan {
		filtered = filtered[len(filtered)-slackAuxMaxTrackedPerChan:]
	}
	aux.TrackedMessages[channel.ID] = filtered
	delete(aux.StagedTrackedMessages, channel.ID)

	aux.BootstrappedChannels[channel.ID] = true
	aux.ChannelID = nextChannel
	pruneSlackThreadCursors(threadMap, slackAuxMaxThreadsPerChan)
	pruneSlackSeenReactions(aux.SeenReactions, slackAuxMaxSeenReactions)
	return events, aux, nil
}

func mergeUniqueSortedStrings(slicesList ...[]string) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, group := range slicesList {
		for _, raw := range group {
			ts := strings.TrimSpace(raw)
			if ts == "" {
				continue
			}
			if _, exists := seen[ts]; exists {
				continue
			}
			seen[ts] = struct{}{}
			out = append(out, ts)
		}
	}
	sort.Strings(out)
	return out
}

func appendStagedSlackMessage(existing []string, ts string) []string {
	ts = strings.TrimSpace(ts)
	if ts == "" {
		return existing
	}
	if slices.Contains(existing, ts) {
		return existing
	}
	out := append(slices.Clone(existing), ts)
	sort.Strings(out)
	if len(out) > slackAuxMaxStagedPerChan {
		out = out[len(out)-slackAuxMaxStagedPerChan:]
	}
	return out
}

func pruneSlackThreadCursors(threads map[string]string, maxEntries int) {
	if len(threads) <= maxEntries {
		return
	}
	keys := make([]string, 0, len(threads))
	for k := range threads {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		actI := max(keys[i], threads[keys[i]])
		actJ := max(keys[j], threads[keys[j]])
		if actI != actJ {
			return actI < actJ
		}
		return keys[i] < keys[j]
	})
	for _, k := range keys[:len(keys)-maxEntries] {
		delete(threads, k)
	}
}

func pruneSlackSeenReactions(seen map[string]bool, maxEntries int) {
	if len(seen) <= maxEntries {
		return
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys[:len(keys)-maxEntries] {
		delete(seen, k)
	}
}

func sortSlackChannelsByID(channels []composio.SlackChannel) {
	sort.Slice(channels, func(i, j int) bool { return channels[i].ID < channels[j].ID })
}

func isSlackOwnerUser(identity composio.SlackIdentity, userID string) bool {
	return identity.UserID != "" && strings.EqualFold(strings.TrimSpace(userID), strings.TrimSpace(identity.UserID))
}
