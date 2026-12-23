// Сканер лица: три кадра (прямо, поворот в одну сторону, в другую) → сервер сверяет с фото
import { getCamera, release } from "./media.js";
import { api } from "./api.js";
import { h } from "./ui.js";

const STEPS = [
  { pose: "center", text: "Смотрите прямо в камеру", arrow: "" },
  { pose: "left", text: "Поверните голову влево", arrow: "left" },
  { pose: "right", text: "Теперь поверните вправо", arrow: "right" },
];
const STEP_MS = 2600;

/** Голова-иконка: черты лица смещены в сторону поворота (turn: "", "left", "right"). */
export function headIcon(turn = "") {
  return `<svg class="head-ico" data-turn="${turn}" viewBox="0 0 48 48" aria-hidden="true">
    <g class="ears"><ellipse cx="9.5" cy="27" rx="3" ry="4.2"/><ellipse cx="38.5" cy="27" rx="3" ry="4.2"/></g>
    <ellipse class="skull" cx="24" cy="27" rx="14.5" ry="16"/>
    <g class="feat">
      <path class="hair" d="M9.6 24C9 13.5 15.5 7.5 24 7.5S39 13.5 38.4 24c-2.4-3.6-5.2-6-8.4-7.2-1.4 2.6-5.6 4.4-12 4.2-3.2 0-6.2 1.2-8.4 3z"/>
      <ellipse class="blush" cx="16.5" cy="32" rx="2.8" ry="1.7"/><ellipse class="blush" cx="31.5" cy="32" rx="2.8" ry="1.7"/>
      <circle class="eye" cx="18.5" cy="27" r="2.1"/><circle class="eye" cx="29.5" cy="27" r="2.1"/>
      <path class="line" d="M19.5 35.2c2.8 2.2 6.2 2.2 9 0"/>
    </g>
  </svg>`;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Где открыт COFI: Telegram на iPhone/Android/компьютере или обычный браузер — от этого зависит, где включать камеру. */
function where() {
  const tg = window.Telegram?.WebApp;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (tg?.initData) return tg.platform === "ios" ? "tg-ios" : tg.platform === "android" || tg.platform === "android_x" ? "tg-android" : "tg-desktop";
  return ios ? "ios" : /Android/.test(ua) ? "android" : "desktop";
}

/** Понятная причина, почему камера не включилась, и как это исправить именно на этом устройстве. */
export function cameraError(e) {
  const name = e?.name || "";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return { reason: "Камера не найдена. Откройте COFI на телефоне с фронтальной камерой.", denied: false };
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return { reason: "Камера занята другим приложением (звонок, камера, другой браузер). Закройте его и нажмите «Попробовать ещё раз».", denied: false };
  }
  const how = {
    "tg-ios": "Откройте Настройки iPhone → Telegram → включите «Камера». Затем вернитесь сюда и нажмите «Обновить страницу».",
    "tg-android": "Откройте настройки телефона → Приложения → Telegram → Разрешения → Камера → «Разрешить». Затем вернитесь сюда и нажмите «Обновить страницу».",
    "tg-desktop": "Разрешите Telegram доступ к камере в настройках компьютера (Конфиденциальность → Камера) и нажмите «Обновить страницу».",
    ios: "Нажмите «аА» в адресной строке → «Настройки веб-сайта» → Камера → «Разрешить», затем нажмите «Обновить страницу». Если не помогло: Настройки iPhone → Safari → Камера → «Спросить».",
    android: "Нажмите на значок слева от адреса сайта → Разрешения (Настройки сайта) → Камера → «Разрешить», затем нажмите «Обновить страницу».",
    desktop: "Нажмите на значок слева от адреса сайта → Камера → «Разрешить», затем нажмите «Обновить страницу».",
  }[where()];
  return { reason: `Нет доступа к камере. ${how}`, denied: true };
}

/** Кадры с камеры идут: размер известен и время видео движется. */
async function framesFlow(video, ms) {
  const t0 = performance.now();
  let last = -1;
  while (performance.now() - t0 < ms) {
    if (video.readyState >= 2 && video.videoWidth && video.currentTime !== last && last >= 0) return true;
    last = video.readyState >= 2 ? video.currentTime : last;
    await wait(150);
  }
  return false;
}

/** Средняя яркость кадра (0–255): чёрный кадр — камера ещё не проснулась или закрыта. */
function brightness(video) {
  try {
    const c = document.createElement("canvas");
    c.width = c.height = 24;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(video, 0, 0, 24, 24);
    const d = g.getImageData(0, 0, 24, 24).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
    return s / (d.length / 4);
  } catch {
    return 255; // не смогли прочитать — не мешаем проверке
  }
}

function grab(video) {
  const canvas = document.createElement("canvas");
  const w = Math.min(video.videoWidth, 720);
  canvas.width = w;
  canvas.height = Math.round((video.videoHeight / video.videoWidth) * w);
  canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.88);
}

