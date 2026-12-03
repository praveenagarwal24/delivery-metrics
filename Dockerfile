# Multi-stage Node build. The reference Dockerfile is Next.js-specific
# (.next/standalone); this app is a plain Express server wrapping static files,
# so the stages are adapted to that while following the same rules:
# install with `npm ci` against the committed lockfile, and set NO ENV at all
# (a baked-in NODE_ENV is the documented cause of the wrong environment in prod).
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
# python3 + CA certs: the server regenerates the QC dashboard hourly in-container
# by running tools/build_qc_dashboard.py (reads ClickHouse, writes public/).
RUN apk add --no-cache python3 ca-certificates
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/server.js ./server.js
COPY --from=builder /app/vinassign_tokens.js ./vinassign_tokens.js
COPY --from=builder /app/cost.js ./cost.js
COPY --from=builder /app/keka_report.js ./keka_report.js
COPY --from=builder /app/keka_ingest.js ./keka_ingest.js
COPY --from=builder /app/live.js ./live.js
COPY --from=builder /app/dm360.js ./dm360.js
COPY --from=builder /app/efficiency.js ./efficiency.js
COPY --from=builder /app/efficiency_targets.js ./efficiency_targets.js
COPY --from=builder /app/costing.js ./costing.js
COPY --from=builder /app/images_detail.js ./images_detail.js
COPY --from=builder /app/production.js ./production.js
COPY --from=builder /app/throughput.js ./throughput.js
COPY --from=builder /app/throughput_slack.js ./throughput_slack.js
COPY --from=builder /app/ai_accuracy.js ./ai_accuracy.js
COPY --from=builder /app/catalog_sheet.js ./catalog_sheet.js
COPY --from=builder /app/sidebar_links.js ./sidebar_links.js
COPY --from=builder /app/keka_sync.js ./keka_sync.js
COPY --from=builder /app/guidelines ./guidelines
COPY --from=builder /app/vinmig.js ./vinmig.js
COPY --from=builder /app/vinmig ./vinmig
COPY --from=builder /app/sql ./sql
COPY --from=builder /app/tools ./tools
COPY --from=builder /app/public ./public
# the hourly build writes public/qc_team_performance.html, and the Slack snapshot
# writes tools/slack_people.json, so node must own both.
RUN chown -R node:node /app/public /app/tools
EXPOSE 3000
USER node
CMD ["node", "server.js"]
