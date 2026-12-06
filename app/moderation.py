"""Проверка фото на обнажёнку и оружие — до того, как фото попадёт в анкету.

Две небольшие нейросети, обе работают через OpenCV (отдельных библиотек не нужно):
  * NudeNet (YOLOv8n, 12 МБ) — находит открытые интимные места;
  * MobileNetV2 (ImageNet, 14 МБ) — узнаёт на снимке автомат, винтовку, револьвер, шприц.

Это фильтр, а не модератор: явные случаи он ловит, но наркотики, символику и «хитрые» снимки
(рисунок, сильно обрезанное фото) нейросеть такого размера не распознаёт — на них остаются жалобы и админка.
Если модели не скачались, фото пропускаются (с предупреждением в журнале): регистрация не должна вставать.
"""
from __future__ import annotations

import io
import json
import logging
import threading
import urllib.request
import zipfile
from pathlib import Path

import numpy as np

from .config import settings

log = logging.getLogger("spark.moderation")

NUDE_MODEL = "nudenet_320n.onnx"
NUDE_WHEEL = "https://pypi.org/pypi/nudenet/3.4.2/json"  # модель лежит внутри пакета nudenet на PyPI
CLASS_MODEL = ("mobilenetv2-12.onnx",
               "https://media.githubusercontent.com/media/onnx/models/main/validated/vision/classification/mobilenet/model/mobilenetv2-12.onnx")

# Классы NudeNet (порядок выходов модели)
NUDE_LABELS = (
    "FEMALE_GENITALIA_COVERED", "FACE_FEMALE", "BUTTOCKS_EXPOSED", "FEMALE_BREAST_EXPOSED", "FEMALE_GENITALIA_EXPOSED",
    "MALE_BREAST_EXPOSED", "ANUS_EXPOSED", "FEET_EXPOSED", "BELLY_COVERED", "FEET_COVERED", "ARMPITS_COVERED",
    "ARMPITS_EXPOSED", "FACE_MALE", "BELLY_EXPOSED", "MALE_GENITALIA_EXPOSED", "ANUS_COVERED", "FEMALE_BREAST_COVERED",
    "BUTTOCKS_COVERED",
)
# Что не пускаем и с какой уверенности. Голый торс у мужчин, живот, ноги — можно.
NUDE_BLOCK = {
    "FEMALE_GENITALIA_EXPOSED": 0.4,
    "MALE_GENITALIA_EXPOSED": 0.4,
    "ANUS_EXPOSED": 0.4,
    "FEMALE_BREAST_EXPOSED": 0.5,
    "BUTTOCKS_EXPOSED": 0.55,
}
# Классы ImageNet: оружие и шприц (номер → порог)
WEAPONS = {413: 0.35, 763: 0.35, 764: 0.35, 471: 0.5, 657: 0.5, 744: 0.5}  # автомат, револьвер, винтовка, пушка, ракета ×2
DRUGS = {845: 0.6}  # шприц

NUDE_TEXT = "Фото не подходит: на нём обнажённое тело. Выберите другое фото."
WEAPON_TEXT = "Фото не подходит: на нём оружие. Выберите другое фото."
DRUG_TEXT = "Фото не подходит: похоже на запрещённые вещества. Выберите другое фото."


class ModerationError(Exception):
    """Фото не прошло проверку — текст для человека."""


