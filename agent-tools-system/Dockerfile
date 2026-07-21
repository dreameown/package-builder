ARG BASE_IMAGE=node:20-bookworm-slim
FROM ${BASE_IMAGE}
ARG NPM_REGISTRY

ENV NODE_ENV=production \
    AGENT_TOOLS_SERVICE_NAME=agent-tools \
    AGENT_TOOLS_SOCKET_PATH=/run/nas/agent-tools-system/agent.sock \
    NAS_SERVICE_REGISTRY_SOCKET=/run/nas/service-registry.sock

WORKDIR /opt/nexusgen-agent-tools-system

COPY package.json package-lock.json ./
RUN if [ -n "${NPM_REGISTRY}" ]; then npm config set registry "${NPM_REGISTRY}"; fi \
    && npm ci --omit=dev --no-audit --no-fund

COPY dist ./dist

CMD ["node", "dist/index.js"]
