ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
WORKDIR /opt/context-gate-module
COPY bin/context-gate-module ./context-gate-module
COPY configs ./configs
EXPOSE 19118
ENTRYPOINT ["./context-gate-module", "-config", "./configs/config.json"]
