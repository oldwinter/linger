# Build context: repository root (apps/relay depends on packages/secguard-go).
FROM golang:1.26.5 AS build
WORKDIR /src/apps/relay
COPY apps/relay/go.mod apps/relay/go.sum ./
COPY packages/secguard-go/go.mod /src/packages/secguard-go/go.mod
RUN go mod download
COPY packages/secguard-go /src/packages/secguard-go
COPY apps/relay/cmd ./cmd
COPY apps/relay/internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/relay ./cmd/relay

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/relay /relay
USER nonroot:nonroot
EXPOSE 8090
ENTRYPOINT ["/relay"]
