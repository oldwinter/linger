# syntax=docker/dockerfile:1

FROM golang:1.26-alpine AS builder
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/companion-cloud ./cmd/companion-cloud

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S companion \
    && adduser -S -G companion -h /var/lib/companion-cloud companion \
    && mkdir -p /var/lib/companion-cloud \
    && chown -R companion:companion /var/lib/companion-cloud

USER companion
WORKDIR /var/lib/companion-cloud

COPY --from=builder /out/companion-cloud /usr/local/bin/companion-cloud

EXPOSE 8080

ENV COMPANION_MODE=self-hosted \
    COMPANION_LISTEN_ADDR=:8080 \
    COMPANION_DATA_DIR=/var/lib/companion-cloud

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/companion-cloud"]
CMD ["serve", "--mode", "self-hosted", "--listen", ":8080", "--data-dir", "/var/lib/companion-cloud"]
