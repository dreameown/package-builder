#!/usr/bin/env bash

# Centralized source/mirror defaults for bundle build and target install.
# SOURCE_PROFILE=cn keeps existing China-friendly mirrors.
# SOURCE_PROFILE=global uses official upstream sources for overseas builds.

apply_source_profile_defaults() {
  SOURCE_PROFILE="${SOURCE_PROFILE:-cn}"

  case "$SOURCE_PROFILE" in
    cn|china|domestic)
      SOURCE_PROFILE="cn"
      : "${NAS_DOCKERHUB_IMAGE_PREFIX:=}"
      : "${NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX:=docker1.nexusgen.one/dockerhub}"
      : "${APT_MIRROR:=mirrors.tuna.tsinghua.edu.cn}"
      : "${UBUNTU_APT_MIRROR:=https://mirrors.tuna.tsinghua.edu.cn/ubuntu}"
      : "${DEBIAN_APT_MIRROR:=https://mirrors.aliyun.com/debian}"
      : "${DEBIAN_SECURITY_MIRROR:=https://mirrors.aliyun.com/debian-security}"
      : "${DOCKER_APT_MIRROR:=}"
      : "${DOCKER_APT_MIRROR_DEBIAN:=https://mirrors.aliyun.com/docker-ce/linux/debian}"
      : "${DOCKER_APT_MIRROR_UBUNTU:=https://mirrors.aliyun.com/docker-ce/linux/ubuntu}"
      : "${ENABLE_DOCKER_REGISTRY_MIRRORS:=1}"
      : "${DOCKER_REGISTRY_MIRRORS:=https://docker.m.daocloud.io https://dockerproxy.com https://mirror.baidubce.com}"
      : "${NPM_REGISTRY:=https://registry.npmmirror.com}"
      : "${PIP_INDEX_URL:=https://mirrors.aliyun.com/pypi/simple/}"
      : "${PIP_TRUSTED_HOST:=mirrors.aliyun.com}"
      : "${GOPROXY:=https://goproxy.cn}"
      : "${GOSUMDB:=off}"
      : "${MM_TORCH_INDEX_URL:=https://mirrors.aliyun.com/pytorch-wheels/cpu/}"
      : "${MM_DOCKER_ALPINE_IMAGE:=alpine:3.20}"
      : "${MM_DOCKER_PYTHON_IMAGE:=python:3.11-slim}"
      : "${MM_DOCKER_DEBIAN_IMAGE:=debian:bookworm-slim}"
      : "${MM_DOCKER_APT_MIRROR:=mirrors.tuna.tsinghua.edu.cn}"
      : "${MM_DOCKER_ALPINE_MIRROR:=https://mirrors.aliyun.com/alpine}"
      : "${MM_DOCKER_PIP_INDEX_URL:=https://pypi.tuna.tsinghua.edu.cn/simple}"
      : "${MM_DOCKER_TORCH_INDEX_URL:=https://mirrors.aliyun.com/pytorch-wheels/cpu/}"
      : "${AI_LLM_BUILD_BASE_IMAGE:=ubuntu:24.04}"
      : "${AI_LLM_BUILD_APT_MIRROR:=http://mirrors.aliyun.com/ubuntu}"
      : "${AI_EMBED_IMAGE:=michaelf34/infinity:latest-cpu}"
      : "${NAS_SENSENOVA_U1_HF_ENDPOINT:=https://hf-mirror.com}"
      : "${NAS_SENSENOVA_U1_DOCKER_IMAGE_PREFIX:=docker.nexusgen.one/dockerhub}"
      : "${NAS_SENSENOVA_U1_ROCM_RUNTIME_IMAGE:=docker.nexusgen.one/dockerhub/rocm/dev-ubuntu-24.04:7.2.1}"
      : "${NAS_SENSENOVA_U1_GO_BUILD_IMAGE:=docker.nexusgen.one/dockerhub/library/golang:1.24-bookworm}"
      : "${AGENT_TOOLS_SYSTEM_BASE_IMAGE:=node:20-bookworm-slim}"
      : "${NAS_SENSENOVA_U1_PIP_INDEX_URL:=https://pypi.tuna.tsinghua.edu.cn/simple}"
      : "${NAS_SENSENOVA_U1_TORCH_ROCM_INDEX_URL:=https://mirrors.aliyun.com/pytorch-wheels/rocm6.3}"
      ;;
    global|overseas|official)
      SOURCE_PROFILE="global"
      : "${NAS_DOCKERHUB_IMAGE_PREFIX:=}"
      : "${NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX:=}"
      : "${APT_MIRROR:=}"
      : "${UBUNTU_APT_MIRROR:=http://archive.ubuntu.com/ubuntu}"
      : "${DEBIAN_APT_MIRROR:=http://deb.debian.org/debian}"
      : "${DEBIAN_SECURITY_MIRROR:=http://security.debian.org/debian-security}"
      : "${DOCKER_APT_MIRROR:=}"
      : "${DOCKER_APT_MIRROR_DEBIAN:=https://download.docker.com/linux/debian}"
      : "${DOCKER_APT_MIRROR_UBUNTU:=https://download.docker.com/linux/ubuntu}"
      : "${ENABLE_DOCKER_REGISTRY_MIRRORS:=0}"
      : "${DOCKER_REGISTRY_MIRRORS:=}"
      : "${NPM_REGISTRY:=https://registry.npmjs.org}"
      : "${PIP_INDEX_URL:=https://pypi.org/simple}"
      : "${PIP_TRUSTED_HOST:=}"
      : "${GOPROXY:=https://proxy.golang.org,direct}"
      : "${GOSUMDB:=sum.golang.org}"
      : "${MM_TORCH_INDEX_URL:=https://download.pytorch.org/whl/cpu}"
      : "${MM_DOCKER_ALPINE_IMAGE:=alpine:3.20}"
      : "${MM_DOCKER_PYTHON_IMAGE:=python:3.11-slim}"
      : "${MM_DOCKER_DEBIAN_IMAGE:=debian:bookworm-slim}"
      : "${MM_DOCKER_APT_MIRROR:=}"
      : "${MM_DOCKER_ALPINE_MIRROR:=}"
      : "${MM_DOCKER_PIP_INDEX_URL:=https://pypi.org/simple}"
      : "${MM_DOCKER_TORCH_INDEX_URL:=https://download.pytorch.org/whl/cpu}"
      : "${AI_LLM_BUILD_BASE_IMAGE:=ubuntu:24.04}"
      : "${AI_LLM_BUILD_APT_MIRROR:=http://archive.ubuntu.com/ubuntu}"
      : "${AI_EMBED_IMAGE:=michaelf34/infinity:latest-cpu}"
      : "${NAS_SENSENOVA_U1_HF_ENDPOINT:=https://huggingface.co}"
      : "${NAS_SENSENOVA_U1_DOCKER_IMAGE_PREFIX:=}"
      : "${NAS_SENSENOVA_U1_ROCM_RUNTIME_IMAGE:=rocm/dev-ubuntu-22.04:6.3}"
      : "${NAS_SENSENOVA_U1_GO_BUILD_IMAGE:=golang:1.24-bookworm}"
      : "${AGENT_TOOLS_SYSTEM_BASE_IMAGE:=node:20-bookworm-slim}"
      : "${NAS_SENSENOVA_U1_PIP_INDEX_URL:=https://pypi.org/simple}"
      : "${NAS_SENSENOVA_U1_TORCH_ROCM_INDEX_URL:=https://download.pytorch.org/whl/rocm6.3}"
      ;;
    *)
      echo "[source-profile] invalid SOURCE_PROFILE=$SOURCE_PROFILE (expected cn|global)" >&2
      return 2
      ;;
  esac

  export SOURCE_PROFILE
  export APT_MIRROR UBUNTU_APT_MIRROR DEBIAN_APT_MIRROR DEBIAN_SECURITY_MIRROR
  export DOCKER_APT_MIRROR DOCKER_APT_MIRROR_DEBIAN DOCKER_APT_MIRROR_UBUNTU
  export ENABLE_DOCKER_REGISTRY_MIRRORS DOCKER_REGISTRY_MIRRORS NPM_REGISTRY
  export NAS_DOCKERHUB_IMAGE_PREFIX NAS_DOCKERHUB_FALLBACK_IMAGE_PREFIX
  export PIP_INDEX_URL PIP_TRUSTED_HOST GOPROXY GOSUMDB MM_TORCH_INDEX_URL
  export MM_DOCKER_ALPINE_IMAGE MM_DOCKER_PYTHON_IMAGE MM_DOCKER_DEBIAN_IMAGE
  export MM_DOCKER_APT_MIRROR MM_DOCKER_ALPINE_MIRROR MM_DOCKER_PIP_INDEX_URL MM_DOCKER_TORCH_INDEX_URL
  export AI_LLM_BUILD_BASE_IMAGE AI_LLM_BUILD_APT_MIRROR AI_EMBED_IMAGE
  export NAS_SENSENOVA_U1_HF_ENDPOINT NAS_SENSENOVA_U1_DOCKER_IMAGE_PREFIX
  export NAS_SENSENOVA_U1_ROCM_RUNTIME_IMAGE NAS_SENSENOVA_U1_GO_BUILD_IMAGE
  export NAS_SENSENOVA_U1_PIP_INDEX_URL NAS_SENSENOVA_U1_TORCH_ROCM_INDEX_URL
  export AGENT_TOOLS_SYSTEM_BASE_IMAGE
}
