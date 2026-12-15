package wrappedlingerx

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Service computes tenant-scoped LingerX Wrapped summaries from real data.
type Service struct {
	reader Reader
	logger *slog.Logger
	now    func() time.Time
}

// New creates a Wrapped Service backed by PostgreSQL.
func New(pool *pgxpool.Pool, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		reader: newPostgresReader(pool, logger),
		logger: logger,
		now:    func() time.Time { return time.Now().UTC() },
	}
}

// NewWithReader creates a Wrapped Service backed by a custom Reader (for unit tests).
func NewWithReader(reader Reader, logger *slog.Logger, now func() time.Time) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	return &Service{
		reader: reader,
		logger: logger,
		now:    now,
	}
}

// GetSummary validates parameters, reads tenant-scoped facts, and computes a
// deterministic, zero-safe Wrapped summary.
func (s *Service) GetSummary(ctx context.Context, input QueryInput) (Summary, error) {
	nowUTC := s.now().UTC()
	bounds, err := NormalizeWindow(nowUTC, input)
	if err != nil {
		return Summary{}, err
	}
	snap, err := s.reader.ReadSnapshot(ctx, input, bounds)
	if err != nil {
		return Summary{}, err
	}
	return ComputeSummary(nowUTC, bounds, snap), nil
}

// NormalizeWindow validates period and year, clamps tzOffsetMinutes to [-840, 840],
// and computes exact half-open UTC boundaries for the caller's local calendar.
func NormalizeWindow(nowUTC time.Time, input QueryInput) (WindowBounds, error) {
	period := strings.TrimSpace(input.Period)
	if period == "" {
		period = PeriodYear
	}
	if period != PeriodYear && period != Period30d {
		return WindowBounds{}, fmt.Errorf("%w: unsupported period %q", ErrInvalidInput, period)
	}

	tzOffset := input.TZOffsetMinutes
	if tzOffset < MinTZOffsetMinutes {
		tzOffset = MinTZOffsetMinutes
	} else if tzOffset > MaxTZOffsetMinutes {
		tzOffset = MaxTZOffsetMinutes
	}

	localNow := toLocalClock(nowUTC, tzOffset)
	currentLocalYear := localNow.Year()
	maxYear := currentLocalYear + 1

	year := currentLocalYear
	if input.HasExplicitYear {
		if input.Year < MinYear || input.Year > maxYear {
			return WindowBounds{}, fmt.Errorf("%w: year %d out of range [%d, %d]", ErrInvalidInput, input.Year, MinYear, maxYear)
		}
		year = input.Year
	}

	offsetDur := time.Duration(tzOffset) * time.Minute
	if period == PeriodYear {
		startLocal := time.Date(year, time.January, 1, 0, 0, 0, 0, time.UTC)
		endLocalExclusive := time.Date(year+1, time.January, 1, 0, 0, 0, 0, time.UTC)
		return WindowBounds{
			Period:          PeriodYear,
			Year:            year,
			TZOffsetMinutes: tzOffset,
			StartUTC:        startLocal.Add(offsetDur),
			EndUTC:          endLocalExclusive.Add(offsetDur),
			StartLocalDate:  startLocal,
			EndLocalDate:    endLocalExclusive.AddDate(0, 0, -1),
		}, nil
	}

	// Trailing 30 local calendar days ending today (inclusive).
	todayLocal := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, time.UTC)
	startLocal := todayLocal.AddDate(0, 0, -29)
	endLocalExclusive := todayLocal.AddDate(0, 0, 1)
	return WindowBounds{
		Period:          Period30d,
		Year:            currentLocalYear,
		TZOffsetMinutes: tzOffset,
		StartUTC:        startLocal.Add(offsetDur),
		EndUTC:          endLocalExclusive.Add(offsetDur),
		StartLocalDate:  startLocal,
		EndLocalDate:    todayLocal,
	}, nil
}

// toLocalClock shifts a UTC timestamp into a synthetic UTC-typed local wall clock
// according to ECMAScript getTimezoneOffset() (UTC - local in minutes).
func toLocalClock(ts time.Time, tzOffsetMinutes int) time.Time {
	return ts.UTC().Add(-time.Duration(tzOffsetMinutes) * time.Minute)
}

