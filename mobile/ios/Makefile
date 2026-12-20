SIM_UDID ?= CD7D7CCD-0C16-4803-B47D-D8F0719AA583
DERIVED_DATA ?= .derivedData

.PHONY: core core-sim assets check gen build-sim test-sim clean

core:
	bash ../scripts/build-ios-corebridge.sh all

core-sim:
	bash ../scripts/build-ios-corebridge.sh simulator

assets:
	node ../scripts/sync-ios-assets.mjs

check:
	bash ../scripts/check-ios.sh --require-xcframework

gen:
	xcodegen generate

build-sim: gen
	xcodebuild \
		-project LingerX.xcodeproj \
		-scheme LingerXApp \
		-destination 'platform=iOS Simulator,id=$(SIM_UDID)' \
		-derivedDataPath '$(DERIVED_DATA)' \
		CODE_SIGNING_ALLOWED=NO \
		build

test-sim: gen
	xcodebuild \
		-project LingerX.xcodeproj \
		-scheme LingerXApp \
		-destination 'platform=iOS Simulator,id=$(SIM_UDID)' \
		-derivedDataPath '$(DERIVED_DATA)' \
		CODE_SIGNING_ALLOWED=NO \
		test

clean:
	rm -rf LingerX.xcodeproj $(DERIVED_DATA) .build Frameworks/LingerCore.xcframework
