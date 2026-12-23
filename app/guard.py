"""Сторож: блокирует адреса и аккаунты за подозрительную активность и сразу сообщает администрации в Telegram.

Как считает: каждое подозрительное действие даёт «штрафные очки» адресу (и аккаунту, если человек вошёл).
Набрал за час порог — адрес блокируется на сутки. Аккаунт копит очки только за сканирование и атаки
и блокируется до разблокировки в админке (раздел «Блокировки»).

    сканирование служебных путей (/.env, /.git, wp-login.php…)       5
    попытка атаки в адресе (SQL, <script>, ../, ${jndi:…})            15
    неверный пароль / код из письма                                    1 / 2
    превышен лимит запросов (429)                                      3
    запрос с чужого сайта                                              3
    несуществующий адрес (404)                                         1

Подбор пароля к одному аккаунту: после 8 неверных паролей за час вход в этот аккаунт по паролю закрывается
на час (Telegram-вход работает), владельцу и администрации приходит сообщение.
Разблокировать свой адрес с сервера: python -m app.guard unban 1.2.3.4
"""
from __future__ import annotations

import logging
import re
import sys
import threading
import time
from collections import defaultdict, deque
from datetime import timedelta

from .config import settings

log = logging.getLogger("cofi.guard")

WINDOW = 3600
IP_LIMIT = 30  # очков за час — адрес блокируется
IP_BAN_HOURS = 24
USER_LIMIT = 20  # очков за час — аккаунт блокируется
USER_KINDS = ("attack", "probe")  # за что очки идут и аккаунту
ACCOUNT_FAILS = 8  # неверных паролей к одному аккаунту за час — вход по паролю закрыт на час
ACCOUNT_LOCK = 3600
WEIGHTS = {"probe": 5, "attack": 15, "login_fail": 1, "code_fail": 2, "rate_limit": 3, "foreign_origin": 3, "not_found": 1}
KIND_TEXT = {"probe": "поиск служебных файлов", "attack": "попытка атаки в адресе", "login_fail": "неверный пароль",
             "code_fail": "неверный код", "rate_limit": "слишком много запросов", "foreign_origin": "запрос с чужого сайта",
             "not_found": "перебор несуществующих адресов"}
NOTIFY_PER_HOUR = 30  # не заваливаем бота: дальше только журнал

PROBE = re.compile(
    r"(^|/)\.(env|git|svn|hg|aws|ssh|htaccess|htpasswd|ds_store|vscode|idea|docker|config|npmrc|bash_history)"
    r"|wp-(admin|login|content|includes|config)|xmlrpc|phpmyadmin|pma/|adminer|\.(php|asp|aspx|jsp|cgi|sql|bak|old|swp|ini|log|yml|yaml|tar|gz|zip|7z|rar)$"
    r"|cgi-bin|boaform|actuator|vendor/phpunit|server-status|owa/|autodiscover|telescope|_profiler|druid|solr/|console/|HNAP1|id_rsa|credentials",
    re.I)
ATTACK = re.compile(
    r"union(\s|%20|\+|/\*\*/)+(all(\s|%20|\+)+)?select|<script|%3cscript|javascript:|\.\./|\.\.%2f|%2e%2e|/etc/(passwd|shadow)"
    r"|\b(sleep|benchmark|pg_sleep)\s*\(|'\s*or\s*'?\d'?\s*=\s*'?\d|\$\{jndi:|%24%7bjndi|base64_decode|\beval\(|\bexec\(|cmd\.exe|/bin/(ba)?sh",
    re.I)

_lock = threading.Lock()
_ip_points: dict[str, deque] = defaultdict(deque)
_user_points: dict[int, deque] = defaultdict(deque)
_account_fails: dict[str, deque] = defaultdict(deque)
_account_locked: dict[str, float] = {}
_banned: dict[str, float | None] = {}  # ip → до какого времени (time.time()), None — навсегда
_loaded_at = 0.0
_notified: deque = deque()
recent: deque = deque(maxlen=200)  # последние события для админки: (время, вид, адрес, подробности)


