#!/usr/bin/env bash
set -Eeuo pipefail

export PATH=/opt/node-v22.23.5-linux-x64/bin:/usr/bin:/bin

component="${1:?missing component}"
request="${SSH_ORIGINAL_COMMAND:-}"
if [[ ! "$request" =~ ^deploy[[:space:]]([0-9a-f]{40})[[:space:]](staging|apex|shared)$ ]]; then
    echo 'Expected deploy <40-character commit SHA> <staging|apex|shared>' >&2
    exit 64
fi
revision="${BASH_REMATCH[1]}"
target="${BASH_REMATCH[2]}"

case "$component:$target" in
    frontend:staging) app=/srv/dvi-travel-staging/app; host=staging.dvi.travel ;;
    frontend:apex) app=/srv/dvi-travel/app; host=dvi.travel ;;
    backend:shared)
        app=/srv/dvi-sb/app
        shared=/srv/dvi-sb/shared
        service=dvi-sb-api.service
        port=4016
        database=dvi_staging
        ;;
    staging-backend:staging)
        component=backend
        app=/srv/dvi-staging-api/app
        shared=/srv/dvi-staging-api/shared
        service=dvi-staging-api.service
        port=4018
        database=dvi_staging_preview
        ;;
    *) echo 'This deployment key cannot publish that target' >&2; exit 64 ;;
esac

exec 9>>"$app/.$component.lock"
flock 9
if [[ "$component:$target" != backend:staging || -e "$app/$component" || -L "$app/$component" ]]; then
    [[ -L "$app/$component" && -d "$app/$component" ]]
fi
if [[ "$target" == apex ]]; then
    staged=$(cat /srv/dvi-travel-staging/app/frontend/.deployed-revision)
    if [[ "$staged" != "$revision" ]]; then
        echo "Release $revision must first be deployed to staging (currently $staged)." >&2
        exit 65
    fi
fi

previous=
if [[ -L "$app/$component" ]]; then
    previous=$(readlink -f "$app/$component")
fi
previous_alias=$(readlink "$app/$component-previous" || true)
release=$(mktemp -d "$app/releases/$component-$revision.XXXXXXXX")
swap_link() {
    local destination=$1 link=$2
    ln -sfn "$destination" "$app/.$link-next"
    mv -Tf "$app/.$link-next" "$app/$link"
}
cleanup() {
    local status=$?
    if ((status == 0)); then return; fi
    if [[ "$(readlink -f "$app/$component" || true)" == "$release" ]]; then
        if [[ -n "$previous" ]]; then
            swap_link "$previous" "$component"
            if [[ "$component" == backend ]]; then
                sudo -n /usr/bin/systemctl restart "$service"
            fi
        else
            unlink "$app/$component"
            sudo -n /usr/bin/systemctl stop "$service"
        fi
    fi
    if [[ "$component" == frontend && "$(readlink "$app/frontend-previous" || true)" != "$previous_alias" ]]; then
        if [[ -n "$previous_alias" ]]; then
            swap_link "$previous_alias" frontend-previous
        else
            unlink "$app/frontend-previous"
        fi
    fi
    rm -rf -- "$release"
}
trap cleanup EXIT

tar --extract --gzip --file=- --directory="$release" --no-same-owner --no-same-permissions
chmod 0755 "$release"
cd "$release"

if [[ "$component" == backend ]]; then
    export npm_config_cache="$app/.npm"
    export PLAYWRIGHT_BROWSERS_PATH="$shared/playwright"
    test -s package-lock.json
    test -r "$shared/backend.env"
    test -e "$shared/.uploads-restored"
    test -e "$shared/.database-restored"
    ln -s "$shared/backend.env" .env
    for data_dir in public/uploads uploads storage; do
        test -d "$shared/data/$data_dir"
        if [[ -d "$data_dir" && ! -L "$data_dir" ]]; then
            rsync -a --ignore-existing "$data_dir/" "$shared/data/$data_dir/"
            rm -rf -- "$data_dir"
        fi
        mkdir -p "$(dirname "$data_dir")"
        ln -s "$shared/data/$data_dir" "$data_dir"
    done
    npm ci --prefer-offline --no-audit --no-fund
    ./node_modules/.bin/prisma generate
    ./node_modules/.bin/prisma validate
    npm run build
    test -s dist/src/main.js
    node - "$database" <<'CHECK_DATABASE'
