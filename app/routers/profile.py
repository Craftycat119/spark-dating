from __future__ import annotations

import base64
import json
import logging
import shutil
from datetime import date

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from .. import extras, face_verify, feed_index, moderation, push, storage, telegram_bot
from ..cities import city_name
from ..config import settings
from ..database import get_db
from ..deps import client_ip, current_user
from ..ages import MIN_AGE, TEEN_GOALS, years_between
from ..legal import TERMS_VERSION
from ..interests import ADULT_ONLY_INTERESTS, GENDERS, GOALS, INTERESTS, LOOKING_FOR, MIN_INTERESTS, ORIENTATIONS, ORIENTATIONS_BY_GENDER, TEEN_GENDERS, ZODIAC, clean
from ..models import AnimalPost, Conversation, Message, User, UserPhoto, utcnow
from ..ratelimit import hit
from ..serializers import own_profile

router = APIRouter(prefix="/api/profile", tags=["profile"])
log = logging.getLogger("spark.profile")

BIO_MAX = 500
MAX_GALLERY = 6
AGE_FROM, AGE_TO = 18, 65  # возрастной диапазон в ленте знакомств; 65 = «65 и старше»


class ProfileIn(BaseModel):
    name: str | None = Field(None, max_length=64)
    birth_date: date | None = None
    bio: str | None = Field(None, max_length=BIO_MAX)
    gender: str | None = None
    orientation: str | None = None
    show_identity: bool | None = None
    show_orientation: bool | None = None
    show_city: bool | None = None
    height_cm: int | None = Field(None, ge=0, le=260)  # 0 — убрать
    weight_kg: int | None = Field(None, ge=0, le=300)
    zodiac: str | None = None
    extras_done: bool | None = None
    looking_for: str | None = None
    interests: list[str] | None = None
    goals: list[str] | None = None
    tg_notifications: bool | None = None
    notify_likes: bool | None = None
    notify_messages: bool | None = None
    max_distance_km: int | None = None
    age_min: int | None = None
    age_max: int | None = None
    language: str | None = None
    hidden: bool | None = None  # скрыть анкету из ленты знакомств (без удаления)
    search_city: str | None = Field(None, max_length=100)  # "" — искать по радиусу вокруг себя
    search_lat: float | None = Field(None, ge=-90, le=90)
    search_lon: float | None = Field(None, ge=-180, le=180)
    notify_digest: bool | None = None
    prompts: list[dict] | None = Field(None, max_length=10)  # ответы на вопросы анкеты (app/extras.py)
    trip_city: str | None = Field(None, max_length=100)  # "" — убрать поездку
    trip_lat: float | None = Field(None, ge=-90, le=90)
    trip_lon: float | None = Field(None, ge=-180, le=180)
    trip_from: date | None = None
    trip_to: date | None = None
    accept_terms: bool | None = None  # отметил «Принимаю Пользовательское соглашение»
    consent_pd: bool | None = None  # отдельное согласие на обработку персональных данных
    consent_sexuality: bool | None = None  # отдельное согласие на сведения о сексуальности
    confirm_age: bool | None = None  # отметил «Мне есть 18» (или «Родитель согласен» для 14–17 лет)


class FramesIn(BaseModel):
    frames: dict[str, str]
    consent: bool = False  # отметил согласие на обработку биометрических данных