/** Показывает сканер внутри root. Возвращает {ok, reason, profile}. */
export async function runScanner(root, { consent = false } = {}) {
  const el = h(`<div class="stack">
    <div class="scanner">
      <video playsinline muted autoplay></video><canvas class="live"></canvas>
      <div class="mask"></div><div class="oval"></div>
      <div class="arrow"></div><div class="countdown"></div>
      <div class="scan-tip" aria-live="assertive">
        <span class="scan-head">${headIcon()}</span>
        <span class="scan-copy"><span class="scan-step" hidden><span>Шаг</span> <b></b> / ${STEPS.length}</span><span class="instruction">Разрешите доступ к камере</span></span>
        <span class="scan-bars" hidden>${STEPS.map(() => "<i></i>").join("")}</span>
      </div>
      <button type="button" class="btn cam-start" hidden>Включить камеру</button>
    </div>
    <p class="muted small">Мы сравним лицо на камере с лицом на фото. Кадры со сканера не видны другим пользователям.</p>
  </div>`);
  root.replaceChildren(el);
  const video = el.querySelector("video");
  const oval = el.querySelector(".oval");
  const instruction = el.querySelector(".instruction");
  const arrow = el.querySelector(".arrow");
  const countdown = el.querySelector(".countdown");
  const tip = el.querySelector(".scan-tip");
  const stepBadge = el.querySelector(".scan-step");
  const head = el.querySelector(".scan-head .head-ico");
  const bars = el.querySelector(".scan-bars");
  bars.style.setProperty("--step-ms", `${STEP_MS}ms`);
  // подсказка «вспыхивает» при каждой смене шага, чтобы её точно заметили
  const flash = () => { tip.classList.remove("flash"); void tip.offsetWidth; tip.classList.add("flash"); };

  let stream;
  try {
    stream = await getCamera("user");
  } catch (e) {
    const { reason, denied } = cameraError(e);
    return { ok: false, reason, camera: denied ? "denied" : "error" };
  }
  // iPhone (и Telegram на нём): muted и playsinline нужно выставить свойствами, атрибутов из разметки WebKit не слушается —
  // иначе видео не играет и овал остаётся чёрным (тот же приём, что для фото с камеры в camera.js)
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  video.srcObject = stream;
  instruction.textContent = "Включаем камеру…";
  try { await video.play(); } catch { /* iPhone в режиме энергосбережения и часть Android ждут нажатия — ниже */ }
  // Видео не пошло само за 3 секунды — запускаем по нажатию (так разрешено на любом телефоне)
  if (!(await framesFlow(video, 3000))) {
    const btn = el.querySelector(".cam-start");
    instruction.textContent = "Нажмите, чтобы включить камеру";
    btn.hidden = false;
    await new Promise((r) => {
      btn.onclick = async () => {
        try { await video.play(); } catch { /* попробуем ещё раз ниже */ }
        if (await framesFlow(video, 3000)) r();
        else instruction.textContent = "Камера не включилась. Закройте другие приложения с камерой и нажмите ещё раз";
      };
    });
    btn.hidden = true;
  }
  // Картинку рисуем на canvas: в Telegram на iPhone сам <video> внутри Mini App часто остаётся чёрным,
  // хотя кадры с камеры идут (их же мы и отправляем на сверку). Если canvas не рисует — показываем само видео.
  const live = el.querySelector("canvas.live");
  const scanner = el.querySelector(".scanner");
  let drawing = true;
  const draw = () => {
    if (!drawing) return;
    if (video.videoWidth) {
      try {
        if (live.width !== video.videoWidth) { live.width = video.videoWidth; live.height = video.videoHeight; }
        live.getContext("2d").drawImage(video, 0, 0, live.width, live.height);
      } catch { scanner.classList.add("show-video"); }
    }
    requestAnimationFrame(draw);
  };
  draw();
  await wait(400);
  // Лицо должно быть видно: ждём, пока кадр перестанет быть чёрным (камера «просыпается», рука закрывает объектив)
  for (let t = 0; t < 40 && brightness(video) < 12; t++) {
    instruction.textContent = "Ничего не видно — откройте камеру и встаньте к свету";
    await wait(250);
  }
  instruction.textContent = "Поместите лицо в овал";
  await wait(900);

  const frames = {};
  try {
    for (const [i, step] of STEPS.entries()) {
      instruction.textContent = step.text;
      stepBadge.hidden = bars.hidden = false;
      stepBadge.querySelector("b").textContent = i + 1;
      [...bars.children].forEach((b, j) => { b.className = j < i ? "done" : j === i ? "now" : ""; });
      head.dataset.turn = step.arrow;
      tip.classList.toggle("turn", !!step.arrow);
      flash();
      navigator.vibrate?.(30);
      arrow.className = `arrow ${step.arrow}`;
      arrow.innerHTML = step.arrow ? "<i></i><i></i><i></i>" : "";
      oval.className = "oval active";
      for (let t = 3; t > 0; t--) {
        countdown.textContent = t;
        await wait(STEP_MS / 3);
      }
      countdown.textContent = "";
      frames[step.pose] = grab(video);
      oval.className = "oval ok";
      await wait(250);
    }
  } finally {
    drawing = false;
    release("video");
  }

  arrow.textContent = "";
  arrow.className = "arrow";
  head.dataset.turn = "";
  [...bars.children].forEach((b) => { b.className = "done"; });
  stepBadge.hidden = true;
  tip.classList.remove("turn");
  instruction.textContent = "Сверяем лицо с фото…";
  oval.className = "oval active";
  try {
    const res = await api.post("/api/profile/verify-face", { frames, consent });
    oval.className = res.ok ? "oval ok" : "oval";
    instruction.textContent = res.ok ? "Готово, это вы" : "Не получилось";
    return res;
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