const fs = require('fs');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');
(async () => {
  const env = dotenv.parse(fs.readFileSync('.env'));
  const expected = process.argv[2];
  if (new URL(env.DATABASE_URL).pathname !== '/' + expected) throw new Error();
  const connection = await mysql.createConnection(env.DATABASE_URL);
  try {
    const [[row]] = await connection.query('SELECT DATABASE() AS name, @@GLOBAL.sql_mode AS mode');
    if (row.name !== expected || !row.mode.split(',').includes('STRICT_TRANS_TABLES')) throw new Error();
    // SCRUM-471: even Active reads require these fields.
    const [columns] = await connection.query(`SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
      FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN ('dvi_itinerary_route_details','dvi_confirmed_itinerary_route_details')
      AND COLUMN_NAME IN ('vehicle_usage','own_transport_confirmed')`);
    for (const table of ['dvi_itinerary_route_details','dvi_confirmed_itinerary_route_details']) {
      const usage = columns.find(c => c.TABLE_NAME === table && c.COLUMN_NAME === 'vehicle_usage');
      const own = columns.find(c => c.TABLE_NAME === table && c.COLUMN_NAME === 'own_transport_confirmed');
      if (!usage || !own || usage.COLUMN_TYPE.toLowerCase() !== "enum('active','standby')" || usage.IS_NULLABLE !== 'NO' || usage.COLUMN_DEFAULT !== 'ACTIVE' || own.COLUMN_TYPE.toLowerCase() !== 'tinyint(1)' || own.IS_NULLABLE !== 'NO' || String(own.COLUMN_DEFAULT) !== '0') {
        console.error('SCRUM-471 migration required before deploying API: ' + table);
        throw new Error();
      }
    }
    const [migrations] = await connection.query(`SELECT migration_name FROM _prisma_migrations
      WHERE migration_name = '20261204130000_add_daily_vehicle_usage' AND finished_at IS NOT NULL AND rolled_back_at IS NULL`);
    if (migrations.length !== 1) { console.error('SCRUM-471 migration is not recorded as applied'); throw new Error(); }
  } finally {
    await connection.end();
  }
})().catch(() => { console.error('Expected the deployment database in strict mode'); process.exitCode = 1; });
CHECK_DATABASE
    if [[ "$target" == staging ]]; then
        echo 'Synchronizing staging database schema with Prisma...'
        env -u DATABASE_URL ./node_modules/.bin/prisma db push --skip-generate
    fi
else
    test -s index.html
    test -d assets
    find . -type d -exec chmod 0755 {} +
    find . -type f -exec chmod 0644 {} +
fi

printf '%s\n' "$revision" > .deployed-revision
if [[ "$component" == frontend ]]; then
    swap_link "$previous" frontend-previous
fi
swap_link "$release" "$component"

https_get() {
    local domain=$1 path=$2
    curl -fsS --connect-timeout 4 --max-time 12 --resolve "$domain:443:127.0.0.1" "https://$domain$path"
}

if [[ "$component" == backend ]]; then
    sudo -n /usr/bin/systemctl restart "$service"
    for attempt in $(seq 1 24); do
        if curl -fsS --connect-timeout 2 --max-time 4 "http://127.0.0.1:$port/api/v1/docs-json" >/dev/null 2>&1; then
            break
        fi
        if (( attempt == 24 )); then echo "$service readiness check failed" >&2; exit 1; fi
        sleep 2
    done
    if [[ "$target" == staging ]]; then
        https_get staging.dvi.travel /api/v1/docs-json >/dev/null
    else
        https_get dvi.travel /api/v1/docs-json >/dev/null
    fi
else
    https_get "$host" / | cmp -s - "$release/index.html"
    https_get "$host" /api/v1/docs-json >/dev/null
    if [[ "$target" == apex ]]; then
        redirect=$(curl -fsS --max-time 12 --resolve 'www.dvi.travel:443:127.0.0.1' \
            -o /dev/null -w '%{http_code} %{redirect_url}' 'https://www.dvi.travel/view-itinerary?release=1')
        [[ "$redirect" == '308 https://dvi.travel/view-itinerary?release=1' ]]
    fi
fi

# Keep the current and prior release, including the previous frontend assets.
while IFS= read -r old; do
    if [[ "$old" != "$release" && "$old" != "$previous" &&
          "${old##*/}" =~ ^(backend|frontend)-[0-9a-f]{40}\.[a-zA-Z0-9]{8}$ ]]; then
        rm -rf -- "$old" || echo "Could not prune $old" >&2
    fi
done < <(find "$app/releases" -mindepth 1 -maxdepth 1 -type d -name "$component-*" -print)
echo "Deployed $component $revision to Hostinger ($target)"
