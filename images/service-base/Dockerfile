ARG BUN_VERSION=1.3.14
FROM oven/bun:${BUN_VERSION}-slim
WORKDIR /app
RUN mkdir -p /app/data && chown -R bun:bun /app
COPY --chmod=755 service-monitor service-health /usr/local/bin/
COPY monitor /opt/service-monitor
ENV NODE_ENV=production
ENV MONITOR_PORT=3900
USER bun
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s CMD ["service-health"]
ENTRYPOINT ["service-monitor"]
CMD ["serve"]
