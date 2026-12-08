GOTOOLCHAIN := auto
export GOTOOLCHAIN

BIN_DIR := .bin
APP_PKG := ./cmd/linger-mobile

.PHONY: tidy fmt fmt-check vet test golden update-golden build build-e2e build-release build-android-arm64 build-android-amd64 test-android-e2e check-hybrid-v2 preview check clean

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
# across commands and worktrees instead of recompiling all dependencies
# separately. Build/vet targets also pass -trimpath; runtime test/run targets
# must omit -trimpath because mygo's sqlitecore_native.go uses runtime.Caller(0)
# to locate its prebuilt native library under GOMODCACHE.
vet:
	CGO_ENABLED=0 go vet -trimpath ./...

test:
	CGO_ENABLED=1 go test -race -count=1 ./...

golden:
	CGO_ENABLED=0 go test -count=1 ./internal/screens/... ./cmd/linger-mobile/...

update-golden:
	MYGO_UPDATE_GOLDEN=1 CGO_ENABLED=0 go test -count=1 ./internal/screens/... ./cmd/linger-mobile/...

build:
	mkdir -p $(BIN_DIR)
	CGO_ENABLED=0 go build -trimpath -o $(BIN_DIR)/linger-mobile $(APP_PKG)

build-e2e:
	mkdir -p $(BIN_DIR)
	CGO_ENABLED=0 go build -trimpath -tags e2e -o $(BIN_DIR)/linger-mobile-e2e $(APP_PKG)

build-release:
	mkdir -p $(BIN_DIR)
	CGO_ENABLED=0 go build -trimpath -tags mygo_noinspector -ldflags "-s -w -X github.com/egoist/mygo.production=1" -o $(BIN_DIR)/linger-mobile-release $(APP_PKG)

build-android-arm64:
	mygo build -platform android/arm64

build-android-amd64:
	mygo build -platform android/amd64

# Run Android E2E on a USB/wireless device or running Android Emulator.
# Examples:
#   make -C mobile test-android-e2e
#   make -C mobile test-android-e2e SERIAL=R5CW12345AB APK=./dist/android/lingerx-0.1.0.apk
#   make -C mobile test-android-e2e ARGS="--skip-install --skip-pairing"
test-android-e2e:
	./scripts/android-e2e.sh \
		$(if $(SERIAL),--serial "$(SERIAL)") \
		$(if $(APK),--apk "$(APK)" --skip-build) \
		$(if $(ARTIFACTS_DIR),--artifacts-dir "$(ARTIFACTS_DIR)") \
		$(ARGS)

check-hybrid-v2:
	./scripts/check-hybrid-v2.sh

preview:
	CGO_ENABLED=0 go run $(APP_PKG) $(ARGS)

check: fmt-check vet test build-e2e build-release

clean:
	rm -rf $(BIN_DIR) .artifacts
