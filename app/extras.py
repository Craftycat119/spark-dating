"""Вопросы в анкете, поездка в другой город и статус «Свободен сегодня».

Вопросы: человек выбирает до 3 из списка и отвечает своими словами. На ответ можно поставить лайк с комментарием —
у собеседника сразу есть повод заговорить. Поездка: «буду в Нячанге 20–25 декабря» — люди оттуда видят анкету заранее.
«Свободен сегодня»: на 24 часа анкета поднимается выше в ленте, её можно найти фильтром.
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta

from .config import settings
from .models import User, utcnow

QUESTIONS = [
    "Идеальное утро для меня — это…",
    "Лучший кофе я пил(а) в…",
    "Ищу компанию, чтобы…",
    "Во Вьетнаме я больше всего люблю…",
    "Мой любимый способ провести выходные…",
    "Самое смелое, что я делал(а)…",
    "Меня легко рассмешить, если…",
    "Место, куда я мечтаю съездить…",
    "Я точно не откажусь от…",
    "Лучшее свидание — это…",
    "Мой скрытый талант…",
    "На первой встрече хочу узнать…",
]
MAX_PROMPTS = 5
QUESTION_MAX = 80  # свой вопрос — не длиннее
ANSWER_MAX = 200
COMMENT_MAX = 300

TRIP_AHEAD_DAYS = 90  # поездку можно указать не дальше чем на 3 месяца вперёд
TRIP_MAX_DAYS = 60  # и не длиннее 2 месяцев
TRIP_SHOW_DAYS = 30  # местным анкету показываем за 30 дней до приезда
FREE_HOURS = 24


def prompts_of(user: User) -> list[dict]:
    try:
        rows = json.loads(getattr(user, "prompts_json", None) or "[]")
    except ValueError:
        return []
    return [r for r in rows if isinstance(r, dict) and r.get("q") and r.get("a")][:MAX_PROMPTS]


def clean_prompts(rows: list) -> list[dict]:
    """Проверить ответы из анкеты: вопрос из списка или свой, без повторов, ответ не пустой. Ошибка — ValueError."""
    out, seen = [], set()
    for r in rows or []:
        q = " ".join(str((r or {}).get("q") or "").split())
        a = " ".join(str((r or {}).get("a") or "").split())
        if not a:
            continue
        if not q:
            raise ValueError("Выберите вопрос из списка или напишите свой")
        if q not in QUESTIONS and len(q) > QUESTION_MAX:
            raise ValueError(f"Вопрос — не длиннее {QUESTION_MAX} символов")
        if q not in QUESTIONS and len(q) < 3:
            raise ValueError("Вопрос слишком короткий")
        if q in seen:
            raise ValueError("Этот вопрос уже выбран")
        if len(a) > ANSWER_MAX:
            raise ValueError(f"Ответ — не длиннее {ANSWER_MAX} символов")
        seen.add(q)
        out.append({"q": q, "a": a})
    if len(out) > MAX_PROMPTS:
        raise ValueError(f"Можно добавить не больше {MAX_PROMPTS} вопросов")
    return out


def today() -> date:
    return utcnow().date()


def trip_active(user: User, on: date | None = None) -> bool:
    """Поездка ещё не закончилась (и указан город с координатами)."""
    on = on or today()
    return bool(settings.extra_features and user.trip_city and user.trip_lat is not None and user.trip_to and user.trip_to >= on)


def trip_out(user: User) -> dict | None:
    if not trip_active(user):
        return None
    return {"city": user.trip_city, "from": user.trip_from.isoformat() if user.trip_from else None,
            "to": user.trip_to.isoformat(), "now": bool(user.trip_from and user.trip_from <= today())}


def check_trip(start: date, end: date) -> None:
    now = today()
    if end < start:
        raise ValueError("Дата отъезда раньше даты приезда")
    if end < now:
        raise ValueError("Эта поездка уже закончилась")
    if start > now + timedelta(days=TRIP_AHEAD_DAYS):
        raise ValueError(f"Поездку можно указать не дальше чем на {TRIP_AHEAD_DAYS} дней вперёд")
    if (end - start).days > TRIP_MAX_DAYS:
        raise ValueError(f"Поездка — не длиннее {TRIP_MAX_DAYS} дней")


def free_now(user: User, at: datetime | None = None) -> bool:
    return bool(settings.extra_features and user.free_until and user.free_until > (at or utcnow()))


def extras_out(user: User) -> dict:
    """То, что видят другие: ответы на вопросы, поездка, «свободен сегодня»."""
    return {"prompts": prompts_of(user), "trip": trip_out(user), "free_today": free_now(user)}


# ---------- лайк с комментарием ----------

def comment_out(sw) -> dict | None:
    """Комментарий к лайку для «Откликов» и анкеты: что написали и на какой ответ."""
    if not sw or not sw.liked or not (sw.comment or "").strip():
        return None
    return {"text": sw.comment, "q": sw.comment_q or None, "a": sw.comment_a or None}


def their_comment(db, from_id: int, to_id: int) -> dict | None:
    from sqlalchemy import select

    from .models import Swipe

    return comment_out(db.scalar(select(Swipe).where(Swipe.from_user_id == from_id, Swipe.to_user_id == to_id)))


def comment_message(sw) -> str:
    """Текст первого сообщения в чате, когда лайк с комментарием стал взаимным."""
    head = f"💬 На ваш ответ «{sw.comment_q}»: {sw.comment_a}\n\n" if sw.comment_q else ""
    return head + sw.comment
