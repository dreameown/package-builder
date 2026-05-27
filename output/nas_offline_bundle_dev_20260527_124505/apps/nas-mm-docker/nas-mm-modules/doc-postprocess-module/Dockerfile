## syntax=docker/dockerfile:1.7
ARG BASE_IMAGE=python:3.11-slim
FROM ${BASE_IMAGE}

WORKDIR /app

ARG APT_MIRROR=
RUN set -eux; \
    if [ -n "${APT_MIRROR}" ] && [ -f /etc/apt/sources.list ]; then \
      sed -i "s@deb.debian.org@${APT_MIRROR}@g; s@security.debian.org@${APT_MIRROR}@g" /etc/apt/sources.list; \
    fi; \
    if [ -n "${APT_MIRROR}" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s@http://deb.debian.org@https://${APT_MIRROR}@g; s@http://security.debian.org@https://${APT_MIRROR}@g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

ENV PYTHONUNBUFFERED=1
COPY python /app/python
EXPOSE 19126
ENV DOC_POSTPROCESS_BIND=0.0.0.0:19126
CMD ["python", "-u", "/app/python/server.py"]
