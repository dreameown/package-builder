ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}
ARG ALPINE_MIRROR=
RUN if [ -n "${ALPINE_MIRROR}" ]; then \
      sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache tzdata
ENV TZ=Asia/Shanghai
WORKDIR /opt/nas-mm-gateway
ARG APP_BUILD_ID=dev
LABEL org.nas.mm_gateway.app_build_id="${APP_BUILD_ID}"
COPY bin/nas-mm-gateway ./nas-mm-gateway
COPY configs ./configs
EXPOSE 8100
ENTRYPOINT ["./nas-mm-gateway", "-bootstrap", "./configs/bootstrap.json"]
