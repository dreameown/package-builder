ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}

WORKDIR /app

ARG ALPINE_MIRROR=
RUN if [ -n "${ALPINE_MIRROR}" ]; then \
      sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ca-certificates tzdata
ENV TZ=Asia/Shanghai

COPY bin/mm-index-module /app/mm-index-module
COPY configs/config.json /app/configs/config.json

EXPOSE 19120

CMD ["/app/mm-index-module", "-config", "/app/configs/config.json"]
