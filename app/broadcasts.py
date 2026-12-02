"""Рассылки через Telegram-бота: отправка, правка и удаление у всех получателей.

Картинка и текст приходят ОДНИМ сообщением: картинка — большим превью над текстом (link preview по публичной
ссылке на картинку), без отдельного фото и без повтора заголовка. Номера отправленных сообщений сохраняются —
поэтому рассылку потом можно изменить или удалить у всех.
"""
from __future__ import annotations

import html
import json
import re
import logging
import threading
import time
import urllib.error

from .config import settings
from .database import SessionLocal
from .models import Broadcast, utcnow

log = logging.getLogger("cofi.broadcast")
PAUSE = 0.05  # ~20 запросов в секунду (закрепление — отдельный запрос), у Telegram лимит ~30
RETRIES = 3
TEXT_MAX = 4096


_BOLD = re.compile(r"\*\*(\S(?:.*?\S)?)\*\*")
_ITALIC = re.compile(r"(?<![\w*])\*(\S(?:[^*\n]*?\S)?)\*(?![\w*])")


def _inline(text: str) -> str:
    return _ITALIC.sub(r"<i>\1</i>", _BOLD.sub(r"<b>\1</b>", text))


def format_body(body: str) -> str:
    """Оформление в стиле Telegram: **жирный**, *курсив*, строки с «> » — цитата-блок. Остальное — как есть."""
    out, quote = [], []

    def flush():
        if quote:
            out.append("<blockquote>" + "\n".join(quote) + "</blockquote>")
            quote.clear()

    for line in html.escape(body.strip(), quote=False).split("\n"):
        if line.startswith("&gt; ") or line == "&gt;":
            quote.append(_inline(line[5:]))
        else:
            flush()
            out.append(_inline(line))
    flush()
    return "\n".join(out)


def compose(subject: str, body: str, ad_mark: str | None = None) -> str:
    """Текст сообщения (HTML для Telegram): заголовок жирным, затем текст с оформлением.
    ad_mark — для рекламы: внизу пометка «Реклама» и рекламодатель / erid (маркировка по закону)."""
    mark = ""
    if ad_mark is not None:
        mark = "\n\n<i>Реклама" + (f". {html.escape(ad_mark.strip(), quote=False)}" if ad_mark.strip() else "") + "</i>"
    room = TEXT_MAX - len(subject) - len(mark) - 10
    return f"📣 <b>{html.escape(subject.strip(), quote=False)}</b>\n\n{format_body(body.strip()[:room])}{mark}"


def keyboard(b: Broadcast) -> dict | None:
    """Кнопки под сообщением: «Перейти» по ссылке рассылки (если есть) — первой, ниже «Открыть COFI»."""
    from .push import _open_button

    rows = []
    if b.link:
        rows.append([{"text": (b.button or "Перейти").strip()[:40] or "Перейти", "url": b.link}])
    btn = _open_button("Открыть COFI")
    if btn:
        rows.append([btn])
    return {"inline_keyboard": rows} if rows else None


def _text(b: Broadcast) -> str:
    return compose(b.subject, b.body, b.advertiser if b.kind == "ads" else None)


CAPTION_MAX = 1024  # подпись к видео в Telegram короче обычного сообщения


def video_url(b: Broadcast) -> str | None:
    base = settings.public_image_url or settings.base_url.rstrip("/")
    if not b.video_name or not base.startswith("https://"):
        return None
    return f"{base}/pub/broadcast/{b.video_name}"


def _video_payload(b: Broadcast, chat_id: int, with_text: bool) -> dict:
    """Видео рассылки: по file_id, если Telegram его уже знает, иначе по публичной ссылке (до 20 МБ)."""
    p: dict = {"chat_id": chat_id, "video": b.video_file_id or video_url(b), "supports_streaming": True}
    if with_text:
        p.update(caption=_text(b), parse_mode="HTML")
        kb = keyboard(b)
        if kb:
            p["reply_markup"] = kb
    return p


def caption_fits(b: Broadcast) -> bool:
    return len(_text(b)) <= CAPTION_MAX


