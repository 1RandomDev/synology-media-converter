#!/bin/sh
# Runs the converter once, as PUID:PGID if configured

cd /app || exit 1

if [ -n "$PUID" ] && [ "$(id -u)" = "0" ]; then
    PGID="${PGID:-$PUID}"
    # Repeated on every run in case files were created by root in the meantime
    mkdir -p tmp "$DATA_DIR"
    chown -R "$PUID:$PGID" tmp
    chown "$PUID:$PGID" "$DATA_DIR"
    if [ -e "$DATA_DIR/sessions.json" ]; then
        chown "$PUID:$PGID" "$DATA_DIR/sessions.json"
    fi
    export HOME=/app/tmp
    exec su-exec "$PUID:$PGID" /usr/bin/node main.js
fi

exec /usr/bin/node main.js
