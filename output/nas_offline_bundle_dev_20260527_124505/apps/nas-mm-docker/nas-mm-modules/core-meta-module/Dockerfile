ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
WORKDIR /opt/core-meta-module
COPY bin/core-meta-module ./core-meta-module
COPY configs ./configs
EXPOSE 19110
ENTRYPOINT ["./core-meta-module", "-config", "./configs/config.json"]
