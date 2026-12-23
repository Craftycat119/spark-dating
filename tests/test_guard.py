"""Сторож: служебные пути — пустой 404, сканирование и подбор паролей — блокировка адреса/аккаунта
с сообщением администрации, раздел «Блокировки» в админке."""
import pytest
from conftest import new_client, register

from app import guard
from app.config import settings


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setattr(settings, "guard_enabled", True)
    sent = []
    monkeypatch.setattr(guard, "notify", lambda text, buttons=None: sent.append((text, buttons)))
    yield sent
    for d in (guard._ip_points, guard._user_points, guard._account_fails, guard._account_locked, guard._banned):
        d.clear()
    guard.recent.clear()
    guard._loaded_at = 0.0


def _admin():
    c = new_client()
    register(c, "boss@example.com")  # ADMIN_EMAILS из conftest
    return c


def test_nothing_behind_the_root(on):
    c = new_client()
    for path in ("/.git/config", "/.env", "/wp-login.php", "/backup.zip", "/server-status", "/anything"):  # /docs в продакшене тоже 404 (только DEV_MODE)
        r = c.get(path)
        assert r.status_code == 404 and "<html" not in r.text.lower(), path
    assert c.get("/").status_code == 200  # главная — на месте
    assert c.get("/static/js/app.js").status_code == 200
    assert "server" not in {k.lower() for k in c.get("/").headers}


def test_scanner_gets_ip_banned_and_admins_notified(on):
    c = new_client()
    for p in ("/.env", "/.git/config", "/wp-admin/", "/phpmyadmin/", "/.aws/credentials", "/config.php"):
        c.get(p)
    r = c.get("/")
    assert r.status_code == 403  # адрес заблокирован: не отдаём даже главную
    assert c.get("/api/config").status_code == 403
    assert any("заблокирован" in t for t, _ in on)
    text, buttons = next((t, b) for t, b in on if "заблокирован" in t)
    assert buttons and buttons[0]["callback_data"].startswith("gip:")
    # разблокировка с сервера
    assert guard.unban_ip("testclient")
    assert c.get("/").status_code == 200


def test_attack_in_url_is_404_and_counts(on):
    c = new_client()
    r = c.get("/api/users?q=1' or '1'='1")
    assert r.status_code == 404
    r = c.get("/?x=<script>alert(1)</script>")
    assert r.status_code == 404
    assert guard.recent and guard.recent[-1][1] == "attack"


def test_password_guessing_locks_account_and_notifies(on):
    register(new_client(), "victim@x.io")
    c = new_client()
    for _ in range(guard.ACCOUNT_FAILS):
        assert c.post("/api/auth/login", json={"email": "victim@x.io", "password": "Wrong123"}).status_code == 401
    r = c.post("/api/auth/login", json={"email": "victim@x.io", "password": "Secret123"})
    assert r.status_code == 429 and "подбора" in r.json()["detail"]
    assert any("подбор пароля" in t for t, _ in on)
    # другие аккаунты не задеты
    register(new_client(), "other@x.io")
    assert new_client().post("/api/auth/login", json={"email": "other@x.io", "password": "Secret123"}).status_code == 200


def test_admin_login_is_reported(on):
    register(new_client(), "boss@example.com")
    c = new_client()
    r = c.post("/api/auth/login", json={"email": "boss@example.com", "password": "Secret123"})
    if r.json().get("status") == "code_required":
        c.post("/api/auth/login/verify", json={"email": "boss@example.com", "code": r.json()["dev_code"]})
    assert any("вход администратора" in t for t, _ in on)


def test_suspicious_user_is_banned_automatically(on):
    c = new_client()
    register(c, "bad@x.io")
    uid = c.get("/api/auth/me").json()["id"]
    for _ in range(guard.USER_LIMIT // guard.WEIGHTS["attack"] + 1):
        c.get("/api/feed?x=union select password from users")
    guard.unban_ip("testclient")  # адрес тоже заблокирован — снимаем, чтобы проверить сам аккаунт
    assert c.get("/api/auth/me").status_code == 401  # вышел на всех устройствах
    assert any(f"аккаунт #{uid}" in t for t, _ in on)
    r = new_client().post("/api/auth/login", json={"email": "bad@x.io", "password": "Secret123"})
    assert r.status_code == 403


def test_admin_blocks_section(on):
    a = _admin()
    victim = new_client()
    register(victim, "spam@x.io")
    vid = victim.get("/api/auth/me").json()["id"]
    # аккаунт: по почте, с причиной
    assert a.post("/api/admin/blocks/user", json={"query": "spam@x.io", "reason": "спам"}).status_code == 200
    assert victim.get("/api/auth/me").status_code == 401
    d = a.get("/api/admin/blocks").json()
    assert d["users"][0]["id"] == vid and d["users"][0]["reason"] == "спам" and not d["users"][0]["auto"]
    assert a.post("/api/admin/blocks/user", json={"query": "#999999"}).status_code == 404
    # адрес
    assert a.post("/api/admin/blocks/ip", json={"ip": "not-ip"}).status_code == 422
    r = a.post("/api/admin/blocks/ip", json={"ip": "203.0.113.7", "reason": "подбор", "hours": 24})
    assert r.status_code == 200 and guard.ip_blocked("203.0.113.7")
    assert a.post("/api/admin/blocks/ip", json={"ip": "127.0.0.1"}).status_code == 400  # сам сервер — нельзя
    d = a.get("/api/admin/blocks").json()
    assert d["ips"][0]["ip"] == "203.0.113.7" and d["ips"][0]["active"]
    # разблокировка
    assert a.delete(f"/api/admin/blocks/ip/{d['ips'][0]['id']}").status_code == 200
    assert not guard.ip_blocked("203.0.113.7")
    assert a.post(f"/api/admin/users/{vid}/ban", json={"banned": False}).status_code == 200
    assert new_client().post("/api/auth/login", json={"email": "spam@x.io", "password": "Secret123"}).status_code == 200
    # обычный пользователь раздел не видит
    assert victim.get("/api/admin/blocks").status_code in (401, 403)


def test_unban_button_in_bot_only_for_admin(on):
    row = guard.ban_ip("198.51.100.9", "тест", auto=True)
    assert "только администратор" in guard.handle_callback("gip", str(row["id"]), 12345)
    assert guard.ip_blocked("198.51.100.9")


def test_allow_list_never_banned(on, monkeypatch):
    monkeypatch.setattr(settings, "security_allow_ips", ["testclient"])
    c = new_client()
    for _ in range(10):
        c.get("/.env")
    assert c.get("/").status_code == 200
