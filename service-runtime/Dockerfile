FROM node:24-bookworm-slim

WORKDIR /app
ARG PANOON_SERVER_VERSION=0.7.0
ARG PANOON_SERVER_BUILD_ID=dev
LABEL org.opencontainers.image.title="panoon-service"
LABEL org.opencontainers.image.version="${PANOON_SERVER_VERSION}"
LABEL org.opencontainers.image.revision="${PANOON_SERVER_BUILD_ID}"
ENV NODE_ENV=production
ENV NODE_USE_ENV_PROXY=1
ENV PANOON_SERVER_BUILD_ID=${PANOON_SERVER_BUILD_ID}
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js server-runtime.js discovery-relay.js distributed-session-store.js collection-recovery.js network-proxy.js network-mapillary.js python-runtime.js test-fixture-origin.js region-geometry.js area-polygon-tiler.js area-tile-checkpoint-store.js area-tile-result-merger.js area-probe-feedback.js area-probe-scheduler.js area-probe-scheduler-policy.js ./
COPY geometry/ ./geometry/
# Kernel modules re-export the SDK geo and scheduling toolkits from ../sdk; docker-compose.yml
# passes that folder as the named build context "sdk".
COPY --from=sdk node/src/ /sdk/node/src/
# Area jobs use the GSV collector of the panoone.gsv plugin (area/gsv-collector.js), from the
# build context "plugins" (../plugins). In /plugins the service also loads it as a bundled
# plugin and collects through it, as the desktop does.
COPY --from=plugins panoone.gsv/ /plugins/panoone.gsv/
# The plugin service checks manifests, and LAN pairing checks node messages and fetch plans,
# against the contract schemas the desktop bundle ships, from the build context "schemas".
COPY --from=schemas plugin-manifest-1.json ppp-1.json record-1.json fetch-plan-1.json node-p4-1.json /schemas/
COPY area/ ./area/
COPY distributed/ ./distributed/
COPY http/ ./http/
COPY kernel-api/ ./kernel-api/
COPY metadata/ ./metadata/
COPY plugins/ ./plugins/
COPY util/ ./util/
COPY observability/ ./observability/
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--use-env-proxy", "server.js"]
