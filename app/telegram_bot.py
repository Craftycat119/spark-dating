"""Вход через Telegram-бота по ссылке t.me/<бот>?start=login_<токен>.

Сайт выдаёт одноразовый токен, человек открывает бота и нажимает «Войти», бот подтверждает
токен, а страница забирает вход опросом. Работает на localhost и не требует /setdomain.
Бот читает сообщения через long polling (getUpdates) в фоновом потоке, вебхук не нужен.
"""
from __future__ import annotations

import json
import logging
import secrets
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field

from .config import settings

log = logging.getLogger("cofi.telegram")
LOGIN_TTL = 600  # секунд на подтверждение входа


@dataclass
class PendingLogin:
    created: float
    device: str
    status: str = "pending"  # pending → confirmed | declined
    user: dict = field(default_factory=dict)


_pending: dict[str, PendingLogin] = {}
_lock = threading.Lock()
_bot_username: str = settings.telegram_bot_username
_thread: threading.Thread | None = None
_stop = threading.Event()


def api(method: str, payload: dict | None = None, timeout: float = 15) -> dict:
    from .bot_i18n import localize

    payload = localize(method, payload)  # на языке Telegram человека: украинский, русский или английский
    req = urllib.request.Request(
        f"{settings.telegram_api_url}/bot{settings.telegram_bot_token}/{method}",
        data=json.dumps(payload or {}).encode(), headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def bot_username() -> str:
    return _bot_username


def _cleanup(now: float) -> None:
    for token in [t for t, p in _pending.items() if now - p.created > LOGIN_TTL]:
        del _pending[token]


def new_login(device: str) -> dict:
    token = secrets.token_urlsafe(18)
    now = time.time()
    with _lock:
        _cleanup(now)
        _pending[token] = PendingLogin(created=now, device=device[:120])
    return {"token": token, "url": f"https://t.me/{_bot_username}?start=login_{token}", "expires_in": LOGIN_TTL}


_links: dict[str, tuple[int, float]] = {}  # токен → (id пользователя, когда создан)


def new_link(user_id: int) -> str:
    """Ссылка, по которой человек с аккаунтом по почте подключает уведомления в Telegram."""
    token = secrets.token_urlsafe(18)
    now = time.time()
    with _lock:
        for t in [t for t, (_, c) in _links.items() if now - c > LOGIN_TTL]:
            del _links[t]
        _links[token] = (user_id, now)
    return f"https://t.me/{_bot_username}?start=link_{token}"


def _link_question(token: str, chat_id: int) -> dict:
    """Сначала спрашиваем, к какому аккаунту подключаем: чужая ссылка не привяжет ваш Telegram к чужому аккаунту незаметно."""
    from .database import SessionLocal
    from .models import User

    with _lock:
        entry = _links.get(token)
    if not entry:
        return {"chat_id": chat_id, "text": "Ссылка устарела. Нажмите «Подключить уведомления в Telegram» в профиле COFI ещё раз."}
    with SessionLocal() as db:
        user = db.get(User, entry[0])
        who = f"«{user.name or 'без имени'}»" + (f" ({_mask(user.email)})" if user and user.email else "") if user else "—"
    return {"chat_id": chat_id, "text": f"Подключить уведомления к аккаунту COFI {who}?\n\nЕсли это не ваш аккаунт или ссылку прислал кто-то другой, нажмите «Отмена».",
            "reply_markup": {"inline_keyboard": [[{"text": "✅ Подключить", "callback_data": f"lnk:{token}"},
                                                  {"text": "Отмена", "callback_data": f"lnkno:{token}"}]]}}


def _mask(email: str) -> str:
    name, _, domain = email.partition("@")
    return f"{name[:2]}***@{domain}"


def _link_account(token: str, frm: dict) -> str:
    from .database import SessionLocal
    from .models import User

    with _lock:
        entry = _links.pop(token, None)
    if not entry or time.time() - entry[1] > LOGIN_TTL:
        return "Ссылка устарела. Нажмите «Подключить уведомления в Telegram» в профиле COFI ещё раз."
    with SessionLocal() as db:
        taken = db.query(User).filter(User.telegram_id == frm["id"], User.id != entry[0]).first()
        if taken:
            return "Этот Telegram уже привязан к другому аккаунту COFI."
        user = db.get(User, entry[0])
        if not user:
            return "Аккаунт не найден."
        user.telegram_id, user.telegram_username, user.tg_notifications = frm["id"], frm.get("username"), True
        db.commit()
    return "Готово! Уведомления COFI подключены: сюда будут приходить сообщения" + (", пары и звонки." if settings.calls_enabled else " и пары.")


def take_login(token: str) -> PendingLogin | None:
    """Статус входа. Подтверждённый или отклонённый вход выдаётся один раз и удаляется."""
    with _lock:
        _cleanup(time.time())
        p = _pending.get(token)
        if p and p.status != "pending":
            del _pending[token]
        return p


HELP_TEXT = (
    f"Привет! Это бот {settings.app_name}: знакомства и дружба по общим интересам.\n\n"
    "Как войти:\n1. Откройте сайт и нажмите «Войти через Telegram».\n2. Нажмите «Открыть Telegram», вы вернётесь сюда.\n"
    "3. Нажмите «✅ Войти», и браузер войдёт сам.\n\n"
    "Почта и пароль не нужны.\n\n"
    "💬 Вопрос, проблема или предложение? Просто напишите сюда сообщение — оно попадёт в поддержку, ответ придёт в этот чат."
)
DESCRIPTION = (f"Вход в {settings.app_name} без почты и пароля. Нажмите «Войти через Telegram» на сайте, "
               "затем «Запустить» здесь и «✅ Войти».")
SHORT_DESCRIPTION = f"Вход в {settings.app_name}: знакомства и дружба по интересам"
if settings.telegram_only:  # сайт закрыт — бот ведёт только в мини-приложение
    from .bot_i18n import HELP_TG_RU as HELP_TEXT  # noqa: F811
    DESCRIPTION = (f"{settings.app_name} — знакомства и дружба по общим интересам прямо в Telegram. "
                   f"Нажмите «Запустить», а затем «Открыть {settings.app_name}».")
    SHORT_DESCRIPTION = f"{settings.app_name}: знакомства и дружба по интересам в Telegram"


def _site_button() -> dict:
    """Кнопка «Открыть COFI». Telegram принимает только публичные адреса, для localhost кнопки нет."""
    url = settings.base_url
    if not url.startswith("https://") or "localhost" in url or "127.0.0.1" in url:
        return {}
    if settings.telegram_only:  # сайт закрыт: только мини-приложение
        return {"reply_markup": {"inline_keyboard": [
            [{"text": f"🚀 Открыть {settings.app_name}", "web_app": {"url": url.rstrip("/") + "/"}}],
        ]}}
    # Первая кнопка — сайт в обычном браузере (Chrome, Safari), вторая — мини-приложение внутри Telegram
    return {"reply_markup": {"inline_keyboard": [
        [{"text": f"🌐 Открыть {settings.app_name} в браузере", "url": url}],
        [{"text": f"Открыть {settings.app_name} в Telegram", "web_app": {"url": url.rstrip("/") + "/"}}],
    ]}}


def _reachable(url: str) -> bool:
    """Открывается ли сайт по публичному адресу (сервер стартует, поэтому ждём и пробуем несколько раз)."""
    for _ in range(6):
        try:
            with urllib.request.urlopen(url + "api/config", timeout=5) as r:
                if r.status == 200:
                    return True
        except urllib.error.HTTPError as ex:
            if ex.code < 500:
                return True  # адрес живой, отвечает сам сервер
        except Exception:  # noqa: BLE001 — домена нет или туннель закрыт
            pass
        time.sleep(2)
    return False


def setup_profile() -> None:
    """Команды и описание бота, чтобы не настраивать их вручную в @BotFather."""
    from . import bot_i18n

    for method, payload in [
        ("setMyCommands", {"commands": [
            {"command": "start", "description": f"Открыть {settings.app_name}" if settings.telegram_only else "Как войти на сайт"},
            {"command": "help", "description": "Помощь"},
        ]}),
        ("setMyDescription", {"description": DESCRIPTION}),
        ("setMyShortDescription", {"short_description": SHORT_DESCRIPTION}),
        # то же для украинского и английского Telegram (остальные языки видят русский вариант по умолчанию)
        *[(m, {**p, "language_code": code}) for code in ("uk", "en") for m, p in (
            ("setMyCommands", {"commands": (bot_i18n.COMMANDS_TG if settings.telegram_only else bot_i18n.COMMANDS)[code]}),
            ("setMyDescription", {"description": (bot_i18n.DESCRIPTION_TG if settings.telegram_only else bot_i18n.DESCRIPTION)[code]}),
            ("setMyShortDescription", {"short_description": (bot_i18n.SHORT_DESCRIPTION_TG if settings.telegram_only
                                                             else bot_i18n.SHORT_DESCRIPTION)[code]}))],
    ]:
        try:
            api(method, payload)
        except Exception:  # noqa: BLE001 — оформление бота не обязательно для входа
            log.warning("Telegram: %s не выполнен", method)
    # Кнопка «Меню» → мини-приложение по текущему адресу из BASE_URL. Адрес туннеля cloudflared меняется
    # при каждом запуске, и раньше кнопка вела на старый адрес: мини-приложение вечно «загружалось»
    from .push import app_link

    url = app_link()
    if not url:
        log.warning("Telegram: кнопка мини-приложения не обновлена — BASE_URL=%s не публичный https-адрес", settings.base_url)
        return
    if not _reachable(url):
        log.error("Telegram: адрес BASE_URL=%s не открывается, кнопку в боте не меняю. Если перезапускали туннель cloudflared, "
                  "впишите новый адрес в BASE_URL в .env (или запускайте «Запуск с туннелем.bat») и перезапустите сервер", url)
        return
    try:
        api("setChatMenuButton", {"menu_button": {"type": "web_app", "text": settings.app_name, "web_app": {"url": url}}})
        log.info("Telegram: кнопка «%s» в боте открывает %s", settings.app_name, url)
    except Exception:  # noqa: BLE001
        log.warning("Telegram: не удалось обновить кнопку мини-приложения")


def remember_contact(username: str | None, chat_id: int) -> None:
    """Запоминаем @username → id чата: по @username из настроек бот сможет написать этому человеку."""
    if not username:
        return
    from .database import SessionLocal
    from .models import TelegramContact

    try:
        with SessionLocal() as db:
            row = db.get(TelegramContact, username.lower())
            if row:
                row.chat_id = chat_id
            else:
                db.add(TelegramContact(username=username.lower(), chat_id=chat_id))
            db.commit()
    except Exception:  # noqa: BLE001 — не мешаем ответу бота
        log.warning("Telegram: не удалось запомнить @%s", username)


def resolve_chats(db, value: str) -> list:
    """«-100123, @volunteer, 555» → id чатов. @username ищем среди тех, кто писал боту или входил в COFI через Telegram."""
    from sqlalchemy import func, select

    from .models import TelegramContact, User

    out = []
    for raw in (x.strip() for x in value.split(",")):
        if not raw:
            continue
        if raw.lstrip("-").isdigit():
            out.append(int(raw))
            continue
        if "t.me/+" in raw or "joinchat" in raw:
            log.warning("Telegram: %s — это ссылка-приглашение, по ней бот писать не может. Добавьте бота в группу: "
                        "он сам пришлёт её числовой id (-100…), впишите его в .env", raw)
            continue
        name = raw.removeprefix("https://").removeprefix("t.me/").lstrip("@").lower()
        chat = db.scalar(select(TelegramContact.chat_id).where(TelegramContact.username == name)) or db.scalar(
            select(User.telegram_id).where(func.lower(User.telegram_username) == name, User.telegram_id.is_not(None)))
        if chat:
            out.append(chat)
        else:
            log.warning("Telegram: не знаю, куда писать @%s — пусть этот человек откроет бота @%s и нажмёт «Запустить»", name, _bot_username)
    return out


def _chat_id_reply(chat: dict, topic: int | None = None) -> dict:
    text = (f"ID этой группы: {chat['id']}\n\nВпишите его в .env, например:\n"
            f"TELEGRAM_SUPPORT_CHAT_ID={chat['id']} — для обращений в поддержку,\n"
            f"TELEGRAM_COMMUNITY_CHAT_ID={chat['id']} — если это сообщество COFI, где бот рекламирует приложение.")
    if topic:
        text += f"\n\nID этой темы: {topic}\nTELEGRAM_COMMUNITY_TOPIC_ID={topic} — чтобы бот отвечал только в ней."
    elif chat.get("is_forum"):  # общая тема (General) — у её сообщений нет номера темы, в ссылках это 1
        text += "\n\nЭто общая тема группы (General), её номер — 1:\nTELEGRAM_COMMUNITY_TOPIC_ID=1 — чтобы бот отвечал только в ней."
    text += "\n\nПотом перезапустите сервер COFI. Ссылки-приглашения t.me/+… для этого не подходят."
    out = {"chat_id": chat["id"], "text": text}
    if topic:
        out["message_thread_id"] = topic
    return out


# ---------- Сообщество COFI в Telegram ----------
COMMUNITY_COMMANDS = ("/start", "/cofi", "/app", "/bot")
GENERAL_TOPIC = 1  # общая тема (General) форума: в ссылках t.me/c/<группа>/1/…, у её сообщений нет message_thread_id
COMMUNITY_COOLDOWN = 300  # карточка в теме — не чаще раза в 5 минут, чтобы участники не превратили её в спам
_community_last: dict[tuple, float] = {}

COMMUNITY_TEXT = (
    f"☕ {settings.app_name} — знакомства и дружба по общим интересам\n\n"
    "Отметьте, что любите, и мы покажем людей рядом с похожими интересами. Значок ✅ «Верифицирован» — "
    "человек прошёл проверку лица камерой, а написать можно только после взаимной симпатии.\n\n"
    "👇 Откройте COFI прямо в Telegram — без почты и пароля"
)


def is_community(chat_id) -> bool:
    return bool(settings.telegram_community_chat_id) and str(chat_id) == settings.telegram_community_chat_id


def community_card(chat_id, topic: int | None = None) -> dict:
    """Карточка COFI для сообщества: в группах кнопки мини-приложения работают только ссылкой t.me/<бот>?startapp.
    Кнопка ровно одна: тогда Telegram показывает её прямо в плашке закреплённого сообщения."""
    bot = (bot_username() or settings.telegram_bot_username).lstrip("@")
    rows = []
    if bot:
        rows.append([{"text": "🚀 Открыть COFI", "url": f"https://t.me/{bot}?startapp=community"}])
    elif settings.base_url.startswith("https://"):
        rows.append([{"text": "🚀 Открыть COFI", "url": settings.base_url}])
    out = {"chat_id": chat_id, "text": COMMUNITY_TEXT, "reply_markup": {"inline_keyboard": rows}}
    if topic and topic != GENERAL_TOPIC:  # в общую тему пишут без номера темы
        out["message_thread_id"] = topic
    return out


def _community_topic() -> int | None:
    t = settings.telegram_community_topic_id
    return int(t) if t.lstrip("-").isdigit() else None


def _is_group_admin(chat_id, user_id) -> bool:
    try:
        st = (api("getChatMember", {"chat_id": chat_id, "user_id": user_id}).get("result") or {}).get("status")
    except Exception:  # noqa: BLE001 — не смогли проверить: считаем, что не админ
        return False
    return st in ("creator", "administrator")


def _community_update(msg: dict, cmd: str) -> list[tuple[str, dict]]:
    """Сообщество: на /cofi и /start — карточка COFI в нужной теме; id чата и темы — только администраторам группы."""
    chat_id = msg["chat"]["id"]
    topic = msg.get("message_thread_id") if msg.get("is_topic_message") else None
    if cmd in ("/chatid", "/id"):
        # анонимный администратор пишет от имени самой группы (sender_chat — эта группа)
        anon_admin = (msg.get("sender_chat") or {}).get("id") == chat_id
        if anon_admin or _is_group_admin(chat_id, (msg.get("from") or {}).get("id")):
            return [("sendMessage", _chat_id_reply(msg["chat"], topic))]
        return []
    if cmd not in COMMUNITY_COMMANDS:
        return []
    want = _community_topic()
    here = topic or (GENERAL_TOPIC if msg["chat"].get("is_forum") else None)  # сообщение без темы в форуме — из общей
    if want and here != want:
        return []  # в чужих темах бот молчит
    key = (chat_id, topic)
    now = time.time()
    if now - _community_last.get(key, 0) < COMMUNITY_COOLDOWN:
        return []
    _community_last[key] = now
    return [("sendMessage", community_card(chat_id, topic))]


def post_community_card(pin: bool = False) -> int:
    """Опубликовать карточку COFI в теме сообщества (из админки). Возвращает номер сообщения."""
    if not settings.telegram_community_chat_id:
        raise RuntimeError("Сообщество не настроено: впишите TELEGRAM_COMMUNITY_CHAT_ID в .env и перезапустите сервер")
    res = api("sendMessage", community_card(settings.telegram_community_chat_id, _community_topic()))
    mid = (res.get("result") or {}).get("message_id")
    if pin and mid:
        api("pinChatMessage", {"chat_id": settings.telegram_community_chat_id, "message_id": mid, "disable_notification": True})
    return mid


SERVICE_KEYS = ("pinned_message", "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo",
                "group_chat_created", "supergroup_chat_created", "message_auto_delete_timer_changed", "write_access_allowed",
                "chat_background_set", "forum_topic_created", "migrate_from_chat_id")


def handle_update(upd: dict) -> list[tuple[str, dict]]:
    """Обрабатывает одно обновление бота и возвращает вызовы API, которые нужно сделать.
    Вынесено отдельно, чтобы проверять логику без сети."""
    calls: list[tuple[str, dict]] = []
    if member := upd.get("my_chat_member"):  # бота добавили в группу: сразу подсказываем её id для .env
        chat = member.get("chat") or {}
        if chat.get("type") in ("group", "supergroup", "channel") and (member.get("new_chat_member") or {}).get("status") in ("member", "administrator") \
                and not is_community(chat.get("id")):  # в сообществе служебных подсказок участникам не показываем
            calls.append(("sendMessage", _chat_id_reply(chat)))
        return calls
    if (msg := upd.get("message")) and msg.get("chat", {}).get("type") in ("group", "supergroup"):
        cmd = (msg.get("text") or "").split()[0].split("@")[0].lower() if (msg.get("text") or "").strip() else ""
        if is_community(msg["chat"]["id"]):  # сообщество COFI: карточка с кнопками, остальная переписка — не наша
            return _community_update(msg, cmd)
        # в группах отвечаем только на /chatid и /start — переписку участников не трогаем
        if cmd in ("/chatid", "/start", "/id"):
            topic = msg.get("message_thread_id") if msg.get("is_topic_message") else None
            calls.append(("sendMessage", _chat_id_reply(msg["chat"], topic)))
        elif msg.get("reply_to_message"):
            from .telegram_support import from_group

            try:
                calls += from_group(msg)
            except Exception:  # noqa: BLE001
                log.exception("Не удалось передать ответ поддержки")
        if new_id := msg.get("migrate_to_chat_id"):  # группа стала супергруппой — id сменился
            calls.append(("sendMessage", _chat_id_reply({"id": new_id, "title": msg["chat"].get("title")})))
        return calls
    if msg := upd.get("message"):
        chat_id = msg["chat"]["id"]
        # служебные сообщения («бот закрепил сообщение» и т. п.) и сообщения ботов — не от человека, не отвечаем.
        # Иначе после закрепа поста о безопасности приходило второе приветствие
        if (msg.get("from") or {}).get("is_bot") or any(k in msg for k in SERVICE_KEYS):
            return calls
        if msg.get("chat", {}).get("type", "private") == "private":
            from .bot_i18n import remember

            remember(chat_id, (msg.get("from") or {}).get("language_code"))  # отвечаем на языке Telegram человека
            remember_contact((msg.get("from") or {}).get("username"), chat_id)
            from . import broadcasts
            from .push import _in_background

            text = (msg.get("text") or "").strip()
            # пост о безопасности для новых — после приветствия; на /start проверяем, что он и сейчас закреплён
            _in_background(broadcasts.deliver_to_newcomer, chat_id, 2.0, text.split("@")[0] == "/start")
        text = (msg.get("text") or "").strip()
        if text.startswith("/start link_"):
            calls.append(("sendMessage", _link_question(text.removeprefix("/start link_").strip(), chat_id)))
        elif text.startswith("/start login_"):
            token = text.removeprefix("/start login_").strip()
            with _lock:
                p = _pending.get(token)
            if not p or p.status != "pending":
                calls.append(("sendMessage", {"chat_id": chat_id, "text": "Ссылка для входа устарела. Нажмите «Войти через Telegram» на сайте ещё раз."}))
            else:
                calls.append(("sendMessage", {
                    "chat_id": chat_id,
                    "text": f"Войти в {settings.app_name}?\n\nУстройство: {p.device or 'браузер'}\n\n"
                            "Если вы не нажимали «Войти через Telegram» на сайте сами, нажмите «Отмена».",
                    "reply_markup": {"inline_keyboard": [[
                        {"text": "✅ Войти", "callback_data": f"ok:{token}"},
                        {"text": "Отмена", "callback_data": f"no:{token}"},
                    ]]},
                }))
        elif text.startswith("/"):  # /start, /help и другие команды: подсказка, как войти и как написать в поддержку
            calls.append(("sendMessage", {"chat_id": chat_id, "text": HELP_TEXT, **_site_button()}))
        elif msg.get("chat", {}).get("type", "private") == "private":  # обычное сообщение — в поддержку
            from .telegram_support import from_user

            try:
                support_calls, handled = from_user(msg)
            except Exception:  # noqa: BLE001
                log.exception("Не удалось принять сообщение в поддержку")
                support_calls, handled = [("sendMessage", {"chat_id": chat_id, "text": "Не получилось отправить, попробуйте ещё раз чуть позже."})], True
            calls += support_calls if handled else [("sendMessage", {"chat_id": chat_id, "text": HELP_TEXT, **_site_button()})]
    elif cb := upd.get("callback_query"):
        action, _, token = (cb.get("data") or "").partition(":")
        frm = cb.get("from") or {}
        if (cb.get("message") or {}).get("chat", {}).get("type", "private") == "private":
            from .bot_i18n import remember

            remember((cb.get("message") or {}).get("chat", {}).get("id") or frm.get("id"), frm.get("language_code"))
        if action in ("lnk", "lnkno"):  # подключение уведомлений: подтвердили или отменили
            if action == "lnk":
                reply = _link_account(token, frm)
            else:
                with _lock:
                    _links.pop(token, None)
                reply = "Подключение отменено."
            calls.append(("answerCallbackQuery", {"callback_query_id": cb["id"]}))
            if m := cb.get("message"):
                calls.append(("editMessageText", {"chat_id": m["chat"]["id"], "message_id": m["message_id"], "text": reply}))
            return calls
        if action in ("gip", "gus"):  # сторож: «Разблокировать адрес / аккаунт»
            from . import guard

            reply = guard.handle_callback(action, token, frm.get("id"))
            calls.append(("answerCallbackQuery", {"callback_query_id": cb["id"]}))
            if m := cb.get("message"):
                calls.append(("editMessageText", {"chat_id": m["chat"]["id"], "message_id": m["message_id"],
                                                  "text": (m.get("text") or "") + "\n\n" + reply}))
            return calls
        if action == "callno":  # «Отклонить» на звонке
            from . import push

            reply = push.decline_from_telegram(token, frm.get("id"))
            calls.append(("answerCallbackQuery", {"callback_query_id": cb["id"]}))
            if m := cb.get("message"):
                calls.append(("editMessageText", {"chat_id": m["chat"]["id"], "message_id": m["message_id"], "text": reply}))
            return calls
        with _lock:
            p = _pending.get(token)
            ok = bool(p and p.status == "pending")
            if ok:
                p.status = "confirmed" if action == "ok" else "declined"
                p.user = {"id": frm.get("id"), "first_name": frm.get("first_name") or "", "username": frm.get("username")}
        if not ok:
            reply = "Ссылка устарела, начните вход на сайте заново."
        elif action == "ok":
            reply = f"Готово! Вернитесь в браузер: вход в {settings.app_name} выполнен."
        else:
            reply = "Вход отменён."
        calls.append(("answerCallbackQuery", {"callback_query_id": cb["id"]}))
        if m := cb.get("message"):
            calls.append(("editMessageText", {"chat_id": m["chat"]["id"], "message_id": m["message_id"], "text": reply}))
    return calls


def _connect() -> bool:
    """Узнаём имя бота и выключаем вебхук. Пока Telegram недоступен, пробуем снова каждую минуту, сайт при этом работает."""
    global _bot_username
    warned = False
    while not _stop.is_set():
        try:
            _bot_username = api("getMe")["result"]["username"]
            api("deleteWebhook")
            log.info("Telegram-бот @%s подключён: вход через Telegram включён (https://t.me/%s)", _bot_username, _bot_username)
            return True
        except urllib.error.HTTPError as ex:
            if ex.code in (401, 404):
                log.error("Telegram: токен не подходит (ответ %s). Проверьте TELEGRAM_BOT_TOKEN в .env и перезапустите сервер", ex.code)
                return False
        except Exception:  # noqa: BLE001 — нет связи с Telegram
            pass
        if not warned:
            log.error("Telegram: нет связи с %s. Если сервер в России и Telegram с него недоступен, задайте TELEGRAM_API_URL "
                      "(посредник за рубежом, см. deploy/DEPLOY.md). Пробую снова каждую минуту", settings.telegram_api_url)
            warned = True
        _stop.wait(60)
    return False


def _loop() -> None:
    if not _connect():
        return
    # Оформление бота и кнопка мини-приложения — в фоне: проверка адреса ждёт, пока сервер начнёт принимать запросы
    try:
        setup_profile()
    except Exception:  # noqa: BLE001
        log.exception("Telegram: настройка бота не выполнена")
    offset = 0
    while not _stop.is_set():
        try:
            res = api("getUpdates", {"offset": offset, "timeout": 25, "allowed_updates": ["message", "callback_query", "my_chat_member"]}, timeout=35)
            for upd in res.get("result", []):
                offset = upd["update_id"] + 1
                for method, payload in handle_update(upd):
                    try:
                        api(method, payload)
                    except Exception:  # noqa: BLE001
                        log.exception("Telegram %s не выполнен", method)
        except urllib.error.HTTPError as ex:
            if ex.code == 409:  # бот уже запущен в другом месте или включён вебхук
                log.error("Telegram: этот бот уже получает обновления в другом месте (вебхук или второй сервер)")
            _stop.wait(10)
        except Exception:  # noqa: BLE001 — нет сети: пробуем позже
            _stop.wait(5)


def start() -> None:
    """Запускает бота в фоне, если задан TELEGRAM_BOT_TOKEN."""
    global _thread
    if not settings.telegram_bot_token or _thread:
        return
    _stop.clear()
    # Подключение — в фоне: сайт открывается сразу, даже если Telegram отвечает медленно или недоступен
    _thread = threading.Thread(target=_loop, name="telegram-bot", daemon=True)
    _thread.start()


def stop() -> None:
    global _thread
    _stop.set()
    _thread = None
