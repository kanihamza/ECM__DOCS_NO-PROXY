# DGO authenticating proxy — container image.
#
# The build context is the BUNDLE produced by deploy/proxy/build.mjs, not the repository:
#
#   node deploy/proxy/build.mjs
#   docker build -t dgo-proxy deploy/proxy/dist
#
# That keeps the context to the ~15 files actually deployed. The repository root holds a
# 16 MB archive and two client applications, none of which belong in a proxy image, and a
# context of exactly what ships is easier to audit than a context plus an ignore file.

FROM node:20-slim

# node:20-slim already provides an unprivileged `node` user (uid 1000). The proxy holds the
# only copy of the signed Power Automate URLs, so it is the last process in this system that
# should be running as root.
ENV NODE_ENV=production \
    PORT=8081

WORKDIR /app

# No `npm install`. The proxy has no runtime dependencies by design — node:crypto verifies
# the tokens, and there is no third-party JWT library in the trust path. build.mjs FAILS if
# a bare import specifier ever appears in the graph, so this is enforced rather than assumed.
COPY --chown=node:node . /app

USER node

EXPOSE 8081

# /healthz is served before any authentication, reports how many endpoint contracts are
# configured, and never discloses a signed URL. Uses node's global fetch rather than curl,
# which node:20-slim does not ship.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8081)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Node is PID 1 and registers no SIGTERM handler, so the default terminate-on-SIGTERM
# applies and the orchestrator's stop signal is honoured. In-flight requests are not
# drained — see README.md "Before scaling out", together with the three in-memory stores
# that have to move to a shared backend at the same time.
CMD ["node", "proxy/src/server.js"]
