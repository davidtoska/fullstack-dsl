# Builds the application into an image with nothing in it but the program.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/app . && mkdir /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/app /app
# Owned by the user the program runs as; SQLite also writes beside the database file.
COPY --from=build --chown=nonroot:nonroot /out/data /data
# Inside a container the address must be open; the port is published by whoever runs it.
ENV APP_ADDR=0.0.0.0:8080 APP_DB=/data/app.db APP_LOG_FORMAT=json
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/app"]
