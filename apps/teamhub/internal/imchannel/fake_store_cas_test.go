package imchannel

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (f *fakeStore) DeleteIMChannelBindingAndRecordPendingRevoke(_ context.Context, arg store.DeleteIMChannelBindingAndRecordPendingRevokeParams) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pendingRevokes == nil {
		f.pendingRevokes = map[string]store.ImChannelPendingRevoke{}
	}
	for id, b := range f.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID && b.Provider == arg.Provider {
			delete(f.bindings, id)
			f.pendingRevokes[id] = store.ImChannelPendingRevoke{
				BindingID:    id,
				TenantID:     b.TenantID,
				HumanActorID: b.HumanActorID,
				Provider:     b.Provider,
				Reason:       arg.Reason,
				CreatedAt:    pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
			}
			return id, nil
		}
	}
	return "", pgx.ErrNoRows
}

func (f *fakeStore) ListIMChannelPendingRevokesForActor(_ context.Context, arg store.ListIMChannelPendingRevokesForActorParams) ([]store.ImChannelPendingRevoke, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.ImChannelPendingRevoke
	for _, r := range f.pendingRevokes {
		if r.TenantID == arg.TenantID && r.HumanActorID == arg.HumanActorID && r.Provider == arg.Provider {
			out = append(out, r)
		}
	}
	return out, nil
}

func (f *fakeStore) DeleteIMChannelPendingRevoke(_ context.Context, bindingID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.pendingRevokes, bindingID)
	return nil
}

func parseJSONNonNegInt(m map[string]any, keys ...string) (int64, bool) {
	for _, k := range keys {
		raw, ok := m[k]
		if !ok || raw == nil {
			continue
		}
		switch v := raw.(type) {
		case float64:
			if v >= 0 && v == float64(int64(v)) {
				return int64(v), true
			}
		case int64:
			if v >= 0 {
				return v, true
			}
		case int:
			if v >= 0 {
				return int64(v), true
			}
		}
	}
	return 0, false
}

func (f *fakeStore) decisionClosed(decisionID string) bool {
	trimmed := strings.TrimSpace(decisionID)
	if trimmed == "" {
		return false
	}
	st, ok := f.decisions[trimmed]
	return ok && st.Status != "" && st.Status != "pending"
}

