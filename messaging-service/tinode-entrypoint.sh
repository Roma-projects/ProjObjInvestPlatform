#!/bin/sh
set -eu

template=/opt/tinode/tinode.config.template
config=/opt/tinode/custom.config
escape_sed() { printf '%s' "$1" | sed 's/[&|]/\\&/g'; }

sed \
  -e "s|__TINODE_API_KEY_SALT__|$(escape_sed "$API_KEY_SALT")|g" \
  -e "s|__TINODE_UID_ENCRYPTION_KEY__|$(escape_sed "$UID_ENCRYPTION_KEY")|g" \
  -e "s|__TINODE_AUTH_TOKEN_KEY__|$(escape_sed "$AUTH_TOKEN_KEY")|g" \
  -e "s|__TINODE_DB_PASSWORD__|$(escape_sed "$TINODE_DB_PASSWORD")|g" \
  -e "s|__TINODE_AUTH_BRIDGE_SECRET__|$(escape_sed "$TINODE_AUTH_BRIDGE_SECRET")|g" \
  "$template" > "$config"

export EXT_CONFIG="$config"
exec /opt/tinode/entrypoint.sh