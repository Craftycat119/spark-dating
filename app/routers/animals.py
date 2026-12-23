"""Лента «Питомцы»: помощь и сборы, передержка, поиск хозяина.

Объявления добавляет только администрация (через админ-панель). Смотреть ленту могут все.
Кнопка «Помочь» ведёт в Telegram автора или группы, а заявка уходит туда же через бота.
"""
from __future__ import annotations

import re

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from .. import push, storage, telegram_bot, telegram_notify
from ..config import settings
from ..database import get_db
from ..deps import current_user, pet_viewer
from ..geo import haversine_km
from ..models import AnimalPost, HelpRequest, User
from ..ratelimit import hit
from ..realtime import notify
from ..serializers import media_url

router = APIRouter(prefix="/api/animals", tags=["animals"])

# Порядок важен: так идут вкладки и объявления в ленте «Все»
CATEGORIES = {"adoption": "Ищет хозяина", "foster": "Передержка", "charity": "Помощь и сборы"}
CATEGORY_ORDER = case({k: i for i, k in enumerate(CATEGORIES)}, value=AnimalPost.category, else_=len(CATEGORIES))
MAX_PHOTOS = 5


def contact_url(p: AnimalPost) -> str | None:
    """Кнопка «Написать в Telegram»: свой контакт объявления, иначе общий из TELEGRAM_PETS_CONTACT."""
    return telegram_notify.normalize_contact(p.contact or settings.telegram_pets_contact or "")


def post_out(p: AnimalPost, me) -> dict:
    distance = None
    if me.lat is not None and p.lat is not None:
        distance = round(haversine_km(me.lat, me.lon, p.lat, p.lon), 1)
    return {
        "id": p.id,
        "category": p.category,
        "name": p.name,
        "species": p.species,
        "age_text": p.age_text,
        "city": p.city,
        "description": p.description,
        "contact_url": None if getattr(me, "is_guest", False) else contact_url(p),  # гость только смотрит
        "fundraising_open": p.fundraising_open if p.category == "charity" else None,
        "fundraising_goal": p.fundraising_goal if p.category == "charity" else "",
        "photos": [media_url(x) for x in p.photos],
        "distance_km": distance,
        "author": {"id": None if getattr(me, "is_guest", False) else p.author.id, "name": p.author.name},
        "can_manage": me.is_admin,  # управлять объявлениями может только администрация
        **({"contact": p.contact} if me.is_admin else {}),  # исходный контакт — для формы редактирования
        "created_at": p.created_at.isoformat() + "Z",
    }


@router.get("")
def list_posts(category: str = "", offset: int = 0, limit: int = 20, me=Depends(pet_viewer), db: Session = Depends(get_db)):
    q = select(AnimalPost).where(AnimalPost.active.is_(True))
    if category in CATEGORIES:
        q = q.where(AnimalPost.category == category)
    rows = db.scalars(q.order_by(CATEGORY_ORDER, AnimalPost.id.desc()).offset(max(offset, 0)).limit(max(1, min(limit, 50)))).all()
    total = db.scalar(select(func.count()).select_from(q.subquery())) or 0
    return {"total": total, "items": [post_out(p, me) for p in rows], "categories": CATEGORIES}


def _require_adult(me: User) -> None:
    if me.age_group != "adult":
        raise HTTPException(403, "Отправлять заявки можно с 18 лет")


@router.get("/{post_id}")
def get_post(post_id: int, me=Depends(pet_viewer), db: Session = Depends(get_db)):
    """Подробная карточка: всё из ленты плюс число откликов."""
    post = db.get(AnimalPost, post_id)
    if not post or (not post.active and not me.is_admin):
        raise HTTPException(404, "Объявление не найдено")
    out = post_out(post, me)
    out["help_count"] = db.scalar(select(func.count(HelpRequest.id)).where(HelpRequest.post_id == post.id)) or 0
    return out


