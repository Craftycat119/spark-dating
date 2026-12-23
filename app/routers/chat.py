from __future__ import annotations

import json
import logging
import secrets
import shutil
import time
from urllib.parse import urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .. import blocks, demo, push, storage
from ..config import settings
from ..database import SessionLocal, get_db
from ..deps import COOKIE_NAME, current_user, user_from_token
from ..models import Conversation, Message, User, utcnow
from ..ratelimit import hit
from ..realtime import manager, notify
from ..serializers import conversation_out, message_out, message_preview, photo_url

router = APIRouter(prefix="/api/chats", tags=["chat"])
ws_router = APIRouter()
log = logging.getLogger("spark.chat")

MEDIA_KINDS = {"image", "video", "voice", "circle"}
MEDIA_PREVIEW = {"image": "📷 Фото", "video": "🎬 Видео", "voice": "🎤 Голосовое сообщение", "circle": "⭕ Видеосообщение"}
PEER_TTL = 15  # секунд: как часто WebSocket заново проверяет, можно ли писать собеседнику
CALL_EVENTS = {"call:offer", "call:answer", "call:ice", "call:end", "call:reject", "call:busy", "call:join"}


class MessageIn(BaseModel):
    kind: str = "text"
    text: str = Field("", max_length=4000)
    reply_to: int | None = None


class EditIn(BaseModel):
    text: str = Field("", max_length=4000)


# Стикеры с маскотом Кофиком: «kofik:<набор>-<номер>», картинки в static/img/kofik
STICKER_PACKS = {"base": 9, "love": 9, "mood": 9, "vietnam": 9}
KOFIK_STICKERS = {f"kofik:{p}-{i}" for p, n in STICKER_PACKS.items() for i in range(1, n + 1)}
REACTIONS = ("love", "lol", "wow", "sad", "fire", "like")


class ReactIn(BaseModel):
    reaction: str | None = None  # None — убрать свою реакцию


class PinIn(BaseModel):
    message_id: int | None = None  # None — открепить


def get_conversation(db: Session, conv_id: int, user: User) -> Conversation:
    conv = db.get(Conversation, conv_id)
    if not conv or not conv.has(user.id) or not conv.active:
        raise HTTPException(404, "Чат не найден")
    if conv.other(user.id).age_group != user.age_group:
        raise HTTPException(404, "Чат не найден")  # кто-то сменил возрастную группу: переписка закрыта
    if blocks.between(db, user.id, conv.other(user.id).id):
        raise HTTPException(404, "Чат недоступен")  # чёрный список: переписки не видно и писать нельзя
    return conv


def _publish(conv: Conversation, msg: Message) -> None:
    payload = {"type": "message", "message": message_out(msg)}
    notify(conv.user_a_id, payload)
    notify(conv.user_b_id, payload)


def _store(db: Session, conv: Conversation, msg: Message) -> Message:
    db.add(msg)
    conv.last_message_at = utcnow()
    db.commit()
    db.refresh(msg)
    return msg


@router.get("")
def list_chats(user: User = Depends(current_user), db: Session = Depends(get_db)):
    convs = db.scalars(
        select(Conversation).where(
            Conversation.active.is_(True),
            or_(Conversation.user_a_id == user.id, Conversation.user_b_id == user.id),
        )
    ).unique().all()
    result = []
    hidden = blocks.hidden_ids(db, user.id)
    for c in convs:
        if c.other(user.id).age_group != user.age_group or c.other(user.id).id in hidden:
            continue
        last = db.scalar(select(Message).where(Message.conversation_id == c.id).order_by(Message.id.desc()).limit(1))
        unread = db.scalar(
            select(func.count(Message.id)).where(
                Message.conversation_id == c.id, Message.sender_id != user.id, Message.read_at.is_(None)
            )
        )
        result.append(conversation_out(c, user.id, last, unread or 0, manager.is_online(c.other(user.id).id)))
    result.sort(key=lambda x: (x["last_message"] or {}).get("created_at") or x["created_at"], reverse=True)
    return result


