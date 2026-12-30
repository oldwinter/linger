package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Only the daemon retains the backend identity, process generation and expiry.
// A receipt contains no prompt, attachment, path or upstream diagnostic.
type visionReceipt struct {
	Model       string `json:"model"`
	Code        string `json:"code"`
	Released    bool   `json:"released"`
	Token       string `json:"token"`
	backend     *OMLXBackend
	generation  uint64
	unloadEpoch uint64
	expires     time.Time
}

func readLoadFailure(resp *http.Response, body *[]byte) {
	defer resp.Body.Close()
	reader := io.LimitReader(resp.Body, 4096)
	if body == nil || resp.StatusCode < 400 {
		_, _ = io.Copy(io.Discard, reader)
		return
	}
	*body, _ = io.ReadAll(reader)
}

func visionFailureCode(err error) string {
	var status *omlxHTTPStatusError
	if !errors.As(err, &status) || status.op != "load" {
		return ""
	}
	if hasStructuredOMLXMetalOOMEvidence("", status.body) {
		return "vision_memory"
	}
	var doc map[string]any
	if json.Unmarshal(status.body, &doc) != nil {
		return ""
	}
	for _, key := range []string{"", "error", "detail"} {
		fields := doc
		if key != "" {
			fields, _ = doc[key].(map[string]any)
		}
		for _, field := range []string{"code", "error_code", "type", "reason", "error"} {
			value, _ := fields[field].(string)
			switch strings.ToLower(value) {
			case "mmproj_load_failed", "vision_projector_load_failed", "vision_encoder_load_failed":
				return "vision_projector"
			case "cuda_out_of_memory", "vram_exhausted":
				return "vision_memory"
			}
		}
	}
	return ""
}

// A new attempt must start idle. In contrast, an in-flight refresh may
// still report the failed reservation's own load as loading.
func (l *Library) idleVisionBackend(id string, backend LoadableBackend) *OMLXBackend {
	b, ok := backend.(*OMLXBackend)
	if !ok || !b.IsManaged() {
		return nil
	}
	view := l.currentEligibilityView()
	row, _, _ := evaluateOMLXCatalogEligibility(view, id)
	if !isLocalModelRowVLM(row) || view.backends[id] != b || row.State == "loaded" || row.State == "loading" || l.modelLeaseActive(id) {
		return nil
	}
	return b
}

func (l *Library) canDrainVisionFailure(id string, b *OMLXBackend, res *loadReservation) bool {
	if res == nil || !b.IsManaged() {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.loadReservations[id] != res || l.hasActiveLeasesLocked(id) {
		return false
	}
	view := l.eligibilityViewLocked()
	row, _, _ := evaluateOMLXCatalogEligibility(view, id)
	return isLocalModelRowVLM(row) && view.backends[id] == b && row.State != "loaded"
}

// Called inside the same per-model reservation as the real load. A competing
// manual or JIT load consumes the old offer, so a stale click cannot race it.
func (l *Library) admitBackendLoad(ctx context.Context, id string, backend LoadableBackend, opts backendLoadOptions) (MemoryAdmissionGrant, *wire.LocalModelActionRefusal) {
	l.mu.Lock()
	offer, found := l.visionOffers[id]
	if opts.visionRetry == nil || opts.visionRetry.Token == offer.Token {
		delete(l.visionOffers, id)
	}
	epoch := l.unloadEpoch[id]
	l.mu.Unlock()
	if retry := opts.visionRetry; retry != nil {
		if !found || retry.Token != offer.Token || !offer.Released || time.Now().After(offer.expires) ||
			epoch != offer.unloadEpoch || l.idleVisionBackend(id, backend) != offer.backend || !offer.stillIdle(ctx) {
			return nil, &wire.LocalModelActionRefusal{Code: "STALE_VISION_CHOICE"}
		}
	}
	grant, refusal, _ := l.admitModelLoadForAction(ctx, id, opts.jitReplacement)
	if refusal != nil && refusal.Code == CodeMemoryArbiterInsufficientHeadroom && !opts.autoRestart && !opts.useExplicitPreset {
		// A denied admission allocated no process, grant or weights. Never evict
		// an existing instance to compensate for a request that did not start.
		if b := l.idleVisionBackend(id, backend); b != nil {
			l.offerTextLoad(id, b, b.CurrentProcessGeneration(), "vision_memory")
		}
	}
	return grant, refusal
}

// Recheck live state after the user has spent time on the confirmation
// screen. A stale idle snapshot cannot authorize a second memory allocation.
func (r visionReceipt) stillIdle(ctx context.Context) bool {
	b := r.backend
	if !r.currentBackend() {
		return false
	}
	served, role := b.resolveModelTargetForRole(r.Model, omlxTargetRoleAny)
	entries, _, explicit, err := b.listCatalogModels(ctx)
	loaded, known := settledOMLXModelState(entries, served, role, b.snapshotKnownAuxServedModels())
	return err == nil && explicit && known && !loaded && b.CurrentProcessGeneration() == r.generation
}

func (l *Library) loadWithVisionRecovery(ctx context.Context, id string, backend LoadableBackend, opts backendLoadOptions, preset *ModelPreset, res *loadReservation, grant *MemoryAdmissionGrant) error {
	b, managed := backend.(*OMLXBackend)
	if !managed || !b.IsManaged() || opts.autoRestart {
		if opts.visionRetry != nil {
			return errors.New("the managed local model changed")
		}
		return backend.LoadModel(ctx, id)
	}
	textOnly := preset != nil && preset.SkipVisionEncoder != nil && *preset.SkipVisionEncoder
	if retry := opts.visionRetry; retry != nil {
		// Older engines may accept settings but silently degrade unsupported keys.
		// Require the applied value, read back on the same managed process.
		settings, err := b.FetchModelSettings(ctx, id)
		if !textOnly || err != nil || settings["skip_vision_encoder"] != true || !retry.stillIdle(ctx) {
			return errors.New("local text-only load was not confirmed")
		}
	}
	slot := &asyncLoadBindingSlot{}
	err := backend.LoadModel(context.WithValue(ctx, asyncBindingCtxKey{}, slot), id)
	if err == nil {
		return nil
	}
	code := visionFailureCode(err)
	if code == "" || slot.done == nil || !l.canDrainVisionFailure(id, b, res) {
		return err
	}
	// Keep both load ownership and the memory admission through the entire
	// drain. A 2xx unload alone does not prove that the weights are gone.
	if !l.releaseVisionLoad(id, b, res, slot) {
		return err
	}
	if *grant != nil {
		(*grant).Release()
		*grant = nil
	}
	if !textOnly && !opts.useExplicitPreset {
		l.offerTextLoad(id, b, slot.gen, code)
	}
	return err
}

func (l *Library) releaseVisionLoad(id string, b *OMLXBackend, res *loadReservation, slot *asyncLoadBindingSlot) bool {
	ctx, cancel := context.WithTimeout(l.ctx, 2*defaultOMLXUnloadDrainTimeout)
	defer cancel()
	select {
	case <-slot.done:
	case <-ctx.Done():
		return false
	}
	l.mu.Lock()
	release, err := l.tryReserveUnloadWithOwnedReservationLocked([]string{id}, false, res)
	l.mu.Unlock()
	if err != nil {
		return false
	}
	defer release()
	if err := b.UnloadModelForGeneration(ctx, id, slot.gen, slot.exited); err != nil {
		return false
	}
	served, role := b.resolveModelTargetForRole(id, omlxTargetRoleAny)
	if err := b.waitModelLoadedStateForRole(ctx, served, role, false, b.unloadPollInterval(), b.unloadDrainTimeout(), false, slot.gen, slot.exited); err != nil {
		return false
	}
	l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{id: {}}, true)
	return true
}