def enabled() -> bool:
    return settings.guard_enabled


def _trusted(ip: str) -> bool:
    return not ip or ip in settings.security_allow_ips or ip in ("127.0.0.1", "::1")


# ---------- блокировка адресов ----------

def _reload(force: bool = False) -> None:
    """Список заблокированных адресов из базы (раз в минуту или сразу после изменений)."""
    global _loaded_at
    if not force and time.time() - _loaded_at < 60:
        return
    from sqlalchemy import select

    from .database import SessionLocal
    from .models import IpBan, utcnow

    try:
        with SessionLocal() as db:
            now = utcnow()
            rows = db.scalars(select(IpBan)).all()
            fresh = {}
            for r in rows:
                if r.until and r.until <= now:
                    continue
                fresh[r.ip] = None if r.until is None else time.time() + (r.until - now).total_seconds()
    except Exception:  # noqa: BLE001 — база ещё не создана (первый запуск): пускаем всех
        return
    with _lock:
        _banned.clear()
        _banned.update(fresh)
        _loaded_at = time.time()


def ip_blocked(ip: str) -> bool:
    if _trusted(ip):
        return False
    _reload()
    with _lock:
        if ip not in _banned:
            return False
        until = _banned[ip]
        return until is None or until > time.time()


def ban_ip(ip: str, reason: str, hours: float | None = IP_BAN_HOURS, auto: bool = False) -> dict | None:
    """Заблокировать адрес. hours=None — навсегда. Возвращает запись (для админки) или None, если адрес доверенный."""
    from sqlalchemy import select

    from .database import SessionLocal
    from .models import IpBan, utcnow

    ip = (ip or "").strip()
    if _trusted(ip):
        return None
    with SessionLocal() as db:
        row = db.scalar(select(IpBan).where(IpBan.ip == ip))
        if not row:
            row = IpBan(ip=ip)
            db.add(row)
        row.reason, row.auto, row.created_at = reason[:500], auto, utcnow()
        row.until = utcnow() + timedelta(hours=hours) if hours else None
        db.commit()
        out = ip_ban_out(row)
    _reload(force=True)
    return out


def unban_ip(ip_or_id: str | int) -> bool:
    from sqlalchemy import select

    from .database import SessionLocal
    from .models import IpBan

    with SessionLocal() as db:
        row = db.get(IpBan, ip_or_id) if isinstance(ip_or_id, int) else db.scalar(select(IpBan).where(IpBan.ip == str(ip_or_id)))
        if not row:
            return False
        ip = row.ip
        db.delete(row)
        db.commit()
    with _lock:
        _ip_points.pop(ip, None)
    _reload(force=True)
    return True


def ip_ban_out(r) -> dict:
    return {"id": r.id, "ip": r.ip, "reason": r.reason, "auto": r.auto,
            "until": r.until.isoformat() + "Z" if r.until else None, "created_at": r.created_at.isoformat() + "Z" if r.created_at else None}


# ---------- блокировка аккаунтов ----------

def ban_user(user_id: int, reason: str, auto: bool = False) -> bool:
    """Заблокировать аккаунт (админов — никогда автоматически). True — заблокирован сейчас."""
    from .database import SessionLocal
    from .models import AuthSession, User, utcnow

    with SessionLocal() as db:
        u = db.get(User, user_id)
        if not u or u.is_banned or (auto and u.is_admin):
            return False
        u.is_banned, u.ban_reason, u.banned_at = True, (("Автоматически: " if auto else "") + reason)[:500], utcnow()
        db.query(AuthSession).filter(AuthSession.user_id == u.id).delete()  # выходим на всех устройствах
        db.commit()
    from . import feed_index

    feed_index.invalidate()
    return True


