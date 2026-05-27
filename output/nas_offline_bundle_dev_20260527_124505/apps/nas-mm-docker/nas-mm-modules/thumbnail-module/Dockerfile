ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
RUN if [ -n "${ALPINE_MIRROR}" ]; then \
      sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache tzdata ffmpeg
ENV TZ=Asia/Shanghai
WORKDIR /opt/thumbnail-module
COPY bin/thumbnail-module ./thumbnail-module
COPY configs ./configs
EXPOSE 19111
ENTRYPOINT ["./thumbnail-module", "-config", "./configs/config.json"]