// Admission can fail before a preset is applied. Use the current persisted
// settings at both offer creation and confirmation, outside the library lock.
func (l *Library) textRecoveryPreset(id string) (*ModelPreset, bool) {
	preset, caps, err := l.ResolveClampedPresetForModel(id)
	if err != nil || !caps.SupportsSkipVisionEncoder || (preset != nil && preset.SkipVisionEncoder != nil && *preset.SkipVisionEncoder) {
		return nil, false
	}
	if preset == nil {
		preset = &ModelPreset{}
	}
	skip := true
	preset.SkipVisionEncoder = &skip
	return preset, true
}

func (l *Library) offerTextLoad(id string, b *OMLXBackend, gen uint64, code string) {
	if _, ok := l.textRecoveryPreset(id); !ok {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.closing.Load() {
		return
	}
	if l.visionOffers == nil {
		l.visionOffers = make(map[string]visionReceipt)
	}
	l.visionOffers[id] = visionReceipt{Model: id, Code: code, Released: true, Token: rand.Text(), backend: b, generation: gen, unloadEpoch: l.unloadEpoch[id], expires: time.Now().Add(5 * time.Minute)}
}

// Check the managed process and its generation in a single backend snapshot.
// IsManaged alone also returns true for a closed managed backend.
func (r visionReceipt) currentBackend() bool {
	if r.backend == nil {
		return false
	}
	state := r.backend.lifecycleSnapshot()
	return state.managed && !state.closed && !state.deliberateStop && !state.unexpectedExit && state.processGeneration == r.generation
}

func (l *Library) discardVisionChoice(id, token string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	choice, found := l.visionOffers[id]
	if !found || choice.Token != token {
		return false
	}
	delete(l.visionOffers, id)
	return true
}

func (l *Library) visionChoices() []visionReceipt {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []visionReceipt
	for id, choice := range l.visionOffers {
		if l.closed || l.closing.Load() || time.Now().After(choice.expires) || choice.unloadEpoch != l.unloadEpoch[id] || !choice.currentBackend() {
			delete(l.visionOffers, id)
			continue
		}
		if !l.loadReservationHeldLocked(id) && !l.isUnloadingLocked(id) {
			out = append(out, choice)
		}
	}
	return out
}

// The only continuation is a single explicit preset on the original local
// backend. Never replay a chat, touch the draft, or resolve another provider.
func (l *Library) resolveVisionChoice(ctx context.Context, token string, confirm bool) bool {
	for _, choice := range l.visionChoices() {
		if choice.Token != token {
			continue
		}
		id := choice.Model
		if !confirm {
			return l.discardVisionChoice(id, token)
		}
		preset, ok := l.textRecoveryPreset(id)
		if !ok {
			l.discardVisionChoice(id, token)
			return false
		}
		refusal, answered := l.runBackendLoadActionWithOptions(ctx, id, choice.backend, EngineOMLX, time.Now().Add(defaultOMLXLoadTimeout), backendLoadOptions{
			attemptCtx: ctx, visionRetry: &choice, useExplicitPreset: true, explicitPreset: preset,
		})
		return answered && refusal == nil
	}
	return false
}
