"""Ручной выбор города, если геопозиция запрещена (например, в Telegram отказали боту)."""
from conftest import make_user, new_client


def test_city_search_and_manual_location():
    me = make_user("city@x.io", name="Аня")
    rows = me.get("/api/profile/cities", params={"q": "Нячан"}).json()
    assert rows[0]["name"] == "Нячанг" and rows[0]["country"] == "VN"
    assert me.get("/api/profile/cities", params={"q": "мос"}).json()[0]["name"] == "Москва"  # крупные первыми
    assert me.get("/api/profile/cities", params={"q": "kiev"}).json()[0]["name"] == "Киев"  # латиницей тоже
    assert me.get("/api/profile/cities", params={"q": "м"}).json() == []
    assert new_client().get("/api/profile/cities", params={"q": "мос"}).status_code == 401
    c = rows[0]
    assert me.post("/api/profile/location", json={"lat": c["lat"], "lon": c["lon"]}).json()["city"] == "Нячанг"
