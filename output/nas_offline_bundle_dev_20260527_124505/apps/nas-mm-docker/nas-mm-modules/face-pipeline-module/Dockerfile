ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
WORKDIR /opt/face-pipeline-module
COPY bin/face-pipeline-module ./face-pipeline-module
COPY configs ./configs
EXPOSE 19114
ENTRYPOINT ["./face-pipeline-module", "-config", "./configs/config.json"]
