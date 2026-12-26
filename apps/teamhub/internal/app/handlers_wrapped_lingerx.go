package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wrappedlingerx"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getTenantWrappedSummary(c *gin.Context) {
	principal := currentPrincipal(c)
	if !principal.inSpace(c.Param("tenantId")) {
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Space membership was not found for Wrapped summary")
		return
	}
	if a.wrappedLingerX == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Wrapped summary service is unavailable")
		return
	}

	params := contractParams[httpapi.GetTenantWrappedSummaryParams](c)
	input := wrappedlingerx.QueryInput{
		TenantID:     principal.Session.HumanTenantID,
		AccountID:    principal.Session.AccountID,
		HumanActorID: principal.Session.HumanActorID,
	}
	if params.Period != nil {
		input.Period = string(*params.Period)
	}
	if params.Year != nil {
		input.Year = *params.Year
		input.HasExplicitYear = true
	}
	if params.Tz != nil {
		input.TimeZone = *params.Tz
	}
	if params.TzOffsetMinutes != nil {
		input.TZOffsetMinutes = *params.TzOffsetMinutes
	}

	summary, err := a.wrappedLingerX.GetSummary(c.Request.Context(), input)
	if err != nil {
		if errors.Is(err, wrappedlingerx.ErrInvalidInput) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
			return
		}
		a.internalError(c, "get tenant wrapped summary", err)
		return
	}

	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, toPublicWrappedSummary(summary))
}

