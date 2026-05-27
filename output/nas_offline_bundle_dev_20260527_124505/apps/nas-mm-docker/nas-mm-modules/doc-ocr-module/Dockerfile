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
    fi

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libgomp1 \
    libglib2.0-0 \
    libgl1 \
    libsm6 \
    libxext6 \
    libxrender1 \
    tesseract-ocr \
    tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/*

ENV PYTHONUNBUFFERED=1
ENV PIP_NO_CACHE_DIR=1

ARG PIP_INDEX_URL=https://pypi.org/simple
ARG PIP_EXTRA_INDEX_URL=
ARG PIP_TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
ARG PIP_TIMEOUT=180
ARG PIP_RETRIES=10
ARG TORCH_PACKAGE_SPEC=torch==2.2.2+cpu
ARG TORCHVISION_PACKAGE_SPEC=torchvision==0.17.2+cpu
ARG INSTALL_DOCLING=1
ARG INSTALL_LIBREOFFICE=1

COPY requirements.base.txt /app/requirements.base.txt
COPY requirements.docling.txt /app/requirements.docling.txt
RUN python -m pip install \
    --timeout "${PIP_TIMEOUT}" \
    --retries "${PIP_RETRIES}" \
    --index-url "${PIP_INDEX_URL}" \
    --find-links "${PIP_TORCH_INDEX_URL}" \
    "${TORCH_PACKAGE_SPEC}" \
    "${TORCHVISION_PACKAGE_SPEC}"
RUN python -m pip install \
    --timeout "${PIP_TIMEOUT}" \
    --retries "${PIP_RETRIES}" \
    --index-url "${PIP_INDEX_URL}" \
    ${PIP_EXTRA_INDEX_URL:+--extra-index-url "${PIP_EXTRA_INDEX_URL}"} \
    -r /app/requirements.base.txt
RUN if [ "${INSTALL_DOCLING}" = "1" ]; then \
      python -m pip install \
        --timeout "${PIP_TIMEOUT}" \
        --retries "${PIP_RETRIES}" \
        --index-url "${PIP_INDEX_URL}" \
        ${PIP_EXTRA_INDEX_URL:+--extra-index-url "${PIP_EXTRA_INDEX_URL}"} \
        -r /app/requirements.docling.txt; \
    else \
      echo "skip docling install (INSTALL_DOCLING=${INSTALL_DOCLING})"; \
    fi

# PPT/DOC/Pages/Key normalization requires soffice.
RUN if [ "${INSTALL_LIBREOFFICE}" = "1" ]; then \
      apt-get update && apt-get install -y --no-install-recommends \
        libreoffice-core \
        libreoffice-impress \
        libreoffice-writer \
        libreoffice-calc \
        fonts-dejavu \
      && rm -rf /var/lib/apt/lists/*; \
    else \
      echo "skip libreoffice install (INSTALL_LIBREOFFICE=${INSTALL_LIBREOFFICE})"; \
    fi

COPY python /app/python

EXPOSE 19122
ENV DOC_OCR_BIND=0.0.0.0:19122

CMD ["python", "-u", "/app/python/server.py"]
