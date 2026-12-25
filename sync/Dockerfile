# Pinned for repeatable builds: bump the version (hub.docker.com/_/node) when Node 24 gets a security release.
FROM node:24.24.0-alpine3.25
WORKDIR /app
COPY sync.mjs .
# A new volume takes its owner from this directory, and the job runs as node.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
CMD ["node", "sync.mjs"]
