package wrappedlingerx

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"sort"
	"strings"
	"time"
	_ "time/tzdata"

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

func loadValidatedTimeZone(raw string) (*time.Location, string, error) {
	tz := strings.TrimSpace(raw)
	if tz == "" {
		return nil, "", nil
	}
	if len(tz) > MaxTimeZoneNameLen || strings.EqualFold(tz, "local") {
		return nil, "", fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, tz)
	}
	for _, r := range tz {
		if r <= 0x20 || r == 0x7f {
			return nil, "", fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, tz)
		}
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, "", fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, tz)
	}
	return loc, tz, nil
}

// NormalizeWindow validates period, year, and IANA timezone (with legacy
// tzOffsetMinutes fallback clamped to [-840, 840]) and computes exact half-open
// UTC boundaries for the caller's local calendar across DST transitions.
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

	loc, tzName, err := loadValidatedTimeZone(input.TimeZone)
	if err != nil {
		return WindowBounds{}, err
	}
	if loc == nil {
		// ECMAScript getTimezoneOffset() returns UTC - local in minutes (e.g. -480 for UTC+8).
		loc = time.FixedZone("", -tzOffset*60)
	}

	localNow := nowUTC.UTC().In(loc)
	currentLocalYear := localNow.Year()
	maxYear := currentLocalYear + 1

	year := currentLocalYear
	if input.HasExplicitYear {
		if input.Year < MinYear || input.Year > maxYear {
			return WindowBounds{}, fmt.Errorf("%w: year %d out of range [%d, %d]", ErrInvalidInput, input.Year, MinYear, maxYear)
		}
		year = input.Year
	}

	if period == PeriodYear {
		startLocal := time.Date(year, time.January, 1, 0, 0, 0, 0, loc)
		endLocalExclusive := time.Date(year+1, time.January, 1, 0, 0, 0, 0, loc)
		return WindowBounds{
			Period:          PeriodYear,
			Year:            year,
			HumanActorID:    strings.TrimSpace(input.HumanActorID),
			TimeZone:        tzName,
			TZOffsetMinutes: tzOffset,
			Location:        loc,
			StartUTC:        startLocal.UTC(),
			EndUTC:          endLocalExclusive.UTC(),
			StartLocalDate:  time.Date(year, time.January, 1, 0, 0, 0, 0, time.UTC),
			EndLocalDate:    time.Date(year, time.December, 31, 0, 0, 0, 0, time.UTC),
		}, nil
	}

	// Trailing 30 local calendar days ending today (inclusive), honoring DST transitions.
	todayMidnight := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
	startLocal := todayMidnight.AddDate(0, 0, -29)
	endLocalExclusive := todayMidnight.AddDate(0, 0, 1)
	return WindowBounds{
		Period:          Period30d,
		Year:            currentLocalYear,
		HumanActorID:    strings.TrimSpace(input.HumanActorID),
		TimeZone:        tzName,
		TZOffsetMinutes: tzOffset,
		Location:        loc,
		StartUTC:        startLocal.UTC(),
		EndUTC:          endLocalExclusive.UTC(),
		StartLocalDate:  time.Date(startLocal.Year(), startLocal.Month(), startLocal.Day(), 0, 0, 0, 0, time.UTC),
		EndLocalDate:    time.Date(todayMidnight.Year(), todayMidnight.Month(), todayMidnight.Day(), 0, 0, 0, 0, time.UTC),
	}, nil
}

func resolveLocation(bounds WindowBounds) *time.Location {
	if bounds.Location != nil {
		return bounds.Location
	}
	if bounds.TimeZone != "" {
		if loc, err := time.LoadLocation(bounds.TimeZone); err == nil {
			return loc
		}
	}
	return time.FixedZone("", -bounds.TZOffsetMinutes*60)
}

func isAfterHours(localHour int) bool {
	return localHour == 23 || (localHour >= 0 && localHour < 7)
}

func isSkippedAutomationStatus(status string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(status)), "skipped_")
}

