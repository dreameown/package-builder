ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
WORKDIR /opt/text-index-module
COPY bin/text-index-module ./text-index-module
COPY configs ./configs
EXPOSE 19121
ENTRYPOINT ["./text-index-module", "-config", "./configs/config.json"]
