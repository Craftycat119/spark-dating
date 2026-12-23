"""TELEGRAM_ONLY: сайт в браузере закрыт, COFI — только мини-приложение Telegram; по почте входят только администраторы."""
import pytest
from conftest import new_client, register
from test_push import TOKEN, _init_data

from app.config import settings


@pytest.fixture
def closed(monkeypatch):
    monkeypatch.setattr(settings, "telegram_only", True)
    monkeypatch.setattr(settings, "telegram_bot_token", TOKEN)


def test_web_signup_and_login_closed_for_users(closed, monkeypatch):
    c = new_client()
    assert c.get("/api/config").json()["telegram_only"] is True
    r = c.post("/api/auth/register", json={"email": "new@x.io", "password": "Secret123"})
    assert r.status_code == 403 and "только в Telegram" in r.json()["detail"]
    assert c.post("/api/auth/telegram/start").status_code == 403
    assert c.post("/api/auth/telegram/poll", json={"token": "x"}).status_code == 403
    assert c.post("/api/auth/demo").status_code == 404
    # старый аккаунт по почте: пароль верный, но войти на сайт нельзя
    monkeypatch.setattr(settings, "telegram_only", False)
    register(new_client(), "old@x.io")
    monkeypatch.setattr(settings, "telegram_only", True)
    r = c.post("/api/auth/login", json={"email": "old@x.io", "password": "Secret123"})
    assert r.status_code == 403
    assert c.post("/api/auth/login", json={"email": "old@x.io", "password": "wrong1A"}).status_code == 401  # без подсказок
    assert c.post("/api/auth/forgot-password", json={"email": "old@x.io"}).json()["status"] == "code_sent"


def test_admin_still_logs_in_by_email(closed, monkeypatch):
    monkeypatch.setattr(settings, "telegram_only", False)
    register(new_client(), "boss@example.com")  # ADMIN_EMAILS из conftest
    monkeypatch.setattr(settings, "telegram_only", True)
    c = new_client()
    r = c.post("/api/auth/login", json={"email": "boss@example.com", "password": "Secret123"})
    assert r.status_code == 200 and r.json()["status"] == "code_required"
    me = c.post("/api/auth/login/verify", json={"email": "boss@example.com", "code": r.json()["dev_code"]}).json()
    assert me["is_admin"] is True


def test_mini_app_login_works(closed):
    c = new_client()
    r = c.post("/api/auth/telegram/webapp", json={"init_data": _init_data({"id": 777, "first_name": "Аня"})})
    assert r.status_code == 200
    assert c.get("/api/auth/me").json()["name"] == "Аня"


def test_hidden_paths_are_404():
    c = new_client()
    for path in ("/.git/config", "/.ssh/id_rsa", "/.aws/credentials", "/x/.env"):
        assert c.get(path).status_code == 404, path
    assert c.get("/").status_code == 200 and c.get("/feed").status_code == 404  # разделы — только после #
