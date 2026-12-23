#!/bin/sh
set -eu
umask 077
printf '%s' "$ALERTMANAGER_WEBHOOK_TOKEN" > /run/secrets/alertmanager_webhook_token
chmod 0444 /run/secrets/alertmanager_webhook_token