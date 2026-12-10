# syntax=docker/dockerfile:1
# Build context: api/
FROM golang:1.25-alpine AS build
# go.mod pins the exact toolchain (1.25.x); Go fetches it if the image is older.
ENV GOTOOLCHAIN=auto CGO_ENABLED=0 GOFLAGS=-trimpath
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN go build -ldflags="-s -w" -o /out/api ./cmd/api
# distroless has no shell: pre-create the uploads dir owned by nonroot (65532) here,
# so a fresh named volume mounted on it initialises writable.
RUN mkdir -p /out/data/uploads

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/api /api
COPY --from=build --chown=65532:65532 /out/data /data
USER nonroot:nonroot
EXPOSE 8781
ENTRYPOINT ["/api"]
CMD ["serve"]