def deliver(b: Broadcast, chat_id: int, quiet: bool = False) -> tuple[int | None, int | None, str]:
    """Одна рассылка одному человеку → (id главного сообщения, id отдельного текста или None, ошибка).
    С видео: короткий текст — подписью к видео (одно сообщение), длинный — видео и следом текст."""
    if not b.video_name:
        p = _payload(b, chat_id)
        if quiet:
            p["disable_notification"] = True
        res, err = _request("sendMessage", p)
        return (res or {}).get("result", {}).get("message_id"), None, err
    fits = caption_fits(b)
    p = _video_payload(b, chat_id, fits)
    if quiet:
        p["disable_notification"] = True
    res, err = _request("sendVideo", p)
    result = (res or {}).get("result") or {}
    mid = result.get("message_id")
    if not mid:
        return None, None, err
    fid = (result.get("video") or result.get("animation") or result.get("document") or {}).get("file_id")
    if fid and not b.video_file_id:
        b.video_file_id = fid  # следующим — по file_id: Telegram не скачивает видео заново
    if fits:
        return mid, None, ""
    time.sleep(PAUSE)
    t = _payload(b, chat_id)
    t["link_preview_options"] = {"is_disabled": True}
    if quiet:
        t["disable_notification"] = True
    res2, _ = _request("sendMessage", t)
    return mid, (res2 or {}).get("result", {}).get("message_id"), ""


def _remember_extra(b: Broadcast, chat_id: int, extra: int | None) -> None:
    extras = json.loads(b.extra_mids or "{}")
    if extra:
        extras[str(chat_id)] = extra
    else:
        extras.pop(str(chat_id), None)
    b.extra_mids = json.dumps(extras)


def image_url(b: Broadcast) -> str | None:
    """Публичная https-ссылка на картинку — Telegram скачивает её для превью. Локально (http) превью не будет."""
    base = settings.public_image_url or settings.base_url.rstrip("/")
    if not b.image_name or not base.startswith("https://"):
        return None
    # ?v= — после правки Telegram заново скачивает картинку, а не берёт старое (пустое) превью из своего кэша
    stamp = b.edited_at or b.created_at
    v = f"?v={int(stamp.timestamp())}" if stamp else ""
    return f"{base}/pub/broadcast/{b.image_name}{v}"


def quiet_chats(db) -> set[int]:
    """Чаты тех, кто выключил уведомления в COFI: им рассылка приходит беззвучно (если не «со звуком всем»)."""
    from sqlalchemy import select

    from .models import User

    return set(db.scalars(select(User.telegram_id).where(User.telegram_id.is_not(None), User.tg_notifications.is_(False))))


def _payload(b: Broadcast, chat_id: int) -> dict:
    p: dict = {"chat_id": chat_id, "text": _text(b), "parse_mode": "HTML"}
    url = image_url(b)
    # картинка над текстом, крупно; без картинки — без превью ссылок
    p["link_preview_options"] = ({"url": url, "prefer_large_media": True, "show_above_text": True} if url else {"is_disabled": True})
    kb = keyboard(b)
    if kb:
        p["reply_markup"] = kb
    return p


def _request(method: str, payload: dict) -> tuple[dict | None, str]:
    """(ответ, причина ошибки). На «Too Many Requests» ждёт, сколько просит Telegram, и повторяет."""
    from .telegram_bot import api

    err = ""
    for _ in range(RETRIES + 1):
        try:
            return api(method, payload), ""
        except urllib.error.HTTPError as ex:
            raw = ex.read().decode("utf-8", "replace")[:300]
            try:
                data = json.loads(raw)
            except ValueError:
                data = {}
            err = data.get("description") or raw or str(ex)
            wait = (data.get("parameters") or {}).get("retry_after")
            if ex.code == 429 and wait is not None:
                log.info("Telegram просит подождать %s с", wait)
                time.sleep(min(float(wait), 60) + 0.5)
                continue
            log.warning("Telegram %s (%s): %s", method, payload.get("chat_id"), err)
            return None, err
        except Exception as ex:  # noqa: BLE001 — сеть: одна повторная попытка
            err = str(ex) or ex.__class__.__name__
            log.warning("Telegram %s (%s): %s", method, payload.get("chat_id"), err)
            time.sleep(1)
    return None, err


