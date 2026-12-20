"""Уведомления на телефон через Telegram-бота: сообщения, пары и звонки тем, кто сейчас не в приложении.

Telegram показывает сообщение бота вверху экрана со звуком, даже когда COFI закрыт.
Кнопки «Ответить» и «Открыть чат» открывают COFI как мини-приложение Telegram (нужен https-адрес в BASE_URL),
вход при этом происходит сам (см. /api/auth/telegram/webapp).

Звонок человеку не в сети: предложение соединения (offer) и ICE-кандидаты звонящего ждут здесь до 90 секунд.
Собеседник нажимает «Ответить» в Telegram, открывает COFI, забирает звонок (call:join) и отвечает как обычно.
"""
from __future__ import annotations

import logging
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from urllib.parse import urlencode

from .config import settings
from .realtime import manager, notify

log = logging.getLogger("cofi.push")
CALL_TTL = 90
MESSAGE_PAUSE = 60  # не чаще одного уведомления о сообщениях в чате за минуту


@dataclass
class PendingCall:
    call_id: str
    conversation_id: int
    caller_id: int
    caller_name: str
    callee_id: int
    video: bool
    sdp: dict
    created: float = field(default_factory=time.time)
    ice: list = field(default_factory=list)
    tg_chat: int | None = None  # куда слать «Пропущенный вызов» (Telegram собеседника), если уведомления включены
    tg_message: int | None = None  # сообщение «Звонок от…», которое правим по итогу


_calls: dict[str, PendingCall] = {}
_last_message_notice: dict[tuple[int, int], float] = {}
_lock = threading.Lock()


def enabled() -> bool:
    return bool(settings.telegram_bot_token)


def app_link(**params) -> str | None:
    """Ссылка, открывающая COFI внутри Telegram. Telegram принимает только публичный https."""
    base = settings.base_url.rstrip("/")
    if not base.startswith("https://") or "localhost" in base or "127.0.0.1" in base:
        return None
    return f"{base}/?{urlencode(params)}" if params else f"{base}/"


def _open_button(text: str, **params) -> dict | None:
    url = app_link(**params)
    return {"text": text, "web_app": {"url": url}} if url else None


def _send(chat_id: int, text: str, buttons: list[dict | None] | None = None) -> int | None:
    from .telegram_bot import api

    payload: dict = {"chat_id": chat_id, "text": text}
    row = [b for b in (buttons or []) if b]
    if row:
        payload["reply_markup"] = {"inline_keyboard": [row]}
    try:
        res = api("sendMessage", payload)
        log.info("Telegram: уведомление отправлено (%s): %s", chat_id, text.splitlines()[0])
        return res.get("result", {}).get("message_id")
    except urllib.error.HTTPError as ex:
        reason = ex.read().decode("utf-8", "replace")
        hint = " Человек должен открыть бота и нажать «Запустить»." if ex.code in (400, 403) else ""
        log.warning("Telegram: уведомление не отправлено (%s): %s%s", chat_id, reason, hint)
    except Exception as ex:  # noqa: BLE001 — нет сети до api.telegram.org
        log.warning("Telegram: уведомление не отправлено (%s): %s", chat_id, ex)
    return None


def _edit(chat_id: int | None, message_id: int | None, text: str) -> None:
    if not chat_id or not message_id:
        return
    from .telegram_bot import api

    try:
        api("editMessageText", {"chat_id": chat_id, "message_id": message_id, "text": text})
    except Exception:  # noqa: BLE001
        pass


def _in_background(fn, *args) -> None:
    threading.Thread(target=fn, args=args, daemon=True).start()


def can_notify(user) -> bool:
    if not enabled() or user.is_bot:
        return False
    if not user.telegram_id:
        log.info("Telegram-уведомление для %s не отправлено: Telegram не подключён (вход по почте). "
                 "Пусть нажмёт в профиле «Подключить уведомления в Telegram»", user.name or user.id)
        return False
    if not user.tg_notifications:
        log.info("Telegram-уведомление для %s не отправлено: уведомления выключены в профиле", user.name or user.id)
        return False
    return True