func isAfterHours(localHour int) bool {
	return localHour == 23 || (localHour >= 0 && localHour < 7)
}

func dateKey(localTS time.Time) string {
	return localTS.Format("2006-01-02")
}

// ComputeSummary deterministically transforms raw tenant facts into a complete,
// non-nil, zero-safe Wrapped Summary.
func ComputeSummary(nowUTC time.Time, bounds WindowBounds, snap RawSnapshot) Summary {
	localNow := toLocalClock(nowUTC, bounds.TZOffsetMinutes)

	hourly := make([]int, 24)
	weekdayCounts := make([]int, 7)
	activeDaySet := make(map[string]struct{})

	// Prepare timeline buckets.
	var timelineLabels []string
	var timelineCounts []int
	dateToTimelineIdx := make(map[string]int)
	if bounds.Period == PeriodYear {
		timelineLabels = make([]string, 12)
		timelineCounts = make([]int, 12)
		for m := 0; m < 12; m++ {
			timelineLabels[m] = fmt.Sprintf("%02d", m+1)
		}
	} else {
		timelineLabels = make([]string, 30)
		timelineCounts = make([]int, 30)
		for i := 0; i < 30; i++ {
			d := bounds.StartLocalDate.AddDate(0, 0, i)
			timelineLabels[i] = d.Format("01-02")
			dateToTimelineIdx[d.Format("2006-01-02")] = i
		}
	}

	recordActivityTime := func(ts time.Time) {
		if ts.IsZero() {
			return
		}
		loc := toLocalClock(ts, bounds.TZOffsetMinutes)
		h := loc.Hour()
		if h >= 0 && h < 24 {
			hourly[h]++
		}
		wd := int(loc.Weekday())
		if wd >= 0 && wd < 7 {
			weekdayCounts[wd]++
		}
		dk := dateKey(loc)
		activeDaySet[dk] = struct{}{}
		if bounds.Period == PeriodYear {
			if loc.Year() == bounds.Year {
				mIdx := int(loc.Month()) - 1
				if mIdx >= 0 && mIdx < 12 {
					timelineCounts[mIdx]++
				}
			}
		} else if idx, ok := dateToTimelineIdx[dk]; ok {
			timelineCounts[idx]++
		}
	}

	totalMessages := 0
	totalUserMessages := 0
	totalAgentMessages := 0
	afterHoursAutonomy := 0
	totalAutonomyEvents := 0

	type agentAgg struct {
		id     string
		name   string
		avatar string
		role   string
		count  int
	}
	agentMap := make(map[string]*agentAgg)
	ensureAgent := func(id, name, avatar, role string) *agentAgg {
		id = strings.TrimSpace(id)
		if id == "" {
			return nil
		}
		agg, ok := agentMap[id]
		if !ok {
			if strings.TrimSpace(name) == "" {
				name = id
			}
			if role == "" {
				role = "general"
			}
			agg = &agentAgg{id: id, name: name, avatar: avatar, role: role}
			agentMap[id] = agg
		} else {
			if agg.name == agg.id && strings.TrimSpace(name) != "" {
				agg.name = name
			}
			if agg.avatar == "" && avatar != "" {
				agg.avatar = avatar
			}
			if agg.role == "general" && role == "anotherme" {
				agg.role = role
			}
		}
		return agg
	}

	type roomAgg struct {
		id           string
		title        string
		messageCount int
		agentCounts  map[string]int
		agentNames   map[string]string
	}
	roomMap := make(map[string]*roomAgg)

	directCount := 0
	delegatedCount := 0

	for _, msg := range snap.Messages {
		totalMessages++
		recordActivityTime(msg.CreatedAt)

		if msg.AuthorKind == "human" {
			totalUserMessages++
		} else if msg.AuthorKind == "agent" {
			totalAgentMessages++
			totalAutonomyEvents++
			loc := toLocalClock(msg.CreatedAt, bounds.TZOffsetMinutes)
			if isAfterHours(loc.Hour()) {
				afterHoursAutonomy++
			}
			role := msg.AgentType
			if role == "" {
				role = "general"
			}
			if agg := ensureAgent(msg.AuthorActorID, msg.AuthorName, msg.AuthorAvatar, role); agg != nil {
				agg.count++
			}
			if role == "anotherme" || msg.IsDirectRoom {
				directCount++
			} else {
				delegatedCount++
			}
		}

		if strings.TrimSpace(msg.RoomID) != "" {
			ra, ok := roomMap[msg.RoomID]
			if !ok {
				title := strings.TrimSpace(msg.RoomTitle)
				if title == "" {
					title = "Conversation"
				}
				ra = &roomAgg{
					id:          msg.RoomID,
					title:       title,
					agentCounts: make(map[string]int),
					agentNames:  make(map[string]string),
				}
				roomMap[msg.RoomID] = ra
			}
			ra.messageCount++
			if msg.AuthorKind == "agent" && strings.TrimSpace(msg.AuthorActorID) != "" {
				ra.agentCounts[msg.AuthorActorID]++
				if strings.TrimSpace(msg.AuthorName) != "" {
					ra.agentNames[msg.AuthorActorID] = msg.AuthorName
				} else {
					ra.agentNames[msg.AuthorActorID] = msg.AuthorActorID
				}
			}
		}
	}

	totalAgentRuns := 0
	for _, run := range snap.AgentRuns {
		totalAgentRuns++
		totalAutonomyEvents++
		recordActivityTime(run.CreatedAt)
		loc := toLocalClock(run.CreatedAt, bounds.TZOffsetMinutes)
		if isAfterHours(loc.Hour()) {
			afterHoursAutonomy++
		}
		role := run.AgentType
		if role == "" {
			role = "general"
		}
		if agg := ensureAgent(run.AgentActorID, run.AgentName, run.AgentAvatar, role); agg != nil {
			agg.count++
		}
		if role == "anotherme" || run.ContextKind == "meta" {
			directCount++
		} else {
			delegatedCount++
		}
	}

	automationsExecuted := 0
	automationsSucceeded := 0
	autoCountMap := make(map[string]*TopAutomation)
	for _, auto := range snap.AutomationRuns {
		automationsExecuted++
		totalAutonomyEvents++
		if auto.Status == "succeeded" || auto.Status == "fired" {
			automationsSucceeded++
		}
		recordActivityTime(auto.StartedAt)
		loc := toLocalClock(auto.StartedAt, bounds.TZOffsetMinutes)
		if isAfterHours(loc.Hour()) {
			afterHoursAutonomy++
		}
		id := strings.TrimSpace(auto.RoutineID)
		if id == "" {
			id = "automation"
		}
		name := strings.TrimSpace(auto.RoutineName)
		if name == "" {
			name = "Automation"
		}
		item, ok := autoCountMap[id]
		if !ok {
			item = &TopAutomation{ID: id, Name: name}
			autoCountMap[id] = item
		}
		item.Count++
	}

	// Top automations sorted descending by count then name.
	topAutomations := make([]TopAutomation, 0, len(autoCountMap))
	for _, item := range autoCountMap {
		topAutomations = append(topAutomations, *item)
	}
	sort.Slice(topAutomations, func(i, j int) bool {
		if topAutomations[i].Count != topAutomations[j].Count {
			return topAutomations[i].Count > topAutomations[j].Count
		}
		return topAutomations[i].Name < topAutomations[j].Name
	})
	if len(topAutomations) > 5 {
		topAutomations = topAutomations[:5]
	}

	// Peak hour & peak weekday.
	peakHour := 0
	peakHourCount := -1
	for h, c := range hourly {
		if c > peakHourCount {
			peakHourCount = c
			peakHour = h
		}
	}
	peakWeekday := 0
	peakWeekdayCount := -1
	for wd, c := range weekdayCounts {
		if c > peakWeekdayCount {
			peakWeekdayCount = c
			peakWeekday = wd
		}
	}

	peakTimelineIndex := 0
	peakTimelineCount := -1
	for idx, c := range timelineCounts {
		if c > peakTimelineCount {
			peakTimelineCount = c
			peakTimelineIndex = idx
		}
	}

	// Longest consecutive active day streak.
	longestStreak := computeLongestStreak(activeDaySet)

	// Top agents sorted descending by count then name.
	topAgents := make([]TopAgent, 0, len(agentMap))
	for _, agg := range agentMap {
		topAgents = append(topAgents, TopAgent{
			ID:     agg.id,
			Name:   agg.name,
			Avatar: agg.avatar,
			Role:   agg.role,
			Count:  agg.count,
		})
	}
	sort.Slice(topAgents, func(i, j int) bool {
		if topAgents[i].Count != topAgents[j].Count {
			return topAgents[i].Count > topAgents[j].Count
		}
		return topAgents[i].Name < topAgents[j].Name
	})
	activeAgentsCount := len(topAgents)
	if len(topAgents) > 6 {
		topAgents = topAgents[:6]
	}

	// Highlight room (most messages in period) & top collaborating agent pair.
	var highlightRoom *HighlightRoom
	var bestRoom *roomAgg
	pairWeights := make(map[string]*AgentPair)

	for _, ra := range roomMap {
		if bestRoom == nil || ra.messageCount > bestRoom.messageCount ||
			(ra.messageCount == bestRoom.messageCount && ra.id < bestRoom.id) {
			bestRoom = ra
		}
		// Compute co-occurring distinct agent pairs inside this room.
		if len(ra.agentCounts) >= 2 {
			ids := make([]string, 0, len(ra.agentCounts))
			for id := range ra.agentCounts {
				ids = append(ids, id)
			}
			sort.Strings(ids)
			for i := 0; i < len(ids); i++ {
				for j := i + 1; j < len(ids); j++ {
					aID, bID := ids[i], ids[j]
					weight := min(ra.agentCounts[aID], ra.agentCounts[bID])
					if weight <= 0 {
						continue
					}
					nameA := ra.agentNames[aID]
					nameB := ra.agentNames[bID]
					if nameA > nameB {
						nameA, nameB = nameB, nameA
					}
					key := nameA + "\x00" + nameB
					p, ok := pairWeights[key]
					if !ok {
						p = &AgentPair{AgentA: nameA, AgentB: nameB}
						pairWeights[key] = p
					}
					p.Count += weight
				}
			}
		}
	}

	if bestRoom != nil && bestRoom.messageCount > 0 {
		agentNames := make([]string, 0, len(bestRoom.agentNames))
		for _, name := range bestRoom.agentNames {
			agentNames = append(agentNames, name)
		}
		sort.Strings(agentNames)
		if len(agentNames) > 4 {
			agentNames = agentNames[:4]
		}
		highlightRoom = &HighlightRoom{
			ID:           bestRoom.id,
			Title:        bestRoom.title,
			MessageCount: bestRoom.messageCount,
			AgentNames:   agentNames,
		}
	}

	var topPair *AgentPair
	for _, p := range pairWeights {
		if topPair == nil || p.Count > topPair.Count ||
			(p.Count == topPair.Count && (p.AgentA < topPair.AgentA || (p.AgentA == topPair.AgentA && p.AgentB < topPair.AgentB))) {
			cp := *p
			topPair = &cp
		}
	}

	// Local vs Cloud model breakdown.
	localRuns := 0
	cloudRuns := 0
	var totalLocalTokens, totalCloudTokens int64
	topModels := make([]TopModel, 0, len(snap.ModelUsage))
	for _, mu := range snap.ModelUsage {
		if mu.RunCount <= 0 && mu.TotalTokens <= 0 {
			continue
		}
		isLocal := ClassifyLocalModel(mu.Provider, mu.Model, mu.LocalTokens, mu.CloudTokens)
		runs := mu.RunCount
		if runs <= 0 && mu.TotalTokens > 0 {
			runs = 1
		}
		if isLocal {
			localRuns += runs
		} else {
			cloudRuns += runs
		}
		totalLocalTokens += mu.LocalTokens
		totalCloudTokens += mu.CloudTokens
		topModels = append(topModels, TopModel{
			Name:     mu.Model,
			Provider: mu.Provider,
			IsLocal:  isLocal,
			Count:    runs,
			Tokens:   mu.TotalTokens,
		})
	}
	sort.Slice(topModels, func(i, j int) bool {
		if topModels[i].Count != topModels[j].Count {
			return topModels[i].Count > topModels[j].Count
		}
		if topModels[i].Tokens != topModels[j].Tokens {
			return topModels[i].Tokens > topModels[j].Tokens
		}
		return topModels[i].Name < topModels[j].Name
	})
	if len(topModels) > 5 {
		topModels = topModels[:5]
	}

	localRatio := 0.0
	if localRuns+cloudRuns > 0 {
		localRatio = float64(localRuns) / float64(localRuns+cloudRuns)
	} else if totalLocalTokens+totalCloudTokens > 0 {
		localRatio = float64(totalLocalTokens) / float64(totalLocalTokens+totalCloudTokens)
	}

	afterHoursRatio := 0.0
	if totalAutonomyEvents > 0 {
		afterHoursRatio = float64(afterHoursAutonomy) / float64(totalAutonomyEvents)
	}

	automationSuccessRate := 0.0
	if automationsExecuted > 0 {
		automationSuccessRate = float64(automationsSucceeded) / float64(automationsExecuted)
	}

	// Build honest Top Actions list from real activity categories.
	actionCandidates := []TopAction{
		{ID: "agent_replies", Label: "Agent Replies", Category: "crew", Count: totalAgentMessages},
		{ID: "automations", Label: "Automations", Category: "automation", Count: automationsExecuted},
		{ID: "work_items", Label: "Tasks", Category: "task", Count: snap.Knowledge.WorkItemsCreated},
		{ID: "documents", Label: "Documents", Category: "knowledge", Count: snap.Knowledge.DocsCreated},
		{ID: "memories", Label: "Memory Updates", Category: "knowledge", Count: snap.Knowledge.MemoriesAdded},
		{ID: "voice", Label: "Voice Sessions", Category: "voice", Count: snap.Knowledge.VoiceSessions},
		{ID: "live_panels", Label: "Live Panels", Category: "knowledge", Count: snap.Knowledge.LivePanelsCreated},
	}
	topActions := make([]TopAction, 0, len(actionCandidates))
	for _, a := range actionCandidates {
		if a.Count > 0 {
			topActions = append(topActions, a)
		}
	}
	sort.Slice(topActions, func(i, j int) bool {
		if topActions[i].Count != topActions[j].Count {
			return topActions[i].Count > topActions[j].Count
		}
		return topActions[i].ID < topActions[j].ID
	})
	if len(topActions) > 5 {
		topActions = topActions[:5]
	}

	// Channels list (always non-nil).
	channels := make([]ChannelFact, 0, len(snap.Channels)+1)
	seenChannel := make(map[string]bool)
	if totalMessages > 0 || totalAgentRuns > 0 {
		channels = append(channels, ChannelFact{ID: "desktop_web", Label: "LingerX", Active: true})
		seenChannel["desktop_web"] = true
	}
	for _, ch := range snap.Channels {
		id := strings.ToLower(strings.TrimSpace(ch.ID))
		if id == "" || seenChannel[id] {
			continue
		}
		seenChannel[id] = true
		channels = append(channels, ChannelFact{
			ID:     id,
			Label:  ch.Label,
			Active: ch.Active,
		})
	}

	// InstalledAt and days since install.
	var installedAt *time.Time
	daysSinceInstall := 0
	if snap.InstalledAt != nil && !snap.InstalledAt.IsZero() {
		utc := snap.InstalledAt.UTC()
		installedAt = &utc
		diff := nowUTC.Sub(utc)
		if diff > 0 {
			daysSinceInstall = int(diff.Hours()/24) + 1
		} else {
			daysSinceInstall = 1
		}
	}

	// Available years (always sorted ascending and includes current local year).
	yearSet := map[int]struct{}{
		localNow.Year(): {},
	}
	for _, y := range snap.AvailableYears {
		if y >= MinYear && y <= localNow.Year()+1 {
			yearSet[y] = struct{}{}
		}
	}
	availableYears := make([]int, 0, len(yearSet))
	for y := range yearSet {
		availableYears = append(availableYears, y)
	}
	sort.Ints(availableYears)

	totalCollaborations := totalAgentRuns + totalAgentMessages + snap.Knowledge.WorkItemsCreated
	knowledgeTotal := snap.Knowledge.MemoriesAdded + snap.Knowledge.RulesAdded + snap.Knowledge.SkillsUsed + snap.Knowledge.DocsCreated + snap.Knowledge.LivePanelsCreated
	totalEvents := totalMessages + totalAgentRuns + automationsExecuted + knowledgeTotal

	coverage := Coverage{
		HasMessages:        totalMessages > 0,
		HasAgentRuns:       totalAgentRuns > 0 || totalAgentMessages > 0,
		HasAutomations:     automationsExecuted > 0,
		HasModelUsage:      localRuns+cloudRuns > 0 || totalLocalTokens+totalCloudTokens > 0,
		HasKnowledgeGrowth: knowledgeTotal > 0,
		HasChannels:        len(channels) > 0,
	}

	activeDays := len(activeDaySet)
	isSparse := totalEvents < 5 || activeDays < 2

	// Deterministic 4-axis fingerprint & archetype.
	nightEvents := 0
	totalHourlyEvents := 0
	for h, c := range hourly {
		totalHourlyEvents += c
		if isAfterHours(h) {
			nightEvents += c
		}
	}
	nightOwl := 0.0
	if totalHourlyEvents > 0 {
		nightOwl = clamp01(float64(nightEvents) / float64(totalHourlyEvents) * 1.45)
	}
	localPurity := clamp01(localRatio)
	crewBreadth := clamp01(float64(activeAgentsCount) / 6.0)
	autonomyDensity := 0.0
	if totalEvents > 0 {
		autonomyDensity = clamp01(float64(automationsExecuted*3+totalAgentRuns) / float64(max(totalEvents, 1)))
	}

	axes := ScoreAxes{
		NightOwl:        round3(nightOwl),
		LocalPurity:     round3(localPurity),
		CrewBreadth:     round3(crewBreadth),
		AutonomyDensity: round3(autonomyDensity),
	}
	archetypeID, recommendedPalette := deriveArchetypeAndPalette(axes, activeDays, totalEvents)
	seed := deriveDeterministicSeed(bounds.Year, totalEvents, activeDays, peakHour, axes)

	return Summary{
		Meta: Meta{
			Period:            bounds.Period,
			Year:              bounds.Year,
			AvailableYears:    availableYears,
			GeneratedAt:       nowUTC,
			InstalledAt:       installedAt,
			DaysSinceInstall:  daysSinceInstall,
			ActiveDays:        activeDays,
			LongestStreakDays: longestStreak,
			IsSparse:          isSparse,
			TotalEvents:       totalEvents,
			Coverage:          coverage,
		},
		Rhythm: Rhythm{
			TotalMessages:           totalMessages,
			TotalUserMessages:       totalUserMessages,
			TotalAgentRuns:          totalAgentRuns,
			HourlyActivity:          hourly,
			PeakHour:                peakHour,
			PeakWeekday:             peakWeekday,
			AfterHoursAutonomyCount: afterHoursAutonomy,
			AfterHoursAutonomyRatio: round3(afterHoursRatio),
			TopActions:              topActions,
		},
		Crew: Crew{
			ActiveAgentsCount:   activeAgentsCount,
			TotalCollaborations: totalCollaborations,
			DirectVsDelegated: DirectVsDelegated{
				Direct:    directCount,
				Delegated: delegatedCount,
			},
			TopAgents:         topAgents,
			TopPair:           topPair,
			TimelineLabels:    timelineLabels,
			TimelineCounts:    timelineCounts,
			PeakTimelineIndex: peakTimelineIndex,
			HighlightRoom:     highlightRoom,
			Archetype: Archetype{
				ID:        archetypeID,
				ScoreAxes: axes,
			},
		},
		LocalAutonomy: LocalAutonomy{
			LocalRuns:             localRuns,
			CloudRuns:             cloudRuns,
			LocalRatio:            round3(localRatio),
			TopModels:             topModels,
			AutomationsExecuted:   automationsExecuted,
			AutomationsSucceeded:  automationsSucceeded,
			AutomationSuccessRate: round3(automationSuccessRate),
			TopAutomations:        topAutomations,
			KnowledgeGrowth: KnowledgeGrowth{
				MemoriesAdded:     snap.Knowledge.MemoriesAdded,
				RulesAdded:        snap.Knowledge.RulesAdded,
				SkillsUsed:        snap.Knowledge.SkillsUsed,
				DocsCreated:       snap.Knowledge.DocsCreated,
				LivePanelsCreated: snap.Knowledge.LivePanelsCreated,
			},
			ChannelsUsed: channels,
		},
		Fingerprint: Fingerprint{
			NightOwl:           axes.NightOwl,
			LocalPurity:        axes.LocalPurity,
			CrewBreadth:        axes.CrewBreadth,
			AutonomyDensity:    axes.AutonomyDensity,
			Seed:               seed,
			RecommendedPalette: recommendedPalette,
		},
	}
}

