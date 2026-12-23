import io
import os
import tempfile

_tmp = tempfile.mkdtemp(prefix="spark-test-")
os.environ["DATA_DIR"] = _tmp
os.environ["FACE_MODE"] = "dev"
os.environ["DEV_MODE"] = "1"
os.environ["SMTP_HOST"] = ""
os.environ["ADMIN_EMAILS"] = "boss@example.com"
os.environ["DEMO_REPLY_DELAY"] = "0"
os.environ["DEMO_ENABLED"] = "1"
os.environ["LOGIN_EMAIL_CODE"] = "1"  # вход с кодом из письма тестируем включённым; выключенный — test_login_without_code  # демо тестируем включённым; выключенное — test_demo_disabled
os.environ["CALLS_ENABLED"] = "1"  # звонки тестируем включёнными; выключенный режим — в test_security.py
os.environ["CAPTCHA"] = "off"  # проверку на робота тестируем отдельно (test_captcha.py)
os.environ["TELEGRAM_ONLY"] = "0"  # сайт по почте тестируем открытым; закрытый — test_telegram_only.py
os.environ["GUARD"] = "0"  # сторож в общих тестах выключен (один «адрес» на все тесты); включённый — test_guard.py

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from app.ages import birth_for_age  # noqa: E402
from app.database import Base, engine  # noqa: E402
from app.main import app  # noqa: E402


@pytest.fixture(autouse=True)
def fresh_db():
    from app import ratelimit

    ratelimit._hits.clear()
    from app import feed_index

    feed_index.invalidate()  # у каждого теста своя база  # у всех тестов один «IP», счётчики попыток не должны переходить между тестами
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    yield


def jpeg_bytes(color="red") -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, "JPEG")
    return buf.getvalue()


def new_client() -> TestClient:
    return TestClient(app)


def register(client, email, password="Secret123"):
    r = client.post("/api/auth/register", json={"email": email, "password": password})
    assert r.status_code == 200, r.text
    r = client.post("/api/auth/verify-email", json={"email": email, "code": r.json()["dev_code"]})
    assert r.status_code == 200, r.text
    return r.json()


DEFAULT_INTERESTS = ("Кофейни", "Бег", "Техно")


def make_user(email, name="Тест", lat=55.75, lon=37.61, age=25, bio="Привет", gender="female",
              looking_for="any", interests=DEFAULT_INTERESTS, goals=("Свидания",)):
    c = new_client()
    register(c, email)
    r = c.put("/api/profile", json={"name": name, "birth_date": birth_for_age(age).isoformat(), "bio": bio, "gender": gender,
                                    "looking_for": looking_for, "interests": list(interests), "goals": list(goals),
                                    "accept_terms": True, "consent_pd": True, "confirm_age": True})
    assert r.status_code == 200, r.text
    r = c.post("/api/profile/photo", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")})
    assert r.status_code == 200, r.text
    r = c.post("/api/profile/verify-face", json={"frames": {"center": "data:image/jpeg;base64,AAAA"}, "consent": True})
    assert r.json()["ok"], r.text
    assert c.post("/api/profile/location", json={"lat": lat, "lon": lon}).status_code == 200
    c.user_id = c.get("/api/auth/me").json()["id"]
    return c
