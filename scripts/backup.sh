#!/bin/sh
set -eu
umask 077

backup() (
    set -eu
    day=$(date -u +%F) || exit 1
    target="/backups/$day"
    [ ! -e "$target" ] || exit 0
    # The app initializes the schema before its health check indicates readiness.
    temp=$(mktemp -d /backups/.partial.XXXXXX) || exit 1
    trap 'rm -rf -- "$temp"' EXIT
    pg_dump --format=custom --file="$temp/database.dump" || exit 1
    tar -czf "$temp/whatsapp-auth.tar.gz" -C /whatsapp-auth . || exit 1
    mv -T -- "$temp" "$target" || exit 1
    cutoff=$(date -u -d '13 days ago' +%F) || exit 1
    find /backups -mindepth 1 -maxdepth 1 -type d -name '????-??-??' \
        ! -newermt "$cutoff UTC" -exec rm -rf -- {} + || exit 1
    echo "Completed pharmacy backup for $day"
)

restore() (
    set -eu
    case "${1:-}" in
        [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
        *) echo "Use: restore YYYY-MM-DD" >&2; exit 2 ;;
    esac
    source="/backups/$1"
    if [ ! -r "$source/database.dump" ] || [ ! -r "$source/whatsapp-auth.tar.gz" ]; then
        echo "No complete pharmacy backup for $1" >&2
        exit 1
    fi
    temp=$(mktemp -d /whatsapp-auth/.restore.XXXXXX)
    trap 'rm -rf -- "$temp"' EXIT
    tar -xzpf "$source/whatsapp-auth.tar.gz" -C "$temp"
    pg_restore --clean --if-exists --single-transaction --exit-on-error -d "$PGDATABASE" "$source/database.dump"
    # The app is stopped. Replace the old auth files only after SQL restore succeeds.
    find /whatsapp-auth -mindepth 1 -maxdepth 1 ! -path "$temp" -exec rm -rf -- {} +
    find "$temp" -mindepth 1 -maxdepth 1 -exec mv -t /whatsapp-auth -- {} +
    echo "Restored pharmacy backup for $1"
)

case "${1:-}" in
    daily)
        while :; do
            backup || echo "Pharmacy backup failed. Will retry in five minutes." >&2
            sleep 300
        done
        ;;
    restore) restore "${2:-}" ;;
    *) echo "Use: daily or restore YYYY-MM-DD" >&2; exit 2 ;;
esac