def _call(method: str, payload: dict) -> dict | None:
    return _request(method, payload)[0]


REASONS = [  # (часть ответа Telegram, понятная подпись для админки)
    ("blocked", "Заблокировали бота"),
    ("deactivated", "Удалили аккаунт Telegram"),
    ("chat not found", "Не начинали чат с ботом"),
    ("initiate conversation", "Не начинали чат с ботом"),
    ("too many requests", "Telegram попросил подождать"),
    ("under 18", "Младше 18 по данным Telegram"),
]


def reason_label(err: str) -> str:
    low = (err or "").lower()
    return next((label for key, label in REASONS if key in low), "Сбой связи или другое")


def reasons_summary(b: Broadcast) -> dict[str, int]:
    out: dict[str, int] = {}
    for err in json.loads(b.failures or "{}").values():
        lab = reason_label(err)
        out[lab] = out.get(lab, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: -kv[1]))


# повторять бесполезно: человек сам закрыл бота или удалил аккаунт
_FINAL = ("Заблокировали бота", "Удалили аккаунт Telegram", "Младше 18 по данным Telegram")


def telegram_age(chat_id: int) -> int | None:
    """Возраст по дате рождения, которую человек сам открыл в профиле Telegram. None — даты нет, скрыта или без года.
    Telegram не сообщает ботам возраст иначе: это единственный способ узнать его у тех, кто не регистрировался в COFI."""
    from datetime import date

    res = _call("getChat", {"chat_id": chat_id})
    bd = ((res or {}).get("result") or {}).get("birthdate") or {}
    if not bd.get("year"):
        return None
    today = date.today()
    return today.year - bd["year"] - ((today.month, today.day) < (bd.get("month", 1), bd.get("day", 1)))


def _pin(chat: int, message_id: int) -> None:
    # без звука: закреп не должен будить человека вторым уведомлением
    _call("pinChatMessage", {"chat_id": chat, "message_id": message_id, "disable_notification": True})


_newcomer_lock = threading.Lock()


REPIN_EVERY = 600  # на /start пост приходит снова не чаще раза в 10 минут: частые /start не превращаются в спам
_last_repin: dict[int, float] = {}


def deliver_to_newcomer(chat_id: int | None, delay: float = 2.0, recheck: bool = False) -> None:
    """Пост «для новых пользователей» (о безопасности) — сразу после приветствия, закреплённым вверху чата.

    recheck — человек нажал «Запустить» (/start без параметров). Так бывает, когда чат с ботом очистили или удалили:
    у человека пост пропал, а у бота он остаётся и считается закреплённым, поэтому Telegram не скажет, что его нет.
    В этом случае присылаем и закрепляем пост ещё раз (старую копию открепляем)."""
    if not chat_id or chat_id <= 0 or not settings.telegram_bot_token:
        return
    time.sleep(delay)
    with _newcomer_lock, SessionLocal() as db:
        from sqlalchemy import select

        # «sending» — пост сейчас досылают остальным; новичку он нужен всё равно
        b = db.scalar(select(Broadcast).where(Broadcast.newcomers.is_(True), Broadcast.status.in_(("sent", "sending")))
                      .order_by(Broadcast.id.desc()))
        if not b:
            log.info("Telegram: поста для новых пользователей нет — новичку (%s) закреплять нечего", chat_id)
            return
        delivered = json.loads(b.deliveries or "{}")
        old = delivered.get(str(chat_id))
        if old and (not recheck or time.time() - _last_repin.get(chat_id, 0) < REPIN_EVERY):
            return
        mid, extra, _ = deliver(b, chat_id)
        if not mid:
            return
        _remember_extra(b, chat_id, extra)
        if old:
            _call("unpinChatMessage", {"chat_id": chat_id, "message_id": old})  # прежняя копия, если она ещё есть
            _last_repin[chat_id] = time.time()
        _pin(chat_id, mid)
        delivered[str(chat_id)] = mid
        b.deliveries = json.dumps(delivered)
        b.sent = len(delivered)
        db.commit()
        log.info("Telegram: новому пользователю (%s) — закреплённый пост #%s", chat_id, b.id)


