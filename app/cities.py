"""Город по координатам — без внешних сервисов: координаты никуда не отправляются.

Справочник app/data/cities.json.gz — города мира от 5000 жителей из GeoNames (geonames.org, лицензия CC BY 4.0),
с русскими названиями. Пересобрать: tools/build_cities.py.
"""
from __future__ import annotations

import gzip
import json
import math
from functools import lru_cache
from pathlib import Path

DATA = Path(__file__).resolve().parent / "data" / "cities.json.gz"
NEAR_KM = 25   # в этом радиусе берём самый крупный город (район Хошимина → «Хошимин», а не «Binh Thanh»)
FAR_KM = 60    # дальше — город не подписываем


@lru_cache(maxsize=1)
def _index() -> dict[tuple[int, int], list[tuple[str, float, float, int]]]:
    """Сетка 1°×1°: для поиска смотрим только соседние клетки, а не все 70 тысяч городов."""
    grid: dict[tuple[int, int], list] = {}
    try:
        rows = json.load(gzip.open(DATA, "rt", encoding="utf-8"))
    except (OSError, ValueError):
        return grid
    for name, _cc, lat, lon, pop in rows:
        grid.setdefault((math.floor(lat), math.floor(lon)), []).append((name, lat, lon, pop))
    return grid


def _km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 6371 * 2 * math.asin(min(1.0, math.sqrt(a)))


def city_name(lat: float | None, lon: float | None) -> str | None:
    if lat is None or lon is None:
        return None
    grid = _index()
    near = []
    for dlat in (-1, 0, 1):
        for dlon in (-1, 0, 1):
            for name, clat, clon, pop in grid.get((math.floor(lat) + dlat, math.floor(lon) + dlon), ()):
                d = _km(lat, lon, clat, clon)
                if d <= FAR_KM:
                    near.append((d, pop, name))
    if not near:
        return None
    close = [x for x in near if x[0] <= NEAR_KM]
    if close:
        return max(close, key=lambda x: x[1])[2]
    return min(near)[2]


@lru_cache(maxsize=1)
def _all() -> list[tuple[str, str, float, float, int]]:
    try:
        rows = json.load(gzip.open(DATA, "rt", encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return sorted(((n, cc, lat, lon, pop) for n, cc, lat, lon, pop in rows), key=lambda r: -r[4])


_TR = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
               ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p", "r", "s", "t", "u", "f",
                "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "yu", "ya"], strict=True))


def _latin(name: str) -> str:
    return "".join(_TR.get(ch, ch) for ch in name)


def search(q: str, limit: int = 8) -> list[dict]:
    """Города по началу названия (по-русски или латиницей: «kiev», «moskva»), крупные первыми.
    Для ручного выбора, если геопозиция недоступна."""
    q = q.strip().lower().replace("ё", "е")
    if len(q) < 2:
        return []
    out = []
    for name, cc, lat, lon, _pop in _all():
        low = name.lower().replace("ё", "е")
        if low.startswith(q) or _latin(low).startswith(q):
            out.append({"name": name, "country": cc, "lat": lat, "lon": lon})
            if len(out) >= limit:
                break
    return out


VN_DATA = Path(__file__).resolve().parent / "data" / "vn_places.json"


def _norm(s: str) -> str:
    """Для сравнения: без регистра, ё→е, без вьетнамских значков, пробелов и дефисов («Mũi Né» = «muine»)."""
    import unicodedata

    s = s.lower().replace("ё", "е").replace("đ", "d").replace("ð", "d")
    s = "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")
    return "".join(c for c in s if c.isalnum())


@lru_cache(maxsize=1)
def _vn() -> list[tuple[dict, list[str]]]:
    """Города Вьетнама и популярные места (Муйне, Намбан…) — tools/build_vn_places.py. Порядок — по важности."""
    try:
        rows = json.loads(VN_DATA.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    out = []
    for r in rows:
        keys = {_norm(x) for x in [r["name"], *r.get("ru", []), *r.get("latin", [])]}
        keys |= {_latin(_norm(r["name"]))}  # «nyachang», «muyne» — русское название латиницей
        out.append(({"name": r["name"], "country": "VN", "lat": r["lat"], "lon": r["lon"], "vi": r["vi"]}, sorted(keys)))
    return out


def search_vn(q: str, limit: int = 8) -> list[dict]:
    """Поиск города в профиле — пока только Вьетнам. Сначала совпадения с начала названия, потом внутри."""
    q = _norm(q)
    if len(q) < 2:
        return []
    starts = [c for c, keys in _vn() if any(k.startswith(q) for k in keys)]
    inside = [c for c, keys in _vn() if len(q) >= 3 and c not in starts and any(q in k for k in keys)]
    return (starts + inside)[:limit]
