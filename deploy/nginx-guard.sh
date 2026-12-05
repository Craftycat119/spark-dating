#!/usr/bin/env bash
# Защита сервера от заваливания через cofi: лимит одновременных соединений с одного адреса
# и короткие таймауты против «медленных» атак (соединение открыли и держат, ничего не присылая).
# Меняет только сайт cofi: другие сайты на этом nginx не трогает. Безопасно запускать повторно.
# Если nginx не принимает настройку — всё возвращается как было.
set -uo pipefail
SITE=/etc/nginx/sites-available/cofi
CONF=/etc/nginx/conf.d/cofi-guard.conf
[[ -f $SITE ]] || { echo "⚠ Нет $SITE, защита пропущена"; exit 0; }
nginx -t >/dev/null 2>&1 || { echo "⚠ nginx уже с ошибкой в настройках, защита пропущена"; exit 0; }
grep -q 'limit_conn cofi_conn' $SITE && { echo "Защита nginx уже включена"; exit 0; }

cp $SITE /tmp/cofi-nginx-guard.bak
# Зона счётчика соединений (общая настройка, своё имя — с другими сайтами не пересекается)
echo 'limit_conn_zone $binary_remote_addr zone=cofi_conn:10m;' > $CONF
# Строки — сразу после лимита запросов в каждом блоке location (и http, и https, который дописал certbot).
# 300 соединений с одного адреса: за одним IP мобильного оператора сотни людей, у каждого чат на WebSocket.
# Таймауты считаются между порциями данных, а не на весь файл: загрузку видео они не обрывают.
sed -i 's/^\( *\)limit_req zone=cofi_api \(.*\)$/\1limit_req zone=cofi_api \2\n\1limit_conn cofi_conn 300;\n\1limit_conn_status 429;\n\1limit_req_status 429;\n\1client_body_timeout 30s;\n\1send_timeout 60s;/' $SITE

if ! grep -q 'limit_conn cofi_conn' $SITE || ! nginx -t >/dev/null 2>&1; then
  cp /tmp/cofi-nginx-guard.bak $SITE
  rm -f $CONF
  echo "⚠ Защита не включена: nginx не принял настройку, всё вернул как было"
  exit 0
fi
systemctl reload nginx
echo "Защита nginx включена: до 300 соединений с адреса, таймауты 30/60 с"
