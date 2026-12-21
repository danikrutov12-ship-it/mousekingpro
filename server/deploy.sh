#!/usr/bin/env bash
# Установка и обновление сервера Mouse King Pro на чистой Ubuntu 24.04 (повторный запуск безопасен).
#   server/deploy.sh root@СЕРВЕР [домен]
# Без домена сертификат выпускается на IP-адрес. Ключ Venice кладётся отдельно: /etc/mkp/venice.key (600, root).
set -euo pipefail
host=${1:?кому ставить: root@адрес}
site=${2:-${host#*@}}
cd "$(dirname "$0")"
node --test test/server.test.mjs >/dev/null || { echo 'тесты не прошли, не ставлю'; exit 1; }
tar cz server.mjs mkp.service | ssh "$host" 'rm -rf /root/mkp-new && mkdir -m 700 /root/mkp-new && tar xz -C /root/mkp-new'
ssh "$host" bash -s -- "$site" <<'REMOTE'
set -euo pipefail
site=$1
export DEBIAN_FRONTEND=noninteractive
NODE=v24.24.0
if [ "$(/opt/node/bin/node -v 2>/dev/null)" != "$NODE" ]; then
  d=$(mktemp -d); cd "$d"; f=node-$NODE-linux-x64.tar.xz
  curl -fsSLO "https://nodejs.org/dist/$NODE/$f"; curl -fsSL "https://nodejs.org/dist/$NODE/SHASUMS256.txt" | grep " $f\$" | sha256sum -c -
  rm -rf /opt/node.new; mkdir /opt/node.new; tar xJf "$f" -C /opt/node.new --strip-components=1 --no-same-owner
  rm -rf /opt/node; mv /opt/node.new /opt/node; cd /; rm -rf "$d"
fi
if ! command -v caddy >/dev/null; then
  apt-get update -qq; apt-get install -yqq debian-keyring debian-archive-keyring apt-transport-https curl gnupg ufw >/dev/null
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq; apt-get install -yqq caddy >/dev/null
fi
id mkp >/dev/null 2>&1 || useradd --system --home-dir /var/lib/mkp --shell /usr/sbin/nologin mkp
install -d -m 700 /etc/mkp
install -d -m 755 /opt/mkp
install -m 644 /root/mkp-new/server.mjs /opt/mkp/server.mjs
install -m 644 /root/mkp-new/mkp.service /etc/systemd/system/mkp.service
rm -rf /root/mkp-new
profile=
[[ $site =~ ^[0-9.]+$ ]] && profile='profile shortlived'
cat > /etc/caddy/Caddyfile <<CADDY
{
	default_sni $site
}
https://$site {
	tls {
		issuer acme {
			$profile
		}
	}
	header Strict-Transport-Security max-age=31536000
	request_body {
		max_size 100MB
	}
	reverse_proxy 127.0.0.1:8787
}
CADDY
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 || { echo 'ошибка в Caddyfile'; exit 1; }
ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null
systemctl daemon-reload
systemctl enable -q mkp caddy
systemctl reload-or-restart caddy
if [ -s /etc/mkp/venice.key ]; then systemctl restart mkp; sleep 2; systemctl is-active mkp; curl -fsS http://127.0.0.1:8787/api/health; echo
else echo 'нет ключа: положите его в /etc/mkp/venice.key и запустите systemctl restart mkp'; fi
REMOTE
