GOTOOLCHAIN := auto
export GOTOOLCHAIN

BIN_DIR := .bin
ANDROID_ABI ?= arm64-v8a

.PHONY: tidy fmt fmt-check vet test build-android-core build-android-debug build-android-release check-hybrid-v2 check clean

tidy:
	go mod tidy

fmt:
	gofmt -w cmd internal corebridge

fmt-check:
	@unformatted="$$(gofmt -l cmd internal corebridge)"; \
	if [ -n "$$unformatted" ]; then \
		echo "The following Mobile Go files are not gofmt-formatted:"; \
		printf '%s\n' "$$unformatted"; \
		exit 1; \
	fi

# Align non-race commands on CGO_ENABLED=0 so they share one GOCACHE entry set
# across commands and worktrees instead of recompiling all dependencies separately.
vet:
	CGO_ENABLED=0 go vet -trimpath ./...

test:
	CGO_ENABLED=1 go test -race -count=1 ./...

build-android-core:
	./scripts/build-android-core.sh $(ANDROID_ABI)

build-android-debug: build-android-core
	cd android && ./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug

build-android-release: build-android-core
	cd android && ./gradlew --no-daemon :app:assembleRelease

check-hybrid-v2:
	./scripts/check-hybrid-v2.sh

check: fmt-check vet test check-hybrid-v2

clean:
	rm -rf $(BIN_DIR) .artifacts