func (f *fakeStore) UpdateIMChannelRuntimeState(_ context.Context, arg store.UpdateIMChannelRuntimeStateParams) (store.UpdateIMChannelRuntimeStateRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.bindings[arg.ID]
	if !ok || !b.Enabled {
		return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
	}
	existingState := decodeObjectJSON(b.AdapterStateJson)
	if arg.ExpectedQuestionWalDecisionID.Valid || arg.ExpectedQuestionWalSourceExternalID.Valid || arg.ExpectedQuestionWalStepIndex.Valid {
		wal, walIsObj := existingState["pending_question_delivery"].(map[string]any)
		if !walIsObj {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if arg.ExpectedQuestionWalDecisionID.Valid && strings.TrimSpace(stringField(wal, "decisionId")) != strings.TrimSpace(arg.ExpectedQuestionWalDecisionID.String) {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if arg.ExpectedQuestionWalSourceExternalID.Valid && strings.TrimSpace(stringField(wal, "sourceExternalId")) != strings.TrimSpace(arg.ExpectedQuestionWalSourceExternalID.String) {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if arg.ExpectedQuestionWalStepIndex.Valid {
			walStep, hasWalStep := parseJSONNonNegInt(wal, "stepIndex", "questionIndex")
			if !hasWalStep || walStep != arg.ExpectedQuestionWalStepIndex.Int64 {
				return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
			}
		}
	}
	if arg.ExpectedOutboundIntentID.Valid {
		prog, progIsObj := existingState["outbound_progress"].(map[string]any)
		if !progIsObj {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		intent, intentIsObj := prog["inFlightIntent"].(map[string]any)
		if !intentIsObj {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if _, hasAmbig := prog["ambiguousDelivery"].(map[string]any); hasAmbig {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if strings.TrimSpace(stringField(intent, "intentId")) != strings.TrimSpace(arg.ExpectedOutboundIntentID.String) {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
	}
	currentRoom := ""
	if b.OutboundRoomID.Valid {
		currentRoom = strings.TrimSpace(b.OutboundRoomID.String)
	}
	if arg.ExpectedOutboundRoomID.Valid && currentRoom != strings.TrimSpace(arg.ExpectedOutboundRoomID.String) {
		return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
	}
	if arg.ExpectedOutboundRoomEpoch.Valid && b.OutboundRoomEpoch != arg.ExpectedOutboundRoomEpoch.Int64 {
		return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
	}
	roomTransitioned := arg.OutboundRoomID.Valid && currentRoom != strings.TrimSpace(arg.OutboundRoomID.String)
	if roomTransitioned {
		if !arg.ExpectedOutboundRoomID.Valid ||
			strings.TrimSpace(arg.ExpectedOutboundRoomID.String) != currentRoom ||
			!arg.ExpectedOutboundRoomEpoch.Valid ||
			b.OutboundRoomEpoch != arg.ExpectedOutboundRoomEpoch.Int64 {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
	}
	roomSwitched := currentRoom != "" && roomTransitioned

	var existingCard map[string]any
	if len(b.PendingCardJson) > 0 {
		_ = json.Unmarshal(b.PendingCardJson, &existingCard)
	}
	existingRef, _ := existingState["active_card_ref"].(map[string]any)

	var incomingCard map[string]any
	if len(arg.PendingCardJson) > 0 {
		_ = json.Unmarshal(arg.PendingCardJson, &incomingCard)
	}
	var incomingPatch map[string]any
	if len(arg.AdapterStatePatch) > 0 {
		_ = json.Unmarshal(arg.AdapterStatePatch, &incomingPatch)
	}
	if !arg.ExpectedOutboundIntentID.Valid && !roomSwitched && incomingPatch != nil {
		if rawIncomingProg, hasIncomingProg := incomingPatch["outbound_progress"]; hasIncomingProg {
			curProg, curProgIsObj := existingState["outbound_progress"].(map[string]any)
			var curHasAmbig bool
			if curProgIsObj {
				_, curHasIntent := curProg["inFlightIntent"].(map[string]any)
				_, curHasAmbig = curProg["ambiguousDelivery"].(map[string]any)
				if curHasIntent && !curHasAmbig {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if incomingProg, incomingProgIsObj := rawIncomingProg.(map[string]any); incomingProgIsObj {
					if _, incomingHasIntent := incomingProg["inFlightIntent"].(map[string]any); incomingHasIntent && curHasAmbig {
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
				}
			}
			incomingProg, incomingProgIsObj := rawIncomingProg.(map[string]any)
			if !incomingProgIsObj {
				// Clear outbound_progress (e.g. null): reject with 409 when DB holds an
				// unfinished same-room outbound_progress at a higher seq than incoming
				// outbound_room_seq (or when incoming omits outbound_room_seq).
				if curProgIsObj {
					curProgRoom := strings.TrimSpace(stringField(curProg, "roomId"))
					curProgSeq, hasCurProgSeq := parseJSONNonNegInt(curProg, "roomSeq")
					sameCurRoom := currentRoom == "" || curProgRoom == currentRoom
					if sameCurRoom && hasCurProgSeq && curProgSeq > b.OutboundRoomSeq {
						if !arg.OutboundRoomSeq.Valid || arg.OutboundRoomSeq.Int64 < curProgSeq {
							return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
						}
					}
				}
			} else {
				// Object write (both ordinary progress writes AND arming a new inFlightIntent):
				// enforce monotonic (roomSeq, step counters) CAS against watermark and DB progress.
				progSeq, hasProgSeq := parseJSONNonNegInt(incomingProg, "roomSeq")
				if !hasProgSeq || progSeq <= b.OutboundRoomSeq {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				progRoom := strings.TrimSpace(stringField(incomingProg, "roomId"))
				if currentRoom != "" && progRoom != currentRoom {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if curProgIsObj {
					curProgRoom := strings.TrimSpace(stringField(curProg, "roomId"))
					curProgSeq, hasCurProgSeq := parseJSONNonNegInt(curProg, "roomSeq")
					if curProgRoom == progRoom && hasCurProgSeq && curProgSeq > b.OutboundRoomSeq {
						if progSeq < curProgSeq {
							return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
						}
						if progSeq > curProgSeq && curHasAmbig {
							return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
						}
						if progSeq == curProgSeq {
							_, inHasAmbig := incomingProg["ambiguousDelivery"].(map[string]any)
							if curHasAmbig && !inHasAmbig {
								return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
							}
							inChunks, _ := parseJSONNonNegInt(incomingProg, "sentChunks")
							curChunks, _ := parseJSONNonNegInt(curProg, "sentChunks")
							inHTML, _ := parseJSONNonNegInt(incomingProg, "sentHtmlAttachments")
							curHTML, _ := parseJSONNonNegInt(curProg, "sentHtmlAttachments")
							inDocs, _ := parseJSONNonNegInt(incomingProg, "sentDocuments")
							curDocs, _ := parseJSONNonNegInt(curProg, "sentDocuments")
							curCardSent, _ := curProg["cardSent"].(bool)
							inCardSent, _ := incomingProg["cardSent"].(bool)
							curCardPersisted, _ := curProg["cardPersisted"].(bool)
							inCardPersisted, _ := incomingProg["cardPersisted"].(bool)
							if inChunks < curChunks || (curCardSent && !inCardSent) || (curCardPersisted && !inCardPersisted) || inHTML < curHTML || inDocs < curDocs {
								return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
							}
						}
					}
				}
				if incomingIntent, incomingHasIntent := incomingProg["inFlightIntent"].(map[string]any); incomingHasIntent {
					intentSeq, hasIntentSeq := parseJSONNonNegInt(incomingIntent, "roomSeq")
					if !hasIntentSeq || progSeq != intentSeq {
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
					intentRoom := strings.TrimSpace(stringField(incomingIntent, "roomId"))
					if currentRoom != "" && intentRoom != currentRoom {
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
					stage := strings.TrimSpace(stringField(incomingIntent, "stage"))
					stepIdx, hasStepIdx := parseJSONNonNegInt(incomingIntent, "index")
					switch stage {
					case "chunk", "card", "html_attachment", "html_fallback", "document", "document_fallback":
					default:
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
					if !hasStepIdx {
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
					if curProgIsObj {
						curProgRoom := strings.TrimSpace(stringField(curProg, "roomId"))
						curProgSeq, hasCurProgSeq := parseJSONNonNegInt(curProg, "roomSeq")
						if curProgRoom == progRoom && hasCurProgSeq && curProgSeq > b.OutboundRoomSeq && progSeq == curProgSeq {
							curChunks, _ := parseJSONNonNegInt(curProg, "sentChunks")
							curHTML, _ := parseJSONNonNegInt(curProg, "sentHtmlAttachments")
							curDocs, _ := parseJSONNonNegInt(curProg, "sentDocuments")
							curCardSent, _ := curProg["cardSent"].(bool)
							switch stage {
							case "chunk":
								if stepIdx < curChunks {
									return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
								}
							case "card":
								if curCardSent {
									return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
								}
							case "html_attachment", "html_fallback":
								if stepIdx < curHTML {
									return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
								}
							case "document", "document_fallback":
								if stepIdx < curDocs {
									return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
								}
							}
						}
					}
				}
			}
		}
	}
	rawIncomingRef, hasIncomingRefKey := incomingPatch["active_card_ref"]
	incomingRef, incomingRefIsObj := rawIncomingRef.(map[string]any)

	if roomSwitched {
		if arg.ClearPendingCardDecisionID.Valid {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if !arg.ClearPendingCard && incomingCard != nil && f.decisionClosed(stringField(incomingCard, "decisionId")) {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if !arg.ClearPendingCard && incomingRefIsObj {
			refDecID := stringField(incomingRef, "decisionId")
			if f.decisionClosed(refDecID) {
				return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
			}
			if incomingCard != nil {
				if refDecID != stringField(incomingCard, "decisionId") {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				refStep, hasRefStep := parseJSONNonNegInt(incomingRef, "stepIndex", "questionIndex", "question_index")
				inStep, _ := parseJSONNonNegInt(incomingCard, "currentIndex", "questionIndex", "question_index")
				if stringField(incomingCard, "kind") == "question" && hasRefStep && refStep != inStep {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
			}
		}
	} else {
		if arg.OutboundRoomSeq.Valid && arg.OutboundRoomSeq.Int64 < b.OutboundRoomSeq && (len(arg.PendingCardJson) > 0 || hasIncomingRefKey) {
			return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
		}
		if !arg.ClearPendingCard && incomingCard != nil {
			inDecID := stringField(incomingCard, "decisionId")
			if f.decisionClosed(inDecID) {
				return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
			}
			inVer, _ := parseJSONNonNegInt(incomingCard, "version")
			inStep, _ := parseJSONNonNegInt(incomingCard, "currentIndex", "questionIndex", "question_index")
			inCSV, _ := parseJSONNonNegInt(incomingCard, "cardStateVersion", "card_state_version")
			if existingCard != nil && stringField(existingCard, "decisionId") != "" && stringField(existingCard, "decisionId") == inDecID {
				exVer, _ := parseJSONNonNegInt(existingCard, "version")
				exStep, _ := parseJSONNonNegInt(existingCard, "currentIndex", "questionIndex", "question_index")
				exCSV, _ := parseJSONNonNegInt(existingCard, "cardStateVersion", "card_state_version")
				if inVer < exVer {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if inVer == exVer && stringField(existingCard, "kind") == "question" && stringField(incomingCard, "kind") == "question" && inStep < exStep {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if inVer == exVer && (stringField(existingCard, "kind") != "question" || stringField(incomingCard, "kind") != "question" || inStep == exStep) && exCSV > 0 && inCSV < exCSV {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
			}
			if existingRef != nil && stringField(existingRef, "decisionId") == inDecID {
				exRefVer, hasExRefVer := parseJSONNonNegInt(existingRef, "version")
				if hasExRefVer && inVer > 0 && inVer < exRefVer {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				exRefStep, hasExRefStep := parseJSONNonNegInt(existingRef, "stepIndex", "questionIndex", "question_index")
				if (!hasExRefVer || inVer == 0 || inVer == exRefVer) && stringField(incomingCard, "kind") == "question" && hasExRefStep && inStep < exRefStep {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
			}
		}
		if !arg.ClearPendingCard && incomingRefIsObj {
			refDecID := stringField(incomingRef, "decisionId")
			if f.decisionClosed(refDecID) {
				return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
			}
			refVer, hasRefVer := parseJSONNonNegInt(incomingRef, "version")
			refStep, hasRefStep := parseJSONNonNegInt(incomingRef, "stepIndex", "questionIndex", "question_index")
			refCSV, _ := parseJSONNonNegInt(incomingRef, "cardStateVersion", "card_state_version")
			if incomingCard != nil {
				if refDecID != stringField(incomingCard, "decisionId") {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				inStep, _ := parseJSONNonNegInt(incomingCard, "currentIndex", "questionIndex", "question_index")
				if stringField(incomingCard, "kind") == "question" && hasRefStep && refStep != inStep {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
			}
			if existingCard != nil && stringField(existingCard, "decisionId") != "" {
				exDecID := stringField(existingCard, "decisionId")
				if incomingCard == nil && exDecID != refDecID {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if exDecID == refDecID {
					exVer, hasExVer := parseJSONNonNegInt(existingCard, "version")
					exStep, _ := parseJSONNonNegInt(existingCard, "currentIndex", "questionIndex", "question_index")
					if hasRefVer && hasExVer && refVer < exVer {
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
					if (!hasRefVer || !hasExVer || refVer == exVer) && stringField(existingCard, "kind") == "question" && hasRefStep && refStep < exStep {
						return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
					}
				}
			}
			if existingRef != nil && stringField(existingRef, "decisionId") == refDecID {
				exRefVer, hasExRefVer := parseJSONNonNegInt(existingRef, "version")
				exRefStep, hasExRefStep := parseJSONNonNegInt(existingRef, "stepIndex", "questionIndex", "question_index")
				exRefCSV, _ := parseJSONNonNegInt(existingRef, "cardStateVersion", "card_state_version")
				if hasRefVer && hasExRefVer && refVer < exRefVer {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if (!hasRefVer || !hasExRefVer || refVer == exRefVer) && hasRefStep && hasExRefStep && refStep < exRefStep {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
				if (!hasRefVer || !hasExRefVer || refVer == exRefVer) && (!hasRefStep || !hasExRefStep || refStep == exRefStep) && exRefCSV > 0 && refCSV < exRefCSV {
					return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
				}
			}
		}
	}

	runtimeClearMatched := true
	curErrCode := ""
	if b.RuntimeErrorCode.Valid {
		curErrCode = b.RuntimeErrorCode.String
	}
	if arg.ExpectedRuntimeStatus.Valid {
		if b.RuntimeStatus != arg.ExpectedRuntimeStatus.String {
			runtimeClearMatched = false
		}
	} else if b.RuntimeStatus == "cooldown" || b.RuntimeStatus == "error" || b.RuntimeStatus == "auth_expired" || b.RuntimeStatus == "conflict" {
		runtimeClearMatched = false
	}
	expectedErrCode := ""
	if arg.ExpectedRuntimeErrorCode.Valid {
		expectedErrCode = arg.ExpectedRuntimeErrorCode.String
	}
	if curErrCode != expectedErrCode {
		runtimeClearMatched = false
	}
	if arg.ExpectedCooldownAbsent {
		if b.CooldownUntil.Valid || (!arg.ExpectedRuntimeStatus.Valid && b.RuntimeStatus == "cooldown") {
			runtimeClearMatched = false
		}
	} else if arg.ExpectedCooldownUntil.Valid {
		if !b.CooldownUntil.Valid || !b.CooldownUntil.Time.UTC().Truncate(time.Microsecond).Equal(arg.ExpectedCooldownUntil.Time.UTC().Truncate(time.Microsecond)) {
			runtimeClearMatched = false
		}
	}

	monotonicAllowed := (b.RuntimeStatus == "connected" && !b.CooldownUntil.Valid && curErrCode == "") ||
		(b.RuntimeStatus == "cooldown" && (!b.CooldownUntil.Valid || (arg.CooldownUntil.Valid && arg.CooldownUntil.Time.After(b.CooldownUntil.Time))))

	isTransientNetworkErr := arg.RuntimeStatus.Valid &&
		arg.RuntimeStatus.String == "error" &&
		arg.RuntimeErrorCode.Valid &&
		(arg.RuntimeErrorCode.String == "DISCORD_NETWORK_ERROR" ||
			arg.RuntimeErrorCode.String == "TELEGRAM_NETWORK_ERROR" ||
			arg.RuntimeErrorCode.String == "WECHAT_NETWORK_ERROR" ||
			arg.RuntimeErrorCode.String == "WECHAT_API_ERROR")
	transientErrorAllowed := !(!arg.ConditionalRuntimeClear &&
		isTransientNetworkErr &&
		b.CooldownUntil.Valid &&
		b.CooldownUntil.Time.After(time.Now().UTC()))

	applyRuntimeFields := (!arg.ConditionalRuntimeClear || runtimeClearMatched) &&
		(!arg.MonotonicCooldownRestore || monotonicAllowed) &&
		transientErrorAllowed
	if applyRuntimeFields {
		prevStatus := b.RuntimeStatus
		if arg.RuntimeStatus.Valid {
			b.RuntimeStatus = arg.RuntimeStatus.String
		}
		if arg.SetRuntimeErrorCode {
			b.RuntimeErrorCode = arg.RuntimeErrorCode
		}
		if arg.ClearCooldown {
			b.CooldownUntil = pgtype.Timestamptz{}
		} else if arg.CooldownUntil.Valid {
			if b.CooldownUntil.Valid && prevStatus == "cooldown" && arg.RuntimeStatus.Valid && arg.RuntimeStatus.String == "cooldown" {
				if arg.CooldownUntil.Time.After(b.CooldownUntil.Time) {
					b.CooldownUntil = arg.CooldownUntil
				}
			} else {
				b.CooldownUntil = arg.CooldownUntil
			}
		} else if arg.RuntimeStatus.Valid && arg.RuntimeStatus.String != "cooldown" && b.CooldownUntil.Valid && !b.CooldownUntil.Time.After(time.Now().UTC()) {
			b.CooldownUntil = pgtype.Timestamptz{}
		}
	}
	if roomSwitched {
		baseState := decodeObjectJSON(b.AdapterStateJson)
		delete(baseState, "active_card_ref")
		for _, walKey := range []string{"outbound_progress", "pending_card_transition", "pending_question_delivery"} {
			if m, ok := baseState[walKey].(map[string]any); !ok || stringField(m, "roomId") != arg.OutboundRoomID.String {
				delete(baseState, walKey)
			}
		}
		b.AdapterStateJson, _ = json.Marshal(baseState)
	}
	if len(arg.AdapterStatePatch) > 0 {
		patchBytes := arg.AdapterStatePatch
		cardMismatch := existingCard != nil && stringField(existingCard, "decisionId") != arg.ClearPendingCardDecisionID.String
		refMismatch := existingRef != nil && stringField(existingRef, "decisionId") != arg.ClearPendingCardDecisionID.String
		if !roomSwitched && arg.ClearPendingCard && arg.ClearPendingCardDecisionID.Valid &&
			(cardMismatch || refMismatch) &&
			hasIncomingRefKey && rawIncomingRef == nil {
			filtered := make(map[string]any, len(incomingPatch))
			for k, v := range incomingPatch {
				if k != "active_card_ref" {
					filtered[k] = v
				}
			}
			patchBytes, _ = json.Marshal(filtered)
		}
		b.AdapterStateJson = mergeAdapterStatePreservingRemoteUser(b.Provider, b.ConfigJson, b.AdapterStateJson, patchBytes)
	}
	if roomTransitioned {
		b.OutboundRoomEpoch++
	}
	if roomSwitched {
		b.OutboundRoomID = arg.OutboundRoomID
		b.OutboundRoomSeq = arg.OutboundRoomSeq.Int64
		if arg.ClearPendingCard {
			b.PendingCardJson = nil
		} else {
			b.PendingCardJson = arg.PendingCardJson
		}
	} else {
		if arg.OutboundRoomID.Valid {
			b.OutboundRoomID = arg.OutboundRoomID
		}
		if arg.OutboundRoomSeq.Valid && arg.OutboundRoomSeq.Int64 > b.OutboundRoomSeq {
			b.OutboundRoomSeq = arg.OutboundRoomSeq.Int64
		}
		if arg.ClearPendingCard {
			if !arg.ClearPendingCardDecisionID.Valid {
				b.PendingCardJson = nil
			} else if existingCard != nil && stringField(existingCard, "decisionId") == arg.ClearPendingCardDecisionID.String {
				b.PendingCardJson = nil
			}
		} else if len(arg.PendingCardJson) > 0 {
			b.PendingCardJson = arg.PendingCardJson
		}
	}
	f.bindings[arg.ID] = b
	finalState := decodeObjectJSON(b.AdapterStateJson)
	var activeCardRefBytes []byte
	if finalRef, ok := finalState["active_card_ref"].(map[string]any); ok {
		activeCardRefBytes, _ = json.Marshal(finalRef)
	}
	return store.UpdateIMChannelRuntimeStateRow{
		RuntimeStatus:     b.RuntimeStatus,
		RuntimeErrorCode:  b.RuntimeErrorCode,
		CooldownUntil:     b.CooldownUntil,
		RuntimeCleared:    arg.ConditionalRuntimeClear && runtimeClearMatched,
		PendingCardJson:   append([]byte(nil), b.PendingCardJson...),
		ActiveCardRefJson: activeCardRefBytes,
	}, nil
}

func (f *fakeStore) ClearIMChannelPendingCardByDecision(_ context.Context, arg store.ClearIMChannelPendingCardByDecisionParams) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if b, ok := f.bindings[arg.ID]; ok {
		var cur map[string]any
		if json.Unmarshal(b.PendingCardJson, &cur) == nil && cur["decisionId"] == arg.DecisionID {
			b.PendingCardJson = nil
			state := decodeObjectJSON(b.AdapterStateJson)
			if ref, ok := state["active_card_ref"].(map[string]any); ok && stringField(ref, "decisionId") == arg.DecisionID {
				state["active_card_ref"] = nil
				b.AdapterStateJson, _ = json.Marshal(state)
			}
			f.bindings[arg.ID] = b
		}
	}
	return nil
}
