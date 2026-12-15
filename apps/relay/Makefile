.PHONY: fmt fmt-check vet test build check

# Pin to go.mod's Go 1.26 toolchain when a newer host Go (e.g. Go 1.27 for
# mobile/) is installed and the caller has not explicitly selected one.
GO_PINNED_TOOLCHAIN := $(shell sed -n 's/^toolchain //p' go.mod 2>/dev/null | head -n 1)
GO_PINNED_MINOR := $(word 1,$(subst ., ,$(GO_PINNED_TOOLCHAIN))).$(word 2,$(subst ., ,$(GO_PINNED_TOOLCHAIN)))
GO_HOST_VERSION := $(shell go env GOVERSION)
ifeq ($(filter-out auto,$(GOTOOLCHAIN)),)
ifneq ($(GO_PINNED_TOOLCHAIN),)
ifeq ($(filter $(GO_PINNED_MINOR).%,$(GO_HOST_VERSION)),)
GOTOOLCHAIN := $(GO_PINNED_TOOLCHAIN)
export GOTOOLCHAIN
endif
endif
endif

fmt:
	gofmt -w cmd internal

fmt-check:
	@unformatted="$$(gofmt -l cmd internal)"; \
	if [ -n "$$unformatted" ]; then \
		echo "The following Go files are not gofmt-formatted:"; \
		printf '%s\n' "$$unformatted"; \
		exit 1; \
	fi

vet:
	CGO_ENABLED=0 go vet -trimpath ./...

test:
	CGO_ENABLED=1 go test -trimpath -race -count=1 ./...

build:
	CGO_ENABLED=0 go build -trimpath -o bin/relay ./cmd/relay

check: fmt-check vet test
	node ../../scripts/ci/coverage-threshold.mjs --suite go-relay
