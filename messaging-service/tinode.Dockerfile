# Extend the official Tinode PostgreSQL image with the configured TLS/auth bridge.
FROM tinode/tinode-postgres:0.25.3
COPY messaging-service/tinode.config /opt/tinode/tinode.config.template
COPY messaging-service/tinode-entrypoint.sh /opt/tinode/tinode-entrypoint.sh
RUN chmod 0755 /opt/tinode/tinode-entrypoint.sh
ENTRYPOINT ["/opt/tinode/tinode-entrypoint.sh"]