module video-pipeline-module

go 1.25.0

require github.com/nats-io/nats.go v1.51.0

require (
	gateway-config-common v0.0.0
	github.com/klauspost/compress v1.18.5 // indirect
	github.com/nats-io/nkeys v0.4.15 // indirect
	github.com/nats-io/nuid v1.0.1 // indirect
	golang.org/x/crypto v0.49.0 // indirect
	golang.org/x/sys v0.42.0 // indirect
)

replace gateway-config-common => ../gateway-config-common
