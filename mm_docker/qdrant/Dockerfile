ARG BASE_IMAGE=alpine:3.20
FROM ${BASE_IMAGE}

WORKDIR /opt/qdrant

ARG ALPINE_MIRROR=
RUN if [ -n "${ALPINE_MIRROR}" ]; then \
      sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ca-certificates tar

COPY third_party/qdrant.tar.gz /tmp/qdrant.tar.gz
RUN tar -xzf /tmp/qdrant.tar.gz -C /opt/qdrant \
    && rm -f /tmp/qdrant.tar.gz \
    && chmod +x /opt/qdrant/qdrant

EXPOSE 6333 6334

CMD ["/opt/qdrant/qdrant", "--storage-dir", "/var/lib/qdrant/storage", "--snapshots-path", "/var/lib/qdrant/snapshots"]
