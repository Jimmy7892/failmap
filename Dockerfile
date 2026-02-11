FROM golang:1.23-alpine AS builder

WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o failmap ./cmd/failmap

FROM alpine:3.20

RUN apk --no-cache add ca-certificates
WORKDIR /app
COPY --from=builder /app/failmap .
COPY failmap.example.yaml failmap.yaml

EXPOSE 8080
ENTRYPOINT ["./failmap"]
CMD ["-config", "failmap.yaml"]