// ClassifyLocalModel identifies whether a provider/model usage bucket ran locally.
func ClassifyLocalModel(provider, model string, localTokens, cloudTokens int64) bool {
	if localTokens > 0 || cloudTokens > 0 {
		return localTokens >= cloudTokens
	}
	p := strings.ToLower(strings.TrimSpace(provider))
	m := strings.ToLower(strings.TrimSpace(model))
	if p == "ollama" || p == "omlx" || p == "mlx" || p == "lmstudio" || p == "local" || p == "localmodels" {
		return true
	}
	if m == "pi-default" || m == "localmodels/localmodels-agent" {
		return true
	}
	localPrefixes := []string{
		"localmodels-lib-",
		"localmodels-library/",
		"local-llama/",
		"omlx/",
		"omlx-",
		"o-mlx/",
		"o-mlx-",
		"mlx/",
		"mlx-",
		"ollama/",
		"lmstudio/",
	}
	for _, prefix := range localPrefixes {
		if strings.HasPrefix(m, prefix) {
			return true
		}
	}
	return false
}

func computeLongestStreak(daySet map[string]struct{}) int {
	if len(daySet) == 0 {
		return 0
	}
	days := make([]time.Time, 0, len(daySet))
	for dk := range daySet {
		t, err := time.Parse("2006-01-02", dk)
		if err == nil {
			days = append(days, t)
		}
	}
	if len(days) == 0 {
		return 0
	}
	sort.Slice(days, func(i, j int) bool { return days[i].Before(days[j]) })
	best := 1
	current := 1
	for i := 1; i < len(days); i++ {
		if days[i].Equal(days[i-1].AddDate(0, 0, 1)) {
			current++
			if current > best {
				best = current
			}
		} else if !days[i].Equal(days[i-1]) {
			current = 1
		}
	}
	return best
}