def unban_user(user_id: int) -> bool:
    from .database import SessionLocal
    from .models import User

    with SessionLocal() as db:
        u = db.get(User, user_id)
        if not u or not u.is_banned:
            return False
        u.is_banned, u.ban_reason, u.banned_at = False, "", None
        db.commit()
    with _lock:
        _user_points.pop(user_id, None)
    from . import feed_index

    feed_index.invalidate()
    return True


# ---------- штрафные очки ----------

def classify(target: str) -> str | None:
    """Адрес запроса (путь + параметры): attack, probe или None."""
    if ATTACK.search(target):
        return "attack"
    path = target.split("?", 1)[0]
    if path.startswith(("/static/", "/media/")):
        return None
    if PROBE.search(path):
        return "probe"
    return None


def _add(q: deque, now: float, weight: int, kind: str) -> int:
    while q and now - q[0][0] > WINDOW:
        q.popleft()
    q.append((now, weight, kind))
    return sum(w for _, w, _ in q)


def strike(ip: str, kind: str, detail: str = "", user_id: int | None = None) -> None:
    """Засчитать подозрительное действие адресу (и аккаунту). Порог — блокировка и сообщение администрации."""
    if not enabled():
        return
    weight = WEIGHTS.get(kind, 1)
    now = time.time()
    recent.append((now, kind, ip, detail[:200], user_id))
    if _trusted(ip):
        return
    with _lock:
        ip_score = _add(_ip_points[ip], now, weight, kind)
        # аккаунту — только за явные атаки: неверный пароль или частые запросы у обычного человека бывают
        user_score = _add(_user_points[user_id], now, weight, kind) if user_id and kind in USER_KINDS else 0
        if len(_ip_points) > 20000:
            for k in [k for k, q in _ip_points.items() if not q or now - q[-1][0] > WINDOW]:
                del _ip_points[k]
    log.warning("Сторож: %s — %s%s (очки: адрес %s%s)", KIND_TEXT.get(kind, kind), ip, f" · {detail[:120]}" if detail else "",
                ip_score, f", аккаунт #{user_id} {user_score}" if user_id else "")
    if ip_score >= IP_LIMIT and not ip_blocked(ip):
        kinds = _kinds(_ip_points.get(ip))
        row = ban_ip(ip, f"Подозрительная активность: {kinds}", auto=True)
        if row:
            notify(f"🛡 COFI: адрес {ip} заблокирован на {IP_BAN_HOURS} ч\n\nЗа час: {kinds}\nПоследнее: {detail[:150] or KIND_TEXT.get(kind, kind)}",
                   [{"text": "Разблокировать адрес", "callback_data": f"gip:{row['id']}"}])
    if user_id and kind in USER_KINDS and user_score >= USER_LIMIT:
        kinds = _kinds(_user_points.get(user_id))
        if ban_user(user_id, f"подозрительная активность ({kinds}), адрес {ip}", auto=True):
            notify(f"🛡 COFI: аккаунт #{user_id} заблокирован автоматически\n\nЗа час: {kinds}\nАдрес: {ip}",
                   [{"text": "Разблокировать аккаунт", "callback_data": f"gus:{user_id}"}])


def _kinds(q) -> str:
    counts: dict[str, int] = defaultdict(int)
    for _, _, k in list(q or []):
        counts[k] += 1
    return ", ".join(f"{KIND_TEXT.get(k, k)} ×{n}" for k, n in sorted(counts.items(), key=lambda x: -x[1]))


# ---------- подбор пароля к аккаунту ----------

def account_locked(email: str) -> int:
    """Сколько секунд ещё закрыт вход по паролю (0 — открыт)."""
    with _lock:
        until = _account_locked.get(email, 0)
    return max(0, int(until - time.time()))


