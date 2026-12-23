from __future__ import annotations

import json
from datetime import date, timedelta

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import feed_index, guard, push, storage
from ..onboarding import LABELS, ORDER, STEPS, step_of
from ..config import settings
from ..interests import GENDERS, INTERESTS, LOOKING_FOR, ORIENTATIONS
from ..database import get_db
from ..deps import admin_user, local_day
from ..models import ActivityDay, AnimalPost, AuthSession, Conversation, Message, SupportThread, Swipe, User, utcnow
from ..legal import TERMS_VERSION
from ..realtime import manager
from ..security import hash_password, is_valid_email, normalize_email, password_errors
from ..serializers import media_url, message_out, photo_url
from .profile import delete_user_completely

router = APIRouter(prefix="/api/admin", tags=["admin"])


def _iso(dt):
    return dt.isoformat() + "Z" if dt else None


def _feed_problem(u: User) -> str | None:
    from .feed import feed_problem

    return None if u.is_admin and not u.photo_path else feed_problem(u)


def user_row(u: User) -> dict:
    return {
        "id": u.id,
        "name": u.name,
        "age": u.years,
        "birth_date": u.birth_date.isoformat() if u.birth_date else None,
        "age_group": u.age_group,
        "city": u.city,
        "age_verified": u.age_verified,
        "age_review": u.age_review or "",
        "face_age": u.face_age,
        "face_older": u.face_older,
        "email": u.email,
        "email_verified": u.email_verified,
        "telegram_id": u.telegram_id,
        "telegram_username": u.telegram_username,
        "auth_provider": u.auth_provider,
        "photo_url": photo_url(u),
        "photo_verified": u.photo_verified,
        "verify_skipped": bool(u.verify_skipped) and not u.photo_verified and u.age_group == "adult",
        "hidden": bool(u.hidden),
        "gender_label": GENDERS.get(u.gender or ""),
        "orientation_label": ORIENTATIONS.get(u.orientation or ""),
        "show_identity": u.show_identity,
        "show_orientation": u.show_orientation,
        "looking_for_label": LOOKING_FOR.get(u.looking_for or ""),
        "interests": u.interests,
        "goals": u.goals,
        "created_at": _iso(u.created_at),
        "last_seen_at": _iso(u.last_seen_at),
        "feed_problem": _feed_problem(u),
        "reg_step": (step := step_of(u)) if not (u.is_admin or u.is_bot or u.is_demo) else None,
        "reg_step_label": LABELS.get(step) if not (u.is_admin or u.is_bot or u.is_demo) else None,
        "online": manager.is_online(u.id),
        "registration_ip": u.registration_ip,
        "registration_lat": u.registration_lat,
        "registration_lon": u.registration_lon,
        "consents": {"terms": _iso(u.terms_accepted_at), "terms_version": u.terms_version, "pd": _iso(u.consent_pd_at),
                     "bio": _iso(u.consent_bio_at), "sexuality": _iso(u.consent_sexuality_at), "ip": u.consent_ip},
        "is_admin": u.is_admin,
        "is_banned": u.is_banned,
        "ban_reason": u.ban_reason or "",
        "banned_at": _iso(u.banned_at),
        "is_demo": u.is_demo,
        "is_bot": u.is_bot,
    }


class BanIn(BaseModel):
    banned: bool
    reason: str = Field("", max_length=300)


class BroadcastIn(BaseModel):
    subject: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=20000)
    everyone: bool = False  # важное служебное: всем, кто писал боту, даже с выключенными уведомлениями