func deriveArchetypeAndPalette(axes ScoreAxes, activeDays, totalEvents int) (string, string) {
	if totalEvents == 0 || activeDays == 0 {
		return "steady_builder", "crimson"
	}
	if axes.LocalPurity >= 0.65 && axes.LocalPurity >= axes.CrewBreadth && axes.LocalPurity >= axes.NightOwl {
		return "local_sovereign", "emerald"
	}
	if axes.NightOwl >= 0.45 && axes.NightOwl >= axes.CrewBreadth && axes.NightOwl >= axes.AutonomyDensity {
		return "night_architect", "crimson"
	}
	if axes.CrewBreadth >= 0.50 && axes.CrewBreadth >= axes.AutonomyDensity {
		return "orchestrator", "orchid"
	}
	if axes.AutonomyDensity >= 0.40 {
		return "automation_artisan", "cobalt"
	}
	return "steady_builder", "crimson"
}

func deriveDeterministicSeed(year, totalEvents, activeDays, peakHour int, axes ScoreAxes) float64 {
	raw := float64(year%97)*0.17 +
		float64(totalEvents%997)*0.013 +
		float64(activeDays)*0.071 +
		float64(peakHour)*0.113 +
		axes.NightOwl*1.9 +
		axes.LocalPurity*2.3 +
		axes.CrewBreadth*2.9 +
		axes.AutonomyDensity*3.1
	return round3(math.Mod(raw, 10.0) + 0.5)
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func round3(v float64) float64 {
	return math.Round(v*1000) / 1000
}