def send(broadcast_id: int, chats: list[int]) -> None:
    """Отправка всем. Номера сообщений сохраняются, чтобы потом изменить или удалить рассылку."""
    with SessionLocal() as db:
        b = db.get(Broadcast, broadcast_id)
        if not b:
            return
        delivered: dict[str, int] = json.loads(b.deliveries or "{}")
        failures: dict[str, str] = json.loads(b.failures or "{}")
        quiet = set() if b.loud else quiet_chats(db)
        for chat in chats:
            if str(chat) in delivered:
                continue
            if b.kind == "ads":  # реклама: ещё раз проверяем возраст по дате рождения в Telegram, если она открыта
                age = telegram_age(chat)
                time.sleep(PAUSE)
                if age is not None and age < 18:
                    failures[str(chat)] = "under 18: реклама не отправлена"
                    continue
            # уведомления выключены — сообщение придёт без звука
            mid, extra, err = deliver(b, chat, chat in quiet)
            if mid:
                delivered[str(chat)] = mid
                _remember_extra(b, chat, extra)
                failures.pop(str(chat), None)
                if b.pin or b.newcomers:
                    time.sleep(PAUSE)
                    _pin(chat, mid)
                log.info("Telegram: уведомление отправлено (%s): рассылка #%s", chat, b.id)
            else:
                failures[str(chat)] = err or "нет ответа"
            time.sleep(PAUSE)
        b.deliveries, b.failures = json.dumps(delivered), json.dumps(failures)
        b.sent, b.failed, b.status = len(delivered), len(failures), "sent"
        db.commit()


def edit(broadcast_id: int) -> None:
    """Новый текст — у всех, кому рассылка уже пришла."""
    with SessionLocal() as db:
        b = db.get(Broadcast, broadcast_id)
        if not b:
            return
        b.edited_at = utcnow()  # до отправки: от неё зависит адрес картинки (?v=), Telegram скачает её заново
        extras = json.loads(b.extra_mids or "{}")
        for chat, mid in json.loads(b.deliveries or "{}").items():
            if b.video_name and str(chat) not in extras:  # текст — подпись к видео
                p = _video_payload(b, int(chat), True)
                _call("editMessageCaption", {k: v for k, v in p.items() if k in ("chat_id", "caption", "parse_mode", "reply_markup")}
                      | {"message_id": mid})
            else:
                p = _payload(b, int(chat))
                if b.video_name:
                    p["link_preview_options"] = {"is_disabled": True}
                p["message_id"] = extras.get(str(chat), mid)
                _call("editMessageText", p)
            time.sleep(PAUSE)
        db.commit()


def delete(broadcast_id: int) -> None:
    """Удалить у всех. Telegram разрешает боту удалять свои сообщения в течение 48 часов."""
    with SessionLocal() as db:
        b = db.get(Broadcast, broadcast_id)
        if not b:
            return
        extras = json.loads(b.extra_mids or "{}")
        for chat, mid in json.loads(b.deliveries or "{}").items():
            _call("deleteMessage", {"chat_id": int(chat), "message_id": mid})
            if str(chat) in extras:  # текст, пришедший отдельно от видео
                time.sleep(PAUSE)
                _call("deleteMessage", {"chat_id": int(chat), "message_id": extras[str(chat)]})
            time.sleep(PAUSE)
        b.status = "deleted"
        b.newcomers = False
        db.commit()


def resend_targets(b: Broadcast, audience: set[int]) -> list[int]:
    """Кому дослать: получатели рассылки без доставленных и без тех, кто заблокировал бота или удалил аккаунт."""
    delivered = json.loads(b.deliveries or "{}")
    failures = json.loads(b.failures or "{}")
    final = {c for c, err in failures.items() if reason_label(err) in _FINAL}
    return sorted(c for c in audience | {int(x) for x in failures} if str(c) not in delivered and str(c) not in final)
