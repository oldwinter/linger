.PHONY: build test test-race vet fmt check docker-build compose-config clean

BINARY := bin/companion-cloud

build:
	@mkdir -p bin
	go build -trimpath -o $(BINARY) ./cmd/companion-cloud

test:
	go test -count=1 ./...

test-race:
	GORACE="$${GORACE:-atexit_sleep_ms=0}" go test -race -count=1 ./...

vet:
	go vet ./...

fmt:
	gofmt -s -w .

check: vet test-race
	@test -z "$$(gofmt -l .)" || { echo "Unformatted Go files:"; gofmt -l .; exit 1; }

docker-build:
	docker build -t lingerx-companion-cloud:local .

compose-config:
	docker compose -f docker-compose.selfhost.yml config --quiet

clean:
	rm -rf bin
