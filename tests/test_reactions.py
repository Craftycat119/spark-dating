"""Стикеры с Кофиком и реакции на сообщения."""
from conftest import make_user


def _pair():
    a = make_user("ra@x.io", name="Аня", gender="female")
    b = make_user("rb@x.io", name="Боря", gender="male")
    b.post("/api/feed/swipe", json={"user_id": a.user_id, "like": True})
    conv = a.post("/api/feed/swipe", json={"user_id": b.user_id, "like": True}).json()["conversation_id"]
    return a, b, conv


def test_kofik_sticker_and_reactions():
    a, b, conv = _pair()
    st = a.post(f"/api/chats/{conv}/messages", json={"kind": "sticker", "text": "kofik:love-5"})
    assert st.status_code == 200 and st.json()["text"] == "kofik:love-5"
    assert a.post(f"/api/chats/{conv}/messages", json={"kind": "sticker", "text": "kofik:evil-99"}).status_code == 422
    assert b.get("/api/chats").json()[0]["last_message"]["kind"] == "sticker"
    mid = st.json()["id"]
    r = b.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "lol"}).json()
    assert r["reactions"] == {str(b.user_id): "lol"}
    r = a.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "love"}).json()
    assert r["reactions"] == {str(b.user_id): "lol", str(a.user_id): "love"}
    # у каждого одна: новая заменяет старую, null — убирает
    r = b.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "fire"}).json()
    assert r["reactions"][str(b.user_id)] == "fire"
    r = b.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": None}).json()
    assert r["reactions"] == {str(a.user_id): "love"}
    assert a.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "💩"}).status_code == 422
    # видно при загрузке чата
    msgs = b.get(f"/api/chats/{conv}").json()["messages"]
    assert msgs[-1]["reactions"] == {str(a.user_id): "love"}
    # посторонний не может реагировать
    c = make_user("rc@x.io", name="Чужой")
    assert c.post(f"/api/chats/{conv}/messages/{mid}/react", json={"reaction": "love"}).status_code in (403, 404)
