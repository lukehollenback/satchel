# syntax=docker/dockerfile:1

# The image is pinned by tag and by digest of the multi-architecture index, so a build is the same
# build tomorrow. The tag stays for people to read. Upgrades happen by pull request (spec §2.1).
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

# Stage 1 → the official 7-Zip, because Debian's package cannot read rar. The hashes come from the
# `digest` of each asset on the release page of https://github.com/ip7z/7zip, version 26.06.
FROM ${NODE_IMAGE} AS sevenzip
ARG TARGETARCH
ARG SEVENZIP_VERSION=26.06
ARG SEVENZIP_SHA256_AMD64=2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e
ARG SEVENZIP_SHA256_ARM64=edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627
RUN apt-get update \
 && apt-get install --yes --no-install-recommends ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) arch=x64; sha256="${SEVENZIP_SHA256_AMD64}" ;; \
      arm64) arch=arm64; sha256="${SEVENZIP_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: ${TARGETARCH}." >&2; exit 1 ;; \
    esac; \
    asset="7z$(printf '%s' "${SEVENZIP_VERSION}" | tr -d .)-linux-${arch}.tar.xz"; \
    curl --fail --silent --show-error --location --output /tmp/7zip.tar.xz \
      "https://github.com/ip7z/7zip/releases/download/${SEVENZIP_VERSION}/${asset}"; \
    echo "${sha256}  /tmp/7zip.tar.xz" | sha256sum --check --strict -; \
    mkdir /opt/7zip; \
    tar --extract --xz --file /tmp/7zip.tar.xz --directory /opt/7zip; \
    chmod 0755 /opt/7zip/7zz

# Stage 2 → the production dependencies. Both of the native ones ship prebuilt for each platform,
# so no compiler is needed, and each architecture installs its own.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Stage 3 → what runs. The code is TypeScript that Node runs as it is, so there is no build step.
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    LIBRARY_ROOT=/library \
    DATA_DIR=/data \
    SEVENZIP_PATH=/usr/local/bin/7zz
WORKDIR /app
COPY --from=sevenzip /opt/7zip/7zz /usr/local/bin/7zz
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json LICENSE ./
COPY src ./src
# Open to every user id, so a named volume works for the id that `user:` picks. Mounted folders
# bring their own owner. With a read-only root file system, only these two and /tmp can be written.
RUN mkdir /library /data && chmod 0777 /library /data
USER node
ENTRYPOINT ["node", "src/cli.ts"]
CMD ["watch"]
