from __future__ import annotations

import json
from datetime import timedelta

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import blocks, demo, extras, feed_index, push
from ..config import settings
from ..database import get_db
from ..deps import current_user
from ..geo import GRID, haversine_km, public_distance_km, snap
from ..interests import compatible, match_score
from ..legal import TERMS_VERSION
from ..models import Conversation, Message, Notification, Swipe, User, utcnow
from ..realtime import notify
from ..serializers import media_url, photo_url, public_card

router = APIRouter(prefix="/api/feed", tags=["feed"])
notifications_router = APIRouter(prefix="/api/notifications", tags=["notifications"])


class SwipeIn(BaseModel):
    user_id: int
    like: bool
    comment: str | None = Field(None, max_length=extras.COMMENT_MAX)  # лайк с комментарием
    prompt: str | None = Field(None, max_length=200)  # вопрос анкеты, на ответ к которому лайк


def _require_access(user: User) -> None:
    if not user.is_complete:
        raise HTTPException(409, {"code": "profile_incomplete", "message": "Заполните анкету и подтвердите фото"})
    if user.terms_version != TERMS_VERSION:
        raise HTTPException(409, {"code": "terms_required", "message": "Примите Пользовательское соглашение"})
    if user.lat is None:
        raise HTTPException(409, {"code": "need_location", "message": "Разрешите доступ к геопозиции"})


CITY_KM = 40  # «в городе»: до 40 км от центра — вместе с пригородами


def visible_users():
    return select(User).where(
        or_(User.photo_verified.is_(True), User.verify_skipped.is_(True)),  # взрослый без проверки — со значком
        User.is_banned.is_(False),
        User.lat.is_not(None),
        User.birth_date.is_not(None),
        User.gender.is_not(None),
        User.name != "",
    )


def feed_problem(u: User) -> str | None:
    """Почему анкету не видно в ленте (None — видно). Те же условия, что visible_users и feed_index."""
    from ..interests import MIN_INTERESTS

    if u.is_banned:
        return "Заблокирована"
    if u.is_bot or u.is_demo:
        return "Демо-версия"
    if not u.name:
        return "Нет имени"
    if not u.birth_date:
        return "Нет даты рождения"
    if not u.gender:
        return "Не указан пол"
    if not u.photo_path:
        return "Нет фото"
    if not u.photo_ok:
        return "Фото не проверено камерой"
    if u.lat is None:
        return "Нет геопозиции"
    if len(u.interests) < MIN_INTERESTS:
        return "Меньше 3 интересов"
    if not u.goals:
        return "Не выбрано, что ищет"
    if u.hidden:
        return "Скрыл анкету"
    return None


def audience(q, user: User):
    """Демо-гости видят только ботов; реальные пользователи не видят ни ботов, ни гостей."""
    if user.is_demo:
        return q.where(User.is_bot.is_(True))
    return q.where(User.is_bot.is_(False), User.is_demo.is_(False))


