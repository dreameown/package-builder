ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
WORKDIR /opt/animal-pipeline-module
COPY bin/animal-pipeline-module ./animal-pipeline-module
COPY configs ./configs
EXPOSE 19115
ENTRYPOINT ["./animal-pipeline-module", "-config", "./configs/config.json"]
