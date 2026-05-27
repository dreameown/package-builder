ARG BASE_IMAGE=face-model-service-base:local
FROM ${BASE_IMAGE}

WORKDIR /app
COPY python/server.py /app/server.py
EXPOSE 19123
ENTRYPOINT ["python", "/app/server.py"]