@router.post("")
def create_post(
    category: str = Form(...),
    name: str = Form(..., max_length=64),
    contact: str = Form(..., max_length=128),
    species: str = Form("", max_length=32),
    age_text: str = Form("", max_length=32),
    city: str = Form("", max_length=64),
    description: str = Form("", max_length=3000),
    fundraising_goal: str = Form("", max_length=64),
    files: list[UploadFile] = File(default=[]),
    me: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    if not me.is_admin:
        raise HTTPException(403, "Объявления добавляет администрация COFI")
    if category not in CATEGORIES:
        raise HTTPException(422, "Выберите категорию")
    if not name.strip():
        raise HTTPException(422, "Укажите кличку или название")
    if not telegram_notify.normalize_contact(contact):
        raise HTTPException(422, "Укажите Telegram: @username или ссылку t.me/…")
    if len(files) > MAX_PHOTOS:
        raise HTTPException(422, f"Не больше {MAX_PHOTOS} фото")
    photos = [storage.save_image(storage.read_limited(f, settings.max_image_mb), "animals") for f in files]
    post = AnimalPost(
        author_id=me.id, category=category, name=name.strip(), contact=contact.strip(), species=species.strip(),
        age_text=age_text.strip(), city=city.strip(), description=description.strip(),
        fundraising_goal=fundraising_goal.strip(), lat=me.lat, lon=me.lon,
    )
    post.photos = photos
    db.add(post)
    db.commit()
    db.refresh(post)
    return post_out(post, me)


class PostPatch(BaseModel):
    fundraising_open: bool | None = None
    active: bool | None = None
    description: str | None = Field(None, max_length=3000)
    category: str | None = None
    name: str | None = Field(None, max_length=64)
    species: str | None = Field(None, max_length=32)
    age_text: str | None = Field(None, max_length=32)
    city: str | None = Field(None, max_length=64)
    contact: str | None = Field(None, max_length=128)  # "" — без Telegram, заявки только через форму
    fundraising_goal: str | None = Field(None, max_length=64)


def _own(db: Session, post_id: int, me: User) -> AnimalPost:
    """Менять и удалять объявления может только администрация (даже автор, если его лишили прав, уже не может)."""
    if not me.is_admin:
        raise HTTPException(403, "Объявлениями управляет администрация COFI")
    post = db.get(AnimalPost, post_id)
    if not post:
        raise HTTPException(404, "Объявление не найдено")
    return post


@router.patch("/{post_id}")
def update_post(post_id: int, data: PostPatch, me: User = Depends(current_user), db: Session = Depends(get_db)):
    """Администрация открывает и закрывает сбор, снимает объявление с публикации."""
    post = _own(db, post_id, me)
    if data.fundraising_open is not None:
        if post.category != "charity":
            raise HTTPException(422, "Сбор бывает только в категории «Помощь и сборы»")
        post.fundraising_open = data.fundraising_open
    if data.active is not None:
        post.active = data.active
    if data.description is not None:
        post.description = data.description.strip()
    if data.category is not None:
        if data.category not in CATEGORIES:
            raise HTTPException(422, "Выберите категорию")
        post.category = data.category
    if data.name is not None:
        if not data.name.strip():
            raise HTTPException(422, "Укажите кличку или название")
        post.name = data.name.strip()
    if data.contact is not None:
        if data.contact.strip() and not telegram_notify.normalize_contact(data.contact):
            raise HTTPException(422, "Укажите Telegram: @username или ссылку t.me/…")
        post.contact = data.contact.strip()
    for field in ("species", "age_text", "city", "fundraising_goal"):
        if (value := getattr(data, field)) is not None:
            setattr(post, field, value.strip())
    db.commit()
    return post_out(post, me)


@router.post("/{post_id}/photos")
def add_post_photos(post_id: int, files: list[UploadFile] = File(...), me: User = Depends(current_user), db: Session = Depends(get_db)):
    post = _own(db, post_id, me)
    if len(post.photos) + len(files) > MAX_PHOTOS:
        raise HTTPException(422, f"Не больше {MAX_PHOTOS} фото в объявлении")
    post.photos = post.photos + [storage.save_image(storage.read_limited(f, settings.max_image_mb), "animals") for f in files]
    db.commit()
    return post_out(post, me)


@router.delete("/{post_id}/photos/{index}")
def delete_post_photo(post_id: int, index: int, me: User = Depends(current_user), db: Session = Depends(get_db)):
    post = _own(db, post_id, me)
    photos = post.photos
    if not 0 <= index < len(photos):
        raise HTTPException(404, "Фото не найдено")
    storage.delete_file(photos.pop(index))
    post.photos = photos
    db.commit()
    return post_out(post, me)


@router.post("/{post_id}/photos/{index}/first")
def make_photo_first(post_id: int, index: int, me: User = Depends(current_user), db: Session = Depends(get_db)):
    """Сделать фото первым: его видно в ленте."""
    post = _own(db, post_id, me)
    photos = post.photos
    if not 0 <= index < len(photos):
        raise HTTPException(404, "Фото не найдено")
    photos.insert(0, photos.pop(index))
    post.photos = photos
    db.commit()
    return post_out(post, me)


@router.delete("/{post_id}")
def delete_post(post_id: int, me: User = Depends(current_user), db: Session = Depends(get_db)):
    post = _own(db, post_id, me)
    for p in post.photos:
        storage.delete_file(p)
    db.delete(post)
    db.commit()
    return {"status": "deleted"}


TG_USER_RE = re.compile(r"^(?:@|https?://t\.me/|t\.me/)?([A-Za-z][A-Za-z0-9_]{3,31})/?$")


class HelpIn(BaseModel):
    message: str = Field("", max_length=1000)
    contact: str = Field("", max_length=128)


def _deliver(request_id: int, chat_ids: list, admin_ids: list, text: str) -> None:
    from ..database import SessionLocal

    sent = [telegram_notify.send_message(c, text) for c in chat_ids]
    # администрации — с кнопкой, которая открывает список заявок в админ-панели
    sent += [push._send(c, text, [push.admin_button("animals")]) is not None for c in admin_ids]
    delivered = any(sent)
    with SessionLocal() as db:
        r = db.get(HelpRequest, request_id)
        if r:
            r.delivered = delivered
            db.commit()


@router.post("/{post_id}/help")
def help_post(post_id: int, data: HelpIn, background: BackgroundTasks, me: User = Depends(current_user), db: Session = Depends(get_db)):
    _require_adult(me)
    hit(f"help:{me.id}", 10, 3600)  # не больше 10 заявок в час от одного человека
    post = db.get(AnimalPost, post_id)
    if not post or not post.active:
        raise HTTPException(404, "Объявление не найдено")
    if post.category == "charity" and not post.fundraising_open:
        raise HTTPException(409, "Сбор уже закрыт, спасибо!")
    raw = data.contact.strip() or (f"@{me.telegram_username}" if me.telegram_username else "")
    m = TG_USER_RE.match(raw)
    if not m:
        raise HTTPException(422, "Укажите ваш Telegram для связи: @username")
    contact = f"@{m.group(1)}"
    req = HelpRequest(post_id=post.id, user_id=me.id, message=data.message.strip(), contact=contact)
    db.add(req)
    db.commit()
    text = (
        f"🐾 Заявка «Хочу помочь» в COFI\n"
        f"Объявление: {post.name} ({CATEGORIES[post.category]})\n"
        f"От: {me.name}\nTelegram для связи: {contact}" + (f"\nПочта: {me.email}" if me.email else "") + "\n"
        f"{('Сообщение: ' + req.message) if req.message else ''}"
    ).strip()
    # Заявка уходит через бота администрации, в группу волонтёров (если настроена) и автору объявления
    admins = [c for c in dict.fromkeys(push.admin_chats(db)) if c] if push.enabled() else []
    extra = telegram_bot.resolve_chats(db, settings.telegram_requests_chat_id) if push.enabled() else []
    others = [c for c in dict.fromkeys([*extra, post.author.telegram_id])
              if c and str(c) not in {str(a) for a in admins}]
    background.add_task(_deliver, req.id, others, admins, text)
    for admin_id in db.scalars(select(User.id).where(User.is_admin.is_(True))):  # и в админ-панель, если она открыта
        notify(admin_id, {"type": "help_request", "id": req.id, "post": post.name, "from": me.name})
    return {"status": "sent", "contact_url": contact_url(post)}
