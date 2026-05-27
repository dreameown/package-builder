ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE}

WORKDIR /opt/memory-index-module
COPY bin/memory-index-module ./memory-index-module
COPY configs ./configs

ENTRYPOINT ["./memory-index-module", "-config", "./configs/config.json"]