def away(user_id: int) -> bool:
    """Человек не смотрит на COFI: приложение закрыто, свёрнуто или в фоне (соединение может быть ещё живо)."""
    return not manager.is_active(user_id)


# ---------- сообщения и пары ----------

def _unread(user_id: int, conversation_id: int) -> int:
    from sqlalchemy import func, select

    from .database import SessionLocal
    from .models import Message

    with SessionLocal() as db:
        return db.scalar(select(func.count(Message.id)).where(
            Message.conversation_id == conversation_id, Message.sender_id != user_id, Message.read_at.is_(None))) or 0


def notify_message(recipient, sender_name: str, conversation_id: int, preview: str) -> None:
    """Новое сообщение: уведомляем, если человек сейчас не смотрит на COFI."""
    if not getattr(recipient, "notify_messages", True) or not away(recipient.id) or not can_notify(recipient):
        return
    key = (recipient.id, conversation_id)
    now = time.time()
    with _lock:
        if now - _last_message_notice.get(key, 0) < MESSAGE_PAUSE:
            return
        _last_message_notice[key] = now
    unread = _unread(recipient.id, conversation_id)
    more = f" ({unread} непрочитанных)" if unread > 1 else ""
    text = f"✉️ Вам пришло сообщение от {sender_name}{more}" + (f":\n{preview[:300]}" if preview else "")
    _in_background(_send, recipient.telegram_id, text, [_open_button("Открыть чат", chat=conversation_id)])


REACTION_NAMES = {"love": "❤️ «Люблю»", "lol": "😂 «Смешно»", "wow": "😮 «Ого»", "sad": "😢 «Грустно»", "fire": "🔥 «Огонь»",
                  "like": "👍 «Класс»"}
_last_reaction_notice: dict[tuple[int, int], float] = {}


def notify_sticker(recipient, sender_name: str, conversation_id: int) -> None:
    """Стикер с Кофиком — отдельным понятным сообщением бота (без «kofik:…» в тексте)."""
    if not getattr(recipient, "notify_messages", True) or not away(recipient.id) or not can_notify(recipient):
        return
    key = (recipient.id, conversation_id)
    now = time.time()
    with _lock:
        if now - _last_message_notice.get(key, 0) < MESSAGE_PAUSE:
            return
        _last_message_notice[key] = now
    _in_background(_send, recipient.telegram_id, f"🧶 {sender_name} прислал(а) вам стикер", [_open_button("Открыть чат", chat=conversation_id)])


def notify_reaction(recipient, sender_name: str, conversation_id: int, reaction: str, quote: str) -> None:
    """Кто-то поставил реакцию на ваше сообщение (не чаще раза в минуту на чат — чтобы не спамить)."""
    if not getattr(recipient, "notify_messages", True) or not away(recipient.id) or not can_notify(recipient):
        return
    key = (recipient.id, conversation_id)
    now = time.time()
    with _lock:
        if now - _last_reaction_notice.get(key, 0) < 60:
            return
        _last_reaction_notice[key] = now
    q = f":\n«{quote[:120]}»" if quote else ""
    _in_background(_send, recipient.telegram_id, f"{REACTION_NAMES.get(reaction, '❤️')} — {sender_name} отреагировал(а) на ваше сообщение{q}",
                   [_open_button("Открыть чат", chat=conversation_id)])


LIKE_PAUSE = 600  # не чаще одного уведомления о лайках за 10 минут — чтобы популярные анкеты не заспамило
_last_like_notice: dict[int, float] = {}