func toPublicWrappedSummary(s wrappedlingerx.Summary) httpapi.WrappedSummaryResponse {
	topActions := make([]httpapi.WrappedTopAction, 0, len(s.Rhythm.TopActions))
	for _, a := range s.Rhythm.TopActions {
		topActions = append(topActions, httpapi.WrappedTopAction{
			Id:       a.ID,
			Label:    a.Label,
			Category: a.Category,
			Count:    a.Count,
		})
	}

	topAgents := make([]httpapi.WrappedTopAgent, 0, len(s.Crew.TopAgents))
	for _, ag := range s.Crew.TopAgents {
		item := httpapi.WrappedTopAgent{
			Id:    ag.ID,
			Name:  ag.Name,
			Role:  ag.Role,
			Count: ag.Count,
		}
		if ag.Avatar != "" {
			av := ag.Avatar
			item.Avatar = &av
		}
		topAgents = append(topAgents, item)
	}

	var topPair *httpapi.WrappedAgentPair
	if s.Crew.TopPair != nil {
		topPair = &httpapi.WrappedAgentPair{
			AgentA: s.Crew.TopPair.AgentA,
			AgentB: s.Crew.TopPair.AgentB,
			Count:  s.Crew.TopPair.Count,
		}
	}

	var highlightRoom *httpapi.WrappedHighlightRoom
	if s.Crew.HighlightRoom != nil {
		names := s.Crew.HighlightRoom.AgentNames
		if names == nil {
			names = []string{}
		}
		highlightRoom = &httpapi.WrappedHighlightRoom{
			Id:           s.Crew.HighlightRoom.ID,
			Title:        s.Crew.HighlightRoom.Title,
			MessageCount: s.Crew.HighlightRoom.MessageCount,
			AgentNames:   names,
		}
	}

	topModels := make([]httpapi.WrappedTopModel, 0, len(s.LocalAutonomy.TopModels))
	for _, m := range s.LocalAutonomy.TopModels {
		topModels = append(topModels, httpapi.WrappedTopModel{
			Name:     m.Name,
			Provider: m.Provider,
			IsLocal:  m.IsLocal,
			Count:    m.Count,
			Tokens:   m.Tokens,
		})
	}

	topAutomations := make([]httpapi.WrappedTopAutomation, 0, len(s.LocalAutonomy.TopAutomations))
	for _, auto := range s.LocalAutonomy.TopAutomations {
		topAutomations = append(topAutomations, httpapi.WrappedTopAutomation{
			Id:    auto.ID,
			Name:  auto.Name,
			Count: auto.Count,
		})
	}

	channels := make([]httpapi.WrappedChannelUsed, 0, len(s.LocalAutonomy.ChannelsUsed))
	for _, ch := range s.LocalAutonomy.ChannelsUsed {
		channels = append(channels, httpapi.WrappedChannelUsed{
			Id:     ch.ID,
			Label:  ch.Label,
			Active: ch.Active,
		})
	}

	hourly := s.Rhythm.HourlyActivity
	if len(hourly) != 24 {
		hourly = make([]int, 24)
	}
	availableYears := s.Meta.AvailableYears
	if availableYears == nil {
		availableYears = []int{}
	}
	timelineLabels := s.Crew.TimelineLabels
	if timelineLabels == nil {
		timelineLabels = []string{}
	}
	timelineCounts := s.Crew.TimelineCounts
	if timelineCounts == nil {
		timelineCounts = []int{}
	}

	var story *httpapi.WrappedStoryData
	if s.Story != nil {
		daily := make([]httpapi.WrappedDailyActivity, 0, len(s.Story.DailyActivity))
		for _, item := range s.Story.DailyActivity {
			daily = append(daily, httpapi.WrappedDailyActivity{
				Day:          item.Day,
				TotalEvents:  item.TotalEvents,
				UserMessages: item.UserMessages,
				AgentEvents:  item.AgentEvents,
			})
		}

		families := make([]httpapi.WrappedFamilyShareBucket, 0, len(s.Story.FamilyTimeline))
		for _, item := range s.Story.FamilyTimeline {
			families = append(families, httpapi.WrappedFamilyShareBucket{
				Start:     item.Start,
				TotalRuns: item.TotalRuns,
				Local:     item.Local,
				Claude:    item.Claude,
				Openai:    item.OpenAI,
				Gemini:    item.Gemini,
				Other:     item.Other,
			})
		}

		modelDays := make([]httpapi.WrappedMainModelDay, 0, len(s.Story.MainModelDays))
		for _, item := range s.Story.MainModelDays {
			modelDays = append(modelDays, httpapi.WrappedMainModelDay{
				Day:    item.Day,
				Model:  item.Model,
				Family: httpapi.WrappedModelFamily(item.Family),
			})
		}

		modelRanks := make([]httpapi.WrappedMainModelRank, 0, len(s.Story.MainModelRanking))
		for _, item := range s.Story.MainModelRanking {
			modelRanks = append(modelRanks, httpapi.WrappedMainModelRank{
				Model:   item.Model,
				Family:  httpapi.WrappedModelFamily(item.Family),
				IsLocal: item.IsLocal,
				Days:    item.Days,
				Runs:    item.Runs,
				Tokens:  item.Tokens,
			})
		}

		devices := make([]httpapi.WrappedDevice, 0, len(s.Story.Devices))
		for _, item := range s.Story.Devices {
			devices = append(devices, httpapi.WrappedDevice{
				Id:     item.ID,
				Label:  item.Label,
				Kind:   httpapi.WrappedDeviceKind(item.Kind),
				Status: item.Status,
			})
		}

		flows := make([]httpapi.WrappedAgentFlow, 0, len(s.Story.AgentFlows))
		for _, item := range s.Story.AgentFlows {
			flows = append(flows, httpapi.WrappedAgentFlow{
				FromName: item.FromName,
				ToName:   item.ToName,
				Count:    item.Count,
			})
		}

		roomDaily := make([]httpapi.WrappedHighlightRoomDay, 0, len(s.Story.HighlightRoomDaily))
		for _, item := range s.Story.HighlightRoomDaily {
			roomDaily = append(roomDaily, httpapi.WrappedHighlightRoomDay{
				Day:   item.Day,
				Count: item.Count,
			})
		}

		var peakWorkday *httpapi.WrappedPeakWorkday
		if s.Story.PeakWorkday != nil {
			segs := make([]httpapi.WrappedPeakWorkdaySegment, 0, len(s.Story.PeakWorkday.Segments))
			for _, seg := range s.Story.PeakWorkday.Segments {
				segs = append(segs, httpapi.WrappedPeakWorkdaySegment{
					Label: seg.Label,
					Hours: seg.Hours,
					Count: seg.Count,
				})
			}
			peakWorkday = &httpapi.WrappedPeakWorkday{
				Day:         s.Story.PeakWorkday.Day,
				AgentHours:  s.Story.PeakWorkday.AgentHours,
				TotalEvents: s.Story.PeakWorkday.TotalEvents,
				Segments:    segs,
			}
		}

		story = &httpapi.WrappedStoryData{
			DailyActivity:      daily,
			FamilyTimeline:     families,
			MainModelDays:      modelDays,
			MainModelRanking:   modelRanks,
			Devices:            devices,
			AgentFlows:         flows,
			HighlightRoomDaily: roomDaily,
			PeakWorkday:        peakWorkday,
			TotalTokens:        s.Story.TotalTokens,
			EstimatedCostUsd:   s.Story.EstimatedCostUsd,
		}
	}

	return httpapi.WrappedSummaryResponse{
		Meta: httpapi.WrappedMeta{
			Period:            httpapi.WrappedPeriod(s.Meta.Period),
			Year:              s.Meta.Year,
			AvailableYears:    availableYears,
			GeneratedAt:       s.Meta.GeneratedAt,
			InstalledAt:       s.Meta.InstalledAt,
			DaysSinceInstall:  s.Meta.DaysSinceInstall,
			ActiveDays:        s.Meta.ActiveDays,
			LongestStreakDays: s.Meta.LongestStreakDays,
			IsSparse:          s.Meta.IsSparse,
			TotalEvents:       s.Meta.TotalEvents,
			Coverage: httpapi.WrappedCoverage{
				HasMessages:        s.Meta.Coverage.HasMessages,
				HasAgentRuns:       s.Meta.Coverage.HasAgentRuns,
				HasAutomations:     s.Meta.Coverage.HasAutomations,
				HasModelUsage:      s.Meta.Coverage.HasModelUsage,
				HasKnowledgeGrowth: s.Meta.Coverage.HasKnowledgeGrowth,
				HasChannels:        s.Meta.Coverage.HasChannels,
			},
		},
		Rhythm: httpapi.WrappedRhythm{
			TotalMessages:           s.Rhythm.TotalMessages,
			TotalUserMessages:       s.Rhythm.TotalUserMessages,
			TotalAgentRuns:          s.Rhythm.TotalAgentRuns,
			HourlyActivity:          hourly,
			PeakHour:                s.Rhythm.PeakHour,
			PeakWeekday:             s.Rhythm.PeakWeekday,
			AfterHoursAutonomyCount: s.Rhythm.AfterHoursAutonomyCount,
			AfterHoursAutonomyRatio: s.Rhythm.AfterHoursAutonomyRatio,
			TopActions:              topActions,
		},
		Crew: httpapi.WrappedCrew{
			ActiveAgentsCount:   s.Crew.ActiveAgentsCount,
			TotalCollaborations: s.Crew.TotalCollaborations,
			DirectVsDelegated: httpapi.WrappedDirectVsDelegated{
				Direct:    s.Crew.DirectVsDelegated.Direct,
				Delegated: s.Crew.DirectVsDelegated.Delegated,
			},
			TopAgents:         topAgents,
			TopPair:           topPair,
			TimelineLabels:    timelineLabels,
			TimelineCounts:    timelineCounts,
			PeakTimelineIndex: s.Crew.PeakTimelineIndex,
			HighlightRoom:     highlightRoom,
			Archetype: httpapi.WrappedArchetype{
				Id: httpapi.WrappedArchetypeId(s.Crew.Archetype.ID),
				ScoreAxes: httpapi.WrappedScoreAxes{
					NightOwl:        s.Crew.Archetype.ScoreAxes.NightOwl,
					LocalPurity:     s.Crew.Archetype.ScoreAxes.LocalPurity,
					CrewBreadth:     s.Crew.Archetype.ScoreAxes.CrewBreadth,
					AutonomyDensity: s.Crew.Archetype.ScoreAxes.AutonomyDensity,
				},
			},
		},
		LocalAutonomy: httpapi.WrappedLocalAutonomy{
			LocalRuns:             s.LocalAutonomy.LocalRuns,
			CloudRuns:             s.LocalAutonomy.CloudRuns,
			LocalRatio:            s.LocalAutonomy.LocalRatio,
			TopModels:             topModels,
			AutomationsExecuted:   s.LocalAutonomy.AutomationsExecuted,
			AutomationsSucceeded:  s.LocalAutonomy.AutomationsSucceeded,
			AutomationSuccessRate: s.LocalAutonomy.AutomationSuccessRate,
			TopAutomations:        topAutomations,
			KnowledgeGrowth: httpapi.WrappedKnowledgeGrowth{
				MemoriesAdded:     s.LocalAutonomy.KnowledgeGrowth.MemoriesAdded,
				RulesAdded:        s.LocalAutonomy.KnowledgeGrowth.RulesAdded,
				DocsCreated:       s.LocalAutonomy.KnowledgeGrowth.DocsCreated,
				LivePanelsCreated: s.LocalAutonomy.KnowledgeGrowth.LivePanelsCreated,
			},
			EnabledSkillsCount: s.LocalAutonomy.EnabledSkillsCount,
			ChannelsUsed:       channels,
		},
		Fingerprint: httpapi.WrappedFingerprint{
			NightOwl:           s.Fingerprint.NightOwl,
			LocalPurity:        s.Fingerprint.LocalPurity,
			CrewBreadth:        s.Fingerprint.CrewBreadth,
			AutonomyDensity:    s.Fingerprint.AutonomyDensity,
			Seed:               s.Fingerprint.Seed,
			RecommendedPalette: httpapi.WrappedPaletteId(s.Fingerprint.RecommendedPalette),
		},
		Story: story,
	}
}
