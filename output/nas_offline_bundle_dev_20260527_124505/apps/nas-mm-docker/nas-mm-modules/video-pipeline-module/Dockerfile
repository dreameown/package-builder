ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}

ARG ALPINE_MIRROR=
RUN if [ -n "${ALPINE_MIRROR}" ]; then \
      sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ffmpeg

WORKDIR /opt/video-pipeline-module

COPY bin/video-pipeline-module ./video-pipeline-module
COPY configs ./configs

EXPOSE 19130
ENTRYPOINT ["./video-pipeline-module", "-config", "./configs/config.json"]