@router.get("")
def get_feed(limit: int = 10, free: bool = False, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Анкеты рядом, сначала с наибольшим совпадением интересов, при равенстве — ближайшие.
    Выше — «Свободны сегодня» и те, кто скоро приедет в ваш город. free=1 — только «Свободны сегодня»."""
    _require_access(user)
    now = utcnow()
    day = now.date()
    trip_soon = day + timedelta(days=extras.TRIP_SHOW_DAYS)
    extra = settings.extra_features  # поездки и «Свободен сегодня» пока выключены
    free = free and extra
    limit = max(1, min(limit, 30))

    # анкеты второго круга (recycled_at) снова в ленте; остальные свайпнутые — нет
    swiped = set(db.scalars(select(Swipe.to_user_id).where(Swipe.from_user_id == user.id, Swipe.recycled_at.is_(None)))) | blocks.hidden_ids(db, user.id)
    liked_before = set(db.scalars(select(Swipe.to_user_id).where(Swipe.from_user_id == user.id, Swipe.recycled_at.is_not(None))))
    radius = min(user.max_distance_km or 50, settings.max_distance_km)  # не дальше 12 000 км, даже если сохранено больше
    # выбран город поиска: люди в пределах CITY_KM от его центра, расстояние на карточке — по-прежнему от себя
    by_city = user.search_lat is not None and user.search_lon is not None
    my_set, my_n, my_goals = set(user.interests), len(user.interests), set(user.goals)
    # всё о себе считаем один раз, а не для каждой из тысяч анкет
    me_id, me_demo, me_group, me_gender, me_looking = user.id, bool(user.is_demo), user.age_group, user.gender, user.looking_for
    me_slat, me_slon = snap(user.lat), snap(user.lon)
    # возраст «от и до» — только во взрослой ленте; 65 = «65 и старше»
    age_lo = (user.age_min or 18) if me_group == "adult" else 0
    age_hi = (user.age_max or 65) if me_group == "adult" and (user.age_max or 65) < 65 else 200
    max_dlat = radius / 111.0 + GRID
    if by_city:
        c_slat, c_slon = snap(user.search_lat), snap(user.search_lon)
        max_dlat = CITY_KM / 111.0 + GRID
    here_lat, here_lon = (c_slat, c_slon) if by_city else (me_slat, me_slon)  # «ваш город» для поездок
    scored = []
    for c in feed_index.candidates(db):
        if c.id == me_id or c.id in swiped or c.group != me_group:
            continue  # подростки и взрослые никогда не видят друг друга
        if (c.is_bot if me_demo else (c.is_bot or c.is_demo)) != me_demo:
            continue  # демо-гости видят только ботов, настоящие люди — только настоящих
        is_free = extra and c.free_until is not None and c.free_until > now
        if free and not is_free:
            continue
        # едет к вам: поездка ещё не кончилась, начнётся не позже чем через 30 дней, город — рядом с вами
        coming = bool(extra and c.trip and c.trip[3] >= day and c.trip[2] <= trip_soon
                      and abs(c.trip[0] - here_lat) <= CITY_KM / 111.0 + GRID
                      and haversine_km(here_lat, here_lon, c.trip[0], c.trip[1]) <= CITY_KM)
        if not coming and abs(c.slat - here_lat) > max_dlat:
            continue  # заведомо дальше радиуса — без точного расчёта
        if not compatible(me_gender, me_looking, c.gender, c.looking):
            continue
        if c.age is not None and not (age_lo <= c.age <= age_hi):
            continue
        d = max(1, round(haversine_km(me_slat, me_slon, c.slat, c.slon)))
        if not coming and ((haversine_km(c_slat, c_slon, c.slat, c.slon) > CITY_KM) if by_city else d > radius):
            continue
        # то же, что match_score, но на готовых множествах
        common = [i for i in c.interests if i in my_set]
        interest_part = len(common) / (min(my_n, len(c.interests)) or 1)
        goal_part = len(my_goals & c.goals) / (min(len(my_goals), len(c.goals)) or 1) if my_goals and c.goals else 0
        same_goal = bool(my_goals & c.goals)
        scored.append((round(100 * (0.8 * interest_part + 0.2 * goal_part)), d, common, c.id, same_goal,
                       int(is_free) + int(coming), coming))
    # Сначала те, кто ищет то же, что и вы (отношения / дружба / общение); среди них выше «Свободны сегодня»
    # и те, кто едет в ваш город; дальше группы по 10% совпадения, внутри группы — по расстоянию
    scored.sort(key=lambda x: (not x[4], -x[5], -(x[0] // 10), x[1]))
    top = scored[:limit]
    people = {u.id: u for u in db.scalars(select(User).where(User.id.in_([t[3] for t in top])))}
    skipped = 0
    if not top:  # лента кончилась — сколько анкет можно пролистать по второму кругу (пропущенные и лайкнутые без пары)
        skipped = len(_second_round(db, user))
    cards = []
    for sc, d, c, oid, _, _, coming in top:
        if oid in people:
            card = public_card(people[oid], sc, c, d)
            card["liked_before"] = oid in liked_before
            card["coming"] = coming  # приедет в ваш город (trip — куда и когда)
            cards.append(card)
    return {"total": len(scored), "skipped": skipped, "cards": cards, "ads": _feed_ads(db, user), "ad_every": AD_EVERY}


AD_EVERY = 10  # рекламная карточка после каждых 10 анкет


def _ad_out(a) -> dict:
    return {"id": a.id, "title": a.title, "text": a.text, "details": a.details or "", "image_url": media_url(a.image_path) if a.image_path else None,
            "link": a.link, "button": a.button or "Подробнее", "advertiser": a.advertiser}


def _feed_ads(db: Session, user: User) -> list[dict]:
    """Действующие рекламные карточки — только взрослым (лента знакомств) и не в демо-версии."""
    from ..models import FeedAd, utcnow

    if user.age_group != "adult" or user.is_demo or user.is_bot:
        return []
    now = utcnow()
    rows = [a for a in db.scalars(select(FeedAd).where(FeedAd.active.is_(True)).order_by(FeedAd.id))
            if (a.starts_at is None or a.starts_at <= now) and (a.ends_at is None or a.ends_at > now)]
    # порядок постоянный: клиент показывает кампании по кругу и не повторяет ни одну, пока не показал все
    return [_ad_out(a) for a in rows]


@router.post("/ads/{ad_id}/{event}")
def ad_event(ad_id: int, event: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Показ (view), раскрытие подробностей (open) или переход по ссылке (click) — для отчёта рекламодателю."""
    from ..models import FeedAd
    from ..ratelimit import hit

    if event not in ("view", "open", "click"):
        raise HTTPException(404)
    if user.age_group != "adult":
        return {"status": "ok"}
    hit(f"ad:{user.id}", 300, 3600)
    ad = db.get(FeedAd, ad_id)
    if not ad:
        raise HTTPException(404, "Реклама не найдена")
    if event == "view":
        ad.views = (ad.views or 0) + 1
    elif event == "open":
        ad.opens = (ad.opens or 0) + 1
    else:
        ad.clicks = (ad.clicks or 0) + 1
    db.commit()
    return {"status": "ok"}


def _second_round(db: Session, user: User) -> list[Swipe]:
    """Свайпы, анкеты которых можно показать снова: пропущенные и лайкнутые, если пары ещё нет."""
    paired = set()
    for c in db.scalars(select(Conversation).where(Conversation.active.is_(True),
                                                   (Conversation.user_a_id == user.id) | (Conversation.user_b_id == user.id))):
        paired.add(c.other(user.id).id)
    rows = db.scalars(select(Swipe).where(Swipe.from_user_id == user.id, Swipe.recycled_at.is_(None))).all()
    return [s for s in rows if s.to_user_id not in paired]


@router.get("/likes")
def likes(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Раздел «Отклики»: взаимные (есть чат), кого лайкнули вы, кто лайкнул вас. Писать — только при взаимной."""
    _require_access(user)
    hidden = blocks.hidden_ids(db, user.id)

    def people(ids):
        ids = [i for i in ids if i not in hidden]
        if not ids:
            return {}
        rows = db.scalars(audience(select(User), user).where(User.id.in_(ids), User.is_banned.is_(False),
                                                             User.name != "", User.birth_date.is_not(None))).all()
        return {u.id: u for u in rows if u.age_group == user.age_group}

    def card(u, at, conversation_id=None, comment=None):
        return {"id": u.id, "name": u.name, "age": u.years, "photo_url": photo_url(u), "verified": u.photo_verified,
                "city": u.city if u.show_city is not False else None, "at": at.isoformat() + "Z" if at else None,
                "conversation_id": conversation_id, "comment": comment}

    convs = db.scalars(select(Conversation).where(Conversation.active.is_(True),
                                                  (Conversation.user_a_id == user.id) | (Conversation.user_b_id == user.id))
                       .order_by(Conversation.created_at.desc())).all()
    pair = {c.other(user.id).id: c for c in convs}
    mine = db.execute(select(Swipe.to_user_id, Swipe.created_at).where(Swipe.from_user_id == user.id, Swipe.liked.is_(True))
                      .order_by(Swipe.created_at.desc())).all()
    their_rows = db.scalars(select(Swipe).where(Swipe.to_user_id == user.id, Swipe.liked.is_(True))
                            .order_by(Swipe.created_at.desc())).all()
    theirs = [(s.from_user_id, s.created_at) for s in their_rows]
    comments = {s.from_user_id: extras.comment_out(s) for s in their_rows}
    i_liked = {uid for uid, _ in mine}
    found = people(list(pair) + [uid for uid, _ in mine] + [uid for uid, _ in theirs])
    return {
        "mutual": [card(found[uid], c.created_at, c.id) for uid, c in pair.items() if uid in found],
        "sent": [card(found[uid], at) for uid, at in mine if uid in found and uid not in pair],
        "received": [card(found[uid], at, comment=comments.get(uid)) for uid, at in theirs
                     if uid in found and uid not in pair and uid not in i_liked],
    }


@router.post("/restart")
def restart(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Анкеты закончились — второй круг: пропущенные и лайкнутые (без пары) снова в ленте.
    Лайк при этом не пропадает: ответит взаимностью — будет пара. Чёрный список и пары — не возвращаются."""
    _require_access(user)
    now = utcnow()
    n = 0
    for s in _second_round(db, user):
        if s.liked:
            s.recycled_at = now
        else:
            db.delete(s)
        n += 1
    db.commit()
    return {"restored": n}


def _comments_to_chat(db: Session, conv: Conversation, swipes: list) -> None:
    """Лайки с комментарием стали взаимными: комментарии — первые сообщения в чате (сначала тот, что был раньше)."""
    rows = sorted((s for s in swipes if s is not None and (s.comment or "").strip()), key=lambda s: s.created_at or utcnow())
    for s in rows:
        db.add(Message(conversation_id=conv.id, sender_id=s.from_user_id, kind="text", text=extras.comment_message(s)))
        conv.last_message_at = utcnow()
    if rows:
        db.commit()


def _notify_match(db: Session, conv: Conversation) -> None:
    for me, other in ((conv.user_a, conv.user_b), (conv.user_b, conv.user_a)):
        _, common = match_score(me.interests, me.goals, other.interests, other.goals)
        payload = {
            "conversation_id": conv.id,
            "common": common,
            "user": {"id": other.id, "name": other.name, "photo_url": photo_url(other)},
        }
        db.add(Notification(user_id=me.id, kind="match", payload=json.dumps(payload, ensure_ascii=False)))
        notify(me.id, {"type": "match", **payload})
        push.notify_match(me, other.name, conv.id)
    db.commit()


@router.post("/swipe")
def swipe(data: SwipeIn, background: BackgroundTasks, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _require_access(user)
    if data.user_id == user.id:
        raise HTTPException(400, "Нельзя лайкнуть себя")
    target = db.scalar(audience(visible_users(), user).where(User.id == data.user_id))
    if not target or target.age_group != user.age_group:
        raise HTTPException(404, "Анкета больше не доступна")
    if user.hidden:  # скрыл анкету, но снова листает ленту — значит, снова активен
        user.hidden = False
        feed_index.invalidate()

    if blocks.between(db, user.id, target.id) or not compatible(user.gender, user.looking_for, target.gender, target.looking_for):
        raise HTTPException(404, "Анкета больше не доступна")
    existing = db.scalar(select(Swipe).where(Swipe.from_user_id == user.id, Swipe.to_user_id == target.id))
    new_like = data.like and not (existing and existing.liked)
    comment = " ".join((data.comment or "").split()) if data.like else ""
    answer = ""
    if comment and data.prompt:
        answer = next((p["a"] for p in extras.prompts_of(target) if p["q"] == data.prompt), "")
        if not answer:
            raise HTTPException(409, "Этого ответа в анкете уже нет")
    if existing:
        # «Дальше» на втором круге по уже лайкнутой анкете лайк НЕ снимает — просто листаем дальше.
        # Снять лайк можно только явно: «Вернуть последнюю анкету» или в разделе «Отклики».
        if not (existing.liked and existing.recycled_at is not None and not data.like):
            existing.liked = data.like
        existing.recycled_at = None  # свайпнули на втором круге — анкета снова уходит из ленты
    else:
        existing = Swipe(from_user_id=user.id, to_user_id=target.id, liked=data.like)
        db.add(existing)
    if comment:  # лайк с комментарием: собеседник увидит его в «Откликах», а при паре — первым сообщением в чате
        existing.comment, existing.comment_q, existing.comment_a = comment, (data.prompt or "") if answer else "", answer
    db.commit()

    if not data.like:
        return {"match": False}

    reverse = db.scalar(
        select(Swipe).where(Swipe.from_user_id == target.id, Swipe.to_user_id == user.id, Swipe.liked.is_(True))
    )
    if not reverse:
        if (new_like or comment) and not target.is_bot:
            push.notify_like(target, user.name, comment)
        return {"match": False}
    if reverse.recycled_at is not None:  # их лайк был на втором круге — теперь пара, из ленты анкета уходит
        reverse.recycled_at = None

    a, b = sorted((user.id, target.id))
    conv = db.scalar(select(Conversation).where(Conversation.user_a_id == a, Conversation.user_b_id == b))
    is_new = conv is None or not conv.active
    if conv is None:
        conv = Conversation(user_a_id=a, user_b_id=b)
        db.add(conv)
    conv.active = True
    try:
        db.commit()
    except IntegrityError:  # оба лайкнули друг друга в одну секунду: пару уже создал второй запрос
        db.rollback()
        conv = db.scalar(select(Conversation).where(Conversation.user_a_id == a, Conversation.user_b_id == b))
        is_new = False
    db.refresh(conv)
    if is_new:
        _comments_to_chat(db, conv, [reverse, existing])
        _notify_match(db, conv)
        if target.is_bot:
            background.add_task(demo.bot_reply, conv.id, target.id, True)
    score, common = match_score(user.interests, user.goals, target.interests, target.goals)
    return {"match": True, "conversation_id": conv.id, "user": public_card(target, score, common)}


class UndoIn(BaseModel):
    user_id: int


@router.post("/undo")
def undo(data: UndoIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Вернуть анкету, пролистанную по ошибке, или отменить лайк.
    Если лайк уже дал пару и в чате есть сообщения, отменить нельзя: пару удаляют из чата."""
    swipe = db.scalar(select(Swipe).where(Swipe.from_user_id == user.id, Swipe.to_user_id == data.user_id))
    if not swipe:
        raise HTTPException(404, "Нечего отменять")
    a, b = sorted((user.id, data.user_id))
    conv = db.scalar(select(Conversation).where(Conversation.user_a_id == a, Conversation.user_b_id == b))
    if swipe.liked and conv is not None and conv.active:
        has_messages = db.scalar(select(Message.id).where(Message.conversation_id == conv.id, Message.kind != "call").limit(1))
        if has_messages:
            raise HTTPException(409, "У вас уже есть переписка. Удалить пару можно в чате")
        conv.active = False
        notify(conv.other(user.id).id, {"type": "unmatch", "conversation_id": conv.id})
    was_like = swipe.liked
    db.delete(swipe)
    db.commit()
    target = db.get(User, data.user_id)
    if target is None or target.is_banned or blocks.between(db, user.id, target.id):
        raise HTTPException(404, "Анкета больше не доступна")  # удалили, заблокировали или вы в чёрном списке
    score, common = match_score(user.interests, user.goals, target.interests, target.goals)
    d = public_distance_km(user.lat, user.lon, target.lat, target.lon) if user.lat is not None and target.lat is not None else None
    return {"undone": "like" if was_like else "skip", "card": public_card(target, score, common, d)}


@router.post("/unlike")
def unlike(data: UndoIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Отменить симпатию — в том числе взаимную. Пара и чат пропадают у обоих (как «Удалить пару»),
    человек не возвращается в ленту сразу. Если он вас лайкнул, он останется в «Вас лайкнули»."""
    swipe = db.scalar(select(Swipe).where(Swipe.from_user_id == user.id, Swipe.to_user_id == data.user_id, Swipe.liked.is_(True)))
    a, b = sorted((user.id, data.user_id))
    conv = db.scalar(select(Conversation).where(Conversation.user_a_id == a, Conversation.user_b_id == b, Conversation.active.is_(True)))
    if not swipe and conv is None:
        raise HTTPException(404, "Симпатии нет")
    if swipe:
        swipe.liked = False
        swipe.recycled_at = None
    if conv is not None:
        conv.active = False
    db.commit()
    if conv is not None:
        notify(data.user_id, {"type": "unmatch", "conversation_id": conv.id})  # у собеседника чат пропадёт сразу
    return {"status": "ok", "unmatched": conv is not None}


@notifications_router.get("")
def list_notifications(user: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = db.scalars(
        select(Notification).where(Notification.user_id == user.id).order_by(Notification.id.desc()).limit(50)
    ).all()
    return [
        {"id": n.id, "kind": n.kind, "payload": json.loads(n.payload), "read": n.read, "created_at": n.created_at.isoformat() + "Z"}
        for n in rows
    ]


@notifications_router.post("/read")
def read_notifications(user: User = Depends(current_user), db: Session = Depends(get_db)):
    for n in db.scalars(select(Notification).where(Notification.user_id == user.id, Notification.read.is_(False))):
        n.read = True
    db.commit()
    return {"status": "ok"}
