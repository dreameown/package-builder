ARG BASE_IMAGE=python:3.11-slim
FROM ${BASE_IMAGE}

ARG APT_MIRROR=
ARG PIP_INDEX_URL=https://pypi.org/simple
ARG PIP_EXTRA_INDEX_URL=
ARG PIP_TORCH_FIND_LINKS=https://download.pytorch.org/whl/cpu
ARG TORCH_PACKAGE_SPEC=torch==2.2.2+cpu
ARG TORCHVISION_PACKAGE_SPEC=torchvision==0.17.2+cpu

ENV PIP_ROOT_USER_ACTION=ignore

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s@deb.debian.org@${APT_MIRROR}@g; s@security.debian.org@${APT_MIRROR}@g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends libglib2.0-0 libsm6 libxrender1 libxext6 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN python -m pip install --no-cache-dir \
    --index-url "${PIP_INDEX_URL}" \
    ${PIP_EXTRA_INDEX_URL:+--extra-index-url "${PIP_EXTRA_INDEX_URL}"} \
    --find-links "${PIP_TORCH_FIND_LINKS}" \
    "${TORCH_PACKAGE_SPEC}" \
    "${TORCHVISION_PACKAGE_SPEC}" \
    && python -m pip install --no-cache-dir \
    --index-url "${PIP_INDEX_URL}" \
    ${PIP_EXTRA_INDEX_URL:+--extra-index-url "${PIP_EXTRA_INDEX_URL}"} \
    -r /app/requirements.txt

COPY python/server.py /app/server.py
EXPOSE 19124
ENTRYPOINT ["python", "/app/server.py"]
