.PHONY: fmt fmt-check vet test build-all size-gate verify check clean

GO_PINNED_TOOLCHAIN := $(shell sed -n 's/^toolchain //p' go.mod 2>/dev/null | head -n 1)
GO_PINNED_MINOR := $(word 1,$(subst ., ,$(GO_PINNED_TOOLCHAIN))).$(word 2,$(subst ., ,$(GO_PINNED_TOOLCHAIN)))
GO_HOST_VERSION := $(shell go env GOVERSION 2>/dev/null)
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
	GORACE="$${GORACE:-atexit_sleep_ms=0}" CGO_ENABLED=1 go test -trimpath -race -count=1 ./...

build-all:
	bash scripts/build.sh --out dist

size-gate:
	bash scripts/size-gate.sh --dir dist

verify:
	bash scripts/verify.sh

check: fmt-check vet test build-all

clean:
	rm -rf bin dist out
