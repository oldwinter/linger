package herdrcore

// Wave B3 capability flags advertised in GET .../herdr-core/status features[].
const (
	// FeatureHerdrCoreSleepV1 advertises opt-in tiered idle sleep, HMAC-signed
	// rest shell beacons, PTY emergency archive guard, and ParkedHolds.
	FeatureHerdrCoreSleepV1 = "herdr_core_sleep_v1"
	// FeatureHerdrCoreArchiveV1 advertises terminal archive management and
	// read-only external past-session discovery.
	FeatureHerdrCoreArchiveV1 = "herdr_core_archive_v1"
	// FeatureHerdrCoreRewindV1 advertises zero-intrusion shadow Git checkpoints,
	// preview/rewind with mandatory undo safety, and non-destructive branching.
	FeatureHerdrCoreRewindV1 = "herdr_core_rewind_v1"
	// FeatureHerdrCoreSearchV1 advertises cross-session full-text search,
	// mutes/pins, scheduled send/resume, models/permission mode, recap/replies,
	// and zero-write Landed branch detection.
	FeatureHerdrCoreSearchV1 = "herdr_core_search_v1"
)