def notify_like(recipient, liker_name: str, comment: str = "") -> None:
    """Вам поставили лайк (ещё без пары): зовём в «Отклики» — ответите взаимностью, будет пара.
    Лайк с комментарием приходит всегда (это уже почти сообщение), обычные — не чаще раза в 10 минут."""
    if not getattr(recipient, "notify_likes", True) or not can_notify(recipient):
        return
    now = time.time()
    with _lock:
        if not comment and now - _last_like_notice.get(recipient.id, 0) < LIKE_PAUSE:
            return
        _last_like_notice[recipient.id] = now
    text = (f"💬 {liker_name} поставил(а) вам лайк и написал(а):\n«{comment[:300]}»\n\nЛайкните в ответ — и будет пара" if comment
            else f"❤️ {liker_name} поставил(а) вам лайк. Лайкните в ответ — и будет пара")
    _in_background(_send, recipient.telegram_id, text, [_open_button("Посмотреть", page="likes")])


def notify_match(recipient, other_name: str, conversation_id: int) -> None:
    if not away(recipient.id) or not can_notify(recipient):
        return
    _in_background(_send, recipient.telegram_id, f"🔥 Взаимно! Вы и {other_name} понравились друг другу. Напишите первым",
                   [_open_button("Написать", chat=conversation_id)])


# ---------- звонки ----------

def _expire() -> None:
    """Убираем звонки, которые никто не взял. Вызывать под _lock; сообщения в Telegram правим в фоне."""
    now = time.time()
    for cid in [c for c, p in _calls.items() if now - p.created > CALL_TTL]:
        _missed(_calls.pop(cid))


def _missed(p: PendingCall) -> None:
    """Никто не ответил: правим «Звонок от…» и отдельным сообщением шлём «Пропущенный вызов» — его видно в уведомлениях."""
    if not p.tg_chat:
        return
    kind = "видеовызов" if p.video else "вызов"
    _in_background(_edit, p.tg_chat, p.tg_message, f"📞 Звонок от {p.caller_name} завершён")
    _in_background(_send, p.tg_chat, f"📵 Пропущенный {kind} от {p.caller_name}",
                   [_open_button("Перезвонить", chat=p.conversation_id)])


def offer(call: PendingCall, callee) -> bool:
    """Сохраняем звонок. Если собеседник не смотрит на COFI, шлём ему звонок в Telegram. True — уведомление ушло."""
    with _lock:
        _expire()
        _calls[call.call_id] = call
    if not can_notify(callee):
        return False
    call.tg_chat = callee.telegram_id  # «Пропущенный вызов» придёт, даже если звонок показывался в приложении
    if not away(callee.id):
        return False
    kind = "Видеозвонок" if call.video else "Звонок"
    msg_id = _send(callee.telegram_id, f"📞 {kind} от {call.caller_name}\nНажмите «Ответить», чтобы открыть COFI и поговорить", [
        _open_button("✅ Ответить", call=call.call_id),
        {"text": "❌ Отклонить", "callback_data": f"callno:{call.call_id}"},
    ])
    if msg_id is None:
        return False
    call.tg_message = msg_id
    return True


def add_ice(call_id: str, sender_id: int, candidate) -> None:
    """Кандидаты звонящего копим, пока собеседник не открыл COFI."""
    with _lock:
        p = _calls.get(call_id)
        if p and p.caller_id == sender_id and candidate and len(p.ice) < 60:
            p.ice.append(candidate)


def take(call_id: str, user_id: int) -> PendingCall | None:
    """Собеседник открыл COFI по кнопке «Ответить» и забирает звонок."""
    with _lock:
        _expire()
        p = _calls.get(call_id)
        if not p or p.callee_id != user_id:
            return None
    _in_background(_edit, p.tg_chat, p.tg_message, f"📞 Разговор с {p.caller_name}")
    return p


def finish(call_id: str, outcome: str) -> None:
    """Звонок закончился: answer (ответили), end (звонящий сбросил), reject (отклонили)."""
    with _lock:
        p = _calls.pop(call_id, None)
    if not p:
        return
    if outcome == "end":  # звонящий сбросил, пока никто не ответил
        _missed(p)
    elif outcome == "reject":
        _in_background(_edit, p.tg_chat, p.tg_message, f"📞 Вы отклонили звонок от {p.caller_name}")


