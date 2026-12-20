"""Напоминания от бота, которые приходят сами, без действий собеседника.

«Ваш ход»: вам ответили, а вы молчите больше суток — бот мягко напомнит (не чаще раза в 3 дня, по выключателю
«О сообщениях»). Подборка недели: раз в 7 дней — три анкеты с самым большим совпадением интересов (выключатель
«Подборка недели»). Обе проверяются фоном раз в 30 минут; подборка уходит днём по времени Вьетнама.
"""
from __future__ import annotations

import logging
import threading
from datetime import datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import func, select

from . import push
from .config import settings
from .database import SessionLocal
from .models import Conversation, Message, User, utcnow

log = logging.getLogger("spark.reminders")

CHECK_EVERY = 30 * 60
TURN_AFTER = timedelta(hours=24)  # ответили больше суток назад…
TURN_STALE = timedelta(days=7)  # …но не больше недели: старые чаты не ворошим
TURN_PAUSE = timedelta(days=3)  # одно напоминание на человека раз в 3 дня
DIGEST_EVERY = timedelta(days=7)
DIGEST_SIZE = 3
DIGEST_HOURS_UTC = range(3, 13)  # 10:00–19:59 по Вьетнаму (UTC+7) — не будим ночью

_stop = threading.Event()
_thread: threading.Thread | None = None


def waiting_chats(db, user: User, now: datetime) -> list[tuple[Conversation, User]]:
    """Чаты, где последнее сообщение — от собеседника, пришло от суток до недели назад, и вы не ответили."""
    convs = db.scalars(select(Conversation).where(
        Conversation.active.is_(True), (Conversation.user_a_id == user.id) | (Conversation.user_b_id == user.id))).all()
    if not convs:
        return []
    last_ids = dict(db.execute(select(Message.conversation_id, func.max(Message.id))
                               .where(Message.conversation_id.in_([c.id for c in convs]), Message.kind != "call")
                               .group_by(Message.conversation_id)).all())
    lasts = {m.id: m for m in db.scalars(select(Message).where(Message.id.in_(list(last_ids.values()))))} if last_ids else {}
    out = []
    for c in convs:
        m = lasts.get(last_ids.get(c.id))
        other = c.other(user.id)
        if not m or m.sender_id == user.id or other.is_banned:
            continue
        if now - TURN_STALE <= m.created_at <= now - TURN_AFTER:
            out.append((c, other))
    return out


def turn_text(names: list[str]) -> str:
    who = ", ".join(names[:3]) + (f" и ещё {len(names) - 3}" if len(names) > 3 else "")
    return f"⏳ Ваш ход! Вам ответили и ждут продолжения: {who}"


def nudge_turns(db, now: datetime | None = None) -> int:
    """«Ваш ход» — тем, у кого есть чаты без ответа. Возвращает, скольким людям напомнили."""
    now = now or utcnow()
    sent = 0
    rows = db.scalars(select(User).where(User.telegram_id.is_not(None), User.tg_notifications.is_(True),
                                         User.notify_messages.is_not(False), User.is_banned.is_(False),
                                         User.is_bot.is_(False), User.is_demo.is_(False))).all()
    for u in rows:
        if u.turn_nudged_at and now - u.turn_nudged_at < TURN_PAUSE:
            continue
        if not push.away(u.id) or not push.can_notify(u):
            continue  # человек сейчас в приложении — и так видит
        waiting = waiting_chats(db, u, now)
        if not waiting:
            continue
        u.turn_nudged_at = now
        db.commit()
        names = [other.name or "собеседник" for _, other in waiting]
        button = push._open_button("Открыть чат", chat=waiting[0][0].id) if len(waiting) == 1 else push._open_button("Открыть чаты", page="chats")
        push._in_background(push._send, u.telegram_id, turn_text(names), [button])
        sent += 1
    return sent


def digest_text(cards: list[dict]) -> str:
    lines = ["☕ Подборка недели: люди с похожими интересами\n"]
    for i, c in enumerate(cards, 1):
        common = c.get("common") or []
        tail = f" — общее: {', '.join(common[:3])}" if common else ""
        lines.append(f"{i}. {c['name']}, {c['age']}{tail}")
    lines.append("\nПосмотрите анкеты — вдруг это ваш человек?")
    return "\n".join(lines)


def send_digests(db, now: datetime | None = None, force_hour: bool = False) -> int:
    """Подборка недели: топ-3 анкеты из ленты тем, кому её давно не присылали. Возвращает число отправленных."""
    from .routers.feed import get_feed

    now = now or utcnow()
    if not force_hour and now.hour not in DIGEST_HOURS_UTC:
        return 0
    sent = 0
    rows = db.scalars(select(User).where(User.telegram_id.is_not(None), User.tg_notifications.is_(True),
                                         User.notify_digest.is_not(False), User.is_banned.is_(False),
                                         User.is_bot.is_(False), User.is_demo.is_(False))).all()
    for u in rows:
        base = u.digest_sent_at or u.created_at
        if base and now - base < DIGEST_EVERY:
            continue
        if not u.is_complete or not push.can_notify(u):
            continue
        try:
            cards = get_feed(limit=DIGEST_SIZE, free=False, user=u, db=db)["cards"]
        except HTTPException:
            cards = []  # нет геопозиции, не принято соглашение — подборку не собрать
        u.digest_sent_at = now  # даже если пусто: следующая попытка — через неделю, а не каждые 30 минут
        db.commit()
        if not cards:
            continue
        push._in_background(push._send, u.telegram_id, digest_text(cards), [push._open_button("Смотреть анкеты", page="feed")])
        sent += 1
    return sent


def run_once() -> None:
    with SessionLocal() as db:
        try:
            nudge_turns(db)
        except Exception:  # noqa: BLE001 — одна ошибка не должна останавливать напоминания
            log.exception("Не удалось разослать «Ваш ход»")
            db.rollback()
        try:
            send_digests(db)
        except Exception:  # noqa: BLE001
            log.exception("Не удалось разослать подборку недели")
            db.rollback()


def _loop() -> None:
    while not _stop.wait(60):  # первая проверка — через минуту после запуска
        run_once()
        if _stop.wait(CHECK_EVERY - 60):
            break


def start() -> None:
    global _thread
    if not push.enabled() or not settings.extra_features or (_thread and _thread.is_alive()):
        return
    _stop.clear()
    _thread = threading.Thread(target=_loop, name="reminders", daemon=True)
    _thread.start()


def stop() -> None:
    _stop.set()