@router.get("/{conv_id}")
def get_chat(conv_id: int, before_id: int | None = None, limit: int = 50, user: User = Depends(current_user), db: Session = Depends(get_db)):
    conv = get_conversation(db, conv_id, user)
    q = select(Message).where(Message.conversation_id == conv.id)
    if before_id:
        q = q.where(Message.id < before_id)
    rows = db.scalars(q.order_by(Message.id.desc()).limit(max(1, min(limit, 100)))).all()
    other = conv.other(user.id)
    return {
        "id": conv.id,
        "user": {
            "id": other.id,
            "name": other.name,
            "age": other.years,
            "bio": other.bio,
            "photo_url": photo_url(other),
            "online": manager.is_online(other.id),
            "interests": other.interests,
            "city": other.city,
        },
        "messages": [message_out(m) for m in reversed(rows)],
        "pinned": message_preview(db.get(Message, conv.pinned_message_id)) if conv.pinned_message_id else None,
    }


def _own_message(db: Session, conv: Conversation, message_id: int) -> Message:
    m = db.get(Message, message_id)
    if not m or m.conversation_id != conv.id:
        raise HTTPException(404, "Сообщение не найдено")
    return m


@router.patch("/{conv_id}/messages/{message_id}")
def edit_message(conv_id: int, message_id: int, data: EditIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Изменить своё текстовое сообщение. Собеседник увидит новый текст и пометку «изм.»."""
    conv = get_conversation(db, conv_id, user)
    hit(f"msg:{user.id}", 30, 60)
    m = _own_message(db, conv, message_id)
    if m.sender_id != user.id or m.kind != "text":
        raise HTTPException(403, "Изменить можно только своё текстовое сообщение")
    text = data.text.strip()
    if not text:
        raise HTTPException(422, "Пустое сообщение")
    m.text = text
    m.edited_at = utcnow()
    db.commit()
    out = message_out(m)
    for uid in (conv.user_a_id, conv.user_b_id):
        notify(uid, {"type": "message_edit", "message": out})
    return out


@router.post("/{conv_id}/messages/{message_id}/react")
def react(conv_id: int, message_id: int, data: ReactIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Реакция на сообщение (одна у каждого): поставить, сменить или убрать. Видна обоим сразу."""
    conv = get_conversation(db, conv_id, user)
    hit(f"react:{user.id}", 60, 60)
    if data.reaction is not None and data.reaction not in REACTIONS:
        raise HTTPException(422, "Неизвестная реакция")
    m = _own_message(db, conv, message_id)
    if m.kind == "call":
        raise HTTPException(422, "На звонок реакцию поставить нельзя")
    try:
        r = json.loads(m.reactions_json or "{}")
    except ValueError:
        r = {}
    if data.reaction:
        was = r.get(str(user.id))
        r[str(user.id)] = data.reaction
        if m.sender_id != user.id and was != data.reaction:  # реакция на чужое сообщение — автору в Telegram
            quote = m.text if m.kind == "text" else ("Стикер" if m.kind == "sticker" else MEDIA_PREVIEW.get(m.kind, ""))
            push.notify_reaction(conv.other(user.id), user.name, conv.id, data.reaction, quote)
    else:
        r.pop(str(user.id), None)
    m.reactions_json = json.dumps(r)
    db.commit()
    out = message_out(m)
    for uid in (conv.user_a_id, conv.user_b_id):
        notify(uid, {"type": "message_edit", "message": out})
    return out


@router.post("/{conv_id}/pin")
def pin_message(conv_id: int, data: PinIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Закрепить сообщение в шапке чата (видно обоим) или открепить."""
    conv = get_conversation(db, conv_id, user)
    pinned = _own_message(db, conv, data.message_id) if data.message_id else None
    conv.pinned_message_id = pinned.id if pinned else None
    db.commit()
    payload = {"type": "pin", "conversation_id": conv.id, "message": message_preview(pinned)}
    for uid in (conv.user_a_id, conv.user_b_id):
        notify(uid, payload)
    return {"pinned": message_preview(pinned)}


def _drop_message(db: Session, conv: Conversation, m: Message) -> None:
    """Удалить сообщение вместе с файлом (фото, видео, голосовое) и его превью."""
    if m.media_path:
        storage.delete_file(m.media_path)
    if conv.pinned_message_id == m.id:
        conv.pinned_message_id = None
    db.delete(m)


def _notify_both(conv: Conversation, payload: dict) -> None:
    for uid in (conv.user_a_id, conv.user_b_id):
        notify(uid, payload)


@router.delete("/{conv_id}/messages/{message_id}")
def delete_message(conv_id: int, message_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Удалить сообщение у обоих. Может любой участник диалога — и своё, и собеседника."""
    conv = get_conversation(db, conv_id, user)
    hit(f"msg-del:{user.id}", 120, 60)
    m = _own_message(db, conv, message_id)
    was_pinned = conv.pinned_message_id == m.id
    _drop_message(db, conv, m)
    db.commit()
    _notify_both(conv, {"type": "message_delete", "conversation_id": conv.id, "message_id": message_id})
    if was_pinned:
        _notify_both(conv, {"type": "pin", "conversation_id": conv.id, "message": None})
    return {"status": "deleted"}


@router.delete("/{conv_id}/messages")
def clear_chat(conv_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Очистить переписку у обоих: все сообщения и файлы. Пара и чат остаются."""
    conv = get_conversation(db, conv_id, user)
    hit(f"msg-clear:{user.id}", 10, 600)
    rows = db.scalars(select(Message).where(Message.conversation_id == conv.id)).all()
    for m in rows:
        _drop_message(db, conv, m)
    conv.pinned_message_id = None
    db.commit()
    _notify_both(conv, {"type": "chat_cleared", "conversation_id": conv.id})
    return {"status": "cleared", "deleted": len(rows)}


def _maybe_bot_reply(conv: Conversation, user: User, background: BackgroundTasks) -> None:
    other = conv.other(user.id)
    if other.is_bot and user.is_demo:
        background.add_task(demo.bot_reply, conv.id, other.id)


@router.post("/{conv_id}/messages")
def send_message(conv_id: int, data: MessageIn, background: BackgroundTasks, user: User = Depends(current_user), db: Session = Depends(get_db)):
    conv = get_conversation(db, conv_id, user)
    hit(f"msg:{user.id}", 30, 60)  # не больше 30 сообщений в минуту
    if data.kind not in {"text", "sticker"}:
        raise HTTPException(422, "Неизвестный тип сообщения")
    text = data.text.strip()
    if not text:
        raise HTTPException(422, "Пустое сообщение")
    if data.kind == "sticker" and (len(text) > 64 or (text.startswith("kofik:") and text not in KOFIK_STICKERS)):
        raise HTTPException(422, "Некорректный стикер")
    reply_to = None
    if data.reply_to:
        target = db.get(Message, data.reply_to)
        reply_to = target.id if target and target.conversation_id == conv.id else None
    msg = _store(db, conv, Message(conversation_id=conv.id, sender_id=user.id, kind=data.kind, text=text, reply_to_id=reply_to))
    _publish(conv, msg)
    if data.kind == "sticker":
        push.notify_sticker(conv.other(user.id), user.name, conv.id)
    else:
        push.notify_message(conv.other(user.id), user.name, conv.id, text)
    _maybe_bot_reply(conv, user, background)
    return message_out(msg)


@router.post("/{conv_id}/media")
def send_media(
    conv_id: int,
    background: BackgroundTasks,
    kind: str = Form(...),
    duration: float | None = Form(None),
    caption: str = Form("", max_length=1000),
    file: UploadFile = File(...),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    conv = get_conversation(db, conv_id, user)
    hit(f"media:{user.id}", 40, 600)  # не больше 40 файлов за 10 минут: диск сервера не заполнить
    if kind not in MEDIA_KINDS:
        raise HTTPException(422, "Неизвестный тип файла")
    folder = f"chat/{conv.id}"
    if kind == "image" and storage.media_type(file.content_type, file.filename).startswith("video/"):
        kind = "video"  # телефон прислал ролик как «фото» — отправим как видео
    if kind == "image":
        rel = storage.save_image(storage.read_limited(file, settings.max_image_mb), folder)
    else:
        rel = storage.save_media_stream(file, folder, kind, settings.max_video_mb)
    return _media_message(db, conv, user, kind, rel, duration, caption, background)


def _media_message(db: Session, conv: Conversation, user: User, kind: str, rel: str, duration: float | None,
                   caption: str, background: BackgroundTasks) -> dict:
    """Файл уже на диске: доводим до вида, который играет везде, и создаём сообщение.

    Голосовые и кружки короткие — готовим сразу. Видео бывает тяжёлым (4K HDR с iPhone перекодируется минутами):
    сообщение появляется сразу с пометкой «обрабатывается», а готовый ролик приходит обоим следом.
    Раньше телефон ждал ответа всё это время, при обрыве связи повторял запрос и видео терялось или ломалось."""
    processing = kind == "video"
    if kind not in ("image", "video"):
        rel = storage.to_playable(rel, kind)  # webm → mp4/m4a, иначе на iPhone не играет
    msg = _store(
        db,
        conv,
        Message(conversation_id=conv.id, sender_id=user.id, kind=kind, text=caption.strip(), media_path=rel, duration=duration,
                processing=processing),
    )
    if processing:
        background.add_task(finish_video, msg.id)
    _publish(conv, msg)
    push.notify_message(conv.other(user.id), user.name, conv.id, MEDIA_PREVIEW[kind] + (f": {caption.strip()}" if caption.strip() else ""))
    _maybe_bot_reply(conv, user, background)
    return message_out(msg)


def finish_video(message_id: int) -> None:
    """Фоном: видео → формат, который играет на любом телефоне, + первый кадр; обоим приходит обновлённое сообщение."""
    with SessionLocal() as db:
        m = db.get(Message, message_id)
        if not m or not m.processing or not m.media_path:
            return
        src = m.media_path
    try:
        rel = storage.to_playable(src, "video")
        storage.make_poster(rel)
    except Exception:  # noqa: BLE001 — не вышло: оставляем исходный файл, чем «вечную» обработку
        log.exception("Видео %s не обработано", src)
        rel = src
    with SessionLocal() as db:
        m = db.get(Message, message_id)
        if not m:  # сообщение удалили, пока шла обработка
            storage.delete_file(rel)
            return
        m.media_path, m.processing = rel, False
        db.commit()
        conv = db.get(Conversation, m.conversation_id)
        out = message_out(m)
        for uid in (conv.user_a_id, conv.user_b_id):
            notify(uid, {"type": "message_edit", "message": out})


def resume_unfinished_videos() -> None:
    """После перезапуска сервера дорабатываем видео, обработка которых прервалась."""
    with SessionLocal() as db:
        ids = db.scalars(select(Message.id).where(Message.processing.is_(True))).all()
    for mid in ids:
        finish_video(mid)


# ---------- Загрузка по частям: можно поставить на паузу и продолжить с того же места (даже после закрытия приложения) ----------

CHUNK_MAX = 4 * 1024 * 1024
UPLOAD_TTL = 3 * 24 * 3600  # недокачанное хранится 3 дня


def _uploads_dir():
    d = settings.media_dir / ".uploads"  # не отдаётся через /media: туда пускают только photos/, chat/ и т. п.
    d.mkdir(parents=True, exist_ok=True)
    return d


def _cleanup_uploads() -> None:
    cutoff = time.time() - UPLOAD_TTL
    for f in _uploads_dir().iterdir():
        try:
            if f.stat().st_mtime < cutoff:
                f.unlink()
        except OSError:
            pass


def _upload(uid: str, user: User, conv: Conversation) -> tuple[dict, "object"]:
    if not uid.isalnum() or len(uid) != 32:
        raise HTTPException(404, "Загрузка не найдена")
    meta_path = _uploads_dir() / f"{uid}.json"
    try:
        meta = json.loads(meta_path.read_text())
    except (OSError, ValueError):
        raise HTTPException(404, "Загрузка не найдена или устарела, отправьте файл заново") from None
    if meta["user_id"] != user.id or meta["conv_id"] != conv.id:
        raise HTTPException(404, "Загрузка не найдена")
    return meta, _uploads_dir() / f"{uid}.part"


def _received(part) -> int:
    return part.stat().st_size if part.exists() else 0


class UploadStartIn(BaseModel):
    kind: str
    size: int = Field(gt=0)
    filename: str = Field("", max_length=200)
    content_type: str = Field("", max_length=100)
    duration: float | None = None
    caption: str = Field("", max_length=1000)


@router.post("/{conv_id}/uploads")
def upload_start(conv_id: int, data: UploadStartIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    conv = get_conversation(db, conv_id, user)
    hit(f"media:{user.id}", 40, 600)
    kind = data.kind
    if kind not in MEDIA_KINDS:
        raise HTTPException(422, "Неизвестный тип файла")
    if kind == "image" and storage.media_type(data.content_type, data.filename).startswith("video/"):
        kind = "video"
    limit = settings.max_image_mb if kind == "image" else settings.max_video_mb
    if data.size > limit * 1024 * 1024:
        raise HTTPException(413, f"Файл больше {limit} МБ")
    if kind != "image" and not (storage.AUDIO_EXT if kind == "voice" else storage.VIDEO_EXT).get(storage.media_type(data.content_type, data.filename)):
        raise HTTPException(415, "Этот формат не поддерживается")
    _cleanup_uploads()
    uid = secrets.token_hex(16)
    meta = {"user_id": user.id, "conv_id": conv.id, "kind": kind, "size": data.size, "filename": data.filename,
            "content_type": data.content_type, "duration": data.duration, "caption": data.caption.strip()}
    (_uploads_dir() / f"{uid}.json").write_text(json.dumps(meta))
    (_uploads_dir() / f"{uid}.part").touch()
    return {"id": uid, "received": 0, "size": data.size}


@router.get("/{conv_id}/uploads/{uid}")
def upload_status(conv_id: int, uid: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    meta, part = _upload(uid, user, get_conversation(db, conv_id, user))
    return {"id": uid, "received": _received(part), "size": meta["size"]}


@router.put("/{conv_id}/uploads/{uid}")
async def upload_chunk(conv_id: int, uid: str, offset: int, request: Request, user: User = Depends(current_user),
                       db: Session = Depends(get_db)):
    meta, part = _upload(uid, user, get_conversation(db, conv_id, user))
    hit(f"chunk:{user.id}", 3000, 600)
    received = _received(part)
    if offset != received:  # кусок уже был (повтор после обрыва) или пропущен — клиент продолжит с received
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
    part.touch()
    return {"received": received + len(body)}


@router.post("/{conv_id}/uploads/{uid}/finish")
def upload_finish(conv_id: int, uid: str, background: BackgroundTasks, user: User = Depends(current_user),
                  db: Session = Depends(get_db)):
    conv = get_conversation(db, conv_id, user)
    done = _uploads_dir() / f"{uid}.done" if uid.isalnum() and len(uid) == 32 else None
    if done and done.exists():  # телефон не дождался ответа и спросил снова — отдаём уже созданное сообщение
        m = db.get(Message, int(done.read_text() or 0))
        if m and m.conversation_id == conv.id and m.sender_id == user.id:
            return message_out(m)
    meta, part = _upload(uid, user, conv)
    if _received(part) != meta["size"]:
        raise HTTPException(409, {"message": "Файл загружен не полностью", "received": _received(part)})
    folder, kind = f"chat/{conv.id}", meta["kind"]
    try:
        if kind == "image":
            rel = storage.save_image(part.read_bytes(), folder)
        else:
            ext = (storage.AUDIO_EXT if kind == "voice" else storage.VIDEO_EXT)[storage.media_type(meta["content_type"], meta["filename"])]
            target, rel = storage._target(folder, ext)
            shutil.move(str(part), target)
    finally:
        part.unlink(missing_ok=True)
        (_uploads_dir() / f"{uid}.json").unlink(missing_ok=True)
    out = _media_message(db, conv, user, kind, rel, meta["duration"], meta["caption"], background)
    (_uploads_dir() / f"{uid}.done").write_text(str(out["id"]))  # старые метки чистит _cleanup_uploads
    return out


@router.delete("/{conv_id}/uploads/{uid}")
def upload_cancel(conv_id: int, uid: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    try:
        meta, part = _upload(uid, user, get_conversation(db, conv_id, user))
    except HTTPException:
        return {"status": "ok"}
    part.unlink(missing_ok=True)
    (_uploads_dir() / f"{uid}.json").unlink(missing_ok=True)
    return {"status": "ok"}


@router.post("/{conv_id}/read")
def mark_read(conv_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    conv = get_conversation(db, conv_id, user)
    now = utcnow()
    changed = 0
    for m in db.scalars(
        select(Message).where(Message.conversation_id == conv.id, Message.sender_id != user.id, Message.read_at.is_(None))
    ):
        m.read_at = now
        changed += 1
    db.commit()
    if changed:
        notify(conv.other(user.id).id, {"type": "read", "conversation_id": conv.id})
    return {"status": "ok", "marked": changed}


@router.delete("/{conv_id}")
def unmatch(conv_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    conv = get_conversation(db, conv_id, user)
    conv.active = False
    db.commit()
    notify(conv.other(user.id).id, {"type": "unmatch", "conversation_id": conv.id})
    return {"status": "ok"}


# ---------- WebSocket: события в реальном времени и сигналинг звонков ----------

def _ws_user(token: str | None) -> tuple[int, str] | None:
    with SessionLocal() as db:
        user = user_from_token(db, token)
        return (user.id, user.name) if user else None


def _peer(conv_id: int, user_id: int) -> tuple[int, bool] | None:
    with SessionLocal() as db:
        conv = db.get(Conversation, conv_id)
        if not conv or not conv.has(user_id) or not conv.active:
            return None
        other = conv.other(user_id)
        if other.age_group != conv.other(other.id).age_group or blocks.between(db, user_id, other.id):
            return None
        return other.id, other.is_bot


def _offer_call(call: push.PendingCall) -> bool:
    with SessionLocal() as db:
        callee = db.get(User, call.callee_id)
        return push.offer(call, callee) if callee else False


def _log_call(conv_id: int, user_id: int, video: bool) -> dict:
    with SessionLocal() as db:
        conv = db.get(Conversation, conv_id)
        msg = _store(db, conv, Message(conversation_id=conv_id, sender_id=user_id, kind="call", text="video" if video else "audio"))
        return message_out(msg)


@ws_router.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    origin = ws.headers.get("origin")
    allowed = {ws.headers.get("host"), ws.headers.get("x-forwarded-host"), urlparse(settings.base_url).netloc}
    if origin and urlparse(origin).netloc not in allowed:
        await ws.close(code=4403)  # чужой сайт не может подключиться от имени вошедшего пользователя
        return
    who = await run_in_threadpool(_ws_user, ws.cookies.get(COOKIE_NAME))
    if not who:
        await ws.close(code=4401)
        return
    user_id, user_name = who
    await manager.connect(user_id, ws)
    peers: dict[int, tuple[float, tuple[int, bool] | None]] = {}  # чат → (когда проверили, собеседник)
    try:
        while True:
            raw = await ws.receive_text()
            try:
                data = json.loads(raw)
            except ValueError:
                continue
            kind = data.get("type")
            if kind == "ping":
                await ws.send_text('{"type":"pong"}')
                continue
            if kind == "presence":  # страница сообщает, видна ли она: от этого зависит, слать ли уведомления в Telegram
                manager.set_visible(ws, bool(data.get("visible")))
                continue
            if kind not in CALL_EVENTS and kind != "typing":
                continue
            if kind.startswith("call:") and not settings.calls_enabled:
                continue  # звонки выключены (CALLS_ENABLED=0)
            if kind == "call:join":
                # открыли COFI кнопкой «Ответить» из Telegram: отдаём ждущий звонок и накопленные ICE-кандидаты
                p = push.take(str(data.get("call_id")), user_id)
                if not p or not manager.is_online(p.caller_id):
                    await ws.send_text(json.dumps({"type": "call:gone", "call_id": data.get("call_id")}))
                    continue
                await ws.send_text(json.dumps({"type": "call:offer", "conversation_id": p.conversation_id, "call_id": p.call_id,
                                               "sdp": p.sdp, "video": p.video, "answer_now": True,
                                               "from": {"id": p.caller_id, "name": p.caller_name}}))
                for cand in p.ice:
                    await ws.send_text(json.dumps({"type": "call:ice", "conversation_id": p.conversation_id, "call_id": p.call_id, "candidate": cand}))
                continue
            try:
                conv_id = int(data.get("conversation_id"))
            except (TypeError, ValueError):
                continue
            cached = peers.get(conv_id)
            if not cached or time.monotonic() - cached[0] > PEER_TTL:  # блокировку или удалённую пару увидим быстро
                cached = peers[conv_id] = (time.monotonic(), await run_in_threadpool(_peer, conv_id, user_id))
            if cached[1] is None:
                continue
            peer, peer_is_bot = cached[1]

            out = {k: v for k, v in data.items() if k in {"type", "conversation_id", "sdp", "candidate", "video", "call_id", "reason"}}
            out["from"] = {"id": user_id, "name": user_name}

            call_id = str(data.get("call_id"))
            if kind == "call:offer":
                if peer_is_bot:
                    await ws.send_text(json.dumps({"type": "call:unavailable", "conversation_id": conv_id, "call_id": call_id, "reason": "bot"}))
                    continue
                call = push.PendingCall(call_id=call_id, conversation_id=conv_id, caller_id=user_id, caller_name=user_name,
                                        callee_id=peer, video=bool(data.get("video")), sdp=data.get("sdp") or {})
                online = manager.is_online(peer)
                notified = await run_in_threadpool(_offer_call, call)
                if not online and not notified:
                    push.finish(call_id, "gone")
                    await ws.send_text(json.dumps({"type": "call:unavailable", "conversation_id": conv_id, "call_id": call_id, "reason": "offline"}))
                    continue
                if notified:
                    await ws.send_text(json.dumps({"type": "call:notified", "conversation_id": conv_id, "call_id": call_id}))
                msg = await run_in_threadpool(_log_call, conv_id, user_id, bool(data.get("video")))
                for uid in (user_id, peer):
                    await manager.send(uid, {"type": "message", "message": msg})
            elif kind == "call:ice":
                push.add_ice(call_id, user_id, data.get("candidate"))
            elif kind in ("call:answer", "call:end", "call:reject", "call:busy"):
                push.finish(call_id, kind.split(":")[1])
            await manager.send(peer, out)
    except WebSocketDisconnect:
        pass
    finally:
        manager.disconnect(user_id, ws)