def decline_from_telegram(call_id: str, telegram_user_id: int) -> str:
    """Кнопка «Отклонить» в Telegram. Возвращает текст для сообщения бота."""
    with _lock:
        p = _calls.get(call_id)
        if not p or p.tg_chat != telegram_user_id:
            return "Звонок уже завершён"
        _calls.pop(call_id, None)
    notify(p.caller_id, {"type": "call:reject", "conversation_id": p.conversation_id, "call_id": p.call_id})
    return f"📞 Вы отклонили звонок от {p.caller_name}"


# ---------- обращения в поддержку → администраторам ----------

SUPPORT_TITLES = {"help": "🆘 Нужна помощь", "complaint": "⚠️ Жалоба", "suggestion": "💡 Предложение", "ads": "📣 Реклама"}
_last_support_notice: dict[int, float] = {}


def admin_chats(db) -> list:
    """Куда бот шлёт администрации обращения, рекламу и заявки: группа TELEGRAM_ADMIN_CHAT_ID
    или все администраторы, у которых подключён Telegram и включены уведомления."""
    from sqlalchemy import select

    from .models import User

    if settings.telegram_admin_chat_id:
        return [settings.telegram_admin_chat_id]
    return list(db.scalars(select(User.telegram_id).where(User.is_admin.is_(True), User.telegram_id.is_not(None),
                                                          User.tg_notifications.is_(True))))


def admin_button(section: str) -> dict | None:
    """Кнопка «Открыть в админ-панели», если у сайта публичный https-адрес."""
    return {"text": "Открыть в админ-панели", "url": f"{settings.base_url.rstrip('/')}/admin#{section}"} if app_link() else None


def thread_chats(db, thread) -> list:
    """Куда слать обращение: реклама → TELEGRAM_ADS_CHAT_ID, жалобы и предложения → TELEGRAM_COMPLAINTS_CHAT_ID,
    «Нужна помощь» → TELEGRAM_SUPPORT_CHAT_ID. Если нужная строка пустая — в группу поддержки, затем администрации."""
    from .telegram_bot import resolve_chats

    if thread.topic == "ads":
        order = [settings.telegram_ads_chat_id]
    elif thread.category in ("complaint", "suggestion"):
        order = [settings.telegram_complaints_chat_id, settings.telegram_support_chat_id]
    else:
        order = [settings.telegram_support_chat_id]
    for value in order:
        if value and (chats := resolve_chats(db, value)):
            return chats
    return admin_chats(db)


def _who(thread) -> str:
    """«Вася (#12), Telegram @vasya, почта v@mail.ru» — чтобы администрация сразу видела, кому отвечать."""
    u = thread.user
    if not u:
        return f"гостя без аккаунта, контакт: {thread.contact}" if thread.contact else "гостя без аккаунта (контакт не оставлен)"
    parts = [f"{u.name or 'без имени'} (#{u.id})"]
    if u.telegram_username:
        parts.append(f"Telegram @{u.telegram_username}")
    elif u.telegram_id:
        parts.append(f"Telegram id {u.telegram_id}")
    if u.email:
        parts.append(f"почта {u.email}")
    if thread.contact:
        parts.append(f"контакт: {thread.contact}")
    return ", ".join(parts)


