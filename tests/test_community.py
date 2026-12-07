"""Сообщество COFI в Telegram: бот рекламирует COFI в своей теме и не мешает остальным."""
from conftest import make_user

from app import telegram_bot
from app.config import settings

GROUP, TOPIC = -1006076533370, 42


def _msg(text, topic=TOPIC, user=1):
    m = {"message_id": 5, "chat": {"id": GROUP, "type": "supergroup"}, "from": {"id": user}, "text": text}
    if topic:
        m.update(message_thread_id=topic, is_topic_message=True)
    return {"message": m}


def test_bot_advertises_cofi_in_its_topic_only(monkeypatch):
    monkeypatch.setattr(settings, "telegram_community_chat_id", str(GROUP))
    monkeypatch.setattr(settings, "telegram_community_topic_id", str(TOPIC))
    monkeypatch.setattr(settings, "base_url", "https://cofilove.com")
    monkeypatch.setattr(telegram_bot, "_bot_username", "cofi_bot")
    telegram_bot._community_last.clear()

    calls = telegram_bot.handle_update(_msg("/cofi@cofi_bot"))
    assert len(calls) == 1
    card = calls[0][1]
    assert card["message_thread_id"] == TOPIC and "знакомства и дружба" in card["text"]
    urls = [b["url"] for row in card["reply_markup"]["inline_keyboard"] for b in row]
    assert urls == ["https://t.me/cofi_bot?startapp=community", "https://t.me/cofi_bot?start=community", "https://cofilove.com"]
    assert telegram_bot.handle_update(_msg("/cofi")) == []  # сразу ещё раз — не спамим
    telegram_bot._community_last.clear()
    assert telegram_bot.handle_update(_msg("/cofi", topic=7)) == []  # чужая тема — молчим
    assert telegram_bot.handle_update(_msg("всем привет")) == []  # обычная переписка — не наша
    assert telegram_bot.handle_update(_msg("/start")) != []  # /start в своей теме — тоже карточка

    # id чата и темы — только администраторам группы, обычным участникам — ничего
    monkeypatch.setattr(telegram_bot, "api", lambda m, p=None, timeout=15: {"result": {"status": "member"}})
    assert telegram_bot.handle_update(_msg("/chatid", user=2)) == []
    monkeypatch.setattr(telegram_bot, "api", lambda m, p=None, timeout=15: {"result": {"status": "administrator"}})
    reply = telegram_bot.handle_update(_msg("/chatid", user=3))[0][1]
    assert f"TELEGRAM_COMMUNITY_TOPIC_ID={TOPIC}" in reply["text"] and reply["message_thread_id"] == TOPIC

    # бота добавили в сообщество — служебную подсказку с id участникам не показываем
    added = {"my_chat_member": {"chat": {"id": GROUP, "type": "supergroup"}, "new_chat_member": {"status": "member"}}}
    assert telegram_bot.handle_update(added) == []


def test_admin_posts_and_pins_card(monkeypatch):
    sent = []
    monkeypatch.setattr(settings, "telegram_bot_token", "x")
    monkeypatch.setattr(settings, "telegram_community_chat_id", str(GROUP))
    monkeypatch.setattr(settings, "telegram_community_topic_id", str(TOPIC))
    monkeypatch.setattr(telegram_bot, "api", lambda m, p=None, timeout=15: sent.append((m, p)) or {"result": {"message_id": 77}})
    boss = make_user("boss@example.com", name="Андрей")
    assert boss.get("/api/admin/community").json()["chat_id"] == str(GROUP)
    assert boss.post("/api/admin/community/post", json={"pin": True}).json()["message_id"] == 77
    assert [m for m, _ in sent] == ["sendMessage", "pinChatMessage"] and sent[0][1]["message_thread_id"] == TOPIC
    monkeypatch.setattr(settings, "telegram_community_chat_id", "")
    assert boss.post("/api/admin/community/post", json={}).status_code == 422  # не настроено — понятная ошибка


def test_general_topic_number_one(monkeypatch):
    """Тема «Основа» — переименованная общая (General): ссылка t.me/c/…/1/…, у сообщений нет номера темы."""
    monkeypatch.setattr(settings, "telegram_community_chat_id", str(GROUP))
    monkeypatch.setattr(settings, "telegram_community_topic_id", "1")
    monkeypatch.setattr(telegram_bot, "_bot_username", "cofi_bot")
    telegram_bot._community_last.clear()
    general = _msg("/cofi", topic=None)
    general["message"]["chat"]["is_forum"] = True
    card = telegram_bot.handle_update(general)[0][1]
    assert "message_thread_id" not in card  # в общую тему — без номера темы
    telegram_bot._community_last.clear()
    other = _msg("/cofi", topic=17)
    other["message"]["chat"]["is_forum"] = True
    assert telegram_bot.handle_update(other) == []  # «Барахолка» и прочие — молчим
    monkeypatch.setattr(telegram_bot, "api", lambda m, p=None, timeout=15: {"result": {"status": "creator"}})
    general = _msg("/chatid", topic=None)
    general["message"]["chat"]["is_forum"] = True
    assert "TELEGRAM_COMMUNITY_TOPIC_ID=1" in telegram_bot.handle_update(general)[0][1]["text"]


def test_anonymous_admin_gets_ids(monkeypatch):
    monkeypatch.setattr(settings, "telegram_community_chat_id", str(GROUP))
    monkeypatch.setattr(telegram_bot, "api", lambda m, p=None, timeout=15: {"result": {"status": "member"}})
    m = _msg("/chatid", topic=None)
    m["message"]["from"] = {"id": 1087968824, "is_bot": True, "username": "GroupAnonymousBot"}
    m["message"]["sender_chat"] = {"id": GROUP, "type": "supergroup"}
    assert "ID этой группы" in telegram_bot.handle_update(m)[0][1]["text"]


def test_card_goes_through_real_api_with_string_group_id(monkeypatch):
    """ID группы в .env — строка «-100…»: перевод сообщений бота не должен падать на сравнении строки с числом."""
    import io
    import json

    sent = []

    def urlopen(req, timeout=15):
        sent.append((req.full_url.rsplit("/", 1)[1], json.loads(req.data)))
        return io.BytesIO(json.dumps({"ok": True, "result": {"message_id": 9}}).encode())

    monkeypatch.setattr(settings, "telegram_bot_token", "x")
    monkeypatch.setattr(settings, "telegram_community_chat_id", str(GROUP))
    monkeypatch.setattr(settings, "telegram_community_topic_id", "1192")
    monkeypatch.setattr(telegram_bot.urllib.request, "urlopen", urlopen)
    assert telegram_bot.post_community_card(pin=True) == 9
    assert [m for m, _ in sent] == ["sendMessage", "pinChatMessage"]
    assert sent[0][1]["message_thread_id"] == 1192 and sent[0][1]["chat_id"] == str(GROUP)