class _Engine:
    def __init__(self, models_dir: Path):
        self.models_dir = models_dir
        self.nude = None
        self.classes = None
        self.failed = False
        self.lock = threading.RLock()  # сети OpenCV не потокобезопасны

    def _download_nude(self, path: Path) -> None:
        meta = json.loads(urllib.request.urlopen(NUDE_WHEEL, timeout=60).read())
        url = next(u["url"] for u in meta["urls"] if u["filename"].endswith(".whl"))
        wheel = urllib.request.urlopen(url, timeout=300).read()
        with zipfile.ZipFile(io.BytesIO(wheel)) as z:
            data = z.read("nudenet/320n.onnx")
        tmp = path.with_suffix(".part")
        tmp.write_bytes(data)
        tmp.rename(path)

    def load(self) -> bool:
        import cv2

        if self.nude is not None and self.classes is not None:
            return True
        if self.failed:
            return False
        try:
            self.models_dir.mkdir(parents=True, exist_ok=True)
            nude = self.models_dir / NUDE_MODEL
            if not nude.exists() or nude.stat().st_size < 1_000_000:
                log.info("Скачиваю модель %s ...", NUDE_MODEL)
                self._download_nude(nude)
            name, url = CLASS_MODEL
            cls = self.models_dir / name
            if not cls.exists() or cls.stat().st_size < 1_000_000:
                log.info("Скачиваю модель %s ...", name)
                tmp = cls.with_suffix(".part")
                urllib.request.urlretrieve(url, tmp)
                tmp.rename(cls)
            # читаем в память сами: OpenCV на Windows не открывает пути с кириллицей
            self.nude = cv2.dnn.readNetFromONNX(np.frombuffer(nude.read_bytes(), np.uint8))
            self.classes = cv2.dnn.readNetFromONNX(np.frombuffer(cls.read_bytes(), np.uint8))
            return True
        except Exception as exc:  # noqa: BLE001
            self.failed = True
            log.warning("Модели проверки фото не загрузились, фото не проверяются: %s", exc)
            return False

    def nudity(self, img) -> dict[str, float]:
        """Наибольшая уверенность по каждому классу NudeNet."""
        import cv2

        h, w = img.shape[:2]
        side = max(h, w)
        square = cv2.copyMakeBorder(img, 0, side - h, 0, side - w, cv2.BORDER_CONSTANT)
        blob = cv2.dnn.blobFromImage(square, 1 / 255.0, (320, 320), (0, 0, 0), swapRB=True, crop=False)
        with self.lock:
            self.nude.setInput(blob)
            out = self.nude.forward()
        rows = np.squeeze(out).T  # (кандидаты, 4 координаты + классы)
        best = rows[:, 4:].max(axis=0)
        return {label: float(best[i]) for i, label in enumerate(NUDE_LABELS)}

    def objects(self, img) -> np.ndarray:
        """Вероятности 1000 классов ImageNet."""
        import cv2

        rgb = cv2.cvtColor(cv2.resize(img, (224, 224), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        rgb = (rgb - (0.485, 0.456, 0.406)) / (0.229, 0.224, 0.225)
        blob = rgb.transpose(2, 0, 1)[None].astype(np.float32)
        with self.lock:
            self.classes.setInput(blob)
            logits = self.classes.forward()[0].astype(np.float64)
        e = np.exp(logits - logits.max())
        return e / e.sum()


_engine: _Engine | None = None
_engine_lock = threading.Lock()


def engine() -> _Engine:
    global _engine
    with _engine_lock:
        if _engine is None:
            _engine = _Engine(settings.face_models_dir)
        return _engine


def enabled() -> bool:
    from . import face_verify

    return not face_verify.is_dev_mode()


def verdict(img) -> str | None:
    """Почему фото нельзя (текст для человека) или None. img — BGR-картинка OpenCV."""
    eng = engine()
    if not eng.load():
        return None
    for label, score in eng.nudity(img).items():
        if score >= NUDE_BLOCK.get(label, 2):
            log.info("Фото отклонено: %s %.2f", label, score)
            return NUDE_TEXT
    probs = eng.objects(img)
    for idx, limit in WEAPONS.items():
        if probs[idx] >= limit:
            log.info("Фото отклонено: оружие (класс %s) %.2f", idx, probs[idx])
            return WEAPON_TEXT
    if sum(probs[i] for i in WEAPONS) >= 0.5:
        return WEAPON_TEXT
    for idx, limit in DRUGS.items():
        if probs[idx] >= limit:
            log.info("Фото отклонено: шприц %.2f", probs[idx])
            return DRUG_TEXT
    return None


def check_bytes(data: bytes) -> None:
    """Проверить файл картинки; ModerationError — если нельзя. В режиме разработки не проверяем."""
    if not enabled():
        return
    from . import face_verify

    try:
        img = face_verify.decode_image(data)
    except Exception:  # noqa: BLE001 — не картинка: это скажет сохранение файла
        return
    reason = verdict(img)
    if reason:
        raise ModerationError(reason)


def check_file(path: Path) -> None:
    check_bytes(path.read_bytes())


def preload() -> None:
    if engine().load():
        log.info("Модели проверки фото готовы")