def notify_admins(db, thread, text: str) -> None:
    """Новое сообщение в обращении: администраторам в Telegram (или в группу TELEGRAM_ADMIN_CHAT_ID)."""
    if not enabled():
        return
    from .models import User

    now = time.time()
    with _lock:
        if now - _last_support_notice.get(thread.id, 0) < 20:  # переписка идёт — не дёргаем на каждое слово
            return
        _last_support_notice[thread.id] = now
    chats = thread_chats(db, thread)
    if not chats:
        log.info("Обращение #%s: некому отправить в Telegram. Привяжите Telegram к аккаунту админа или задайте TELEGRAM_ADMIN_CHAT_ID", thread.id)
        return
    who = _who(thread)
    target = db.get(User, thread.about_user_id) if thread.about_user_id else None
    about = f"\nНа анкету: {target.name or 'без имени'} (#{target.id})" if target else ""
    title = SUPPORT_TITLES.get(thread.category, "🆘 Обращение")
    message = f"{title} #{thread.id} от {who}{about}\n\n{text[:1500]}"
    for chat in chats:
        _in_background(_send, chat, message, [admin_button(f"support/{thread.id}")])  # сразу это обращение




def _send_photo(chat_id, path: str, caption: str, buttons: list[dict | None] | None = None) -> None:
    """Картинку — файлом (multipart): ссылка на неё закрыта входом, Telegram её бы не скачал."""
    import json as _json
    import uuid as _uuid

    row = [b for b in (buttons or []) if b]
    fields = {"chat_id": str(chat_id), "caption": caption[:1000]}
    if row:
        fields["reply_markup"] = _json.dumps({"inline_keyboard": [row]})
    boundary = _uuid.uuid4().hex
    body = bytearray()
    for k, v in fields.items():
        body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode()
    with open(path, "rb") as fh:
        data = fh.read()
    if len(data) > 900_000:  # посредник (nginx) по умолчанию не пропускает больше 1 МБ — ужимаем, Telegram всё равно сожмёт
        import io

        from PIL import Image

        pic = Image.open(io.BytesIO(data)).convert("RGB")
        pic.thumbnail((1280, 1280))
        buf = io.BytesIO()
        pic.save(buf, "JPEG", quality=80)
        data = buf.getvalue()
    body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"screenshot.jpg\"\r\n"
             "Content-Type: image/jpeg\r\n\r\n").encode() + data + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(f"{settings.telegram_api_url}/bot{settings.telegram_bot_token}/sendPhoto", data=bytes(body),
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            r.read()
        log.info("Telegram: скриншот отправлен (%s)", chat_id)
    except urllib.error.HTTPError as ex:
        log.warning("Telegram: скриншот не отправлен (%s): %s", chat_id, ex.read().decode("utf-8", "replace")[:300])
    except Exception as ex:  # noqa: BLE001 — сеть: не роняем обращение
        log.warning("Telegram: скриншот не отправлен (%s): %s", chat_id, ex)


def notify_admins_photo(db, thread, path: str) -> None:
    """Скриншот из обращения — сразу картинкой в группу поддержки (или администраторам).
    Ответить человеку можно ответом (reply) на эту картинку — как на обычное уведомление."""
    if not enabled():
        return
    chats = thread_chats(db, thread)
    if not chats:
        return
    title = SUPPORT_TITLES.get(thread.category, "🆘 Обращение")
    caption = f"{title} #{thread.id} от {_who(thread)}\n\n📎 Скриншот"
    for chat in chats:
        _in_background(_send_photo, chat, path, caption, [admin_button(f"support/{thread.id}")])


def notify_age_review(db, user) -> None:
    """Подростковая анкета похожа на взрослого — администрации на ручную проверку."""
    if not enabled():
        return
    chats = admin_chats(db)
    if not chats:
        log.info("Анкета #%s ждёт проверки возраста, но Telegram администрации не подключён", user.id)
        return
    est = f", по лицу примерно {user.face_age:.0f} лет" if user.face_age else ""
    text = (f"🔞 Проверка возраста: {user.name or 'без имени'} (#{user.id}), по дате рождения {user.years} лет{est}.\n"
            "Лицо похоже на взрослого. Анкета не попадёт в ленту 14–17, пока вы её не проверите.")
    for chat in chats:
        _in_background(_send, chat, text, [admin_button(f"users/{user.id}")])