@router.get("/stats")
def stats(_: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..seed_pets import seed_pets

    seed_pets(db)  # первый администратор появился уже после запуска: готовые объявления добавятся при открытии панели
    day_ago = utcnow() - timedelta(days=1)
    counts: dict[str, int] = {}
    for raw in db.scalars(select(User.interests_json)):
        for item in json.loads(raw or "[]"):
            counts[item] = counts.get(item, 0) + 1
    top = sorted(counts.items(), key=lambda x: -x[1])[:10]
    return {
        "users": db.scalar(select(func.count(User.id))) or 0,
        # только настоящие люди (без ботов и гостей демо): так цифра сравнима с «Прошли до конца»
        "verified": db.scalar(select(func.count(User.id)).where(User.photo_verified.is_(True), User.is_bot.is_(False),
                                                               User.is_demo.is_(False), User.is_admin.is_(False))) or 0,
        "new_24h": db.scalar(select(func.count(User.id)).where(User.created_at >= day_ago)) or 0,
        "banned": db.scalar(select(func.count(User.id)).where(User.is_banned.is_(True))) or 0,
        "online": len(manager.connections),
        "matches": db.scalar(select(func.count(Conversation.id))) or 0,
        "messages": db.scalar(select(func.count(Message.id))) or 0,
        "pairs": _pairs_stats(db),
        "top_interests": [{"name": k, "count": v} for k, v in top],
        "audience": _audience(db),
        "deletions": _deletions(db),
        "funnel": _funnel(db),
        "feed": _feed_visibility(db),
    }


def _pairs_stats(db: Session) -> dict:
    """Пары — только цифры, без имён: сколько всего, сколько переписываются, сколько новых за период.
    Считаем пары настоящих людей (без ботов и гостей демо)."""
    from sqlalchemy.orm import aliased

    ua, ub = aliased(User), aliased(User)
    real = (select(Conversation.id, Conversation.active, Conversation.created_at)
            .join(ua, ua.id == Conversation.user_a_id).join(ub, ub.id == Conversation.user_b_id)
            .where(ua.is_bot.is_(False), ua.is_demo.is_(False), ub.is_bot.is_(False), ub.is_demo.is_(False)))
    rows = db.execute(real).all()
    ids = [r.id for r in rows]
    talking, msgs = 0, 0
    if ids:
        per = dict(db.execute(select(Message.conversation_id, func.count(Message.id))
                              .where(Message.conversation_id.in_(ids)).group_by(Message.conversation_id)).all())
        talking = sum(1 for n in per.values() if n)
        msgs = sum(per.values())
    now = utcnow()
    since = lambda days: sum(1 for r in rows if r.created_at and r.created_at >= now - timedelta(days=days))  # noqa: E731
    total = len(rows)
    return {
        "total": total,
        "active": sum(1 for r in rows if r.active),
        "talking": talking,
        "silent": total - talking,
        "new_24h": since(1),
        "new_7d": since(7),
        "new_30d": since(30),
        "avg_messages": round(msgs / talking, 1) if talking else 0,
    }


def _feed_visibility(db: Session) -> dict:
    """Кого видно в ленте и почему остальных — нет. Только настоящие люди, без администрации без анкеты."""
    from .feed import feed_problem

    people = db.scalars(select(User).where(User.is_bot.is_(False), User.is_demo.is_(False))).all()
    reasons: dict[str, int] = {}
    visible = {"adult": 0, "teen": 0}
    for u in people:
        if u.is_admin and not u.photo_path:
            continue
        why = feed_problem(u)
        if why:
            reasons[why] = reasons.get(why, 0) + 1
        elif u.age_group in visible:
            visible[u.age_group] += 1
    return {"visible": visible, "hidden": dict(sorted(reasons.items(), key=lambda kv: -kv[1]))}


def _funnel(db: Session) -> dict:
    """Воронка регистрации: где люди останавливаются. Без админов, ботов, демо и заблокированных."""
    people = db.scalars(select(User).where(User.is_bot.is_(False), User.is_demo.is_(False), User.is_admin.is_(False),
                                           User.is_banned.is_(False))).all()
    stuck = {code: 0 for code, _ in STEPS}
    for u in people:
        stuck[step_of(u)] += 1
    total = len(people)
    rows, left = [], total
    for code, label in STEPS:
        # «дошли до шага» — все, кто сейчас на нём или дальше
        rows.append({"step": code, "label": label, "stuck": stuck[code], "reached": left,
                     "reached_pct": round(100 * left / total) if total else 0})
        left -= stuck[code]
    return {"total": total, "done": stuck["done"], "steps": rows}


def _deletions(db: Session) -> dict:
    """Сколько анкет удалили — без имён: «Ушедший №1» и т. д."""
    from ..models import AccountDeletion

    now = utcnow()
    since = lambda days: db.scalar(select(func.count(AccountDeletion.id)).where(  # noqa: E731
        AccountDeletion.deleted_at >= now - timedelta(days=days), AccountDeletion.by == "self")) or 0
    rows = db.scalars(select(AccountDeletion).order_by(AccountDeletion.id.desc()).limit(30)).all()
    return {
        "self_total": db.scalar(select(func.count(AccountDeletion.id)).where(AccountDeletion.by == "self")) or 0,
        "admin_total": db.scalar(select(func.count(AccountDeletion.id)).where(AccountDeletion.by == "admin")) or 0,
        "today": db.scalar(select(func.count(AccountDeletion.id)).where(
            AccountDeletion.deleted_at >= now - timedelta(days=1), AccountDeletion.by == "self")) or 0,
        "week": since(7), "month": since(30),
        "recent": [{"n": r.id, "deleted_at": _iso(r.deleted_at), "days": r.days_in_app, "age_group": r.age_group,
                    "provider": r.provider, "by": r.by} for r in rows],
    }


def _audience(db: Session) -> dict:
    """Сколько настоящих людей (без ботов и гостей демо) зарегистрировано, в сети и заходило за периоды."""
    real = (User.is_bot.is_(False), User.is_demo.is_(False))
    today = local_day(utcnow())
    real_ids = select(User.id).where(*real)
    online_ids = [uid for uid in list(manager.connections) if manager.is_online(uid)]
    out = {
        "registered": db.scalar(select(func.count(User.id)).where(*real)) or 0,
        "online": db.scalar(select(func.count(User.id)).where(User.id.in_(online_ids), *real)) or 0 if online_ids else 0,
        "periods": [],
    }
    for key, label, days in (("day", "Сегодня", 1), ("week", "За 7 дней", 7), ("month", "За 30 дней", 30)):
        since = today - timedelta(days=days - 1)
        act = select(ActivityDay).where(ActivityDay.day >= since, ActivityDay.user_id.in_(real_ids)).subquery()
        out["periods"].append({
            "key": key, "label": label,
            "unique": db.scalar(select(func.count(func.distinct(act.c.user_id)))) or 0,
            "visits": db.scalar(select(func.coalesce(func.sum(act.c.visits), 0))) or 0,
            "new": db.scalar(select(func.count(User.id)).where(*real, User.created_at >= utcnow() - timedelta(days=days))) or 0,
        })
    return out


def _years_ago(n: int):
    from datetime import date

    today = date.today()
    try:
        return today.replace(year=today.year - n)
    except ValueError:  # 29 февраля
        return today.replace(year=today.year - n, day=28)


def _age_cond(age: str):
    """adult — 18+, teen — 14–17 (по дате рождения). Без даты рождения — ни туда, ни туда."""
    if age == "adult":
        return User.birth_date <= _years_ago(18)
    if age == "teen":
        return (User.birth_date > _years_ago(18)) & (User.birth_date <= _years_ago(14))
    if age == "none":
        return User.birth_date.is_(None)
    if age == "review":
        return User.age_review == "pending"
    return None


@router.get("/users")
def users(q: str = "", interest: str = "", kind: str = "people", step: str = "", age: str = "", page: int = 1, per_page: int = 30,
          _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """kind: people — настоящие люди, bots — боты демо-версии (общие для всех гостей), guests — демо-гости."""
    kinds = {
        "people": (User.is_bot.is_(False), User.is_demo.is_(False)),
        "bots": (User.is_bot.is_(True),),
        "guests": (User.is_demo.is_(True),),
    }
    counts = {k: db.scalar(select(func.count(User.id)).where(*conds)) or 0 for k, conds in kinds.items()}
    base = kinds.get(kind, kinds["people"])
    # взрослые и подростки — отдельно (считаем среди выбранного вида: обычно «Люди»)
    ages = {k: db.scalar(select(func.count(User.id)).where(*base, _age_cond(k))) or 0 for k in ("adult", "teen", "none", "review")}
    query = select(User).where(*base)
    if (cond := _age_cond(age)) is not None:
        query = query.where(cond)
    if q:
        like = f"%{q.strip().lower()}%"
        conds = [func.lower(User.name).like(like), func.lower(User.email).like(like), func.lower(User.telegram_username).like(like)]
        if q.strip().isdigit():
            conds.append(User.id == int(q.strip()))
        query = query.where(or_(*conds))
    if interest in INTERESTS:
        query = query.where(User.interests_json.like(f'%"{interest}"%'))
    per_page = max(1, min(per_page, 100))
    if step in ORDER or step == "verified":
        # шаг регистрации считается по нескольким полям — фильтруем здесь (анкет немного).
        # done — полностью прошли регистрацию (видят ленту), verified — из них ещё и подтвердили фото камерой
        def fits(u):
            return step_of(u) == "done" and u.photo_verified if step == "verified" else step_of(u) == step

        everyone_ = [u for u in db.scalars(query.where(User.is_admin.is_(False)).order_by(User.id.desc())).unique().all() if fits(u)]
        total = len(everyone_)
        rows = everyone_[(max(page, 1) - 1) * per_page:max(page, 1) * per_page]
    else:
        total = db.scalar(select(func.count()).select_from(query.subquery())) or 0
        rows = db.scalars(query.order_by(User.id.desc()).offset((max(page, 1) - 1) * per_page).limit(per_page)).unique().all()
    return {"total": total, "page": page, "per_page": per_page, "counts": counts, "ages": ages, "items": [user_row(u) for u in rows]}


def _get_user(db: Session, user_id: int) -> User:
    u = db.get(User, user_id)
    if not u:
        raise HTTPException(404, "Пользователь не найден")
    return u


@router.get("/users/{user_id}")
def user_detail(user_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    u = _get_user(db, user_id)
    convs = db.scalars(
        select(Conversation).where(or_(Conversation.user_a_id == u.id, Conversation.user_b_id == u.id))
    ).unique().all()
    sessions = db.scalars(select(AuthSession).where(AuthSession.user_id == u.id).order_by(AuthSession.id.desc()).limit(20)).all()
    return {
        **user_row(u),
        "bio": u.bio,
        "selfie_url": f"/media/{u.selfie_path}" if u.selfie_path else None,
        "gallery": [media_url(p.path) for p in u.photos],
        "gallery_items": [{"id": p.id, "url": media_url(p.path)} for p in u.photos],
        "profile": {"gender": u.gender, "orientation": u.orientation, "show_identity": u.show_identity,
                    "show_orientation": u.show_orientation, "looking_for": u.looking_for, "height_cm": u.height_cm,
                    "weight_kg": u.weight_kg, "zodiac": u.zodiac, "max_distance_km": u.max_distance_km,
                    "consent_sexuality": bool(u.consent_sexuality_at)},
        "face_score": u.face_score,
        "photo_verified_at": _iso(u.photo_verified_at),
        "registration_user_agent": u.registration_user_agent,
        "lat": u.lat,
        "lon": u.lon,
        "location_updated_at": _iso(u.location_updated_at),
        "likes_given": db.scalar(select(func.count(Swipe.id)).where(Swipe.from_user_id == u.id, Swipe.liked.is_(True))) or 0,
        "likes_received": db.scalar(select(func.count(Swipe.id)).where(Swipe.to_user_id == u.id, Swipe.liked.is_(True))) or 0,
        "sessions": [{"ip": s.ip, "created_at": _iso(s.created_at)} for s in sessions],
        "pairs_count": len(convs),
        "conversations": [_conv_row(db, c) for c in convs] if settings.admin_read_chats else [],
    }


def _conv_row(db: Session, c: Conversation) -> dict:
    return {
        "id": c.id,
        "active": c.active,
        "users": [{"id": x.id, "name": x.name, "photo_url": photo_url(x)} for x in (c.user_a, c.user_b)],
        "messages": db.scalar(select(func.count(Message.id)).where(Message.conversation_id == c.id)) or 0,
        "last_message_at": _iso(c.last_message_at),
        "created_at": _iso(c.created_at),
    }


@router.post("/users/{user_id}/ban")
def ban(user_id: int, data: BanIn, admin: User = Depends(admin_user), db: Session = Depends(get_db)):
    u = _get_user(db, user_id)
    if u.id == admin.id:
        raise HTTPException(400, "Нельзя заблокировать себя")
    db.commit()
    if data.banned:
        guard.ban_user(u.id, data.reason.strip() or "заблокирован администратором")
    else:
        guard.unban_user(u.id)
    db.refresh(u)
    return user_row(u)


class AdminProfileIn(BaseModel):
    """Что администрация может поменять в анкете. Согласия за человека дать нельзя: их полей здесь нет."""
    name: str | None = Field(None, max_length=64)
    bio: str | None = Field(None, max_length=500)
    gender: str | None = None
    orientation: str | None = None  # "" — убрать
    show_identity: bool | None = None
    show_orientation: bool | None = None
    height_cm: int | None = Field(None, ge=0, le=260)
    weight_kg: int | None = Field(None, ge=0, le=300)
    zodiac: str | None = None
    looking_for: str | None = None
    interests: list[str] | None = None
    goals: list[str] | None = None
    max_distance_km: int | None = None


@router.put("/users/{user_id}/profile")
def edit_profile(user_id: int, data: AdminProfileIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from .profile import ProfileIn, apply_profile

    u = _get_user(db, user_id)
    apply_profile(db, u, ProfileIn(**data.model_dump(exclude_none=True)))
    return user_detail(user_id, _, db)


@router.post("/users/{user_id}/photo")
def replace_photo(user_id: int, file: UploadFile = File(...), keep_verified: bool = Form(False),
                  _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Заменить главное фото. По умолчанию проверка сбрасывается: человек снова пройдёт сканер."""
    u = _get_user(db, user_id)
    rel = storage.save_image(storage.read_limited(file, settings.max_image_mb), "photos")
    storage.delete_file(u.photo_path)
    u.photo_path = rel
    if not keep_verified:
        u.photo_verified, u.photo_verified_at, u.face_score = False, None, None
    db.commit()
    feed_index.invalidate()
    return user_detail(user_id, _, db)


@router.delete("/users/{user_id}/photo")
def remove_photo(user_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Удалить главное фото (например, чужое или неприличное): анкета скрывается, пока человек не загрузит новое."""
    u = _get_user(db, user_id)
    storage.delete_file(u.photo_path)
    u.photo_path, u.photo_verified, u.photo_verified_at, u.face_score = None, False, None, None
    db.commit()
    feed_index.invalidate()
    return user_detail(user_id, _, db)


@router.post("/users/{user_id}/photos")
def add_gallery_photo(user_id: int, file: UploadFile = File(...), _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import UserPhoto
    from .profile import MAX_GALLERY

    u = _get_user(db, user_id)
    if len(u.photos) >= MAX_GALLERY:
        raise HTTPException(400, f"Можно добавить не больше {MAX_GALLERY} фото")
    u.photos.append(UserPhoto(path=storage.save_image(storage.read_limited(file, settings.max_image_mb), "gallery")))
    db.commit()
    return user_detail(user_id, _, db)


@router.delete("/users/{user_id}/photos/{photo_id}")
def remove_gallery_photo(user_id: int, photo_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    u = _get_user(db, user_id)
    photo = next((p for p in u.photos if p.id == photo_id), None)
    if not photo:
        raise HTTPException(404, "Фото не найдено")
    storage.delete_file(photo.path)
    u.photos.remove(photo)
    db.commit()
    return user_detail(user_id, _, db)


@router.post("/users/{user_id}/verify-photo")
def verify_photo_manually(user_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Подтвердить фото вручную: например, сканер ошибся, а по кадрам видно, что это тот же человек."""
    u = _get_user(db, user_id)
    if not u.photo_path:
        raise HTTPException(400, "Сначала нужно фото анкеты")
    u.photo_verified, u.photo_verified_at = True, utcnow()
    if u.age_review == "pending":  # админ посмотрел кадры и подтвердил — значит, и возраст тоже
        u.age_review = "cleared"
    db.commit()
    feed_index.invalidate()
    return user_detail(user_id, _, db)


class AgeReviewIn(BaseModel):
    decision: str  # clear — это подросток, пускаем; reject — взрослый, блокируем


@router.post("/users/{user_id}/age-review")
def age_review(user_id: int, data: AgeReviewIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Ручная проверка возраста: лицо подростковой анкеты показалось сканеру взрослым."""
    u = _get_user(db, user_id)
    if data.decision == "clear":
        u.age_review = "cleared"
        if u.photo_path:
            u.photo_verified, u.photo_verified_at = True, utcnow()
    elif data.decision == "reject":
        u.age_review, u.is_banned = "rejected", True
    else:
        raise HTTPException(400, "Неизвестное решение")
    db.commit()
    feed_index.invalidate()
    return user_detail(user_id, _, db)


@router.post("/users/{user_id}/reset-verification")
def reset_verification(user_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    u = _get_user(db, user_id)
    u.photo_verified = False
    u.photo_verified_at = None
    db.commit()
    feed_index.invalidate()
    return user_row(u)


@router.delete("/users/{user_id}")
def remove_user(user_id: int, admin: User = Depends(admin_user), db: Session = Depends(get_db)):
    u = _get_user(db, user_id)
    if u.id == admin.id:
        raise HTTPException(400, "Свою анкету удаляйте из настроек профиля")
    delete_user_completely(db, u, by="admin")
    return {"status": "deleted"}


CHATS_HIDDEN = "Просмотр переписок в админ-панели отключён"


@router.get("/conversations")
def conversations(user_id: int | None = None, page: int = 1, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    if not settings.admin_read_chats:
        raise HTTPException(403, CHATS_HIDDEN)
    q = select(Conversation)
    if user_id:
        q = q.where(or_(Conversation.user_a_id == user_id, Conversation.user_b_id == user_id))
    rows = db.scalars(
        q.order_by(Conversation.last_message_at.desc().nulls_last(), Conversation.id.desc()).offset((max(page, 1) - 1) * 50).limit(50)
    ).unique().all()
    return [_conv_row(db, c) for c in rows]


@router.get("/privacy")
def privacy(_: User = Depends(admin_user)):
    """Что администрации сейчас разрешено видеть."""
    return {"read_chats": settings.admin_read_chats}


@router.get("/conversations/{conv_id}")
def conversation_messages(conv_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    if not settings.admin_read_chats:
        raise HTTPException(403, CHATS_HIDDEN)
    c = db.get(Conversation, conv_id)
    if not c:
        raise HTTPException(404, "Чат не найден")
    msgs = db.scalars(select(Message).where(Message.conversation_id == c.id).order_by(Message.id)).all()
    return {**_conv_row(db, c), "items": [message_out(m) for m in msgs]}


@router.get("/broadcast/audience")
def broadcast_audience(_: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Сколько человек получит рассылку: подписанные (уведомления включены) и все, кто заходил в бота."""
    from ..broadcasts import quiet_chats

    everyone = _bc_audience(db, True)
    return {"subscribed": len(_bc_audience(db, False)), "everyone": len(everyone), "muted": len(everyone & quiet_chats(db)),
            "ads": len(_bc_audience(db, True, "ads"))}


class CommunityIn(BaseModel):
    pin: bool = False


@router.get("/community")
def community_info(_: User = Depends(admin_user)):
    """Настроено ли сообщество COFI в Telegram (для кнопки в админке)."""
    return {"chat_id": settings.telegram_community_chat_id or None, "topic_id": settings.telegram_community_topic_id or None,
            "bot": push.enabled()}


@router.post("/community/post")
def community_post(data: CommunityIn, _: User = Depends(admin_user)):
    """Опубликовать карточку COFI (кнопки: мини-приложение, бот, сайт) в теме сообщества и по желанию закрепить."""
    from .. import telegram_bot

    if not push.enabled():
        raise HTTPException(503, "Telegram-бот не настроен: укажите TELEGRAM_BOT_TOKEN в .env")
    try:
        mid = telegram_bot.post_community_card(pin=data.pin)
    except RuntimeError as ex:
        raise HTTPException(422, str(ex)) from None
    except Exception as ex:  # noqa: BLE001
        raise HTTPException(502, f"Telegram не принял сообщение: {ex}. Бот должен быть участником группы, для закрепа — администратором") from None
    return {"status": "ok", "message_id": mid}


@router.post("/broadcast")
def broadcast(background: BackgroundTasks, subject: str = Form(..., min_length=1, max_length=200),
              body: str = Form(..., min_length=1, max_length=3900), everyone: bool = Form(False),
              pin: bool = Form(False), newcomers: bool = Form(False), only_new: bool = Form(False), loud: bool = Form(False),
              kind: str = Form("news"), advertiser: str = Form("", max_length=300),
              link: str = Form("", max_length=500), button: str = Form("Перейти", max_length=40),
              image: UploadFile | None = File(None), video: UploadFile | None = File(None),
              _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Новость через Telegram-бота: картинка (если есть) и текст — одним сообщением.
    Кто выключил уведомления в COFI, получает беззвучно, если не отмечено «со звуком всем» (loud)."""
    from .. import broadcasts
    from ..models import Broadcast

    if not push.enabled():
        raise HTTPException(503, "Telegram-бот не настроен: укажите TELEGRAM_BOT_TOKEN в .env")
    data = BroadcastIn(subject=subject, body=body, everyone=everyone)
    link = _check_link(link)
    has_video = video is not None and bool(video.filename)
    if has_video and image is not None and image.filename:
        raise HTTPException(422, "Выберите что-то одно: картинку или видео")
    image_name = _save_broadcast_image(image) if image is not None and image.filename else None
    video_name = _save_broadcast_video(video) if has_video else None
    kind = "ads" if kind == "ads" else "news"
    if kind == "ads":
        newcomers = only_new = False  # реклама не уходит автоматически новичкам: среди них могут быть подростки
    chats = _bc_audience(db, data.everyone, kind)
    if newcomers and only_new:
        chats = set()  # сейчас никому: пост только для новых пользователей
    if newcomers:  # «для новых» может быть только один пост — прежний перестаёт рассылаться новичкам
        db.execute(Broadcast.__table__.update().values(newcomers=False))
    b = Broadcast(subject=data.subject.strip(), body=data.body.strip(), image_name=image_name, video_name=video_name, everyone=data.everyone,
                  recipients=len(chats), pin=pin or newcomers, newcomers=newcomers, loud=loud, kind=kind,
                  advertiser=advertiser.strip() if kind == "ads" else "", link=link, button=button.strip() or "Перейти",
                  status="sending" if chats else "sent")
    db.add(b)
    db.commit()
    background.add_task(broadcasts.send, b.id, sorted(chats))
    return {"status": "queued", "recipients": len(chats), "id": b.id}


BROADCAST_VIDEO_MB = 20  # Telegram скачивает видео по ссылке только до 20 МБ


def _save_broadcast_video(video: UploadFile) -> str:
    """Видео рассылки → MP4 (H.264 + AAC, до 1080p), который играет в Telegram на любом телефоне. Не больше 20 МБ."""
    import shutil
    import subprocess
    import uuid

    if not storage.media_type(video.content_type, video.filename).startswith("video/"):
        raise HTTPException(415, "Это не видео. Выберите файл MP4 или MOV")
    rel = storage.save_media_stream(video, "broadcast", "video", 200)
    src = settings.media_dir / rel
    name = f"{uuid.uuid4().hex}.mp4"
    dst = settings.media_dir / "broadcast" / name
    ffmpeg = shutil.which("ffmpeg")
    try:
        if not ffmpeg:
            raise HTTPException(503, "На сервере нет ffmpeg — видео не подготовить")
        info = storage._probe(src)
        dur = float((info.get("format") or {}).get("duration") or 0)
        if not storage._stream(info, "video"):
            raise HTTPException(415, "В файле нет видео")
        # битрейт так, чтобы файл точно уложился в 20 МБ (с запасом), но не выше 4 Мбит/с
        kbps = int(min(4000, max(600, (BROADCAST_VIDEO_MB * 8 * 1000 * 0.9) / max(dur, 1) - 128)))
        args = storage._h264_args(1920, crf=23, preset="faster", fps=storage._fps(info), hdr=storage._is_hdr(info), maxrate=f"{kbps}k")
        try:
            subprocess.run([ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-i", str(src), *args, str(dst)],
                           check=True, timeout=1800, capture_output=True)
        except (subprocess.SubprocessError, OSError) as exc:
            dst.unlink(missing_ok=True)
            raise HTTPException(422, "Не получилось обработать видео. Попробуйте другой файл") from exc
        if dst.stat().st_size > BROADCAST_VIDEO_MB * 1024 * 1024:
            dst.unlink(missing_ok=True)
            raise HTTPException(413, f"Видео слишком длинное: после сжатия больше {BROADCAST_VIDEO_MB} МБ. Обрежьте его покороче")
        return name
    finally:
        src.unlink(missing_ok=True)


def _save_broadcast_image(image: UploadFile) -> str:
    """Пересохраняем в JPEG (поворот по EXIF, без метаданных — в том числе координат съёмки, не больше 1600 px)."""
    import io
    import uuid

    from PIL import Image, ImageOps, UnidentifiedImageError

    raw = storage.read_limited(image, settings.max_image_mb)
    try:
        pic = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB")
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(400, "Это не картинка") from exc
    pic.thumbnail((1600, 1600))
    name = f"{uuid.uuid4().hex}.jpg"
    folder = settings.media_dir / "broadcast"
    folder.mkdir(parents=True, exist_ok=True)
    pic.save(folder / name, "JPEG", quality=88)
    return name


def _bc_audience(db: Session, everyone: bool, kind: str = "news") -> set[int]:
    """Кому уходит рассылка: с подключённым Telegram (и уведомлениями), а служебная — всем, кто писал боту.
    Реклама — всем, кто писал боту, кроме тех, кто в COFI младше 18 (их возраст известен по дате рождения).
    Возраст по Telegram (если человек открыл дату рождения) проверяется ещё раз при отправке."""
    if kind == "ads":
        everyone = True
    q = select(User.telegram_id).where(User.telegram_id.is_not(None), User.is_banned.is_(False), User.is_bot.is_(False))
    if not everyone:
        q = q.where(User.tg_notifications.is_(True))
    chats = set(db.scalars(q).all())
    if everyone:
        # и те, кто писал боту без аккаунта (личные чаты — положительные id; группы не трогаем)
        from ..models import TelegramContact

        banned = set(db.scalars(select(User.telegram_id).where(User.is_banned.is_(True), User.telegram_id.is_not(None))))
        chats |= {c for c in db.scalars(select(TelegramContact.chat_id)) if c and c > 0 and c not in banned}
    if kind == "ads":
        teens = set(db.scalars(select(User.telegram_id).where(User.telegram_id.is_not(None), User.birth_date.is_not(None),
                                                              User.birth_date > _years_ago(18))))
        chats -= teens
    return chats


def _broadcast_out(b, db: Session | None = None) -> dict:
    from ..broadcasts import image_url, reasons_summary, resend_targets

    # дослать можно разосланному всем посту (не «только новым», где получателей не было)
    missing = len(resend_targets(b, _bc_audience(db, b.everyone, b.kind))) if db is not None and b.status == "sent" and b.recipients else 0
    return {"reasons": reasons_summary(b), "missing": missing, "loud": b.loud, "kind": b.kind, "advertiser": b.advertiser, "link": b.link or "", "button": b.button or "Перейти", "id": b.id, "subject": b.subject, "body": b.body, "everyone": b.everyone, "status": b.status,
            "pin": b.pin, "newcomers": b.newcomers,
            "recipients": b.recipients, "sent": b.sent, "failed": b.failed,
            "image_url": f"/pub/broadcast/{b.image_name}" if b.image_name else None, "public_image": image_url(b),
            "video_url": f"/pub/broadcast/{b.video_name}" if b.video_name else None,
            "created_at": _iso(b.created_at), "edited_at": _iso(b.edited_at),
            "can_delete": b.status == "sent" and (utcnow() - b.created_at).total_seconds() < 47 * 3600}


@router.get("/broadcasts")
def broadcasts_list(_: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import Broadcast

    return [_broadcast_out(b, db) for b in db.scalars(select(Broadcast).order_by(Broadcast.id.desc()).limit(30))]


class BroadcastEdit(BaseModel):
    subject: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=3900)


@router.patch("/broadcasts/{bid}")
def broadcast_edit(bid: int, data: BroadcastEdit, background: BackgroundTasks, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Изменить текст уже отправленной рассылки — у всех получателей."""
    from .. import broadcasts
    from ..models import Broadcast

    b = db.get(Broadcast, bid)
    if not b or b.status != "sent":
        raise HTTPException(404, "Рассылка не найдена или ещё отправляется")
    b.subject, b.body = data.subject.strip(), data.body.strip()
    db.commit()
    background.add_task(broadcasts.edit, b.id)
    return _broadcast_out(b)


@router.post("/broadcasts/{bid}/edit")
def broadcast_edit_full(bid: int, background: BackgroundTasks, subject: str = Form(..., min_length=1, max_length=200),
                        body: str = Form(..., min_length=1, max_length=3900), remove_image: bool = Form(False),
                        link: str | None = Form(None, max_length=500), button: str | None = Form(None, max_length=40),
                        image: UploadFile | None = File(None), _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Изменить текст и картинку (заменить, добавить или убрать) у всех получателей."""
    from .. import broadcasts
    from ..models import Broadcast

    b = db.get(Broadcast, bid)
    if not b or b.status != "sent":
        raise HTTPException(404, "Рассылка не найдена или ещё отправляется")
    data = BroadcastEdit(subject=subject, body=body)
    if b.video_name:
        if image is not None and image.filename:
            raise HTTPException(422, "У рассылки с видео картинку не поменять. Удалите её и отправьте новую")
        import json as _json

        from ..broadcasts import CAPTION_MAX, compose

        text = compose(data.subject, data.body, b.advertiser if b.kind == "ads" else None)
        if not _json.loads(b.extra_mids or "{}") and len(text) > CAPTION_MAX:
            raise HTTPException(422, f"Текст под видео — до {CAPTION_MAX} символов вместе с заголовком. Сократите его")
    if image is not None and image.filename:
        b.image_name = _save_broadcast_image(image)  # новое имя файла — Telegram скачает новую картинку
    elif remove_image:
        b.image_name = None
    if link is not None:  # кнопка-ссылка: поменять, добавить или убрать (пустая ссылка)
        b.link = _check_link(link)
    if button is not None:
        b.button = button.strip() or "Перейти"
    b.subject, b.body = data.subject.strip(), data.body.strip()
    db.commit()
    background.add_task(broadcasts.edit, b.id)
    return _broadcast_out(b)


@router.post("/broadcasts/{bid}/resend")
def broadcast_resend(bid: int, background: BackgroundTasks, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Дослать тем, кому не дошло (без повторов у тех, кому уже пришло, и без заблокировавших бота)."""
    from .. import broadcasts
    from ..models import Broadcast

    b = db.get(Broadcast, bid)
    if not b or b.status != "sent" or not b.recipients:
        raise HTTPException(404, "Рассылка не найдена")
    chats = broadcasts.resend_targets(b, _bc_audience(db, b.everyone, b.kind))
    if not chats:
        return {"status": "nothing", "recipients": 0}
    b.status = "sending"
    b.recipients = max(b.recipients, b.sent + len(chats))
    db.commit()
    background.add_task(broadcasts.send, b.id, chats)
    return {"status": "queued", "recipients": len(chats)}


class NewcomersIn(BaseModel):
    on: bool


@router.post("/broadcasts/{bid}/newcomers")
def broadcast_newcomers(bid: int, data: NewcomersIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Сделать пост закреплённым «для новых пользователей» (или выключить). Такой пост только один."""
    from ..models import Broadcast

    b = db.get(Broadcast, bid)
    if not b or b.status != "sent":
        raise HTTPException(404, "Рассылка не найдена")
    if data.on:
        db.execute(Broadcast.__table__.update().values(newcomers=False))
    b.newcomers = data.on
    if data.on:
        b.pin = True
    db.commit()
    return _broadcast_out(b)


@router.delete("/broadcasts/{bid}")
def broadcast_delete(bid: int, background: BackgroundTasks, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Удалить рассылку у всех (Telegram позволяет в течение 48 часов после отправки)."""
    from .. import broadcasts
    from ..models import Broadcast

    b = db.get(Broadcast, bid)
    if not b or b.status != "sent":
        raise HTTPException(404, "Рассылка не найдена")
    if (utcnow() - b.created_at).total_seconds() >= 47 * 3600:
        raise HTTPException(409, "Удалить можно только в течение 48 часов после отправки — так ограничивает Telegram. Изменить текст можно")
    background.add_task(broadcasts.delete, b.id)
    return {"status": "deleting"}


# ---------- Возраст ----------

class BirthIn(BaseModel):
    birth_date: date
    verified: bool = True


class AdminIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    email: str = ""
    password: str = ""
    telegram: str = ""  # @username или числовой id: если человек уже входил через Telegram


@router.post("/admins")
def add_admin(data: AdminIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Администратор без анкеты: только имя и значок «Администрация». Вход по почте и паролю или через Telegram."""
    tg = data.telegram.strip().lstrip("@")
    if tg:
        user = db.scalar(select(User).where(or_(func.lower(User.telegram_username) == tg.lower(),
                                                User.telegram_id == (int(tg) if tg.isdigit() else -1))))
        if not user:
            raise HTTPException(404, "Такой человек ещё не входил в COFI через Telegram. Пусть откроет бота и войдёт, потом повторите")
    else:
        email = normalize_email(data.email)
        if not is_valid_email(email):
            raise HTTPException(422, "Укажите почту или Telegram")
        if errors := password_errors(data.password):
            raise HTTPException(422, "; ".join(errors))
        user = db.scalar(select(User).where(User.email == email))
        if not user:
            user = User(email=email, auth_provider="email")
            db.add(user)
        user.password_hash = hash_password(data.password)
        user.email_verified = True
    user.name = data.name.strip()
    user.is_admin = True
    user.terms_accepted_at, user.terms_version = utcnow(), TERMS_VERSION
    db.commit()
    return user_row(user)


@router.post("/users/{user_id}/birth-date")
def set_birth_date(user_id: int, data: BirthIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Исправить дату рождения по обращению в поддержку и отметить, что возраст проверен по документу."""
    from ..ages import MIN_AGE, years_between

    u = _get_user(db, user_id)
    years = years_between(data.birth_date)
    if years < MIN_AGE or years > 100:
        raise HTTPException(422, f"Проверьте дату: получается {years} лет. COFI доступен с {MIN_AGE} лет")
    u.birth_date = data.birth_date
    u.age = years_between(data.birth_date)
    u.age_verified = data.verified
    db.commit()
    feed_index.invalidate()
    return user_row(u)


# ---------- Поддержка и реклама ----------

@router.get("/support")
def support_threads(topic: str = "", status: str = "", _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from .support import _thread_out

    q = select(SupportThread)
    if topic in ("support", "ads"):
        q = q.where(SupportThread.topic == topic)
    from .support import ACTIVE, DONE, STATUSES

    if status == "active":
        q = q.where(SupportThread.status.in_(("open", "in_work")))
    elif status == "done":
        q = q.where(SupportThread.status.in_(DONE))
    elif status == "talking":
        q = q.where(SupportThread.status.in_(ACTIVE))
    elif status in STATUSES:
        q = q.where(SupportThread.status == status)
    rows = db.scalars(q.order_by(SupportThread.updated_at.desc()).limit(300)).unique().all()
    out = []
    for t in rows:
        item = _thread_out(t, db)
        item["last"] = item["messages"][-1] if item["messages"] else None
        item.pop("messages")
        out.append(item)
    return out


@router.get("/support/{thread_id}")
def support_thread(thread_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from .support import _thread_out

    t = db.get(SupportThread, thread_id)
    if not t:
        raise HTTPException(404, "Обращение не найдено")
    return _thread_out(t, db)


class StaffReply(BaseModel):
    text: str = Field(min_length=1, max_length=4000)


@router.post("/support/{thread_id}/reply")
def support_reply(thread_id: int, data: StaffReply, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from .support import _add, msg_out

    t = db.get(SupportThread, thread_id)
    if not t:
        raise HTTPException(404, "Обращение не найдено")
    return msg_out(_add(db, t, "staff", data.text.strip()))


class StatusIn(BaseModel):
    status: str


@router.post("/support/{thread_id}/status")
def support_status(thread_id: int, data: StatusIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    t = db.get(SupportThread, thread_id)
    from .support import STATUSES

    if not t or data.status not in STATUSES:
        raise HTTPException(404, "Обращение не найдено")
    t.status = data.status
    db.commit()
    return {"status": t.status}


# ---------- Животные ----------

@router.get("/animals")
def animals(_: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import HelpRequest
    from .animals import CATEGORIES

    rows = db.scalars(select(AnimalPost).order_by(AnimalPost.id.desc()).limit(200)).unique().all()
    return [{
        "id": p.id, "category": CATEGORIES.get(p.category, p.category), "name": p.name, "contact": p.contact,
        "author": {"id": p.author.id, "name": p.author.name}, "active": p.active,
        "fundraising_open": p.fundraising_open if p.category == "charity" else None,
        "photos": [media_url(x) for x in p.photos], "created_at": _iso(p.created_at),
        "requests": db.scalar(select(func.count(HelpRequest.id)).where(HelpRequest.post_id == p.id)) or 0,
    } for p in rows]


@router.get("/help-requests")
def help_requests(status: str = "", _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Заявки «Хочу помочь», отправленные через приложение: кто, по какому объявлению, контакт и сообщение."""
    from ..models import HelpRequest
    from .animals import CATEGORIES

    q = select(HelpRequest).order_by(HelpRequest.id.desc()).limit(300)
    if status in ("new", "done"):
        q = q.where(HelpRequest.status == status)
    out = []
    for r in db.scalars(q):
        post, user = db.get(AnimalPost, r.post_id), db.get(User, r.user_id)
        out.append({
            "id": r.id, "status": r.status, "message": r.message, "contact": r.contact, "delivered": r.delivered,
            "created_at": _iso(r.created_at),
            "post": {"id": post.id, "name": post.name, "category": CATEGORIES.get(post.category, post.category)} if post else None,
            "user": {"id": user.id, "name": user.name, "telegram_username": user.telegram_username, "email": user.email} if user else None,
        })
    return {"items": out, "new": db.scalar(select(func.count(HelpRequest.id)).where(HelpRequest.status == "new")) or 0}


@router.post("/help-requests/{request_id}/status")
def help_request_status(request_id: int, data: StatusIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import HelpRequest

    r = db.get(HelpRequest, request_id)
    if not r or data.status not in ("new", "done"):
        raise HTTPException(404, "Заявка не найдена")
    r.status = data.status
    db.commit()
    return {"status": r.status}


@router.delete("/animals/{post_id}")
def delete_animal(post_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from .. import storage

    p = db.get(AnimalPost, post_id)
    if not p:
        raise HTTPException(404, "Объявление не найдено")
    for x in p.photos:
        storage.delete_file(x)
    db.delete(p)
    db.commit()
    return {"status": "deleted"}



# ---------- Реклама в ленте ----------

def _feed_ad_out(a) -> dict:
    from .feed import _ad_out

    return {**_ad_out(a), "active": a.active, "views": a.views or 0, "opens": a.opens or 0, "clicks": a.clicks or 0,
            "starts_at": _iso(a.starts_at), "ends_at": _iso(a.ends_at), "created_at": _iso(a.created_at)}


def _check_link(link: str) -> str:
    link = link.strip()
    if link and not link.lower().startswith(("https://", "http://", "tg://")):
        raise HTTPException(422, "Ссылка должна начинаться с https:// (или http://, tg://)")
    return link


def _date(value: str):
    from datetime import datetime as _dt

    value = (value or "").strip()
    if not value:
        return None
    try:
        return _dt.fromisoformat(value)
    except ValueError as exc:
        raise HTTPException(422, "Дата в формате ГГГГ-ММ-ДД") from exc


@router.get("/feed-ads")
def feed_ads(_: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import FeedAd

    return [_feed_ad_out(a) for a in db.scalars(select(FeedAd).order_by(FeedAd.id.desc()))]


@router.post("/feed-ads")
def feed_ad_create(title: str = Form(..., min_length=1, max_length=120), text: str = Form("", max_length=600),
                   details: str = Form("", max_length=4000), link: str = Form("", max_length=500), button: str = Form("Перейти", max_length=40),
                   advertiser: str = Form("", max_length=300), starts: str = Form(""), ends: str = Form(""),
                   image: UploadFile | None = File(None), _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import FeedAd

    rel = storage.save_image(storage.read_limited(image, settings.max_image_mb), "ads") if image is not None and image.filename else None
    ad = FeedAd(title=title.strip(), text=text.strip(), details=details.strip(), link=_check_link(link), button=button.strip() or "Перейти",
                advertiser=advertiser.strip(), image_path=rel, starts_at=_date(starts), ends_at=_date(ends))
    db.add(ad)
    db.commit()
    return _feed_ad_out(ad)


class FeedAdActive(BaseModel):
    active: bool


@router.post("/feed-ads/{ad_id}/active")
def feed_ad_active(ad_id: int, data: FeedAdActive, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import FeedAd

    ad = db.get(FeedAd, ad_id)
    if not ad:
        raise HTTPException(404, "Реклама не найдена")
    ad.active = data.active
    db.commit()
    return _feed_ad_out(ad)


# ---------- Гостевой доступ: ссылка без регистрации, только просмотр ленты «Питомцы» ----------

def _guest_out(g) -> dict:
    base = settings.base_url.rstrip("/")
    expired = bool(g.expires_at and g.expires_at < utcnow())
    return {"id": g.id, "name": g.name, "link": f"{base}/g/{g.token}", "revoked": g.revoked, "expired": expired,
            "active": not g.revoked and not expired, "visits": g.visits or 0,
            "expires_at": _iso(g.expires_at), "last_seen_at": _iso(g.last_seen_at), "created_at": _iso(g.created_at)}


class GuestIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    days: int | None = Field(None, ge=1, le=3650)  # пусто — бессрочно, пока не отзовёте


@router.get("/guests")
def guests_list(_: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import GuestPass

    return [_guest_out(g) for g in db.scalars(select(GuestPass).order_by(GuestPass.id.desc()))]


@router.post("/guests")
def guest_create(data: GuestIn, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    import secrets

    from ..models import GuestPass

    if not data.name.strip():
        raise HTTPException(422, "Напишите, для кого ссылка")
    g = GuestPass(name=data.name.strip(), token=secrets.token_urlsafe(24),
                  expires_at=utcnow() + timedelta(days=data.days) if data.days else None)
    db.add(g)
    db.commit()
    return _guest_out(g)


class GuestActive(BaseModel):
    active: bool


@router.post("/guests/{gid}/active")
def guest_active(gid: int, data: GuestActive, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Закрыть доступ (ссылка перестаёт работать сразу, даже у того, кто уже открыл) или вернуть его."""
    from ..models import GuestPass

    g = db.get(GuestPass, gid)
    if not g:
        raise HTTPException(404, "Доступ не найден")
    g.revoked = not data.active
    db.commit()
    return _guest_out(g)


@router.delete("/guests/{gid}")
def guest_delete(gid: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import GuestPass

    g = db.get(GuestPass, gid)
    if g:
        db.delete(g)
        db.commit()
    return {"status": "ok"}


class FeedAdText(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    text: str = Field("", max_length=600)
    details: str = Field("", max_length=4000)
    advertiser: str = Field("", max_length=300)
    starts: str = ""
    ends: str = ""


@router.post("/feed-ads/{ad_id}/text")
def feed_ad_text(ad_id: int, data: FeedAdText, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Поменять заголовок, тексты, маркировку и сроки у уже созданной рекламы — статистика сохраняется."""
    from ..models import FeedAd

    ad = db.get(FeedAd, ad_id)
    if not ad:
        raise HTTPException(404, "Реклама не найдена")
    if not data.title.strip():
        raise HTTPException(422, "Нужен заголовок")
    ad.title, ad.text, ad.details = data.title.strip(), data.text.strip(), data.details.strip()
    ad.advertiser = data.advertiser.strip()
    ad.starts_at, ad.ends_at = _date(data.starts), _date(data.ends)
    db.commit()
    return _feed_ad_out(ad)


class FeedAdLink(BaseModel):
    link: str = Field("", max_length=500)
    button: str = Field("Перейти", max_length=40)


@router.post("/feed-ads/{ad_id}/link")
def feed_ad_link(ad_id: int, data: FeedAdLink, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Поменять ссылку и текст кнопки у уже созданной рекламы."""
    from ..models import FeedAd

    ad = db.get(FeedAd, ad_id)
    if not ad:
        raise HTTPException(404, "Реклама не найдена")
    ad.link = _check_link(data.link)
    ad.button = data.button.strip() or "Перейти"
    db.commit()
    return _feed_ad_out(ad)


@router.post("/feed-ads/{ad_id}/image")
def feed_ad_image(ad_id: int, remove: bool = Form(False), image: UploadFile | None = File(None),
                  _: User = Depends(admin_user), db: Session = Depends(get_db)):
    """Заменить, добавить или убрать картинку у уже созданной рекламы."""
    from ..models import FeedAd

    ad = db.get(FeedAd, ad_id)
    if not ad:
        raise HTTPException(404, "Реклама не найдена")
    old = ad.image_path
    if image is not None and image.filename:
        ad.image_path = storage.save_image(storage.read_limited(image, settings.max_image_mb), "ads")
    elif remove:
        ad.image_path = None
    else:
        raise HTTPException(422, "Выберите картинку")
    db.commit()
    if old and old != ad.image_path:
        (settings.media_dir / old).unlink(missing_ok=True)
    return _feed_ad_out(ad)


@router.delete("/feed-ads/{ad_id}")
def feed_ad_delete(ad_id: int, _: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import FeedAd

    ad = db.get(FeedAd, ad_id)
    if not ad:
        raise HTTPException(404, "Реклама не найдена")
    storage.delete_file(ad.image_path)
    db.delete(ad)
    db.commit()
    return {"status": "ok"}


# ---------- Блокировки: аккаунты и адреса (сторож — app/guard.py) ----------

class IpBanIn(BaseModel):
    ip: str = Field(..., min_length=2, max_length=64)
    reason: str = Field("", max_length=300)
    hours: int | None = Field(None, ge=1, le=24 * 365)  # None — навсегда


class UserBanIn(BaseModel):
    query: str = Field(..., min_length=1, max_length=200)  # номер анкеты, почта или @username в Telegram
    reason: str = Field("", max_length=300)


@router.get("/blocks")
def blocks(admin: User = Depends(admin_user), db: Session = Depends(get_db)):
    from ..models import IpBan

    users = db.scalars(select(User).where(User.is_banned.is_(True)).order_by(User.banned_at.desc().nulls_last(), User.id.desc()).limit(500)).all()
    ips = db.scalars(select(IpBan).order_by(IpBan.created_at.desc()).limit(500)).all()
    now = utcnow()
    return {
        "users": [{"id": u.id, "name": u.name, "email": u.email, "telegram_username": u.telegram_username, "photo_url": photo_url(u),
                   "reason": u.ban_reason or "", "banned_at": _iso(u.banned_at), "auto": (u.ban_reason or "").startswith("Автоматически")}
                  for u in users],
        "ips": [guard.ip_ban_out(r) | {"active": r.until is None or r.until > now} for r in ips],
        "events": guard.events_out(),
        "guard": guard.enabled(),
    }


@router.post("/blocks/ip")
def block_ip(data: IpBanIn, admin: User = Depends(admin_user)):
    import ipaddress

    ip = data.ip.strip()
    try:
        ipaddress.ip_address(ip)
    except ValueError:
        raise HTTPException(422, "Это не похоже на IP-адрес") from None
    row = guard.ban_ip(ip, data.reason.strip() or "заблокирован администратором", hours=data.hours)
    if not row:
        raise HTTPException(400, "Этот адрес в списке доверенных (SECURITY_ALLOW_IPS или сам сервер) — его не заблокировать")
    return row


@router.delete("/blocks/ip/{ban_id}")
def unblock_ip(ban_id: int, admin: User = Depends(admin_user)):
    if not guard.unban_ip(ban_id):
        raise HTTPException(404, "Блокировка не найдена")
    return {"ok": True}


@router.post("/blocks/user")
def block_user(data: UserBanIn, admin: User = Depends(admin_user), db: Session = Depends(get_db)):
    q = data.query.strip()
    if q.startswith("#"):
        q = q[1:]
    if q.isdigit():
        u = db.get(User, int(q))
    elif "@" in q and not q.startswith("@"):
        u = db.scalar(select(User).where(User.email == q.lower()))
    else:
        u = db.scalar(select(User).where(func.lower(User.telegram_username) == q.lstrip("@").lower()))
    if not u or u.is_bot:
        raise HTTPException(404, "Анкета не найдена: укажите номер, почту или @username в Telegram")
    if u.id == admin.id:
        raise HTTPException(400, "Нельзя заблокировать себя")
    if u.is_banned:
        raise HTTPException(409, "Эта анкета уже заблокирована")
    guard.ban_user(u.id, data.reason.strip() or "заблокирован администратором")
    return {"ok": True, "id": u.id}