class LocationIn(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


@router.get("")
def get_profile(user: User = Depends(current_user)):
    return own_profile(user)


@router.put("")
def update_profile(data: ProfileIn, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    apply_profile(db, user, data, client_ip(request))
    return own_profile(user)


def apply_profile(db: Session, user: User, data: ProfileIn, ip: str | None = None) -> None:
    """Проверяет и сохраняет поля анкеты. Те же правила для самого человека и для правок из админ-панели."""
    if data.name is not None:
        name = data.name.strip()
        if not name:
            raise HTTPException(422, "Укажите имя")
        user.name = name
    if data.birth_date is not None and data.birth_date != user.birth_date:
        if user.birth_date is not None:
            raise HTTPException(403, "Дату рождения можно изменить только через поддержку")
        years = years_between(data.birth_date)
        if years < MIN_AGE:
            raise HTTPException(422, f"COFI доступен с {MIN_AGE} лет")
        if years > 100:
            raise HTTPException(422, "Проверьте дату рождения")
        user.birth_date = data.birth_date
        user.age = years
        if user.age_group == "teen":
            # до 18 лет только дружба: убираем «свидания» и «серьёзные отношения»
            user.goals = [g for g in user.goals if g in TEEN_GOALS]
    if data.accept_terms is not None or data.confirm_age is not None:
        if not data.accept_terms:
            raise HTTPException(422, "Чтобы продолжить, примите Пользовательское соглашение")
        if not data.confirm_age:
            raise HTTPException(422, "Подтвердите возраст" if user.age_group == "adult" else "Нужно согласие родителя или законного представителя")
        if not data.consent_pd:
            raise HTTPException(422, "Чтобы продолжить, дайте согласие на обработку персональных данных")
        user.terms_accepted_at = user.consent_pd_at = utcnow()
        user.consent_ip = ip
        user.terms_version = TERMS_VERSION
        user.age_confirmation = "adult" if user.age_group == "adult" else "guardian"
    if data.language in ("ru", "uk", "en"):
        user.language = data.language
    if data.bio is not None:
        user.bio = data.bio.strip()
    if data.gender is not None:
        if data.gender not in GENDERS:
            raise HTTPException(422, "Укажите пол")
        if data.gender not in TEEN_GENDERS and user.age_group == "teen":
            raise HTTPException(422, "В ленте «Дружба» можно выбрать «Парень» или «Девушка»")
        user.gender = data.gender
    if user.age_group == "teen" and user.gender not in (None, *TEEN_GENDERS):
        user.gender = None  # дату указали после пола: подросток выбирает пол заново
    if data.consent_sexuality:
        user.consent_sexuality_at = user.consent_sexuality_at or utcnow()
    if data.orientation is not None:
        if data.orientation and data.orientation != user.orientation and not user.consent_sexuality_at and user.age_group != "teen":
            raise HTTPException(422, "Чтобы указать сексуальность, дайте согласие на обработку этих сведений")
        if data.orientation and data.orientation not in ORIENTATIONS_BY_GENDER.get(user.gender or "", ORIENTATIONS):
            raise HTTPException(422, "Этот вариант сексуальности не подходит к выбранному полу")
        user.orientation = data.orientation or None
    if user.orientation and user.orientation not in ORIENTATIONS_BY_GENDER.get(user.gender or "", ORIENTATIONS):
        user.orientation = None  # сменили пол: «гей» / «лесби» могли перестать подходить
    if user.age_group == "teen":
        user.orientation = None  # до 18 лет сексуальность не спрашиваем и не храним
    if data.show_identity is not None:
        user.show_identity = data.show_identity
    if data.show_orientation is not None:
        user.show_orientation = data.show_orientation
    if data.show_city is not None:
        user.show_city = data.show_city
    if data.height_cm is not None:
        if data.height_cm and not 100 <= data.height_cm <= 250:
            raise HTTPException(422, "Рост — от 100 до 250 см")
        user.height_cm = data.height_cm or None
    if data.weight_kg is not None:
        if data.weight_kg and not 30 <= data.weight_kg <= 250:
            raise HTTPException(422, "Вес — от 30 до 250 кг")
        user.weight_kg = data.weight_kg or None
    if user.age_group == "teen":
        user.weight_kg = None  # до 18 лет вес не спрашиваем и не показываем
    if data.zodiac is not None:
        if data.zodiac and data.zodiac not in ZODIAC:
            raise HTTPException(422, "Неизвестный знак зодиака")
        user.zodiac = data.zodiac or None
    if data.extras_done is not None:
        user.extras_done = data.extras_done
    if data.looking_for is not None:
        if data.looking_for not in LOOKING_FOR:
            raise HTTPException(422, "Укажите, кого ищете")
        user.looking_for = data.looking_for
    if data.interests is not None:
        allowed = INTERESTS - ADULT_ONLY_INTERESTS if user.age_group == "teen" else INTERESTS
        interests = clean(data.interests, allowed)
        if len(interests) < MIN_INTERESTS:
            raise HTTPException(422, f"Выберите хотя бы {MIN_INTERESTS} интереса")
        user.interests = interests
    if data.goals is not None:
        goals = clean(data.goals, GOALS)
        if user.age_group == "teen" and any(g not in TEEN_GOALS for g in goals):
            raise HTTPException(422, "До 18 лет доступна только дружба")
        if not goals:
            raise HTTPException(422, "Выберите, что вы ищете")
        user.goals = goals
    if data.tg_notifications is not None:
        user.tg_notifications = data.tg_notifications
    if data.notify_likes is not None:
        user.notify_likes = data.notify_likes
    if data.notify_messages is not None:
        user.notify_messages = data.notify_messages
    if data.hidden is not None:
        user.hidden = data.hidden
    if data.notify_digest is not None:
        user.notify_digest = data.notify_digest
    if data.prompts is not None:
        try:
            user.prompts_json = json.dumps(extras.clean_prompts(data.prompts), ensure_ascii=False)
        except ValueError as ex:
            raise HTTPException(422, str(ex)) from None
    if data.trip_city is not None and settings.extra_features:
        name = data.trip_city.strip()
        if not name:
            user.trip_city = user.trip_lat = user.trip_lon = user.trip_from = user.trip_to = None
        else:
            if data.trip_lat is None or data.trip_lon is None:
                raise HTTPException(422, "Выберите город поездки из списка")
            if not data.trip_from or not data.trip_to:
                raise HTTPException(422, "Укажите даты поездки")
            try:
                extras.check_trip(data.trip_from, data.trip_to)
            except ValueError as ex:
                raise HTTPException(422, str(ex)) from None
            user.trip_city, user.trip_lat, user.trip_lon = name, data.trip_lat, data.trip_lon
            user.trip_from, user.trip_to = data.trip_from, data.trip_to
    if data.search_city is not None:
        name = data.search_city.strip()
        if not name:
            user.search_city = user.search_lat = user.search_lon = None
        else:
            if data.search_lat is None or data.search_lon is None:
                raise HTTPException(422, "Выберите город из списка")
            user.search_city, user.search_lat, user.search_lon = name, data.search_lat, data.search_lon
    if data.max_distance_km is not None:
        user.max_distance_km = max(1, min(data.max_distance_km, settings.max_distance_km))
    if data.age_min is not None or data.age_max is not None:
        lo = data.age_min if data.age_min is not None else user.age_min or AGE_FROM
        hi = data.age_max if data.age_max is not None else user.age_max or AGE_TO
        lo, hi = max(AGE_FROM, min(lo, AGE_TO)), max(AGE_FROM, min(hi, AGE_TO))
        if lo > hi:
            raise HTTPException(422, "Возраст «от» должен быть не больше, чем «до»")
        user.age_min, user.age_max = lo, hi

    db.commit()
    feed_index.invalidate()  # лента увидит изменения сразу
    db.refresh(user)


@router.post("/telegram-link")
def telegram_link(user: User = Depends(current_user)):
    """Подключить уведомления в Telegram к аккаунту, созданному по почте."""
    if not settings.telegram_bot_token or not telegram_bot.bot_username():
        raise HTTPException(503, "Telegram-бот не настроен: администратору нужно указать TELEGRAM_BOT_TOKEN в .env")
    return {"url": telegram_bot.new_link(user.id)}


def moderate(rel: str) -> None:
    """Проверить сохранённый файл (у ролика — его первый кадр) на обнажёнку и оружие; не прошёл — удалить и 400."""
    path = settings.media_dir / (storage.poster_rel(rel) if storage.is_clip("", rel) else rel)
    if not path.exists():
        return
    try:
        moderation.check_file(path)
    except moderation.ModerationError as exc:
        storage.delete_file(rel)
        raise HTTPException(400, str(exc)) from exc
    except Exception:  # noqa: BLE001 — сбой нейросети не должен ломать загрузку
        log.exception("Проверка фото на запрещённое не запустилась")


@router.post("/photo")
def upload_photo(file: UploadFile = File(...), skip_face: bool = False, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """skip_face — взрослый без проверки лица: подойдёт любое фото (не обязательно с лицом), но не обнажёнка и не оружие."""
    hit(f"face:{user.id}", 20, 600)  # проверка лица нагружает процессор
    if skip_face and user.age_group != "adult":
        raise HTTPException(403, "До 18 лет нужно фото с лицом и проверка камерой")
    data = storage.read_limited(file, settings.max_image_mb)
    rel = storage.save_image(data, "photos")
    moderate(rel)

    if not skip_face and not face_verify.is_dev_mode():
        try:
            img = face_verify.decode_image((settings.media_dir / rel).read_bytes())
            face_verify.check_profile_photo(face_verify.get_engine(), img)
        except face_verify.FaceError as exc:
            storage.delete_file(rel)
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 — сломались модели или OpenCV: говорим понятно, детали в терминале
            storage.delete_file(rel)
            log.exception("Проверка фото не запустилась")
            raise HTTPException(500, "Проверка лица не запустилась, подробности в окне терминала с сервером") from exc

    storage.delete_file(user.photo_path)
    user.photo_path = rel
    if skip_face:
        user.verify_skipped = True  # сам выбрал анкету без проверки лица
    # Новое фото — снова нужна проверка лицом
    user.photo_verified = False
    user.photo_verified_at = None
    user.face_score = None
    db.commit()
    feed_index.invalidate()  # лента увидит изменения сразу
    return own_profile(user)


@router.post("/photos")
def add_photo(file: UploadFile = File(...), user: User = Depends(current_user), db: Session = Depends(get_db)):
    if len(user.photos) >= MAX_GALLERY:
        raise HTTPException(400, f"Можно добавить не больше {MAX_GALLERY} фото")
    if storage.is_clip(file.content_type, file.filename):
        rel = storage.save_gallery_clip(file, storage.CLIP_MAX_MB)  # GIF или короткое видео
    else:
        rel = storage.save_image(storage.read_limited(file, settings.max_image_mb), "gallery")
    moderate(rel)
    user.photos.append(UserPhoto(path=rel))
    db.commit()
    db.refresh(user)
    return own_profile(user)


# ---------- «Ещё фото» по частям: при обрыве связи загрузка встаёт на паузу и продолжается с того же места ----------

class GalleryUploadIn(BaseModel):
    size: int = Field(gt=0)
    filename: str = Field("", max_length=200)
    content_type: str = Field("", max_length=100)


def _gallery_upload(uid: str, user: User):
    from .chat import _uploads_dir

    if not uid.isalnum() or len(uid) != 32:
        raise HTTPException(404, "Загрузка не найдена")
    try:
        meta = json.loads((_uploads_dir() / f"{uid}.json").read_text())
    except (OSError, ValueError):
        raise HTTPException(404, "Загрузка не найдена или устарела, отправьте файл заново") from None
    if meta.get("user_id") != user.id or meta.get("scope") != "gallery":
        raise HTTPException(404, "Загрузка не найдена")
    return meta, _uploads_dir() / f"{uid}.part"


@router.post("/uploads")
def gallery_upload_start(data: GalleryUploadIn, user: User = Depends(current_user)):
    import secrets

    from .chat import _cleanup_uploads, _uploads_dir

    if len(user.photos) >= MAX_GALLERY:
        raise HTTPException(400, f"Можно добавить не больше {MAX_GALLERY} фото")
    limit = storage.CLIP_MAX_MB if storage.is_clip(data.content_type, data.filename) else settings.max_image_mb
    if data.size > limit * 1024 * 1024:
        raise HTTPException(413, f"Файл больше {limit} МБ")
    _cleanup_uploads()
    uid = secrets.token_hex(16)
    meta = {"user_id": user.id, "scope": "gallery", "size": data.size, "filename": data.filename, "content_type": data.content_type}
    (_uploads_dir() / f"{uid}.json").write_text(json.dumps(meta))
    (_uploads_dir() / f"{uid}.part").touch()
    return {"id": uid, "received": 0, "size": data.size}


@router.get("/uploads/{uid}")
def gallery_upload_status(uid: str, user: User = Depends(current_user)):
    from .chat import _received

    meta, part = _gallery_upload(uid, user)
    return {"id": uid, "received": _received(part), "size": meta["size"]}


@router.put("/uploads/{uid}")
async def gallery_upload_chunk(uid: str, offset: int, request: Request, user: User = Depends(current_user)):
    from ..ratelimit import hit
    from .chat import CHUNK_MAX, _received

    meta, part = _gallery_upload(uid, user)
    hit(f"chunk:{user.id}", 3000, 600)
    received = _received(part)
    if offset != received:  # кусок уже дошёл (повтор после обрыва) — клиент продолжит с received
        raise HTTPException(409, {"message": "Смещение не совпадает", "received": received})
    body = bytearray()
    async for piece in request.stream():
        body += piece
        if len(body) > CHUNK_MAX:
            raise HTTPException(413, "Слишком большой кусок")
    if received + len(body) > meta["size"]:
        raise HTTPException(413, "Файл больше заявленного")
    with part.open("ab") as f:
        f.write(body)
    return {"received": received + len(body)}


@router.post("/uploads/{uid}/finish")
def gallery_upload_finish(uid: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    from .chat import _received, _uploads_dir

    meta, part = _gallery_upload(uid, user)
    if _received(part) != meta["size"]:
        raise HTTPException(409, {"message": "Файл загружен не полностью", "received": _received(part)})
    if len(user.photos) >= MAX_GALLERY:
        raise HTTPException(400, f"Можно добавить не больше {MAX_GALLERY} фото")
    try:
        if storage.is_clip(meta["content_type"], meta["filename"]):
            src, _ = storage._target("gallery", ".src")
            part.replace(src)
            rel = storage.clip_from_file(src)
        else:
            rel = storage.save_image(part.read_bytes(), "gallery")
    finally:
        part.unlink(missing_ok=True)
        (_uploads_dir() / f"{uid}.json").unlink(missing_ok=True)
    moderate(rel)
    user.photos.append(UserPhoto(path=rel))
    db.commit()
    db.refresh(user)
    return own_profile(user)


@router.delete("/uploads/{uid}")
def gallery_upload_cancel(uid: str, user: User = Depends(current_user)):
    from .chat import _uploads_dir

    _gallery_upload(uid, user)
    (_uploads_dir() / f"{uid}.part").unlink(missing_ok=True)
    (_uploads_dir() / f"{uid}.json").unlink(missing_ok=True)
    return {"status": "ok"}


@router.delete("/photos/{photo_id}")
def delete_photo(photo_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    photo = next((p for p in user.photos if p.id == photo_id), None)
    if not photo:
        raise HTTPException(404, "Фото не найдено")
    storage.delete_file(photo.path)
    user.photos.remove(photo)
    db.commit()
    db.refresh(user)
    return own_profile(user)


AGE_PENDING = ("Похоже, вам больше 18 лет. Лента 14–17 только для подростков, поэтому анкету вручную проверит администрация, "
               "обычно в течение суток. Если вам правда 14–17, ничего делать не нужно: после проверки анкета появится в ленте. "
               "Если дата рождения указана с ошибкой, напишите в поддержку.")


def _save_selfie(user: User, center: str | None) -> None:
    if not center:
        return
    try:
        raw = base64.b64decode(center.split(",", 1)[-1])
        storage.delete_file(user.selfie_path)
        user.selfie_path = storage.save_image(raw, "selfies", max_side=800)
    except Exception:  # noqa: BLE001 — кадр для админки не критичен
        log.warning("Не удалось сохранить кадр сканера")


@router.post("/verify-face")
def verify_face(data: FramesIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if not user.photo_path:
        raise HTTPException(400, "Сначала загрузите фото")
    if user.age_review == "pending":  # уже ждёт администрацию: перепроходить сканер (при другом свете) бесполезно
        return {"ok": False, "pending": True, "score": 0, "reason": AGE_PENDING, "profile": own_profile(user)}
    if data.consent and not user.consent_bio_at:
        user.consent_bio_at = utcnow()
    if not user.consent_bio_at:
        raise HTTPException(422, "Для проверки нужно согласие на обработку биометрических данных")
    hit(f"face:{user.id}", 20, 600)
    if len(data.frames) > 6 or any(len(v) > 3_000_000 for v in data.frames.values()):
        raise HTTPException(413, "Слишком большие кадры")

    if face_verify.is_dev_mode():
        result = face_verify.VerifyResult(True, 1.0)
    else:
        try:
            photo = face_verify.decode_image((settings.media_dir / user.photo_path).read_bytes())
            frames = {k: face_verify.decode_image(v) for k, v in data.frames.items()}
        except face_verify.FaceError as exc:
            return {"ok": False, "score": 0, "reason": str(exc)}
        result = face_verify.verify_frames(face_verify.get_engine(), photo, frames)

    # Подростковая лента: лицо явно взрослого человека (35+) — не пускаем, пока администрация не посмотрит
    if result.ok and user.age_group == "teen" and user.age_review != "cleared":
        est = face_verify.age_check(data.frames)
        if est is not None:
            user.face_age, user.face_older = round(est.years, 1), round(est.older, 3)
            if est.older >= settings.teen_face_older_limit:
                _save_selfie(user, data.frames.get("center"))
                user.age_review = "pending"
                user.photo_verified, user.photo_verified_at = False, None
                db.commit()
                feed_index.invalidate()
                log.warning("Анкета #%s (14–17) похожа на взрослого: %.0f%% за 35+, отправлена на ручную проверку", user.id, est.older * 100)
                push.notify_age_review(db, user)
                return {"ok": False, "pending": True, "score": round(result.score, 3), "reason": AGE_PENDING, "profile": own_profile(user)}

    if result.ok:
        _save_selfie(user, data.frames.get("center"))
        user.photo_verified = True
        user.photo_verified_at = utcnow()
        user.face_score = result.score
        user.verify_skipped = False
    db.commit()
    feed_index.invalidate()  # лента увидит изменения сразу
    return {"ok": result.ok, "score": round(result.score, 3), "reason": result.reason, "profile": own_profile(user)}


@router.post("/skip-verify")
def skip_verify(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Взрослый отказывается от проверки лица: анкета попадёт в ленту со значком «не подтверждён»."""
    if user.age_group != "adult":
        raise HTTPException(403, "До 18 лет проверка лица обязательна")
    if not user.photo_path:
        raise HTTPException(400, "Сначала загрузите фото")
    user.verify_skipped = True
    db.commit()
    feed_index.invalidate()
    return own_profile(user)


class FreeIn(BaseModel):
    on: bool


@router.post("/free-today")
def free_today(data: FreeIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if not settings.extra_features:
        raise HTTPException(404, "Функция пока недоступна")
    """«Свободен сегодня ☕»: на 24 часа анкета выше в ленте, её находят фильтром «Свободны сегодня»."""
    from datetime import timedelta

    user.free_until = utcnow() + timedelta(hours=extras.FREE_HOURS) if data.on else None
    db.commit()
    feed_index.invalidate()
    return own_profile(user)


@router.get("/questions")
def questions(user: User = Depends(current_user)):
    """Вопросы, на которые можно ответить в анкете."""
    return {"questions": extras.QUESTIONS, "max": extras.MAX_PROMPTS, "answer_max": extras.ANSWER_MAX,
            "question_max": extras.QUESTION_MAX}


@router.get("/cities")
def find_city(q: str = "", scope: str = "", user: User = Depends(current_user)):
    """Поиск города: для ручного выбора геопозиции (весь мир) или города поиска в профиле (scope=vn — только Вьетнам)."""
    from ..cities import search, search_vn

    return search_vn(q[:64]) if scope == "vn" else search(q[:64])


@router.post("/location")
def update_location(data: LocationIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if user.is_demo:
        return {"status": "ok"}  # демо всегда «в Москве», рядом с ботами
    user.lat, user.lon = data.lat, data.lon
    user.city = city_name(data.lat, data.lon)
    user.location_updated_at = utcnow()
    if user.registration_lat is None:
        user.registration_lat, user.registration_lon = data.lat, data.lon
    db.commit()
    feed_index.invalidate()  # лента увидит изменения сразу
    return {"status": "ok", "city": user.city}


def delete_user_completely(db: Session, user: User, by: str | None = None) -> None:
    """Полное удаление анкеты со всеми файлами, чатами и лайками.
    by: "self" — удалил сам, "admin" — администрация; None (демо, служебное) — не учитываем в статистике."""
    if by and not user.is_demo and not user.is_bot:
        from ..models import AccountDeletion

        days = max(0, (utcnow() - user.created_at).days) if user.created_at else 0
        db.add(AccountDeletion(days_in_app=days, age_group=user.age_group or "", provider=user.auth_provider or "", by=by))
    convs = db.scalars(
        select(Conversation).where(or_(Conversation.user_a_id == user.id, Conversation.user_b_id == user.id))
    ).all()
    for c in convs:
        for m in db.scalars(select(Message).where(Message.conversation_id == c.id, Message.media_path.is_not(None))):
            storage.delete_file(m.media_path)
        db.execute(delete(Message).where(Message.conversation_id == c.id))
        chat_dir = settings.media_dir / "chat" / str(c.id)
        if chat_dir.exists():
            shutil.rmtree(chat_dir, ignore_errors=True)
        db.delete(c)
    for post in db.scalars(select(AnimalPost).where(AnimalPost.author_id == user.id)):
        for path in post.photos:
            storage.delete_file(path)
    from ..models import SupportThread
    from .support import images_dir

    for tid in db.scalars(select(SupportThread.id).where(SupportThread.user_id == user.id)):
        shutil.rmtree(images_dir(tid), ignore_errors=True)
    storage.delete_file(user.photo_path)
    storage.delete_file(user.selfie_path)
    for p in user.photos:
        storage.delete_file(p.path)
    db.delete(user)
    db.commit()
    feed_index.invalidate()  # лента увидит изменения сразу


@router.delete("")
def delete_account(user: User = Depends(current_user), db: Session = Depends(get_db)):
    delete_user_completely(db, user, by="self")
    return {"status": "deleted"}


@router.get("/preview")
def preview(user: User = Depends(current_user)):
    """Своя анкета ровно в том виде, в каком её открывают другие (без совпадения и расстояния — они у каждого свои)."""
    from ..serializers import identity, media_url, photo_url

    return {
        "id": user.id,
        "name": user.name,
        "age": user.years,
        "bio": user.bio,
        "verified": user.photo_verified,
        "photos": [u for u in [photo_url(user)] if u] + [media_url(x.path) for x in user.photos],
        "interests": user.interests,
        "goals": user.goals,
        **identity(user),
        **extras.extras_out(user),
        "common": [],
        "match": None,
        "distance_km": None,
        "online": True,
        "liked": False,
        "conversation_id": None,
        "preview": True,
    }