func isTerminalAutomationOutcome(status string) bool {
	s := strings.ToLower(strings.TrimSpace(status))
	if strings.HasPrefix(s, "failed_") {
		return true
	}
	switch s {
	case "succeeded", "failed", "canceled", "cancelled", "timed_out":
		return true
	default:
		return false
	}
}

func isSucceededAutomationStatus(status string) bool {
	return strings.ToLower(strings.TrimSpace(status)) == "succeeded"
}

// ComputeSummary deterministically transforms raw or SQL-aggregated tenant facts
// into a complete, non-nil, zero-safe Wrapped Summary.
func ComputeSummary(nowUTC time.Time, bounds WindowBounds, snap RawSnapshot) Summary {
	loc := resolveLocation(bounds)
	localNow := nowUTC.UTC().In(loc)
	callerActorID := strings.TrimSpace(bounds.HumanActorID)

	hourly := make([]int, 24)
	weekdayCounts := make([]int, 7)
	activeDaySet := make(map[string]struct{})
	dailyMap := make(map[string]*DailyActivity)
	recordDaily := func(dk string, totalEvents, userMsgs, agentEvents int) {
		if dk == "" || (totalEvents <= 0 && userMsgs <= 0 && agentEvents <= 0) {
			return
		}
		if _, err := time.Parse("2006-01-02", dk); err != nil {
			return
		}
		entry, ok := dailyMap[dk]
		if !ok {
			entry = &DailyActivity{Day: dk}
			dailyMap[dk] = entry
		}
		entry.TotalEvents += max(totalEvents, 0)
		entry.UserMessages += max(userMsgs, 0)
		entry.AgentEvents += max(agentEvents, 0)
	}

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

	recordLocalBucket := func(dk string, h, count int) {
		if count <= 0 || dk == "" {
			return
		}
		parsedDate, err := time.Parse("2006-01-02", dk)
		if err != nil {
			return
		}
		if h >= 0 && h < 24 {
			hourly[h] += count
		}
		wd := int(parsedDate.Weekday())
		if wd >= 0 && wd < 7 {
			weekdayCounts[wd] += count
		}
		activeDaySet[dk] = struct{}{}
		if bounds.Period == PeriodYear {
			if parsedDate.Year() == bounds.Year {
				mIdx := int(parsedDate.Month()) - 1
				if mIdx >= 0 && mIdx < 12 {
					timelineCounts[mIdx] += count
				}
			}
		} else if idx, ok := dateToTimelineIdx[dk]; ok {
			timelineCounts[idx] += count
		}
	}

	recordActivityTime := func(ts time.Time) {
		if ts.IsZero() {
			return
		}
		localTS := ts.UTC().In(loc)
		recordLocalBucket(localTS.Format("2006-01-02"), localTS.Hour(), 1)
	}

	totalMessages := 0
	totalUserMessages := 0
	totalAgentMessages := 0
	totalAgentRuns := 0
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
		agentRoles   map[string]string
		dailyCounts  map[string]int
	}
	roomMap := make(map[string]*roomAgg)
	ensureRoom := func(id, title string) *roomAgg {
		id = strings.TrimSpace(id)
		if id == "" {
			return nil
		}
		ra, ok := roomMap[id]
		if !ok {
			trimmedTitle := strings.TrimSpace(title)
			if trimmedTitle == "" {
				trimmedTitle = "Conversation"
			}
			ra = &roomAgg{
				id:          id,
				title:       trimmedTitle,
				agentCounts: make(map[string]int),
				agentNames:  make(map[string]string),
				agentRoles:  make(map[string]string),
				dailyCounts: make(map[string]int),
			}
			roomMap[id] = ra
		}
		return ra
	}

	directCount := 0
	delegatedCount := 0

	// 1a. Fold SQL-aggregated activity buckets (produced by postgresReader).
	for _, b := range snap.ActivityBuckets {
		totalMessages += max(b.TotalMessages, 0)
		totalUserMessages += max(b.UserMessages, 0)
		totalAgentMessages += max(b.AgentMessages, 0)
		totalAgentRuns += max(b.AgentRuns, 0)
		autonomy := max(b.AutonomyEvents, 0)
		totalAutonomyEvents += autonomy
		if isAfterHours(b.LocalHour) {
			afterHoursAutonomy += autonomy
		}
		bucketEvents := max(b.TotalMessages, 0) + max(b.AgentRuns, 0) + max(b.AutomationsExecuted, 0)
		recordLocalBucket(b.LocalDate, b.LocalHour, bucketEvents)
		recordDaily(b.LocalDate, bucketEvents, max(b.UserMessages, 0), autonomy)
	}

	// 1b. Fold SQL-aggregated agent, room, and room-agent counts.
	for _, ag := range snap.AgentCounts {
		direct := max(ag.DirectCount, 0)
		delegated := max(ag.DelegatedCount, 0)
		total := direct + delegated
		if total <= 0 {
			continue
		}
		role := ag.AgentType
		if role == "" {
			role = "general"
		}
		if agg := ensureAgent(ag.AgentActorID, ag.AgentName, ag.AgentAvatar, role); agg != nil {
			agg.count += total
		}
		directCount += direct
		delegatedCount += delegated
	}

	for _, rm := range snap.RoomSummaries {
		if rm.MessageCount <= 0 {
			continue
		}
		if ra := ensureRoom(rm.RoomID, rm.RoomTitle); ra != nil {
			ra.messageCount += rm.MessageCount
		}
	}

	for _, rma := range snap.RoomAgentCounts {
		if rma.Count <= 0 || strings.TrimSpace(rma.AgentActorID) == "" {
			continue
		}
		if ra := ensureRoom(rma.RoomID, ""); ra != nil {
			ra.agentCounts[rma.AgentActorID] += rma.Count
			if strings.TrimSpace(rma.AgentName) != "" {
				ra.agentNames[rma.AgentActorID] = rma.AgentName
			} else if ra.agentNames[rma.AgentActorID] == "" {
				ra.agentNames[rma.AgentActorID] = rma.AgentActorID
			}
			if agg, ok := agentMap[strings.TrimSpace(rma.AgentActorID)]; ok {
				ra.agentRoles[rma.AgentActorID] = agg.role
			}
		}
	}

	// 2a. Fold raw MessageFact rows (unit test path & defense-in-depth).
	for _, msg := range snap.Messages {
		// Strictly exclude non-conversation notices (room_notice, task_terminal_notice, agent_runtime).
		if msg.MessageKind != "" && msg.MessageKind != "conversation" {
			continue
		}
		totalMessages++
		recordActivityTime(msg.CreatedAt)
		msgDay := ""
		if !msg.CreatedAt.IsZero() {
			msgDay = msg.CreatedAt.UTC().In(loc).Format("2006-01-02")
		}
		userInc := 0
		agentInc := 0

		if msg.AuthorKind == "human" {
			// Count personal user-authored speech strictly for the requesting actor.
			if callerActorID == "" || strings.TrimSpace(msg.AuthorActorID) == callerActorID {
				totalUserMessages++
				userInc = 1
			}
		} else if msg.AuthorKind == "agent" {
			totalAgentMessages++
			totalAutonomyEvents++
			agentInc = 1
			if isAfterHours(msg.CreatedAt.UTC().In(loc).Hour()) {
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
		recordDaily(msgDay, 1, userInc, agentInc)

		if ra := ensureRoom(msg.RoomID, msg.RoomTitle); ra != nil {
			ra.messageCount++
			if msgDay != "" {
				ra.dailyCounts[msgDay]++
			}
			if msg.AuthorKind == "agent" && strings.TrimSpace(msg.AuthorActorID) != "" {
				ra.agentCounts[msg.AuthorActorID]++
				if strings.TrimSpace(msg.AuthorName) != "" {
					ra.agentNames[msg.AuthorActorID] = msg.AuthorName
				} else {
					ra.agentNames[msg.AuthorActorID] = msg.AuthorActorID
				}
				role := msg.AgentType
				if role == "" {
					role = "general"
				}
				ra.agentRoles[msg.AuthorActorID] = role
			}
		}
	}

	// 2b. Fold raw AgentRunFact rows.
	for _, run := range snap.AgentRuns {
		totalAgentRuns++
		totalAutonomyEvents++
		recordActivityTime(run.CreatedAt)
		if !run.CreatedAt.IsZero() {
			recordDaily(run.CreatedAt.UTC().In(loc).Format("2006-01-02"), 1, 0, 1)
		}
		if isAfterHours(run.CreatedAt.UTC().In(loc).Hour()) {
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

	// 3. Fold automation runs (SQL-aggregated + raw), strictly excluding skipped_*
	//    and never assuming legacy/running entries succeeded.
	automationsExecuted := 0
	automationsSucceeded := 0
	automationsWithOutcome := 0
	autoCountMap := make(map[string]*TopAutomation)
	recordAutomation := func(routineID, routineName, status string, count int) {
		if count <= 0 || isSkippedAutomationStatus(status) {
			return
		}
		automationsExecuted += count
		if isTerminalAutomationOutcome(status) {
			automationsWithOutcome += count
			if isSucceededAutomationStatus(status) {
				automationsSucceeded += count
			}
		}
		id := strings.TrimSpace(routineID)
		if id == "" {
			id = "automation"
		}
		name := strings.TrimSpace(routineName)
		if name == "" {
			name = "Automation"
		}
		item, ok := autoCountMap[id]
		if !ok {
			item = &TopAutomation{ID: id, Name: name}
			autoCountMap[id] = item
		}
		item.Count += count
	}

	for _, st := range snap.AutomationStats {
		recordAutomation(st.RoutineID, st.RoutineName, st.Status, st.Count)
	}
	for _, auto := range snap.AutomationRuns {
		if isSkippedAutomationStatus(auto.Status) {
			continue
		}
		recordAutomation(auto.RoutineID, auto.RoutineName, auto.Status, 1)
		totalAutonomyEvents++
		recordActivityTime(auto.StartedAt)
		if !auto.StartedAt.IsZero() {
			recordDaily(auto.StartedAt.UTC().In(loc).Format("2006-01-02"), 1, 0, 1)
		}
		if isAfterHours(auto.StartedAt.UTC().In(loc).Hour()) {
			afterHoursAutonomy++
		}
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

	// Local vs Cloud model breakdown across ALL matching model rows before top-N slicing.
	// Aggregate by (provider, model) first since postgresReader groups by (bucket_day, provider, model).
	// Never fabricate runs=1 when RunCount==0 and TotalTokens>0.
	localRuns := 0
	cloudRuns := 0
	var totalLocalTokens, totalCloudTokens, totalTokens, totalCostMicroUSD int64
	type modelAgg struct {
		name        string
		provider    string
		localTokens int64
		cloudTokens int64
		runs        int
		tokens      int64
	}
	modelAggMap := make(map[string]*modelAgg)
	type dayModelScore struct {
		model  string
		family string
		runs   int
		tokens int64
	}
	dayModels := make(map[string]map[string]*dayModelScore)
	type familyBucketAgg struct {
		total  int
		counts map[string]int
	}
	familyBuckets := make(map[string]*familyBucketAgg)

	for _, mu := range snap.ModelUsage {
		if mu.RunCount <= 0 && mu.TotalTokens <= 0 {
			continue
		}
		isLocal := ClassifyLocalModel(mu.Provider, mu.Model, mu.LocalTokens, mu.CloudTokens)
		family := ClassifyModelFamily(mu.Provider, mu.Model, isLocal)
		runs := max(mu.RunCount, 0)
		toks := max(mu.TotalTokens, 0)
		if isLocal {
			localRuns += runs
		} else {
			cloudRuns += runs
		}
		totalLocalTokens += max(mu.LocalTokens, 0)
		totalCloudTokens += max(mu.CloudTokens, 0)
		totalTokens += toks
		totalCostMicroUSD += max(mu.EstimatedCostMicroUSD, 0)

		mKey := mu.Provider + "\x00" + mu.Model
		agg, ok := modelAggMap[mKey]
		if !ok {
			agg = &modelAgg{name: mu.Model, provider: mu.Provider}
			modelAggMap[mKey] = agg
		}
		agg.runs += runs
		agg.tokens += toks
		agg.localTokens += max(mu.LocalTokens, 0)
		agg.cloudTokens += max(mu.CloudTokens, 0)

		day := strings.TrimSpace(mu.BucketDay)
		if day != "" && len(day) >= 10 {
			if _, ok := dayModels[day]; !ok {
				dayModels[day] = make(map[string]*dayModelScore)
			}
			dm, exists := dayModels[day][mu.Model]
			if !exists {
				dm = &dayModelScore{model: mu.Model, family: family}
				dayModels[day][mu.Model] = dm
			}
			dm.runs += runs
			dm.tokens += toks

			bucketKey := day[:7] // YYYY-MM for full year
			if bounds.Period == Period30d {
				bucketKey = day[:10]
			}
			weight := runs
			if weight == 0 && toks > 0 {
				weight = 1
			}
			if weight > 0 {
				fb, fbOk := familyBuckets[bucketKey]
				if !fbOk {
					fb = &familyBucketAgg{counts: make(map[string]int)}
					familyBuckets[bucketKey] = fb
				}
				fb.total += weight
				fb.counts[family] += weight
			}
		}
	}

	topModels := make([]TopModel, 0, len(modelAggMap))
	for _, agg := range modelAggMap {
		isLocal := ClassifyLocalModel(agg.provider, agg.name, agg.localTokens, agg.cloudTokens)
		topModels = append(topModels, TopModel{
			Name:     agg.name,
			Provider: agg.provider,
			IsLocal:  isLocal,
			Count:    agg.runs,
			Tokens:   agg.tokens,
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
	allTopModels := make([]TopModel, len(topModels))
	copy(allTopModels, topModels)
	if len(topModels) > 5 {
		topModels = topModels[:5]
	}

	// Build Story Deck model timeline, daily main-model stripes, and model rankings.
	familyKeys := make([]string, 0, len(familyBuckets))
	for k := range familyBuckets {
		familyKeys = append(familyKeys, k)
	}
	sort.Strings(familyKeys)
	familyTimeline := make([]FamilyShareBucket, 0, len(familyKeys))
	for _, k := range familyKeys {
		fb := familyBuckets[k]
		if fb.total <= 0 {
			continue
		}
		denom := float64(fb.total)
		familyTimeline = append(familyTimeline, FamilyShareBucket{
			Start:     k,
			TotalRuns: fb.total,
			Local:     round3(float64(fb.counts[ModelFamilyLocal]) / denom),
			Claude:    round3(float64(fb.counts[ModelFamilyClaude]) / denom),
			OpenAI:    round3(float64(fb.counts[ModelFamilyOpenAI]) / denom),
			Gemini:    round3(float64(fb.counts[ModelFamilyGemini]) / denom),
			Other:     round3(float64(fb.counts[ModelFamilyOther]) / denom),
		})
	}

	modelDaysKeys := make([]string, 0, len(dayModels))
	for d := range dayModels {
		modelDaysKeys = append(modelDaysKeys, d)
	}
	sort.Strings(modelDaysKeys)
	mainModelDays := make([]MainModelDay, 0, len(modelDaysKeys))
	modelLeadDays := make(map[string]int)
	for _, d := range modelDaysKeys {
		var winner *dayModelScore
		for _, cand := range dayModels[d] {
			if winner == nil ||
				cand.runs > winner.runs ||
				(cand.runs == winner.runs && cand.tokens > winner.tokens) ||
				(cand.runs == winner.runs && cand.tokens == winner.tokens && cand.model < winner.model) {
				winner = cand
			}
		}
		if winner != nil {
			mainModelDays = append(mainModelDays, MainModelDay{
				Day:    d,
				Model:  winner.model,
				Family: winner.family,
			})
			modelLeadDays[winner.model]++
		}
	}

	mainModelRankMap := make(map[string]*MainModelRank)
	for _, tm := range allTopModels {
		fam := ClassifyModelFamily(tm.Provider, tm.Name, tm.IsLocal)
		existing, ok := mainModelRankMap[tm.Name]
		if !ok {
			mainModelRankMap[tm.Name] = &MainModelRank{
				Model:   tm.Name,
				Family:  fam,
				IsLocal: tm.IsLocal,
				Days:    modelLeadDays[tm.Name],
				Runs:    tm.Count,
				Tokens:  tm.Tokens,
			}
		} else {
			existing.Runs += tm.Count
			existing.Tokens += tm.Tokens
		}
	}
	mainModelRanking := make([]MainModelRank, 0, len(mainModelRankMap))
	for _, rank := range mainModelRankMap {
		mainModelRanking = append(mainModelRanking, *rank)
	}
	sort.Slice(mainModelRanking, func(i, j int) bool {
		if mainModelRanking[i].Days != mainModelRanking[j].Days {
			return mainModelRanking[i].Days > mainModelRanking[j].Days
		}
		if mainModelRanking[i].Runs != mainModelRanking[j].Runs {
			return mainModelRanking[i].Runs > mainModelRanking[j].Runs
		}
		if mainModelRanking[i].Tokens != mainModelRanking[j].Tokens {
			return mainModelRanking[i].Tokens > mainModelRanking[j].Tokens
		}
		return mainModelRanking[i].Model < mainModelRanking[j].Model
	})
	if len(mainModelRanking) > 8 {
		mainModelRanking = mainModelRanking[:8]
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

	var automationSuccessRate *float64
	if automationsWithOutcome > 0 {
		rate := round3(float64(automationsSucceeded) / float64(automationsWithOutcome))
		automationSuccessRate = &rate
	}

	// Build honest Top Actions list from real period-scoped activity categories.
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
	hasInstalledAt := snap.InstalledAt != nil && !snap.InstalledAt.IsZero()
	if hasInstalledAt {
		utc := snap.InstalledAt.UTC()
		installedAt = &utc
		installedLocal := snap.InstalledAt.In(loc)
		installedDate := time.Date(installedLocal.Year(), installedLocal.Month(), installedLocal.Day(), 0, 0, 0, 0, time.UTC)
		todayDate := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, time.UTC)
		daysSinceInstall = int(todayDate.Sub(installedDate).Hours()/24) + 1
		if daysSinceInstall < 1 {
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
	// Strictly period-scoped historical knowledge events (excludes point-in-time EnabledSkillsCount).
	knowledgeTotal := snap.Knowledge.MemoriesAdded + snap.Knowledge.RulesAdded + snap.Knowledge.DocsCreated + snap.Knowledge.LivePanelsCreated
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
	if hasInstalledAt && activeDays > daysSinceInstall {
		daysSinceInstall = activeDays
	}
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

	// Story Deck additive series (all slices non-nil, deterministic order).
	dailyKeys := make([]string, 0, len(dailyMap))
	for dk := range dailyMap {
		dailyKeys = append(dailyKeys, dk)
	}
	sort.Strings(dailyKeys)
	dailyActivity := make([]DailyActivity, 0, len(dailyKeys))
	for _, dk := range dailyKeys {
		dailyActivity = append(dailyActivity, *dailyMap[dk])
	}

	devices := make([]Device, 0, len(snap.Devices))
	for _, dev := range snap.Devices {
		id := strings.TrimSpace(dev.ID)
		label := strings.TrimSpace(dev.Label)
		if id == "" && label == "" {
			continue
		}
		kind := strings.TrimSpace(dev.Kind)
		if kind != DeviceKindLaptop && kind != DeviceKindDesktop && kind != DeviceKindServer && kind != DeviceKindMobile {
			kind = DeviceKindLaptop
		}
		status := "offline"
		if strings.EqualFold(strings.TrimSpace(dev.Status), "online") {
			status = "online"
		}
		devices = append(devices, Device{
			ID:     id,
			Label:  label,
			Kind:   kind,
			Status: status,
		})
	}

	// Build weighted agent collaboration flow edges from rooms with >= 2 agents.
	flowWeights := make(map[string]*AgentFlow)
	for _, ra := range roomMap {
		if len(ra.agentCounts) < 2 {
			continue
		}
		ids := make([]string, 0, len(ra.agentCounts))
		for id := range ra.agentCounts {
			ids = append(ids, id)
		}
		sort.Slice(ids, func(i, j int) bool {
			iAnother := ra.agentRoles[ids[i]] == "anotherme"
			jAnother := ra.agentRoles[ids[j]] == "anotherme"
			if iAnother != jAnother {
				return iAnother
			}
			if ra.agentCounts[ids[i]] != ra.agentCounts[ids[j]] {
				return ra.agentCounts[ids[i]] > ra.agentCounts[ids[j]]
			}
			return ra.agentNames[ids[i]] < ra.agentNames[ids[j]]
		})
		leadID := ids[0]
		leadName := strings.TrimSpace(ra.agentNames[leadID])
		if leadName == "" {
			leadName = leadID
		}
		for _, peerID := range ids[1:] {
			peerName := strings.TrimSpace(ra.agentNames[peerID])
			if peerName == "" {
				peerName = peerID
			}
			if peerName == leadName {
				continue
			}
			weight := min(ra.agentCounts[leadID], ra.agentCounts[peerID])
			if weight <= 0 {
				continue
			}
			key := leadName + "\x00" + peerName
			edge, ok := flowWeights[key]
			if !ok {
				edge = &AgentFlow{FromName: leadName, ToName: peerName}
				flowWeights[key] = edge
			}
			edge.Count += weight
		}
	}
	agentFlows := make([]AgentFlow, 0, len(flowWeights))
	for _, edge := range flowWeights {
		agentFlows = append(agentFlows, *edge)
	}
	sort.Slice(agentFlows, func(i, j int) bool {
		if agentFlows[i].Count != agentFlows[j].Count {
			return agentFlows[i].Count > agentFlows[j].Count
		}
		if agentFlows[i].FromName != agentFlows[j].FromName {
			return agentFlows[i].FromName < agentFlows[j].FromName
		}
		return agentFlows[i].ToName < agentFlows[j].ToName
	})
	if len(agentFlows) > 8 {
		agentFlows = agentFlows[:8]
	}

	highlightRoomDaily := make([]HighlightRoomDay, 0)
	if len(snap.HighlightRoomDaily) > 0 {
		for _, item := range snap.HighlightRoomDaily {
			if item.LocalDate != "" && item.Count > 0 {
				highlightRoomDaily = append(highlightRoomDaily, HighlightRoomDay{
					Day:   item.LocalDate,
					Count: item.Count,
				})
			}
		}
		sort.Slice(highlightRoomDaily, func(i, j int) bool {
			return highlightRoomDaily[i].Day < highlightRoomDaily[j].Day
		})
	} else if bestRoom != nil && len(bestRoom.dailyCounts) > 0 {
		keys := make([]string, 0, len(bestRoom.dailyCounts))
		for dk := range bestRoom.dailyCounts {
			keys = append(keys, dk)
		}
		sort.Strings(keys)
		for _, dk := range keys {
			if c := bestRoom.dailyCounts[dk]; c > 0 {
				highlightRoomDaily = append(highlightRoomDaily, HighlightRoomDay{Day: dk, Count: c})
			}
		}
	}

	// Build PeakWorkday from real bounded run durations, falling back to busiest active day (0 hours).
	var peakWorkday *PeakWorkday
	type dayRunAgg struct {
		day      string
		hours    float64
		count    int
		segments []PeakWorkdaySegment
	}
	runDayMap := make(map[string]*dayRunAgg)
	for _, rd := range snap.RunDurations {
		if rd.LocalDate == "" || rd.Hours <= 0 {
			continue
		}
		agg, ok := runDayMap[rd.LocalDate]
		if !ok {
			agg = &dayRunAgg{day: rd.LocalDate}
			runDayMap[rd.LocalDate] = agg
		}
		agg.hours += rd.Hours
		agg.count += max(rd.Count, 0)
		label := strings.TrimSpace(rd.Label)
		if label == "" {
			label = "Agent"
		}
		agg.segments = append(agg.segments, PeakWorkdaySegment{
			Label: label,
			Hours: round3(rd.Hours),
			Count: max(rd.Count, 0),
		})
	}
	var bestRunDay *dayRunAgg
	for _, agg := range runDayMap {
		if bestRunDay == nil || agg.hours > bestRunDay.hours ||
			(agg.hours == bestRunDay.hours && agg.day < bestRunDay.day) {
			bestRunDay = agg
		}
	}
	if bestRunDay != nil && bestRunDay.hours > 0 {
		sort.Slice(bestRunDay.segments, func(i, j int) bool {
			if bestRunDay.segments[i].Hours != bestRunDay.segments[j].Hours {
				return bestRunDay.segments[i].Hours > bestRunDay.segments[j].Hours
			}
			return bestRunDay.segments[i].Label < bestRunDay.segments[j].Label
		})
		segs := bestRunDay.segments
		if len(segs) > 8 {
			segs = segs[:8]
		}
		evTotal := bestRunDay.count
		if da, ok := dailyMap[bestRunDay.day]; ok && da.TotalEvents > evTotal {
			evTotal = da.TotalEvents
		}
		peakWorkday = &PeakWorkday{
			Day:         bestRunDay.day,
			AgentHours:  round3(bestRunDay.hours),
			TotalEvents: evTotal,
			Segments:    segs,
		}
	} else if len(dailyActivity) > 0 {
		var busiest DailyActivity
		for _, da := range dailyActivity {
			if da.TotalEvents > busiest.TotalEvents {
				busiest = da
			}
		}
		if busiest.TotalEvents > 0 {
			peakWorkday = &PeakWorkday{
				Day:         busiest.Day,
				AgentHours:  0,
				TotalEvents: busiest.TotalEvents,
				Segments:    []PeakWorkdaySegment{},
			}
		}
	}

	estimatedCostUsd := round2(float64(totalCostMicroUSD) / 1_000_000.0)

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
			AutomationSuccessRate: automationSuccessRate,
			TopAutomations:        topAutomations,
			KnowledgeGrowth: KnowledgeGrowth{
				MemoriesAdded:     snap.Knowledge.MemoriesAdded,
				RulesAdded:        snap.Knowledge.RulesAdded,
				DocsCreated:       snap.Knowledge.DocsCreated,
				LivePanelsCreated: snap.Knowledge.LivePanelsCreated,
			},
			EnabledSkillsCount: max(snap.EnabledSkillsCount, 0),
			ChannelsUsed:       channels,
		},
		Fingerprint: Fingerprint{
			NightOwl:           axes.NightOwl,
			LocalPurity:        axes.LocalPurity,
			CrewBreadth:        axes.CrewBreadth,
			AutonomyDensity:    axes.AutonomyDensity,
			Seed:               seed,
			RecommendedPalette: recommendedPalette,
		},
		Story: &StoryData{
			DailyActivity:      dailyActivity,
			FamilyTimeline:     familyTimeline,
			MainModelDays:      mainModelDays,
			MainModelRanking:   mainModelRanking,
			Devices:            devices,
			AgentFlows:         agentFlows,
			HighlightRoomDaily: highlightRoomDaily,
			PeakWorkday:        peakWorkday,
			TotalTokens:        totalTokens,
			EstimatedCostUsd:   estimatedCostUsd,
		},
	}
}

// ClassifyModelFamily groups a (provider, model) into a canonical visual family.
func ClassifyModelFamily(provider, model string, isLocal bool) string {
	if isLocal {
		return ModelFamilyLocal
	}
	p := strings.ToLower(strings.TrimSpace(provider))
	m := strings.ToLower(strings.TrimSpace(model))
	if strings.Contains(m, "claude") || strings.Contains(m, "opus") || strings.Contains(m, "sonnet") || strings.Contains(m, "haiku") || p == "anthropic" || p == "claude" {
		return ModelFamilyClaude
	}
	if strings.Contains(m, "gemini") || p == "google" || p == "gemini" || p == "antigravity" {
		return ModelFamilyGemini
	}
	if strings.Contains(m, "gpt") || strings.Contains(m, "codex") || strings.HasPrefix(m, "o1") || strings.HasPrefix(m, "o3") || strings.HasPrefix(m, "o4") || p == "openai" || p == "codex" {
		return ModelFamilyOpenAI
	}
	return ModelFamilyOther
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

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func round3(v float64) float64 {
	return math.Round(v*1000) / 1000
}