def login_failed(ip: str, email: str, user=None) -> None:
    strike(ip, "login_fail", email)
    if not enabled() or not user:
        return
    now = time.time()
    with _lock:
        q = _account_fails[email]
        while q and now - q[0] > WINDOW:
            q.popleft()
        q.append(now)
        lock = len(q) >= ACCOUNT_FAILS and _account_locked.get(email, 0) < now
        if lock:
            _account_locked[email] = now + ACCOUNT_LOCK
            q.clear()
    if lock:
        notify(f"🔐 COFI: подбор пароля к аккаунту #{user.id} ({email})\n\n{ACCOUNT_FAILS} неверных паролей за час, последний с адреса {ip}. "
               f"Вход по паролю в этот аккаунт закрыт на час.")
        if user.telegram_id:
            from . import push

            push._in_background(push._send, user.telegram_id,
                                f"🔐 Кто-то пытался войти в ваш аккаунт {settings.app_name} по паролю. Вход по паролю закрыт на час.\n\n"
                                "Если это были не вы — смените пароль в профиле. Вход через Telegram работает как обычно.")


def login_ok(email: str) -> None:
    with _lock:
        _account_fails.pop(email, None)


def admin_login(user, ip: str, how: str) -> None:
    """Вход в аккаунт администратора по паролю — всегда сообщаем: если это не вы, пароль утёк."""
    notify(f"👤 COFI: вход администратора {user.email or user.name} ({how})\nАдрес: {ip}\n\nЕсли это были не вы — смените пароль "
           "и заблокируйте адрес в админке, раздел «Блокировки».")


# ---------- оповещения ----------

def notify(text: str, buttons: list[dict] | None = None) -> None:
    now = time.time()
    with _lock:
        while _notified and now - _notified[0] > 3600:
            _notified.popleft()
        if len(_notified) >= NOTIFY_PER_HOUR:
            log.warning("Сторож: оповещение не отправлено (лимит в час): %s", text.splitlines()[0])
            return
        _notified.append(now)
    log.warning("%s", text.replace("\n", " "))
    threading.Thread(target=_send_admins, args=(text, buttons), daemon=True).start()


def _send_admins(text: str, buttons: list[dict] | None) -> None:
    from . import push
    from .database import SessionLocal

    if not push.enabled():
        return
    with SessionLocal() as db:
        chats = push.admin_chats(db)
    for chat in chats:
        push._send(chat, text, buttons)


def handle_callback(action: str, token: str, from_id: int | None) -> str | None:
    """Кнопки «Разблокировать» в сообщениях сторожа. Нажать может только администратор."""
    if action not in ("gip", "gus"):
        return None
    from sqlalchemy import select

    from .database import SessionLocal
    from .models import IpBan, User

    with SessionLocal() as db:
        is_admin = bool(from_id) and bool(db.scalar(select(User.id).where(User.telegram_id == from_id, User.is_admin.is_(True))))
        row = db.get(IpBan, int(token)) if action == "gip" and token.isdigit() else None
        ip = row.ip if row else None
    if not is_admin:
        return "Разблокировать может только администратор COFI."
    if action == "gip":
        return f"✅ Адрес {ip} разблокирован." if ip and unban_ip(int(token)) else "Адрес уже разблокирован."
    return f"✅ Аккаунт #{token} разблокирован." if token.isdigit() and unban_user(int(token)) else "Аккаунт уже разблокирован."


def events_out(limit: int = 100) -> list[dict]:
    from datetime import datetime, timezone

    return [{"at": datetime.fromtimestamp(t, timezone.utc).isoformat(), "kind": KIND_TEXT.get(k, k), "ip": ip, "detail": d, "user_id": uid}
            for t, k, ip, d, uid in list(recent)[-limit:][::-1]]


if __name__ == "__main__":  # python -m app.guard unban 1.2.3.4 — если заблокировали свой же адрес
    if len(sys.argv) == 3 and sys.argv[1] == "unban":
        from .database import init_db

        init_db()
        print("Разблокирован" if unban_ip(sys.argv[2]) else "Этот адрес не заблокирован")
    else:
        print("Использование: python -m app.guard unban <IP>")
