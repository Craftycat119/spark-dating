import { ApiError, EMBEDDED, api, connectSocket, disconnectSocket, on, send } from "./api.js";
import { initCalls, joinPendingCall, startCall } from "./call.js";
import { icons } from "./icons.js";
import { recordCircle, VoiceRecorder } from "./recorder.js";
import { audioMode, audioSessionSupported } from "./media.js";
import { headIcon, runScanner } from "./scanner.js";
import { isKofik, KOFIK_PACKS, KOFIK_SIZE, kofikUrl, REACTIONS, reactionUrl } from "./stickers.js";
import { mountThread } from "./threads.js";
import { renderGuide } from "./guide.js";
import { feedTabs, renderAnimals } from "./animals.js";
import { shrinkImage, takePhoto } from "./camera.js";
import { openAttachSheet } from "./attach.js";
import { createUploader } from "./uploads.js";
import { mountCaptcha } from "./captcha.js";
import { LEGAL_DOCS, renderTerms } from "./terms.js";
import { renderAds, renderGuestSupport, renderSupportHub, renderThread, reportUser } from "./support.js";
import { currentHash, navigate, onRoute } from "./router.js";
import { getThemePref, resolvedTheme, setTheme } from "./theme.js";
import { cityLabel, getLang, locale, setLang, t } from "./i18n.js";
import { $, $$, confirmDialog, esc, fmtDay, fmtDur, fmtShort, fmtTime, h, toast, wordmark } from "./ui.js";

const app = document.getElementById("app");

// ---------- Компьютер или телефон ----------
// Компьютер — есть мышь или тачпад и окно шире 1024 px: тогда боковое меню, лента в две колонки, чаты списком
// слева и перепиской справа. Телефоны, планшеты и Telegram (там окно узкое) — привычный вид для телефона.
const DESKTOP_MQ = matchMedia("(hover: hover) and (pointer: fine) and (min-width: 1024px)");
const isDesktop = () => DESKTOP_MQ.matches;
function applyDevice() {
  const was = document.documentElement.classList.contains("desktop");
  document.documentElement.classList.toggle("desktop", isDesktop());
  document.documentElement.classList.toggle("touch", !isDesktop());
  if (was !== isDesktop() && app.firstElementChild) rerender(); // окно растянули или сузили — экран под новый вид
}
DESKTOP_MQ.addEventListener?.("change", applyDevice);

// ---------- Автообновление ----------
// Приложение в Telegram часто остаётся открытым днями, и после обновления сервера у человека работает старый код:
// новые стикеры и реакции у него не видны. Сверяем версию при возвращении в приложение и раз в 10 минут;
// если вышла новая — перезагружаемся, но не посреди набора сообщения или загрузки файла.
// версия кода, который сейчас запущен, — из адреса этого файла (/static/v/<версия>/js/app.js)
const bootVersion = (import.meta.url.match(/\/static\/v\/([^/]+)\//) || [])[1] || null;
async function checkVersion() {
  if (!bootVersion) return; // разработка: файлы без версии
  try {
    const cfg = await fetch("/api/config", { cache: "no-store" }).then((r) => r.json());
    if (!cfg.version || cfg.version === bootVersion) return;
    const busy = document.querySelector(".composer textarea")?.value.trim() || document.querySelector(".upload-status:not([hidden])")
      || document.querySelector(".circle-recorder, .rec-bar, .scanner");
    if (busy) return; // обновимся при следующей проверке
    location.reload();
  } catch { /* нет сети — проверим позже */ }
}
checkVersion();
setInterval(checkVersion, 10 * 60 * 1000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkVersion(); });
applyDevice();
// На компьютере анкета и реклама открываются окном поверх страницы: щелчок мимо окна закрывает его
document.addEventListener("pointerdown", (e) => {
  if (!isDesktop() || e.button > 0) return;
  const pv = document.querySelector(".profile-view");
  if (!pv || pv.contains(e.target) || e.target.closest(".overlay, .toast-host, .lightbox, .media-viewer, .attach-sheet, .chat-screen, dialog")) return;
  e.preventDefault();
  pv.querySelector(".ad-close, .close")?.click();
});

const state = {
  config: null,
  me: null,
  unread: 0,
  openChat: null, // id открытого чата
  shownMatches: new Set(),
};

// ---------------- 3D ----------------

/** Подгружает three.js только когда нужен объёмный объект; без WebGL остаётся SVG-логотип. */
function mount3d(el, shape) {
  if (!el) return;
  import("./puff3d.js")
    .then(({ mountPuff }) => {
      // Экран меняется через View Transition: новый экран попадает на страницу не сразу.
      // Ждём, пока он появится, иначе 3D не встанет и останется плоский логотип поверх текста.
      const tryMount = (frames = 0) => {
        if (!el.isConnected || !el.clientWidth) {
          if (frames < 120) requestAnimationFrame(() => tryMount(frames + 1));
          return;
        }
        const fallback = el.querySelector(".wordmark");
        if (mountPuff(el, { shape }) && fallback) fallback.remove();
      };
      tryMount();
    })
    .catch(() => { /* без 3D всё работает */ });
}

// ---------------- Запуск и маршрутизация ----------------

async function boot() {
  window.__cofiBooted = true; // для boot-guard.js: модули загрузились и приложение запустилось
  // Сразу говорим Telegram «загрузилось» и включаем меню (⋯ → «Настройки» → «Открыть в браузере»):
  // раньше это происходило только после ответа сервера, и при плохой связи висела заглушка с квадратами
  if (tgApp()?.initData) {
    try { tgApp().ready(); tgApp().expand(); } catch { /* старый Telegram */ }
    setupTelegramMenu();
    setupTgTab();
  }
  try {
    state.config = await api.get("/api/config", 15000);
  } catch {
    return offlineScreen();
  }
  try {
    state.me = await api.get("/api/auth/me", 15000);
  } catch (ex) {
    if (ex.status === 0) return offlineScreen();
    state.me = null;
  }
  // гостевая ссылка (/g/<код>) без регистрации: только лента «Питомцы»
  if (!state.me) state.guest = await api.get("/api/guest/me").catch(() => null);
  await enterFromTelegram();
  if (state.me) afterLogin();
  // ссылки из уведомлений бота: /?chat=ID открывает чат, /?call=ID — входящий звонок, /?page=likes — «Отклики»
  const params = new URLSearchParams(location.search);
  if (params.has("chat") || params.has("call") || params.has("page")) {
    history.replaceState(null, "", location.pathname + (location.hash || "#/"));
    if (state.me && params.get("chat")) navigate(`#/chat/${Number(params.get("chat"))}`);
    const pages = { likes: "#/likes", chats: "#/chats", feed: "#/feed" };
    if (state.me && pages[params.get("page")]) navigate(pages[params.get("page")]);
    if (state.me && params.get("call") && state.config.calls_enabled) joinPendingCall(params.get("call"));
  }
  onRoute(route);
  route();
}

/** Открыли COFI как мини-приложение Telegram: Telegram кладёт подписанные данные в адрес (#tgWebAppData=…), входим по ним. */
/**
 * Открыли COFI как мини-приложение Telegram. Сразу не входим: человек видит стартовый экран и сам выбирает
 * «Войти через Telegram» (вход мгновенный, без перехода в бота). Сразу входим только по кнопкам из уведомлений
 * бота (?chat=, ?call=, ?page=): это уже зарегистрированный человек, лишний экран ему не нужен.
 */
async function enterFromTelegram() {
  tgInitData = telegramInitData(); // запоминаем до очистки адреса
  if (location.hash.includes("tgWebAppData=")) history.replaceState(null, "", location.pathname + location.search + "#/");
  if (!tgInitData) return;
  try { tgApp()?.ready(); tgApp()?.expand(); } catch { /* старый Telegram */ }
  setupTelegramMenu();
  watchHomeScreen();
  const fromNotification = /[?&](chat|call|page)=/.test(location.search);
  if (state.me && !state.me.birth_date && !state.me.is_admin && !fromNotification) {
    // анкета даже не начата (вход случился сам, как в прошлой версии): показываем стартовый экран
    try { await api.post("/api/auth/logout"); } catch { /* всё равно покажем стартовый экран */ }
    state.me = null;
  }
  if (state.me || !fromNotification) return;
  try {
    state.me = await api.post("/api/auth/telegram/webapp", { init_data: tgInitData });
  } catch (ex) {
    toast(`Вход из Telegram не удался: ${ex.message}`, { error: true, timeout: 7000 });
  }
}

let tgInitData = "";

/** Открыть COFI обычным сайтом в Chrome / Safari. Там можно войти через Telegram или почту. */
function openInBrowser() {
  const url = location.origin + "/";
  try { tgApp().openLink(url, { try_instant_view: false }); } catch { window.open(url, "_blank"); }
}

// Ярлык Telegram на экране телефона. Он открывает «главное мини-приложение» бота (BotFather → Bot Settings →
// Configure Mini App): без него ярлык создаётся, но по нажатию ничего не запускается.
let homeStatus = "unknown"; // unsupported | unknown | added | missed
function watchHomeScreen() {
  const wa = tgApp();
  if (!wa?.checkHomeScreenStatus) return;
  try {
    wa.checkHomeScreenStatus((s) => (homeStatus = s || "unknown"));
    wa.onEvent?.("homeScreenAdded", () => {
      homeStatus = "added";
      toast("Ярлык добавлен. Если он не открывает COFI, откройте COFI в Safari или Chrome и добавьте ярлык оттуда", { timeout: 8000 });
    });
    wa.onEvent?.("homeScreenFailed", () => shortcutHelp());
  } catch { /* старый Telegram */ }
}
const canShortcut = () => tgApp()?.platform === "ios" || (!!tgApp()?.addToHomeScreen && homeStatus !== "unsupported");

function shortcutHelp() {
  toast("Telegram не смог добавить ярлык. Откройте COFI в браузере (меню ⋯ → «Настройки» → «Открыть в браузере») и добавьте на экран оттуда", { error: true, timeout: 9000 });
}

function addShortcut() {
  if (homeStatus === "added") return toast("Ярлык COFI уже есть на экране телефона");
  // На iPhone ярлык Telegram часто не запускает мини-приложение. Надёжный путь — ярлык из Safari: он открывает COFI сразу
  if (tgApp()?.platform === "ios") return iphoneShortcut();
  try { tgApp().addToHomeScreen(); } catch { shortcutHelp(); }
}

function iphoneShortcut() {
  const el = h(`<div class="overlay sheet-overlay" role="dialog" aria-label="Ярлык на iPhone">
    <div class="bottom-sheet stack">
      <h2>Ярлык COFI на iPhone</h2>
      <p class="muted">Ярлык будет открывать COFI сразу в Telegram</p>
      <ol class="howto">
        <li>Нажмите «Открыть в Safari» ниже</li>
        <li>В Safari нажмите «Поделиться» (квадрат со стрелкой вверх)</li>
        <li>Выберите «На экран „Домой“» → «Добавить»</li>
      </ol>
      <button class="btn block" data-a="safari">${icons.globe} Открыть в Safari</button>
      <button class="btn quiet block" data-a="close">Закрыть</button>
    </div></div>`);
  document.body.append(el);
  el.onclick = (e) => {
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (!a && e.target !== el) return;
    el.remove();
    if (a === "safari") {
      const url = location.origin + "/tg";
      try { tgApp().openLink(url, { try_instant_view: false }); } catch { window.open(url, "_blank"); }
    }
  };
}

/**
 * Пункт «Настройки» во всплывающем меню Telegram (⋯ в правом верхнем углу). Свои пункты туда добавить нельзя,
 * Telegram разрешает только этот, поэтому по нажатию показываем своё меню. Работает на любом шаге, даже до входа.
 */
let tgMenuReady = false;
function setupTelegramMenu() {
  const wa = tgApp();
  if (!wa?.SettingsButton || tgMenuReady) return;
  tgMenuReady = true;
  try {
    wa.SettingsButton.show();
    wa.SettingsButton.onClick(openTgMenu);
  } catch { /* старый Telegram без кнопки настроек */ }
}

/** Свой язычок в правом верхнем углу (в Telegram): «Открыть в браузере» видно сразу, без ⋯ → «Настройки». */
function setupTgTab() {
  if ($(".tg-tab")) return;
  document.documentElement.classList.add("in-tg");
  const tab = h(`<button class="tg-tab" aria-label="Открыть в браузере и другое">${icons.globe}</button>`);
  tab.onclick = openTgMenu;
  document.body.append(tab);
}

function openTgMenu() {
  if ($(".tg-menu")) return;
  // меню выпадает из правого верхнего угла — прямо под кнопкой ⋯ Telegram, откуда его вызвали
  const el = h(`<div class="tg-menu" role="dialog" aria-label="Меню COFI">
    <div class="tg-drop" role="menu">
      ${state.config?.telegram_only ? "" : `<button class="tg-item main" role="menuitem" data-a="browser">${icons.globe}<span>Открыть в браузере</span></button>`}
      ${canShortcut() ? `<button class="tg-item" role="menuitem" data-a="home">${icons.phoneApp}<span>Ярлык на экран</span></button>` : ""}
      ${state.me ? `<a class="tg-item" role="menuitem" href="#/settings" data-a="settings">${icons.user}<span>Профиль и настройки</span></a>` : ""}
      ${state.me ? `<a class="tg-item" role="menuitem" href="#/support" data-a="support">${icons.headset}<span>Поддержка</span></a>` : ""}
    </div></div>`);
  document.body.append(el);
  requestAnimationFrame(() => el.classList.add("show"));
  const close = () => { el.classList.remove("show"); setTimeout(() => el.remove(), 180); };
  el.onclick = (e) => {
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (!a && e.target !== el) return;
    close();
    if (a === "browser") openInBrowser();
    else if (a === "home") addShortcut();
  };
  const onKey = (e) => { if (e.key === "Escape") { close(); removeEventListener("keydown", onKey); } };
  addEventListener("keydown", onKey);
}

const tgApp = () => window.Telegram?.WebApp;

/** Открывает бота сразу в приложении Telegram, страница при этом остаётся и ждёт подтверждения. */
function openTelegram(url) {
  if (url.startsWith("#")) return; // демо: имитация бота
  if (tgApp()?.initData !== undefined && tgApp()?.platform && tgApp().platform !== "unknown") {
    try { return tgApp().openTelegramLink(url); } catch { /* ниже обычный способ */ }
  }
  const m = url.match(/t\.me\/([^?]+)\?start=(.+)$/);
  if (m) location.href = `tg://resolve?domain=${m[1]}&start=${m[2]}`; // приложение Telegram, без ухода со страницы
}

/** Подписанные данные Telegram, если COFI открыт как мини-приложение (скрипт Telegram или адрес #tgWebAppData=…). */
function telegramInitData() {
  if (tgInitData) return tgInitData;
  if (tgApp()?.initData) return tgApp().initData;
  const hash = location.hash.slice(1);
  return hash.includes("tgWebAppData=") ? new URLSearchParams(hash).get("tgWebAppData") : "";
}

let presenceBound = false;

// ---- Геопозиция обновляется сама: уехал из Нячанга в Бангкок — лента и расстояния считаются от Бангкока ----
let lastAutoLocate = 0;
const kmBetween = (a, b) => {
  const r = (x) => (x * Math.PI) / 180;
  const d = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(d)));
};
async function geoAllowed() {
  try { return (await navigator.permissions?.query({ name: "geolocation" }))?.state === "granted"; } catch { return false; }
}
/** Тихо: только если разрешение уже дано (без вопросов), не чаще раза в 30 минут. */
async function autoLocate({ force = false } = {}) {
  const me = state.me;
  if (!me || me.is_demo || me.lat == null) return;
  if (!force && Date.now() - lastAutoLocate < 30 * 60 * 1000) return;
  lastAutoLocate = Date.now();
  let pos;
  if (!force) {
    // тихо: через Telegram — если доступ уже давали, в браузере — если разрешение уже есть
    const tg = await tgLocation(false);
    if (tg) pos = tg;
    else if (tg === null || !(await geoAllowed())) return;
  }
  try { pos = pos || (await getPosition()); } catch (ex) { if (force) toast(ex.message, { error: true }); return; }
  const age = me.location_updated_at ? Date.now() - Date.parse(me.location_updated_at) : Infinity;
  if (!force && kmBetween(me, pos) < 2 && age < 12 * 3600 * 1000) return; // на месте — ничего не меняем
  try {
    const r = await api.post("/api/profile/location", pos);
    const before = me.city_name;
    Object.assign(state.me, { lat: pos.lat, lon: pos.lon, city_name: r.city || null, location_updated_at: new Date().toISOString() });
    if (force || (r.city && r.city !== before)) toast(r.city ? `Местоположение обновлено: ${cityLabel(r.city)}` : "Местоположение обновлено");
    if (currentHash().startsWith("#/feed") || currentHash() === "#/" || currentHash() === "") rerender();
  } catch { /* не страшно — попробуем в следующий раз */ }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") autoLocate(); });

function afterLogin() {
  connectSocket();
  autoLocate();
  // Сообщаем серверу, видна ли страница: свёрнутое мини-приложение держит соединение,
  // но человек ничего не видит, и тогда сообщения и звонки нужно присылать в Telegram
  if (!presenceBound) {
    presenceBound = true;
    const presence = () => send({ type: "presence", visible: document.visibilityState === "visible" });
    on("socket:open", presence);
    document.addEventListener("visibilitychange", presence);
    window.addEventListener("pagehide", () => send({ type: "presence", visible: false }));
  }
  if (state.config.calls_enabled) initCalls(state.config, async (convId) => {
    try {
      const c = await api.get(`/api/chats/${convId}?limit=1`);
      return c.user;
    } catch { return null; }
  });
  refreshLocationSilently();
  refreshUnread();
}

const go = navigate;

/** Перерисовать экран с нуля (после смены языка: тексты собираются заново). */
function rerender() {
  app.replaceChildren();
  route();
}

function onboardingStep(me) {
  if (me.is_admin) return me.name ? null : "admin"; // администратору анкета не нужна, только имя
  if (!me.name || !me.birth_date || !me.terms_accepted) return "about";
  if (!me.gender || !me.looking_for) return "identity";
  if (!me.survey_done && !me.extras_done) return "extras"; // рост, вес, знак — только при первой регистрации
  if (!me.survey_done) return "survey";
  if (!me.photo_url) return "photo";
  if (!me.photo_ok) return "scan"; // взрослый мог сам пропустить проверку лица
  if (!me.has_location) return "location";
  return null;
}

let nextAuthMode = "login"; // какую вкладку открыть на экране входа при следующем показе

/** Открыто ли внутри Telegram (мини-приложение). */
const inTelegram = () => !!(tgInitData || telegramInitData());
/** Сайт закрыт (TELEGRAM_ONLY) и открыт в браузере не администратором. */
const webClosed = () => !!state.config?.telegram_only && !inTelegram() && !state.me?.is_admin;
const botLink = (start = "home") => (state.config.telegram_bot_username
  ? `https://t.me/${encodeURIComponent(state.config.telegram_bot_username)}?startapp=${start}` : "");

/** Заглушка в браузере: COFI теперь только в Telegram. */
function renderClosed() {
  const link = botLink();
  const root = screen(`
    <section class="hero3d closed-hero">
      <div class="stage" aria-hidden="true">${wordmark("COFI")}</div>
      <span class="brand">cofi<sup>°</sup></span>
      <button class="icon-btn theme-toggle" aria-label="Сменить тему">${themeIcon()}</button>
      <div class="hero-copy">
        <h1>COFI теперь живёт в Telegram</h1>
        <p>Знакомства и дружба по общим интересам — прямо в Telegram. Без почты и паролей: откройте бота и нажмите «Открыть COFI».</p>
        ${link ? `<a class="btn tg block closed-cta" href="${esc(link)}" target="_blank" rel="noopener">${icons.send} Открыть COFI в Telegram</a>` : ""}
        <div class="hero-foot"><a href="#/legal/terms">Соглашение</a><a href="#/legal/privacy">Персональные данные</a><a href="#/admin-login">Вход для администратора</a>
          <span class="lang-pick" translate="no">${[["ru", "RU"], ["uk", "UK"], ["en", "EN"]].map(([k, l]) => `<button class="lang-toggle${getLang() === k ? " on" : ""}" data-lang-set="${k}" aria-pressed="${getLang() === k}">${l}</button>`).join("")}</span></div>
      </div>
    </section>`, { nav: false, cls: "auth closed" });
  mount3d($(".stage", root), "knot");
  $$("[data-lang-set]", root).forEach((b) => (b.onclick = () => { if (b.dataset.langSet !== getLang()) { setLang(b.dataset.langSet); rerender(); } }));
  $(".theme-toggle", root).onclick = (e) => {
    setTheme(resolvedTheme() === "light" ? "dark" : "light");
    e.currentTarget.innerHTML = themeIcon();
  };
}

let renderHash = null; // какой экран сейчас рисуется: поздний ответ сервера для прежнего экрана не рисуется поверх

function route() {
  renderHash = currentHash();
  closeChat();
  $(".profile-view")?.remove();
  const page = currentHash().split("/")[1];
  // COFI только в Telegram: в обычном браузере — заглушка (документы и вход администратора остаются)
  if (webClosed() && page !== "terms" && page !== "legal") {
    if (page === "admin-login") return renderAuth("login");
    return renderClosed();
  }
  if (page === "guide") return showGuide();
  if (page === "terms") return renderTerms({ screen, go });
  if (page === "legal") return renderTerms({ screen, go, doc: currentHash().split("/")[2] });
  if (page === "ads") return renderAds({ screen, go, loggedIn: !!state.me });
  if (page === "help") return state.me ? go("#/support") : renderGuestSupport({ screen, go });
  if (!state.me && state.guest && page !== "auth") {
    if (page !== "animals") return go("#/animals");
    return renderAnimals({ screen: (html, o = {}) => screen(html, { ...o, nav: false }), state, go, guest: true });
  }
  if (!state.me) { const m = nextAuthMode; nextAuthMode = "login"; return renderAuth(m); }
  const step = onboardingStep(state.me);
  const [, name, arg] = currentHash().split("/");
  if (step && !["settings", "support"].includes(name)) return renderOnboarding(step);
  const ctx = { screen, state, go };
  switch (name) {
    case "animals": return renderAnimals(ctx);
    case "support": return arg ? renderThread({ screen, threadId: Number(arg) }) : renderSupportHub(ctx);
    case "chats": return renderChats();
    case "likes": return renderLikes();
    case "chat": return renderChats().then(() => openChat(Number(arg)));
    case "settings": return arg === "interests" ? renderSurvey({ editing: true }) : arg === "verify" ? stepScan({ voluntary: true }) : renderSettings();
    default: return renderFeed();
  }
}

function screen(html, { nav = true, cls = "" } = {}) {
  const main = h(`<main class="screen ${nav ? "" : "no-nav"} ${cls}">${html}</main>`);
  // Пока грузились данные, человек уже ушёл на другой экран — этот не показываем (иначе экраны «наслаиваются»)
  if (renderHash !== null && renderHash !== currentHash()) return main;
  const swap = () => {
    app.replaceChildren(main);
    if (nav) app.append(navBar());
  };
  // Плавная смена экранов там, где браузер умеет View Transitions
  if (document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches && app.firstElementChild) {
    document.startViewTransition(swap);
  } else swap();
  return main;
}

function navBar() {
  const cur = currentHash().split("/")[1] || "feed";
  const item = (key, label, icon) =>
    `<a href="#/${key}" class="${cur === key || (key === "chats" && cur === "chat") || (key === "feed" && cur === "animals") ? "on" : ""}">${icon}<span>${label}</span>${
      key === "chats" && state.unread ? `<b class="badge">${state.unread}</b>` : ""}</a>`;
  const nav = h(`<nav class="nav" aria-label="Разделы"><a class="nav-logo" href="#/feed" aria-label="COFI">cofi<span>°</span></a>${item("feed", "Ленты", icons.flame)}${item("chats", "Чаты", icons.chat)}${item("likes", "Отклики", icons.heartLine)}${item("settings", "Профиль", icons.user)}<a class="nav-extra${cur === "support" ? " on" : ""}" href="#/support">${icons.headset}<span>Поддержка</span></a></nav>`);
  nav.addEventListener("click", onNavTap);
  return nav;
}

let lastNavTap = 0;
/** Повторное нажатие на открытый раздел не открывает его заново, а прокручивает наверх; частые нажатия не копятся. */
function onNavTap(e) {
  const a = e.target.closest("a");
  if (!a) return;
  const now = Date.now();
  const same = a.getAttribute("href") === `#/${currentHash().split("/")[1] || "feed"}` && !currentHash().split("/")[2];
  if (same || now - lastNavTap < 350) {
    e.preventDefault();
    if (same) scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  lastNavTap = now;
}

function updateNavBadge() {
  const nav = $(".nav");
  if (nav) nav.replaceWith(navBar());
}

async function refreshUnread() {
  try {
    const chats = await api.get("/api/chats");
    state.unread = chats.reduce((s, c) => s + c.unread, 0);
    updateNavBadge();
  } catch { /* не критично */ }
}

async function reloadMe() {
  state.me = await api.get("/api/auth/me");
  return state.me;
}

// ---------------- Инструкция и демо ----------------

let stopGuide = null;

function showGuide() {
  stopGuide?.();
  const main = screen("", { nav: false, cls: "guide" });
  stopGuide = renderGuide(main, { loggedIn: !!state.me, onDemo: state.config.demo_enabled ? startDemo : null, calls: !!state.config.calls_enabled });
}

function startDemo() {
  // в демо две отдельные ленты: взрослая и подростковая, как в настоящем приложении
  const el = h(`<div class="overlay sheet-overlay" role="dialog" aria-label="Демо">
    <div class="bottom-sheet">
      <h2>Какое демо открыть</h2>
      <p class="muted">Подростки и взрослые в COFI никогда не пересекаются, поэтому ленты разные.</p>
      <button class="row-link" data-age="adult"><span><b>Мне 18 или больше</b><br><span class="muted small">Знакомства и питомцы, 10 анкет</span></span>${icons.arrow}</button>
      <button class="row-link" data-age="teen"><span><b>Мне 14–17</b><br><span class="muted small">Лента «Дружба», 6 анкет</span></span>${icons.arrow}</button>
      <button class="btn ghost block" data-close>Отмена</button>
    </div></div>`);
  $("[data-close]", el).onclick = () => el.remove();
  el.addEventListener("click", (e) => e.target === el && el.remove());
  $$("[data-age]", el).forEach((b) => (b.onclick = async () => {
    const teen = b.dataset.age === "teen";
    try {
      state.me = await api.post("/api/auth/demo", { teen });
    } catch (ex) {
      return toast(ex.message, { error: true });
    }
    el.remove();
    afterLogin();
    go("#/feed");
    toast(teen ? "Это демо ленты «Дружба»: свайп по нитке вниз, чтобы добавить в друзья" : "Это демо: свайп по нитке вниз, чтобы лайкнуть. Некоторые боты уже лайкнули вас", { timeout: 6000 });
  }));
  document.body.append(el);
}

function themeIcon() {
  return resolvedTheme() === "light" ? icons.moon : icons.sun;
}

// ---------------- Вход и регистрация ----------------

/** Кнопка «глаз» в поле пароля: показать / скрыть введённое. */
const pwEye = () => `<button type="button" class="pw-eye" data-pw-eye aria-label="Показать пароль" aria-pressed="false"><i class="ph ph-eye" aria-hidden="true"></i></button>`;

document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-pw-eye]");
  if (!btn) return;
  e.preventDefault();
  const input = btn.parentElement.querySelector("input");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  btn.setAttribute("aria-pressed", String(show));
  btn.setAttribute("aria-label", show ? "Скрыть пароль" : "Показать пароль");
  btn.innerHTML = `<i class="ph ph-eye${show ? "-slash" : ""}" aria-hidden="true"></i>`;
  input.focus();
});

function renderAuth(mode = "login") {
  const tgOnly = !!state.config.telegram_only;
  const adminOnly = tgOnly && !inTelegram(); // браузер: по почте входит только администратор
  const tgButtonOnly = tgOnly && inTelegram(); // мини-приложение: вход только через Telegram
  if (adminOnly) mode = "login";
  const sheet = `
    <div class="panel stack sheet">
      ${adminOnly ? `<h2 style="margin:0">Вход для администратора</h2><p class="hint" style="margin-top:-6px">Пользователи входят в COFI только через Telegram</p>` : ""}
      <div class="tabs" role="tablist" ${adminOnly || tgButtonOnly ? "hidden" : ""}>
        <button role="tab" data-mode="login" class="${mode === "login" ? "on" : ""}">Вход</button>
        <button role="tab" data-mode="register" class="${mode === "register" ? "on" : ""}">Регистрация</button>
      </div>
      <form class="stack" novalidate ${tgButtonOnly ? "hidden" : ""}>
        <label class="field"><span>Почта</span><input class="input" type="email" name="email" autocomplete="email" required></label>
        <label class="field"><span>Пароль</span><span class="pw-wrap"><input class="input" type="password" name="password" autocomplete="${mode === "login" ? "current-password" : "new-password"}" required>${pwEye()}</span></label>
        ${mode === "register" ? `<ul class="checklist" id="pw-rules">
          <li data-rule="len">Не меньше 8 символов</li><li data-rule="upper">Хотя бы одна заглавная буква</li><li data-rule="digit">Хотя бы одна цифра</li></ul>` : ""}
        <div data-captcha></div>
        <p class="error-text" id="auth-error" hidden></p>
        <button class="btn block" type="submit">${mode === "login" ? "Войти" : "Создать аккаунт"}</button>
        ${mode === "register" ? `<p class="auth-legal">COFI в режиме бесплатного тестирования. Знакомства с 18 лет, с 14 до 17 только «Дружба». Создавая аккаунт, вы принимаете <a href="#/legal/terms" data-doc="terms">Пользовательское соглашение</a> и <a href="#/legal/rules" data-doc="rules">Правила</a></p>` : ""}
        ${mode === "login" ? `<button type="button" class="link" id="forgot" style="align-self:flex-start">Забыли пароль?</button>` : ""}
      </form>
      <div class="divider" ${tgOnly ? "hidden" : ""}>или</div>
      <button type="button" class="btn tg block" id="tg-login" ${adminOnly ? "hidden" : ""}>${icons.send} Войти через Telegram</button>
      <p class="hint" style="text-align:center" ${adminOnly ? "hidden" : ""}>${tgButtonOnly ? "Почта и пароль не нужны — Telegram подтвердит, что это вы" : "Через Telegram почта и пароль не нужны, только подтверждение фото."}</p>
      ${adminOnly ? `<a class="help-link" href="#/">${icons.back} Назад</a>` : ""}
      <a class="help-link" href="#/help">${icons.headset} Не получается войти? Напишите в поддержку</a>
    </div>`;
  // Повторный вызов (переключение вкладок) меняет только панель, 3D-сцена остаётся
  let root = $(".screen.auth");
  if (root) {
    const fresh = h(sheet);
    fresh.style.animation = "none";
    $(".sheet", root).replaceWith(fresh);
  } else {
    root = screen(`
    <section class="hero3d">
      <div class="stage" aria-hidden="true">${wordmark("COFI")}</div>
      <span class="brand">cofi<sup>°</sup></span>
      <button class="icon-btn theme-toggle" aria-label="Сменить тему">${themeIcon()}</button>
      <div class="hero-copy">
        <h1>Знакомства, где общее находится сразу</h1>
        <p>Отметьте, что любите, и мы покажем людей рядом с похожими интересами.</p>
        <div class="hero-links">
          ${state.config.demo_enabled && !state.config.telegram_only ? `<button class="chip hot" data-demo>Демо без регистрации</button>` : ""}
          <a class="chip" href="#/guide">Как это работает</a>
          ${state.config.telegram_bot_username && !tgApp()?.initData && !state.config.telegram_only ? `<a class="chip tg-chip" href="https://t.me/${encodeURIComponent(state.config.telegram_bot_username)}" target="_blank" rel="noopener">${icons.send} Перейти в Telegram</a>` : ""}
        </div>
        <div class="hero-foot"><a href="#/help">Поддержка</a><a href="#/ads">Реклама в COFI</a><span class="lang-pick" translate="no">${[["ru", "RU"], ["uk", "UK"], ["en", "EN"]].map(([k, l]) => `<button class="lang-toggle${getLang() === k ? " on" : ""}" data-lang-set="${k}" aria-pressed="${getLang() === k}">${l}</button>`).join("")}</span></div>
      </div>
    </section>
${sheet}`, { nav: false, cls: "auth" });
    mount3d($(".stage", root), "knot");
    $("[data-demo]", root)?.addEventListener("click", startDemo);
    $$("[data-lang-set]", root).forEach((b) => (b.onclick = () => { if (b.dataset.langSet !== getLang()) { setLang(b.dataset.langSet); rerender(); } }));
    $(".theme-toggle", root).onclick = (e) => {
      setTheme(resolvedTheme() === "light" ? "dark" : "light");
      e.currentTarget.innerHTML = themeIcon();
    };
  }
  $$("[data-mode]", root).forEach((b) => (b.onclick = () => renderAuth(b.dataset.mode)));
  const form = $("form", root);
  const err = $("#auth-error", root);
  const robot = mountCaptcha($("[data-captcha]", root), state.config.captcha);
  const showErr = (m) => { err.textContent = m; err.hidden = !m; };

  if (mode === "register") {
    form.password.addEventListener("input", () => {
      const v = form.password.value;
      const ok = { len: v.length >= 8, upper: /\p{Lu}/u.test(v), digit: /\d/.test(v) };
      $$("#pw-rules li", root).forEach((li) => li.classList.toggle("ok", ok[li.dataset.rule]));
    });
  }

  form.onsubmit = async (e) => {
    e.preventDefault();
    showErr("");
    const email = form.email.value.trim();
    const password = form.password.value;
    if (!email || !password) return showErr("Введите почту и пароль");
    const btn = $("button[type=submit]", form);
    btn.disabled = true;
    try {
      if (mode === "register") {
        const r = await api.post("/api/auth/register", { email, password, ...robot.values() });
        renderCode(email, r.dev_code);
        if (r.status === "code_pending") toast(`Код уже отправлен на эту почту. ${r.detail}`);
      } else {
        const r = await api.post("/api/auth/login", { email, password, ...robot.values() });
        if (r.status === "code_required" || r.status === "code_pending") {
          renderLoginCode(email, r.dev_code);
          if (r.status === "code_pending") toast(`Код уже отправлен на почту. ${r.detail}`);
          return;
        }
        state.me = r;
        if (adminOnly && r.is_admin) { location.href = "/admin"; return; }
        afterLogin();
        go("#/feed");
      }
    } catch (ex) {
      if (ex.code === "email_not_verified") return renderCode(email, ex.detail.dev_code);
      showErr(ex.message);
      robot.refresh(); // картинка одноразовая: после любой неудачи — новая
    } finally {
      btn.disabled = false;
    }
  };

  $("#forgot", root)?.addEventListener("click", () => renderForgot(form.email.value.trim()));

  $("#tg-login", root).onclick = telegramLogin;
}

/** Вход через бота: ссылка t.me/<бот>?start=login_…, человек жмёт «Войти» в Telegram, страница ждёт подтверждения. */
async function telegramLogin() {
  // Внутри мини-приложения Telegram уже знает, кто вы: входим сразу, без перехода в бота
  const initData = telegramInitData();
  if (initData) {
    try {
      state.me = await api.post("/api/auth/telegram/webapp", { init_data: initData });
      afterLogin();
      go("#/feed");
      return;
    } catch (ex) {
      toast(ex.message, { error: true });
    }
  }
  let start;
  try {
    start = await api.post("/api/auth/telegram/start");
  } catch (ex) {
    return toast(ex.message, { error: true, timeout: 6000 });
  }
  const el = h(`<div class="overlay sheet-overlay" role="dialog" aria-label="Вход через Telegram">
    <div class="bottom-sheet tg-sheet">
      <div class="tg-head"><span class="tg-logo">${icons.send}</span><b>Telegram</b></div>
      <h2>Подтвердите вход в Telegram</h2>
      <p class="muted">Откройте бота COFI, нажмите «Запустить», затем «Войти». Эта страница войдёт сама.</p>
      <a class="btn tg block" href="${esc(start.url)}" target="_blank" rel="noopener">${icons.send} Открыть Telegram</a>
      <p class="hint tg-wait"><span class="spinner"></span> Ждём подтверждения…</p>
      <button class="btn ghost block" data-close>Отмена</button>
    </div></div>`);
  let active = true;
  const close = () => { active = false; el.remove(); };
  $("[data-close]", el).onclick = close;
  document.body.append(el);
  openTelegram(start.url);
  $("a.btn.tg", el).onclick = (e) => { e.preventDefault(); openTelegram(start.url); };
  const deadline = Date.now() + start.expires_in * 1000;
  while (active && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!active) return;
    try {
      const r = await api.post("/api/auth/telegram/poll", { token: start.token });
      if (r.status === "ok") {
        close();
        state.me = r.user;
        afterLogin();
        go("#/feed");
        return;
      }
    } catch (ex) {
      close();
      return toast(ex.message, { error: true });
    }
  }
  if (active) { close(); toast("Время на подтверждение вышло, попробуйте ещё раз", { error: true }); }
}

function codeInputs(container, onComplete) {
  const boxes = $$("input", container);
  const value = () => boxes.map((b) => b.value).join("");
  boxes.forEach((box, i) => {
    box.addEventListener("input", () => {
      box.value = box.value.replace(/\D/g, "").slice(-1);
      if (box.value && i < boxes.length - 1) boxes[i + 1].focus();
      if (value().length === boxes.length) onComplete(value());
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !box.value && i > 0) boxes[i - 1].focus();
    });
    box.addEventListener("paste", (e) => {
      const digits = (e.clipboardData.getData("text") || "").replace(/\D/g, "").slice(0, boxes.length);
      if (!digits) return;
      e.preventDefault();
      digits.split("").forEach((d, j) => (boxes[j].value = d));
      boxes[Math.min(digits.length, boxes.length - 1)].focus();
      if (digits.length === boxes.length) onComplete(digits);
    });
  });
  boxes[0].focus();
  return { clear: () => { boxes.forEach((b) => (b.value = "")); boxes[0].focus(); } };
}

const codeBoxesHtml = `<div class="code-boxes">${'<input class="input" inputmode="numeric" maxlength="1" autocomplete="one-time-code" aria-label="Цифра кода">'.repeat(6)}</div>`;

function renderCode(email, devCode) {
  const root = screen(`
    ${backBtn()}
    <div class="stack">
      <h1>Проверьте почту</h1>
      <p class="muted">Мы отправили 6-значный код на <b style="color:var(--text)">${esc(email)}</b>. Если письма нет пару минут, проверьте папку «Спам».</p>
      ${devCode ? `<p class="hint">Режим разработки, почта не настроена. Код: <b>${esc(devCode)}</b></p>` : ""}
      ${codeBoxesHtml}
      <p class="error-text" id="code-error" hidden></p>
      <button class="btn ghost" id="resend">Отправить код ещё раз</button>
      <button class="link" id="back" style="align-self:flex-start">Изменить почту</button>
    </div>`, { nav: false });
  const err = $("#code-error", root);
  const inputs = codeInputs($(".code-boxes", root), async (code) => {
    err.hidden = true;
    try {
      state.me = await api.post("/api/auth/verify-email", { email, code });
      afterLogin();
      go("#/feed");
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
      inputs.clear();
    }
  });
  $("#resend", root).onclick = async () => {
    try {
      const r = await api.post("/api/auth/resend-code", { email });
      toast("Новый код отправлен" + (r.dev_code ? `: ${r.dev_code}` : ""));
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  $("#back", root).onclick = () => renderAuth("register");
  bindBack(root, () => renderAuth("register"));
}

/** Второй шаг входа по почте: код из письма. Без него пароль сам по себе не впускает. */
function renderLoginCode(email, devCode) {
  const root = screen(`
    ${backBtn()}
    <div class="stack">
      <h1>Код из письма</h1>
      <p class="muted">Для защиты аккаунта при каждом входе по почте мы присылаем код. Он ушёл на <b style="color:var(--text)">${esc(email)}</b>. Если письма нет пару минут, проверьте папку «Спам».</p>
      ${devCode ? `<p class="hint">Режим разработки, почта не настроена. Код: <b>${esc(devCode)}</b></p>` : ""}
      ${codeBoxesHtml}
      <p class="error-text" id="code-error" hidden></p>
      <button class="btn ghost" id="resend">Отправить код ещё раз</button>
      <button type="button" class="btn tg block" id="tg-instead">${icons.send} Письмо не приходит? Войти через Telegram</button>
      <p class="hint">Не вы пытаетесь войти? Смените пароль через «Забыли пароль?».</p>
    </div>`, { nav: false });
  const err = $("#code-error", root);
  const inputs = codeInputs($(".code-boxes", root), async (code) => {
    err.hidden = true;
    try {
      state.me = await api.post("/api/auth/login/verify", { email, code });
      if (state.config.telegram_only && !inTelegram() && state.me.is_admin) { location.href = "/admin"; return; }
      afterLogin();
      go("#/feed");
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
      inputs.clear();
    }
  });
  $("#resend", root).onclick = async () => {
    try {
      const r = await api.post("/api/auth/login/resend", { email });
      toast("Новый код отправлен" + (r.dev_code ? `: ${r.dev_code}` : ""));
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  $("#tg-instead", root).onclick = telegramLogin;
  bindBack(root, () => renderAuth("login"));
}

function renderForgot(prefill = "") {
  const root = screen(`
    ${backBtn()}
    <div class="stack">
      <h1>Новый пароль</h1>
      <p class="muted">Пришлём код на почту, после чего вы зададите новый пароль.</p>
      <form class="stack" id="f1">
        <label class="field"><span>Почта</span><input class="input" type="email" name="email" value="${esc(prefill)}" required></label>
        <div data-captcha></div>
        <button class="btn block">Получить код</button>
      </form>
      <form class="stack" id="f2" hidden>
        <p class="hint" id="dev-hint" hidden></p>
        <label class="field"><span>Код из письма</span><input class="input" name="code" inputmode="numeric" maxlength="6" required></label>
        <label class="field"><span>Новый пароль</span><span class="pw-wrap"><input class="input" type="password" name="password" autocomplete="new-password" required>${pwEye()}</span></label>
        <p class="hint">Не меньше 8 символов, заглавная буква и цифра.</p>
        <button class="btn block">Сохранить пароль и войти</button>
      </form>
      <button class="link" id="back" style="align-self:flex-start">Вернуться ко входу</button>
    </div>`, { nav: false });
  const f1 = $("#f1", root), f2 = $("#f2", root);
  const robot = mountCaptcha($("[data-captcha]", f1), state.config.captcha);
  f1.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api.post("/api/auth/forgot-password", { email: f1.email.value.trim(), ...robot.values() });
      f2.hidden = false;
      if (r.dev_code) { $("#dev-hint", root).hidden = false; $("#dev-hint", root).textContent = `Режим разработки: код ${r.dev_code}`; }
      f2.code.focus();
    } catch (ex) { toast(ex.message, { error: true }); robot.refresh(); }
  };
  f2.onsubmit = async (e) => {
    e.preventDefault();
    try {
      state.me = await api.post("/api/auth/reset-password", { email: f1.email.value.trim(), code: f2.code.value.trim(), password: f2.password.value });
      afterLogin();
      go("#/feed");
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  $("#back", root).onclick = () => renderAuth("login");
  bindBack(root, () => renderAuth("login"));
}

// ---------------- Онбординг ----------------

const STEP_ORDER = ["about", "identity", "extras", "survey", "photo", "scan", "location"];

/** Кнопка «Назад» над шагом регистрации. */
const backBtn = (label = "Назад") => `<button type="button" class="back-btn" data-step-back>${icons.back}<span>${label}</span></button>`;

function bindBack(root, fn) {
  $("[data-step-back]", root)?.addEventListener("click", fn);
}

/** Выйти из незавершённой регистрации и вернуться к выбору способа: почта или Telegram. */
async function changeSignupMethod() {
  try { await api.post("/api/auth/logout"); } catch {}
  disconnectSocket();
  state.me = null;
  nextAuthMode = "register";
  go("#/");
}

const STEP_BACK = {
  about: changeSignupMethod,
  identity: () => stepAbout(),
  extras: () => stepIdentity(),
  survey: () => stepExtras({ fromEnd: true }),
  photo: () => renderSurvey({ fromEnd: true }),
  scan: () => stepPhoto(),
  location: () => stepScan(),
};

function stepsBar(step) {
  const i = STEP_ORDER.indexOf(step);
  return `${backBtn(step === "about" ? "Сменить способ входа" : "Назад")}<div class="steps" aria-label="Шаг ${i + 1} из ${STEP_ORDER.length}">${STEP_ORDER.map((_, j) => `<i class="${j <= i ? "done" : ""}"></i>`).join("")}</div>`;
}

async function nextStep() {
  await reloadMe();
  route();
}

function renderOnboarding(step) {
  ({ admin: stepAdminName, about: stepAbout, identity: stepIdentity, extras: () => stepExtras(), survey: () => renderSurvey(), photo: stepPhoto, scan: stepScan, location: stepLocation })[step]();
}

function choiceGroup(name, options, value, cols = Object.keys(options).length) {
  return `<div class="choice-grid" style="grid-template-columns:repeat(${cols},1fr)" role="radiogroup">${Object.entries(options).map(([k, label]) =>
    `<button type="button" class="chip" data-name="${name}" data-value="${k}" aria-pressed="${k === value}">${esc(label)}</button>`).join("")}</div>`;
}

function bindChoice(root, name, onPick) {
  $$(`[data-name="${name}"]`, root).forEach((b) => (b.onclick = () => {
    $$(`[data-name="${name}"]`, root).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    onPick(b.dataset.value);
  }));
}

/** «2001-03-07» → «07.03.2001» */
const isoToRu = (iso) => (iso || "").split("-").reverse().join(".");
/** «07.03.2001» → «2001-03-07», или "" если такой даты нет (31.02, 15.13 и т. п.) */
function ruToIso(text) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text || "");
  if (!m) return "";
  const [, d, mo, y] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return "";
  return `${m[3]}-${m[2]}-${m[1]}`;
}

function ageOf(birth) {
  if (!birth) return null;
  const b = new Date(birth), now = new Date();
  return now.getFullYear() - b.getFullYear() - (now < new Date(now.getFullYear(), b.getMonth(), b.getDate()) ? 1 : 0);
}

/** Текст плашки о возрасте: взрослым — «мне есть 18», подросткам — согласие родителя. */
function ageConsentText(birth) {
  const age = ageOf(birth);
  if (age !== null && age < 18) {
    return "Мне от 14 до 17 лет. Мой законный представитель ознакомлен с документами COFI и согласен с регистрацией. Мне будет доступна только лента «Дружба»";
  }
  return "Подтверждаю, что мне исполнилось 18 лет";
}

/** Варианты сексуальности под выбранный пол: девушке — «лесби», парню — «гей», небинарным — оба. */
function orientationsFor(gender) {
  const all = state.config.orientations || {};
  const keys = state.config.orientations_by_gender?.[gender] || Object.keys(all);
  return Object.fromEntries(keys.filter((k) => k in all).map((k) => [k, all[k]]));
}

/**
 * Пол, сексуальность (с 18 лет) и два отдельных переключателя «показывать в анкете».
 * Всё в одном спокойном блоке: сексуальность свёрнута и необязательна.
 */
function identityFields(box, pick, age) {
  const adult = age === null || age >= 18;
  const genders = adult ? state.config.genders : state.config.teen_genders || state.config.genders;
  if (!(pick.gender in genders)) pick.gender = null;
  if (!adult) pick.orientation = null;
  const withSexuality = adult && !!state.config.orientations;
  const draw = () => {
    const opts = orientationsFor(pick.gender);
    if (pick.orientation && !(pick.orientation in opts)) pick.orientation = "";
    const current = pick.orientation ? opts[pick.orientation] : "не указана";
    box.innerHTML = `
      <div class="field"><span>Пол</span>${choiceGroup("gender", genders, pick.gender, 3)}</div>
      <div class="identity-box">
        ${withSexuality ? `<details class="soft-details" ${box.dataset.open ? "open" : ""}>
          <summary><span>Сексуальность</span><span class="muted">${esc(current)}</span></summary>
          <div class="chips small-chips">${Object.entries(opts).map(([k, l]) =>
            `<button type="button" class="chip" data-name="orientation" data-value="${k}" aria-pressed="${k === pick.orientation}">${esc(l)}</button>`).join("")}</div>
          <p class="hint">Необязательно. Нажмите ещё раз, чтобы снять выбор</p>
        </details>` : ""}
        ${withSexuality && pick.orientation && !state.me.consent_sexuality ? `<label class="check consent small"><input type="checkbox" data-sex-consent ${pick.consent_sexuality ? "checked" : ""}>
          <span>Даю <a href="#/legal/sexuality" data-doc="sexuality">согласие на обработку сведений о сексуальности</a></span></label>` : ""}
        <label class="switch compact"><input type="checkbox" data-show="show_identity" ${pick.show_identity !== false ? "checked" : ""}>
          <span class="label">Показывать пол в анкете</span></label>
        ${withSexuality ? `<label class="switch compact"><input type="checkbox" data-show="show_orientation" ${pick.show_orientation !== false ? "checked" : ""}>
          <span class="label">Показывать сексуальность</span></label>` : ""}
        <p class="hint">Скрытое не видно другим. Подбор по «кого ищу» работает всё равно</p>
      </div>`;
    bindChoice(box, "gender", (v) => { pick.gender = v; draw(); });
    $$('[data-name="orientation"]', box).forEach((b) => (b.onclick = () => {
      pick.orientation = pick.orientation === b.dataset.value ? "" : b.dataset.value;
      box.dataset.open = "1";
      draw();
    }));
    $("details", box)?.addEventListener("toggle", (e) => (e.target.open ? (box.dataset.open = "1") : delete box.dataset.open));
    $$("[data-show]", box).forEach((x) => (x.onchange = () => (pick[x.dataset.show] = x.checked)));
    $("[data-sex-consent]", box)?.addEventListener("change", (e) => (pick.consent_sexuality = e.target.checked));
  };
  draw();
}

const identityPick = (me) => ({
  gender: me.gender, looking_for: me.looking_for, orientation: me.orientation || "",
  show_identity: me.show_identity !== false, show_orientation: me.show_orientation !== false,
});

const ZODIAC_SIGNS = { aries: "♈", taurus: "♉", gemini: "♊", cancer: "♋", leo: "♌", virgo: "♍", libra: "♎", scorpio: "♏", sagittarius: "♐", capricorn: "♑", aquarius: "♒", pisces: "♓" };

/** Знак зодиака по дате рождения — подсказка, человек может выбрать другой или пропустить. */
function zodiacOf(birth) {
  if (!birth) return null;
  const d = new Date(birth), md = (d.getMonth() + 1) * 100 + d.getDate();
  const edges = [[120, "capricorn"], [219, "aquarius"], [321, "pisces"], [420, "aries"], [521, "taurus"], [621, "gemini"],
    [723, "cancer"], [823, "leo"], [923, "virgo"], [1023, "libra"], [1122, "scorpio"], [1222, "sagittarius"], [1232, "capricorn"]];
  return edges.find(([edge]) => md < edge)[1];
}

/** Рост, вес и знак зодиака: по экрану на каждый, всё можно пропустить. Подросткам вес не предлагаем. */
function stepExtras({ fromEnd = false } = {}) {
  const me = state.me;
  const parts = me.age_group === "teen" ? ["height", "zodiac"] : ["height", "weight", "zodiac"];
  const vals = { height_cm: me.height_cm || 170, weight_kg: me.weight_kg || 65, zodiac: me.zodiac || zodiacOf(me.birth_date) };
  const chosen = { height_cm: !!me.height_cm, weight_kg: !!me.weight_kg, zodiac: !!me.zodiac };
  let i = fromEnd ? parts.length - 1 : 0;
  const finish = async () => {
    const data = { extras_done: true };
    for (const k of ["height_cm", "weight_kg", "zodiac"]) data[k] = chosen[k] ? vals[k] : 0;
    data.zodiac = chosen.zodiac ? vals.zodiac : "";
    try { state.me = await api.put("/api/profile", data); nextStep(); } catch (ex) { toast(ex.message, { error: true }); }
  };
  const next = () => (i < parts.length - 1 ? (i++, draw()) : finish());
  const slider = (key, min, max, unit) => `
    <div class="big-value"><b data-val>${vals[key]}</b><span>${unit}</span></div>
    <input type="range" class="big-range" min="${min}" max="${max}" value="${vals[key]}" data-range="${key}" aria-label="${unit}">
    <div class="range-ends muted small"><span>${min}</span><span>${max}</span></div>`;
  const draw = () => {
    const part = parts[i];
    const body = {
      height: `<h1>Ваш рост</h1>${slider("height_cm", 120, 230, "см")}`,
      weight: `<h1>Ваш вес</h1>${slider("weight_kg", 35, 200, "кг")}`,
      zodiac: `<h1>Знак зодиака</h1>${!me.zodiac && vals.zodiac ? `<p class="muted">Подсказали по дате рождения</p>` : ""}
        <div class="zodiac-grid">${Object.entries(state.config.zodiac || {}).map(([k, l]) =>
          `<button type="button" class="chip zodiac" data-z="${k}" aria-pressed="${k === vals.zodiac}"><span aria-hidden="true">${ZODIAC_SIGNS[k] || ""}</span>${esc(l)}</button>`).join("")}</div>`,
    }[part];
    const root = screen(`${stepsBar("extras")}
      <div class="stack" style="gap:18px">
        <div class="survey-head"><span class="muted small">Необязательно, можно пропустить</span><span class="survey-count">${i + 1}/${parts.length}</span></div>
        ${body}
        <div class="row" style="margin-top:8px">
          ${i > 0 ? `<button class="btn ghost" data-prev>Назад</button>` : ""}
          <button class="btn" data-next style="flex:1">Дальше</button>
        </div>
        <button class="link" data-skip style="align-self:center">Пропустить</button>
      </div>`, { nav: false });
    const range = $("[data-range]", root);
    if (range) range.oninput = () => { vals[range.dataset.range] = Number(range.value); $("[data-val]", root).textContent = range.value; };
    $$("[data-z]", root).forEach((b) => (b.onclick = () => {
      vals.zodiac = b.dataset.z;
      $$("[data-z]", root).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    }));
    const key = { height: "height_cm", weight: "weight_kg", zodiac: "zodiac" }[part];
    $("[data-next]", root).onclick = () => { chosen[key] = !!vals[key]; next(); };
    $("[data-skip]", root).onclick = () => { chosen[key] = false; next(); };
    $("[data-prev]", root)?.addEventListener("click", () => { i--; draw(); });
    bindBack(root, () => (i > 0 ? (i--, draw()) : STEP_BACK.extras()));
  };
  draw();
}

/** Администратор: только имя, остальное не нужно. */
function stepAdminName() {
  const root = screen(`
    <form class="stack" style="margin-top:24px">
      <span class="admin-badge big">${icons.shield} Администрация COFI</span>
      <h1>Как вас подписывать</h1>
      <p class="muted">Имя видят пользователи в ответах поддержки рядом со значком «Администрация». Анкету заполнять не нужно.</p>
      <label class="field"><span>Имя</span><input class="input" name="name" maxlength="64" required autocomplete="given-name"></label>
      <p class="error-text" hidden></p>
      <button class="btn block">Готово</button>
    </form>`, { nav: false });
  $("form", root).onsubmit = async (e) => {
    e.preventDefault();
    try {
      state.me = await api.put("/api/profile", { name: e.target.name.value });
      route();
    } catch (ex) { const err = $(".error-text", root); err.textContent = ex.message; err.hidden = false; }
  };
}

/** Экран ленты для администратора без анкеты: его самого в ленте нет, а смотреть есть что в админ-панели. */
function adminHome(root) {
  $(".deck", root).replaceChildren(h(`<div class="empty">
    <span class="admin-badge big">${icons.shield} Администрация COFI</span>
    <h2>Вы вошли как администратор</h2>
    <p class="muted">Анкеты, обращения, жалобы, питомцы и рассылки — в админ-панели. Свою анкету заполнять не нужно, в ленте вас никто не видит.</p>
    <a class="btn" href="/admin">Открыть админ-панель</a>
    <a class="btn ghost" href="#/animals">Посмотреть ленту «Питомцы»</a>
  </div>`));
}

/** Шаг 1: имя, дата рождения и согласия. Пол и сексуальность — только на следующем шаге,
 *  когда возраст уже известен: подросток не увидит вариантов для «Знакомств». */
function stepAbout() {
  const me = state.me;
  const root = screen(`${stepsBar("about")}
    <form class="stack">
      <h1>Знакомимся</h1>
      <label class="field"><span>Имя</span><input class="input" name="name" maxlength="64" value="${esc(me.name)}" autocomplete="given-name" required></label>
      <div class="field"><label for="birth-text">Дата рождения</label>
        <span class="date-wrap">
          <input class="input" id="birth-text" name="birth_text" inputmode="numeric" autocomplete="bday" placeholder="ДД.ММ.ГГГГ" maxlength="10"
            value="${me.birth_date ? isoToRu(me.birth_date) : ""}" ${me.birth_date ? "disabled" : ""}>
          <span class="date-pick" aria-hidden="${me.birth_date ? "true" : "false"}">${icons.calendar}
            <input name="birth" type="date" aria-label="Выбрать в календаре" value="${me.birth_date ?? ""}" ${me.birth_date ? "disabled" : ""} max="${new Date().toISOString().slice(0, 10)}" min="1920-01-01"></span>
        </span></div>
      <p class="hint">COFI доступен с 14 лет. До 18 лет доступна только лента «Дружба». Дату нельзя будет изменить самостоятельно.</p>
      <p class="legal-note small">COFI работает в режиме бесплатного некоммерческого тестирования.</p>
      <div class="consent">
        <label class="check"><input type="checkbox" name="confirm_age" ${me.terms_accepted ? "checked" : ""}><span data-age-text>${ageConsentText(me.birth_date)}</span></label>
        <label class="check"><input type="checkbox" name="accept_terms" ${me.terms_accepted ? "checked" : ""}><span>Принимаю <a href="#/legal/terms" data-doc="terms">Пользовательское соглашение</a> и <a href="#/legal/rules" data-doc="rules">Правила сообщества</a>, ознакомлен(а) с <a href="#/legal/privacy" data-doc="privacy">Политикой обработки персональных данных</a></span></label>
        <label class="check"><input type="checkbox" name="consent_pd" ${me.terms_accepted ? "checked" : ""}><span>Даю <a href="#/legal/consent" data-doc="consent">согласие на обработку персональных данных</a></span></label>
      </div>
      <p class="error-text" hidden></p>
      <button class="btn block">Дальше</button>
    </form>`, { nav: false });
  const birthInput = $("input[name=birth]", root);
  const birthText = $("input[name=birth_text]", root);
  const showAge = () => ($("[data-age-text]", root).textContent = ageConsentText(birthInput.value));
  // из календаря → в поле с цифрами
  birthInput.addEventListener("input", () => { birthText.value = birthInput.value ? isoToRu(birthInput.value) : ""; showAge(); });
  birthInput.addEventListener("change", () => { birthText.value = birthInput.value ? isoToRu(birthInput.value) : ""; showAge(); });
  // ввод вручную: точки ставятся сами, полная дата сразу попадает в календарь
  birthText.addEventListener("input", () => {
    const digits = birthText.value.replace(/\D/g, "").slice(0, 8);
    birthText.value = [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)].filter(Boolean).join(".");
    birthInput.value = ruToIso(birthText.value) || "";
    $(".error-text", root).hidden = true;
    showAge();
  });
  bindBack(root, STEP_BACK.about);
  $("form", root).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const err = $(".error-text", root);
    const fail = (m) => { err.textContent = m; err.hidden = false; };
    if (!f.name.value.trim()) return fail("Укажите имя");
    if (!state.me.birth_date) {
      const typed = f.birth_text.value.trim();
      if (!typed) return fail("Укажите дату рождения");
      const iso = ruToIso(typed);
      if (!iso) return fail(typed.length < 10 ? "Введите дату полностью: ДД.ММ.ГГГГ, например 07.03.2001" : "Такой даты нет — проверьте день и месяц");
      if (iso > new Date().toISOString().slice(0, 10) || iso < "1920-01-01") return fail("Проверьте год рождения");
      f.birth.value = iso;
    }
    const age = ageOf(f.birth.value);
    if (age < 14) return fail("COFI доступен с 14 лет");
    if (!f.confirm_age.checked) return fail(age >= 18 ? "Подтвердите, что вам есть 18 лет" : "Нужно согласие родителя или законного представителя");
    if (!f.accept_terms.checked) return fail("Чтобы продолжить, примите Пользовательское соглашение и Правила");
    if (!f.consent_pd.checked) return fail("Чтобы продолжить, дайте согласие на обработку персональных данных");
    if (!state.me.birth_date && !(await confirmDialog(`Вам ${age} ${plural(age, "год", "года", "лет")}? Дату рождения потом нельзя будет изменить самостоятельно`, "Да, всё верно"))) return;
    try {
      const data = { name: f.name.value, confirm_age: true, accept_terms: true, consent_pd: true };
      if (!state.me.birth_date) data.birth_date = f.birth.value;
      state.me = await api.put("/api/profile", data);
      nextStep();
    } catch (ex) { fail(ex.message); }
  };
}

/** Шаг 2: пол, сексуальность (с 18 лет), кого ищу и пара слов о себе. Варианты уже по возрасту. */
function stepIdentity() {
  const me = state.me;
  const pick = identityPick(me);
  const root = screen(`${stepsBar("identity")}
    <form class="stack">
      <h1>О себе</h1>
      ${me.age_group === "teen" ? `<p class="muted">Вам доступна лента «Дружба»: здесь ищут друзей и компанию по интересам.</p>` : ""}
      <div class="stack" data-identity></div>
      <div class="field"><span>${me.age_group === "teen" ? "С кем хочу дружить" : "Кого ищу"}</span>${choiceGroup("looking_for", state.config.looking_for, me.looking_for)}</div>
      <label class="field"><span>Коротко о себе</span><textarea class="input" name="bio" maxlength="500" placeholder="Например: варю фильтр-кофе, по субботам бегаю в парке">${esc(me.bio)}</textarea></label>
      <p class="error-text" hidden></p>
      <button class="btn block">Дальше</button>
    </form>`, { nav: false });
  identityFields($("[data-identity]", root), pick, me.age);
  bindBack(root, STEP_BACK.identity);
  bindChoice(root, "looking_for", (v) => (pick.looking_for = v));
  $("form", root).onsubmit = async (e) => {
    e.preventDefault();
    const err = $(".error-text", root);
    if (!pick.gender || !pick.looking_for) { err.textContent = "Выберите пол и кого ищете"; err.hidden = false; return; }
    try {
      state.me = await api.put("/api/profile", { bio: e.target.bio.value, ...pick });
      nextStep();
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
  };
}

/** Опрос: по вопросу на экран, можно выбирать несколько вариантов. */
function renderSurvey({ editing = false, fromEnd = false } = {}) {
  const survey = state.config.survey;
  const answers = { goals: new Set(state.me.goals), interests: new Set(state.me.interests) };
  let i = fromEnd ? survey.length - 1 : 0;

  const draw = () => {
    let q = survey[i];
    if (q.key === "goals" && state.me.age_group === "teen") {
      q = { ...q, options: state.config.teen_goals, hint: "До 18 лет COFI только для дружбы" };
    } else if (state.me.age_group === "teen") {
      const adultOnly = new Set(state.config.adult_only_interests || []); // «Вино и дегустации», «Бар с друзьями»…
      q = { ...q, options: q.options.filter((o) => !adultOnly.has(o)) };
    }
    const set = q.key === "goals" ? answers.goals : answers.interests;
    const last = i === survey.length - 1;
    const root = screen(`${editing ? "" : stepsBar("survey")}
      <div class="stack" style="gap:18px">
        <div class="survey-head"><span class="muted small">${editing ? "Интересы" : "Пара вопросов о вас"}</span><span class="survey-count">${i + 1}/${survey.length}</span></div>
        <h1>${esc(q.title)}</h1>
        ${q.hint ? `<p class="muted">${esc(q.hint)}</p>` : ""}
        ${q.key !== "goals" ? `<p class="hint">Если ваших интересов здесь нет, напишите их в описании анкеты</p>` : ""}
        <div class="chips">${q.options.map((o, k) => `<button type="button" class="chip" style="--i:${k}" data-v="${esc(o)}" aria-pressed="${set.has(o)}">${esc(o)}</button>`).join("")}</div>
        ${q.key !== "goals" ? `<p class="survey-counter" data-counter></p>` : ""}
        <p class="error-text" hidden></p>
        <div class="row" style="margin-top:8px">
          ${i > 0 ? `<button class="btn ghost" data-back>Назад</button>` : editing ? `<a class="btn ghost" href="#/settings">Отмена</a>` : ""}
          <button class="btn" data-next style="flex:1">${last ? "Готово" : "Дальше"}</button>
        </div>
        ${!last && q.key !== "goals" ? `<button class="link" data-skip style="align-self:center">Пропустить вопрос</button>` : ""}
      </div>`, { nav: false });
    const err = $(".error-text", root);
    const fail = (m) => { err.textContent = m; err.hidden = false; err.scrollIntoView({ block: "center", behavior: "smooth" }); };
    // Сколько интересов выбрано во всех вопросах вместе: для подбора пар нужно минимум min_interests
    const counter = $("[data-counter]", root);
    const need = state.config.min_interests;
    const updateCounter = () => {
      if (!counter) return;
      const n = answers.interests.size;
      counter.classList.toggle("ok", n >= need);
      counter.textContent = n >= need ? `Выбрано интересов: ${n} ✓` : `Выбрано интересов: ${n} из ${need} нужных — во всех вопросах вместе`;
      if (n >= need) err.hidden = true;
    };
    updateCounter();
    $$(".chips .chip", root).forEach((b) => (b.onclick = () => {
      // значение — из data-v, а не из текста: английская версия и автоперевод браузера меняют текст кнопки,
      // и сервер не узнавал «Family» вместо «Семья» — человек выбирал 3 варианта, а его не пускало дальше
      const v = b.dataset.v;
      set.has(v) ? set.delete(v) : set.add(v);
      b.setAttribute("aria-pressed", String(set.has(v)));
      updateCounter();
    }));
    $("[data-back]", root)?.addEventListener("click", () => { i--; draw(); });
    bindBack(root, () => (i > 0 ? (i--, draw()) : STEP_BACK.survey()));
    $("[data-skip]", root)?.addEventListener("click", () => { i++; draw(); });
    $("[data-next]", root).onclick = async () => {
      if (q.key === "goals" && !answers.goals.size) return fail("Выберите хотя бы один вариант");
      if (!last) { i++; return draw(); }
      if (answers.interests.size < need) {
        const left = need - answers.interests.size;
        return fail(`Для подбора пар нужно минимум ${need} интереса, сейчас выбрано ${answers.interests.size}. ` +
          `Отметьте ещё ${left} — здесь или в прошлых вопросах (кнопка «Назад»)`);
      }
      try {
        state.me = await api.put("/api/profile", { goals: [...answers.goals], interests: [...answers.interests] });
        if (editing) { toast("Интересы сохранены"); go("#/settings"); } else nextStep();
      } catch (ex) { fail(ex.message); }
    };
    window.scrollTo(0, 0);
  };
  draw();
}

function photoPicker(root, onUploaded, { onError = null } = {}) {
  const drop = $(".photo-drop", root);
  const input = $("input[type=file]", root);
  const err = $(".error-text", root);
  const upload = async (file, skipFace = false) => {
    if (!file) return;
    drop.style.backgroundImage = `url(${URL.createObjectURL(file)})`;
    drop.classList.add("has");
    drop.innerHTML = `<div class="skeleton"></div>`;
    err.hidden = true;
    const fd = new FormData();
    fd.append("file", await shrinkImage(file));
    try {
      await api.post(`/api/profile/photo${skipFace ? "?skip_face=1" : ""}`, fd);
      drop.innerHTML = "";
      onUploaded();
    } catch (ex) {
      drop.innerHTML = "";
      err.textContent = ex.message;
      err.hidden = false;
      onError?.(ex, file, (f) => upload(f, true));
    }
  };
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && input.click();
  input.onchange = () => { upload(input.files[0]); input.value = ""; };
  $("[data-camera]", root).onclick = async () => upload(await takePhoto());
}

function stepPhoto() {
  const root = screen(`${stepsBar("photo")}
    <div class="stack">
      <h1>Ваше фото</h1>
      <p class="muted">Нужно фото, где хорошо видно лицо, и только ваше. Следующим шагом сверим его с камерой.</p>
      ${state.me.age_group === "adult" ? SKIP_NOTE : ""}
      <div class="photo-drop" role="button" tabindex="0"><div>${icons.image}Загрузить из галереи</div></div>
      <button type="button" class="btn ghost block" data-camera>${icons.camera} Сделать фото сейчас</button>
      <input type="file" accept="image/*" hidden>
      <p class="error-text" hidden></p>
      <button type="button" class="btn ghost block" data-noface hidden>Загрузить это фото без проверки лица</button>
    </div>`, { nav: false });
  bindBack(root, STEP_BACK.photo);
  const noface = $("[data-noface]", root);
  photoPicker(root, nextStep, {
    onError: (ex, file, again) => {
      // взрослый: на фото нет лица — можно оставить его, отказавшись от проверки. Обнажёнку и оружие не пускаем никому
      noface.hidden = state.me.age_group !== "adult" || ex.status !== 400 || /^Фото не подходит/.test(ex.message);
      noface.onclick = async () => {
        if (!(await confirmSkipVerify())) return;
        noface.hidden = true;
        again(file);
      };
    },
  });
}

function stepScan({ voluntary = false } = {}) {
  const adult = state.me.age_group === "adult";
  const root = screen(`${voluntary ? backBtn("В профиль") : stepsBar("scan")}
    <div class="stack">
      <h1>Проверка, что это вы</h1>
      <p class="muted">Держите лицо в овале и делайте, что написано сверху на экране камеры. Это защищает от чужих фото.</p>
      ${adult && !voluntary ? SKIP_NOTE : ""}
      ${voluntary ? `<p class="hint">После проверки в ленте у анкеты будет значок «Верифицирован». Нужно фото, где хорошо видно ваше лицо: если на нём не вы, сначала выберите другое.</p>` : ""}
      <ol class="scan-steps"><li><span class="n">1</span>${headIcon()}Смотрите прямо</li><li><span class="n">2</span>${headIcon("left")}Поверните влево</li><li><span class="n">3</span>${headIcon("right")}Поверните вправо</li></ol>
      <div class="profile-hero"><img src="${esc(state.me.photo_url)}" alt="Ваше фото"><p class="small muted">Сверяем с этим фото</p></div>
      <div id="scan-area"></div>
      ${state.me.consent_bio ? `<p class="small muted">${icons.check} Вы уже дали <a href="#/legal/biometric" data-doc="biometric">согласие на обработку биометрических данных</a> при первой попытке, повторно отмечать не нужно. Отозвать: письмо на craftycat119@mail.ru</p>` : `<label class="check consent" data-bio><input type="checkbox" name="consent_bio"><span>Даю <a href="#/legal/biometric" data-doc="biometric">согласие на обработку биометрических персональных данных</a> (изображение лица) для проверки фото и ручной проверки при жалобах</span></label>`}
      <p class="error-text" id="scan-error" hidden></p>
      <button class="btn block" id="start">${icons.shield} Начать проверку</button>
      <button class="btn ghost block" id="reload" hidden>Обновить страницу</button>
      <button class="btn ghost block" id="change">Выбрать другое фото</button>
      ${adult && !voluntary ? `<button class="btn quiet block" id="skip-verify">Пропустить проверку</button>` : ""}
      <input type="file" accept="image/*" hidden>
    </div>`, { nav: false });
  bindBack(root, voluntary ? () => go("#/settings") : STEP_BACK.scan);
  $("#skip-verify", root)?.addEventListener("click", async () => {
    if (!(await confirmSkipVerify())) return;
    try {
      state.me = await api.post("/api/profile/skip-verify");
      toast("Проверку можно пройти позже в профиле");
      nextStep();
    } catch (ex) { toast(ex.message, { error: true }); }
  });
  const startBtn = $("#start", root);
  const err = $("#scan-error", root);
  // лицо показалось сканеру взрослым, а анкета 14–17: ждём ручной проверки, перепроходить нельзя
  const showPending = (text) => {
    $(".scan-steps", root)?.remove();
    $(".profile-hero", root).hidden = true;
    $("[data-bio]", root)?.remove();
    $("#scan-area", root).innerHTML = `<div class="age-pending"><b>${icons.shield} Анкета на проверке</b><p>${esc(text)}</p></div>`;
    startBtn.remove();
    err.hidden = true;
  };
  if (state.me.age_review_pending) showPending("Похоже, вам больше 18 лет. Лента 14–17 только для подростков, поэтому анкету вручную проверит администрация, обычно в течение суток. Если вам правда 14–17, ничего делать не нужно: после проверки анкета появится в ленте. Если дата рождения указана с ошибкой, напишите в поддержку.");
  startBtn.onclick = async () => {
    const bio = $("[name=consent_bio]", root);
    if (bio && !bio.checked) { err.textContent = "Для проверки нужно согласие на обработку биометрических данных"; err.hidden = false; return; }
    if (bio) $("[data-bio]", root).hidden = true;
    startBtn.hidden = true;
    err.hidden = true;
    $(".profile-hero", root).hidden = true;
    $(".scan-steps", root).hidden = true;
    const res = await runScanner($("#scan-area", root), { consent: true });
    if (res.pending) { await reloadMe(); return showPending(res.reason); }
    if (res.ok) {
      toast("Фото подтверждено");
      await reloadMe();
      if (voluntary) return go("#/settings");
      return state.me.photos.length < 6 ? stepGallery() : nextStep();
    }
    if (res.camera) $("#scan-area", root).replaceChildren(); // камера не включилась — чёрный овал не нужен, инструкция сразу видна
    err.textContent = res.reason || "Проверка не пройдена";
    err.classList.toggle("scan-help", !!res.camera);
    err.hidden = false;
    // камеру запретили: после смены настроек страницу нужно открыть заново, иначе браузер помнит отказ
    $("#reload", root).hidden = res.camera !== "denied";
    startBtn.hidden = false;
    startBtn.innerHTML = `${icons.shield} Попробовать ещё раз`;
    err.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  $("#reload", root).onclick = () => location.reload();
  const input = $("input[type=file]", root);
  $("#change", root).onclick = () => input.click();
  input.onchange = async () => {
    const fd = new FormData();
    fd.append("file", input.files[0]);
    try {
      await api.post("/api/profile/photo", fd);
      if (voluntary) { await reloadMe(); return stepScan({ voluntary }); }
      nextStep();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
}

/** После проверки лица: ещё фото, GIF или короткое видео в анкету. Можно пропустить. */
function stepGallery() {
  const draw = () => {
    const me = state.me;
    const root = screen(`<div class="steps" aria-hidden="true">${STEP_ORDER.map((s) => `<i class="${s !== "location" ? "done" : ""}"></i>`).join("")}</div>
      <div class="stack">
        <h1>Добавьте ещё фото</h1>
        <p class="muted">Анкеты с несколькими фото замечают чаще. Покажите хобби, поездки, друзей — можно добавить GIF или короткое видео до 15 секунд.</p>
        <div class="gallery-edit">${me.photos.map((p) => `<div class="ph-cell" data-view="${esc(p.url)}" role="button" tabindex="0">${galleryThumb(p.url)}<button class="del" data-del="${p.id}" aria-label="Удалить">${icons.x}</button></div>`).join("")}${
          me.photos.length < 6 ? `<button class="ph-cell add" data-add aria-label="Добавить фото или видео">${icons.plus}<small>Фото, GIF<br>или видео</small></button>` : ""}</div>
        <input type="file" accept="image/*,video/*" multiple hidden>
        <p class="hint">До 6 штук. Их видно в подробной анкете, главное фото остаётся проверенным.</p>
        <button class="btn block" data-next ${me.photos.length ? "" : "hidden"}>Продолжить</button>
        <button class="link" data-skip style="align-self:center">${me.photos.length ? "Готово, больше не добавлять" : "Пропустить"}</button>
      </div>`, { nav: false });
    const input = $("input[type=file]", root);
    $("[data-add]", root)?.addEventListener("click", () => input.click());
    input.onchange = () => {
      const files = [...input.files];
      input.value = "";
      uploadGallery(root, files, draw);
    };
    $$("[data-del]", root).forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      if (!(await confirmGalleryDelete(b))) return;
      try { state.me = await api.del(`/api/profile/photos/${b.dataset.del}`); draw(); } catch (ex) { toast(ex.message, { error: true }); }
    }));
    $("[data-next]", root).onclick = () => nextStep();
    $("[data-skip]", root).onclick = () => nextStep();
    startClips(root);
    bindGalleryView(root);
    mountGalleryQueue(root, draw);
    window.scrollTo(0, 0);
  };
  draw();
}

/**
 * Геопозиция через Telegram (LocationManager, Bot API 8.0): Telegram запоминает разрешение, и потом
 * место можно брать тихо. ask=false — не спрашивать, если разрешения ещё нет.
 * Возвращает {lat, lon}; null — доступа нет/отказали; undefined — в этом Telegram не работает (берём из браузера).
 */
function tgLocation(ask) {
  const wa = tgApp(), lm = wa?.LocationManager;
  if (!lm || !wa?.initData || !wa.isVersionAtLeast?.("8.0")) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 10000);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    const go = () => {
      if (!lm.isLocationAvailable) return done(undefined);
      if (!lm.isAccessGranted && !ask && lm.isAccessRequested) return done(null);
      if (!lm.isAccessRequested && !ask) return done(null);
      try { lm.getLocation((d) => done(d && d.latitude != null ? { lat: d.latitude, lon: d.longitude } : null)); } catch { done(undefined); }
    };
    try { lm.isInited ? go() : lm.init(go); } catch { done(undefined); }
  });
}

async function getPosition() {
  const tg = await tgLocation(true);
  if (tg) return tg;
  if (tg === null && tgApp()?.LocationManager?.isAccessRequested) {
    // Telegram запомнил отказ и больше не спрашивает. Пробуем геопозицию самой страницы (на части Android работает),
    // иначе — понятная ошибка с кнопкой, которая сразу открывает настройку Telegram
    try { return await browserPosition(); } catch { /* ниже */ }
    const ex = new Error("Геопозиция для COFI выключена в Telegram. Нажмите «Открыть настройки Telegram», включите «Геопозиция» и вернитесь. Или укажите город вручную.");
    ex.tgDenied = true;
    throw ex;
  }
  return browserPosition();
}

function browserPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Браузер не поддерживает геопозицию"));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      (e) => reject(new Error(e.code === 1
        ? "Доступ к геопозиции запрещён. Разрешите его для этого сайта в настройках браузера."
        : "Не удалось определить местоположение. Проверьте, включена ли геолокация.")),
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
    );
  });
}

function stepLocation() {
  const root = screen(`${stepsBar("location")}
    <div class="stack">
      <h1>Люди рядом</h1>
      <p class="muted">Мы показываем тех, кто недалеко от вас. Другие видят только расстояние в километрах, точный адрес никто не узнает.</p>
      <p class="error-text" hidden></p>
      <button class="btn block" data-geo>${icons.pin} Разрешить геопозицию</button>
      <button class="btn ghost block" data-tg-settings hidden>Открыть настройки Telegram</button>
      <button class="btn ghost block" data-manual hidden>Указать город вручную</button>
      <div class="city-pick" hidden>
        <input class="input" type="search" placeholder="Начните вводить город" autocomplete="off" enterkeyhint="search">
        <div class="city-list" role="listbox"></div>
      </div>
    </div>`, { nav: false });
  bindBack(root, STEP_BACK.location);
  const btn = $("[data-geo]", root);
  const err = $(".error-text", root);
  const tgBtn = $("[data-tg-settings]", root);
  const manualBtn = $("[data-manual]", root);
  const pick = $(".city-pick", root);
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await api.post("/api/profile/location", await getPosition());
      nextStep();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
      tgBtn.hidden = !ex.tgDenied || !tgApp()?.LocationManager?.openSettings;
      manualBtn.hidden = !pick.hidden;
      btn.innerHTML = `${icons.pin} Попробовать ещё раз`;
    } finally { btn.disabled = false; }
  };
  // открывает в Telegram экран «Настройки бота», где включается геопозиция (можно только по нажатию)
  tgBtn.onclick = () => {
    try { tgApp().LocationManager.openSettings(); } catch { toast("Откройте ⋯ → «Настройки бота» → Геопозиция", { timeout: 6000 }); }
  };
  manualBtn.onclick = () => {
    manualBtn.hidden = true;
    pick.hidden = false;
    $("input", pick).focus();
  };
  cityPicker(pick, async (c) => {
    try {
      await api.post("/api/profile/location", { lat: c.lat, lon: c.lon });
      toast(`Город: ${cityLabel(c.name)}`);
      nextStep();
    } catch (ex2) { toast(ex2.message, { error: true }); }
  });
}

async function refreshLocationSilently() {
  try {
    const perm = await navigator.permissions?.query({ name: "geolocation" });
    if (perm?.state !== "granted") return;
    await api.post("/api/profile/location", await getPosition());
  } catch { /* тихо */ }
}

// ---------------- Лента «Нити» ----------------

function plural(n, one, few, many) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return one;
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return few;
  return many;
}

/** «20 дек.» — коротко, на языке интерфейса. */
const shortDate = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString(locale(), { day: "numeric", month: "short" });

/** Поездка: «✈️ Приедет: Нячанг, 20 дек. – 25 дек.». Слова — отдельными узлами, чтобы их перевёл i18n. */
function tripLine(p) {
  const t = p.trip;
  if (!t) return "";
  const word = p.coming ? (t.now ? "В поездке:" : "Приедет:") : (t.now ? "Сейчас в поездке:" : "Поездка:");
  const dates = t.now ? `<span>до</span> <span translate="no">${shortDate(t.to)}</span>` : `<span translate="no">${shortDate(t.from || t.to)} – ${shortDate(t.to)}</span>`;
  return `<div class="trip-line">✈️ <span>${word}</span> <b>${esc(cityLabel(t.city))}</b>, ${dates}</div>`;
}
const freePill = (p) => (p.free_today ? `<span class="free-pill">☕ <span>Свободен(на) сегодня</span></span>` : "");

/** Ответы на вопросы анкеты; с кнопкой «лайк с комментарием», если можно лайкнуть. */
function promptsHtml(list, { canLike = false, limit = 3 } = {}) {
  return (list || []).slice(0, limit).map((x) => `<div class="prompt-card">
      <span class="pq">${esc(x.q)}</span><p class="pa" translate="no">${esc(x.a)}</p>
      ${canLike ? `<button type="button" class="prompt-like" data-prompt="${esc(x.q)}" aria-label="Лайк с комментарием">${icons.heart}<span>Ответить</span></button>` : ""}
    </div>`).join("");
}

/** Окно «лайк с комментарием». Возвращает текст или null (передумали). */
function askComment(p, prompt = null) {
  const answer = prompt ? (p.prompts || []).find((x) => x.q === prompt)?.a : null;
  return new Promise((resolve) => {
    const el = h(`<div class="overlay"><form class="match-modal comment-modal" style="gap:14px">
      <h2>Лайк с комментарием</h2>
      ${answer ? `<div class="prompt-card quoted"><span class="pq">${esc(prompt)}</span><p class="pa" translate="no">${esc(answer)}</p></div>` : ""}
      <textarea class="input" name="c" maxlength="300" rows="3" placeholder="Напишите пару слов — так проще начать разговор" required></textarea>
      <p class="hint">Человек увидит комментарий в «Откликах». Станет взаимно — он будет первым сообщением в чате</p>
      <button class="btn block">${icons.heart} Отправить лайк</button>
      <button type="button" class="btn ghost block" data-no>Отмена</button></form></div>`);
    const done = (v) => { el.remove(); resolve(v); };
    $("form", el).onsubmit = (e) => { e.preventDefault(); const v = $("textarea", el).value.trim(); if (v) done(v); };
    $("[data-no]", el).onclick = () => done(null);
    document.body.append(el);
    $("textarea", el).focus();
  });
}

const kmText = (km) => (km == null ? "" : km < 1 ? "меньше 1 км от вас" : `${Math.round(km)} км от вас`);

// ---------- реклама в ленте ----------
const AD_ROUND_KEY = "cofi.adRound";
/** Следующая реклама по кругу: ни одна не повторяется, пока не показаны все; потом — второй круг.
 *  Круг хранится в браузере, чтобы выход из ленты и возврат не начинали его заново. */
function nextAd(list) {
  let round = [];
  try { round = JSON.parse(localStorage.getItem(AD_ROUND_KEY) || "[]"); } catch { round = []; }
  if (!Array.isArray(round)) round = [];
  const ids = new Set(list.map((a) => a.id));
  round = round.filter((id) => ids.has(id)); // удалённые и выключенные кампании из круга выпадают
  let left = list.filter((a) => !round.includes(a.id));
  if (!left.length) {
    // все показаны — новый круг; последнюю показанную не ставим первой, чтобы две одинаковые не шли подряд
    const last = round[round.length - 1];
    round = [];
    left = list.length > 1 ? [...list.filter((a) => a.id !== last), ...list.filter((a) => a.id === last)] : list;
  }
  const ad = left[0];
  round.push(ad.id);
  try { localStorage.setItem(AD_ROUND_KEY, JSON.stringify(round)); } catch { /* приватный режим — круг живёт до перезагрузки */ }
  return ad;
}

/** Текст кнопки перехода: «Подробнее» в старых кампаниях путался с раскрытием рекламы — показываем «Перейти». */
const adGoLabel = (ad) => (!ad.button || ad.button === "Подробнее" ? "Перейти" : ad.button);

function goAd(ad) {
  api.post(`/api/feed/ads/${ad.id}/click`).catch(() => {});
  const link = ad.link;
  // внутри Telegram: канал/бот открываем прямо в Telegram, остальные ссылки — во встроенном браузере.
  // На сайте — новая вкладка (методы Telegram вне мини-приложения увели бы со страницы COFI)
  if (tgApp()?.initData) {
    try {
      if (/^https?:\/\/(t\.me|telegram\.me)\//i.test(link)) return tgApp().openTelegramLink(link.replace(/^http:/i, "https:"));
      if (!link.startsWith("tg://")) return tgApp().openLink(link, { try_instant_view: false });
    } catch { /* старый Telegram — ниже обычный способ */ }
  }
  window.open(link, "_blank", "noopener");
}

/** Реклама целиком — на весь экран, как анкета: большая картинка, заголовок, подробный текст, кнопка. */
function openAd(ad, { onNext } = {}) {
  api.post(`/api/feed/ads/${ad.id}/open`).catch(() => {});
  const text = [ad.text, ad.details].filter(Boolean).join("\n\n");
  const el = h(`<section class="profile-view ad-view" role="dialog" aria-label="Реклама: ${esc(ad.title)}">
    <button class="ad-close" aria-label="Закрыть">${icons.x}</button>
    ${ad.image_url ? `<div class="gallery"><div class="track"><img src="${esc(ad.image_url)}" alt=""></div></div>` : '<div class="ad-view-top"></div>'}
    <div class="profile-body">
      <span class="ad-label">Реклама${ad.advertiser ? ` · ${esc(ad.advertiser)}` : ""}</span>
      <h1 class="ad-title">${esc(ad.title)}</h1>
      ${text ? `<p class="ad-details">${esc(text)}</p>` : ""}
    </div>
    <div class="profile-actions">
      ${ad.link ? `<button class="btn block ad-go-big" data-ad-go>${esc(adGoLabel(ad))} ${icons.arrow}</button>` : ""}
      ${onNext ? '<button class="btn ghost block" data-ad-next>Дальше — к анкетам</button>' : ""}
    </div>
  </section>`);
  // закрыть: крестик (всегда на виду), Esc, кнопка «Назад» в Telegram и системная «Назад» на Android/в браузере
  const tgBack = tgApp()?.BackButton;
  let open = true;
  const close = ({ fromHistory = false } = {}) => {
    if (!open) return;
    open = false;
    el.remove();
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("popstate", onPop);
    try { tgBack?.offClick(onTgBack); tgBack?.hide(); } catch { /* старый Telegram */ }
    if (!fromHistory && history.state?.adView) history.back(); // убрать свою запись из истории
  };
  const onKey = (e) => e.key === "Escape" && close();
  const onPop = () => close({ fromHistory: true });
  const onTgBack = () => close();
  $(".ad-close", el).onclick = () => close();
  $("[data-ad-go]", el)?.addEventListener("click", () => goAd(ad));
  $("[data-ad-next]", el)?.addEventListener("click", () => { close(); onNext(); });
  document.addEventListener("keydown", onKey);
  try { history.pushState({ ...(history.state || {}), adView: true }, ""); window.addEventListener("popstate", onPop); } catch { /* без истории — остаются крестик и Esc */ }
  try { tgBack?.onClick(onTgBack); tgBack?.show(); } catch { /* старый Telegram */ }
  document.body.append(el);
}

async function renderFeed() {
  const root = screen(`
    <div class="topbar"><span class="row" style="gap:8px"><span class="logo">cofi<span>°</span></span>${state.me.is_demo ? '<span class="demo-pill">демо</span>' : ""}</span>
      <span class="row" style="gap:10px">${state.me.city_name ? `<button class="my-place" data-relocate title="Обновить геопозицию">${icons.pin} ${esc(cityLabel(state.me.city_name))}</button>` : ""}<span class="counter"></span></span></div>
    ${feedTabs("people", state.me)}
    ${state.me.hidden ? `<div class="feed-note" data-hidden-note>${icons.user}<span>Ваша анкета скрыта: в ленте вас не видят. Поставьте лайк или крестик — и анкета снова появится.</span></div>` : ""}
    ${state.me.search_city ? `<div class="feed-note">${icons.pin}<span>Ищем в городе <b>${esc(cityLabel(state.me.search_city))}</b> · <a href="#/settings">изменить</a></span></div>` : ""}
    ${state.me.age_group && state.config.extra_features ? `<div class="free-row">
      <button type="button" class="chip free-me" aria-pressed="${!!state.me.free_today}">☕ <span>Я свободен(на) сегодня</span></button>
      <button type="button" class="chip free-filter" aria-pressed="false"><span>Только свободные</span></button>
    </div>` : ""}
    <div class="deck" aria-live="polite"><div class="skeleton" style="position:relative;height:420px"></div></div>
    <p class="swipe-hint" hidden>${isDesktop() ? "Клавиши: → нравится, ← дальше. Нажмите на фото, чтобы открыть анкету" : "Свайп по нитке вниз: нравится, вверх: дальше. Нажмите на фото, чтобы открыть анкету"}</p>
    <div class="btns" hidden>
      <div class="bw undo-wrap"><button class="undo" aria-label="Вернуть" disabled>${icons.undo}</button><span class="undo-label">Вернуть</span></div>
      <div class="bw"><button class="skip" aria-label="Дальше">${icons.x}</button><span>Дальше</span></div>
      <div class="bw ad-go-wrap" hidden><button class="ad-go"></button><span>Реклама</span></div>
      <div class="bw comment-wrap"><button class="comment-like" aria-label="Лайк с комментарием">${icons.chat}</button><span>С текстом</span></div>
      <div class="bw"><button class="like" aria-label="${teenLike()}">${icons.heart}</button><span>${teenLike()}</span></div>
    </div>`, { cls: "feed" });
  const deck = $(".deck", root);
  const btns = $(".btns", root);
  if (state.me.is_admin && !state.me.is_complete) return adminHome(root);
  const hint = $(".swipe-hint", root);
  const counter = $(".counter", root);
  $("[data-relocate]", root)?.addEventListener("click", () => autoLocate({ force: true }));
  let cards = [], total = 0, seen = 0, busy = false, loading = false, thread = null;
  const history = []; // последние решения, чтобы вернуть случайно пролистанную анкету или отменить лайк
  const undoBtn = () => $(".undo", btns);
  const syncUndo = () => {
    const last = history[history.length - 1];
    undoBtn().disabled = !last || busy;
    $(".undo-label", btns).textContent = last?.like ? "Отменить лайк" : "Вернуть";
  };

  const empty = (title, text, btnLabel, fn) => {
    btns.hidden = hint.hidden = true;
    counter.textContent = "";
    deck.replaceChildren(h(`<div class="empty"><h1>${title}</h1><p class="lead">${text}</p>${btnLabel ? `<button class="btn">${btnLabel}</button>` : ""}</div>`));
    if (fn) $(".btn", deck).onclick = fn;
    if (history.length) {
      const back = h(`<button class="btn ghost">${icons.undo} Вернуть последнюю анкету</button>`);
      back.onclick = undo;
      $(".empty", deck).append(back);
    }
  };

  let skipped = 0, restarting = false, onlyFree = false;
  const freeMe = $(".free-me", root);
  if (freeMe) freeMe.onclick = async () => {
    const on = freeMe.getAttribute("aria-pressed") !== "true";
    try {
      state.me = await api.post("/api/profile/free-today", { on });
      freeMe.setAttribute("aria-pressed", String(on));
      toast(on ? "На 24 часа ваша анкета выше в ленте с пометкой «Свободен(на) сегодня»" : "Статус «Свободен(на) сегодня» снят", { timeout: 4500 });
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  const freeFilter = $(".free-filter", root);
  if (freeFilter) freeFilter.onclick = () => {
    onlyFree = !onlyFree;
    freeFilter.setAttribute("aria-pressed", String(onlyFree));
    cards = []; total = 0; seen = 0; thread = null; adShown = null;
    deck.replaceChildren(h(`<div class="skeleton" style="position:relative;height:420px"></div>`));
    load();
  };
  // реклама в ленте знакомств (сервер присылает её только взрослым): одна карточка после каждых adEvery анкет
  let ads = [], adEvery = 10, sinceAd = 0, adShown = null;
  const adViewed = new Set();
  async function load() {
    if (loading) return;
    loading = true;
    try {
      const res = await api.get(`/api/feed?limit=10${onlyFree ? "&free=1" : ""}`);
      if (Array.isArray(res.ads)) { ads = res.ads; adEvery = res.ad_every || 10; }
      total = seen + res.total;
      skipped = res.skipped || 0;
      const known = new Set(cards.map((c) => c.id));
      cards.push(...res.cards.filter((c) => !known.has(c.id)));
      if (!thread) draw();
    } catch (ex) {
      if (ex.code === "need_location") {
        empty("Нужна геопозиция", "Без неё не получится найти людей рядом.", "Разрешить", async () => {
          try { await api.post("/api/profile/location", await getPosition()); renderFeed(); } catch (e) { toast(e.message, { error: true }); }
        });
      } else empty("Лента не загрузилась", ex.message, "Повторить", renderFeed);
    } finally { loading = false; }
  }

  function drawAd() {
    const ad = adShown || nextAd(ads);
    adShown = ad;
    thread = null;
    btns.hidden = false;
    hint.hidden = true;
    $(".undo-wrap", btns).hidden = true;
    $(".like", btns).closest(".bw").hidden = true;
    $(".comment-wrap", btns).hidden = true;
    // кнопка перехода по ссылке рекламы — закреплена внизу рядом с «Дальше», раскрывать рекламу не нужно
    root.classList.add("ad-mode");
    const goWrap = $(".ad-go-wrap", btns);
    goWrap.hidden = !ad.link;
    $(".ad-go", goWrap).innerHTML = `${esc(adGoLabel(ad))} ${icons.arrow}`;
    $(".ad-go", goWrap).onclick = () => goAd(ad);
    counter.textContent = "";
    // карточка компактная и целиком помещается над кнопками; всё остальное — по нажатию, на весь экран
    deck.replaceChildren(h(`<div>
      <article class="ad-card enter" role="button" tabindex="0" aria-label="Открыть рекламу подробно">
        <span class="ad-label">Реклама${ad.advertiser ? ` · ${esc(ad.advertiser)}` : ""}</span>
        ${ad.image_url ? `<img src="${esc(ad.image_url)}" alt="">` : ""}
        <h2>${esc(ad.title)}</h2>
        ${ad.text ? `<p class="ad-short">${esc(ad.text)}</p>` : ""}
        <span class="ad-more">Нажмите, чтобы узнать подробнее</span>
      </article></div>`));
    if (!adViewed.has(ad.id)) { adViewed.add(ad.id); api.post(`/api/feed/ads/${ad.id}/view`).catch(() => {}); }
    const card = $(".ad-card", deck);
    card.onclick = () => openAd(ad, { onNext: closeAd });
    card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openAd(ad, { onNext: closeAd }); } };
  }
  /** «Дальше» на рекламе — к следующей анкете. */
  function closeAd() {
    if (!adShown) return;
    adShown = null;
    sinceAd = 0;
    $(".undo-wrap", btns).hidden = false;
    $(".like", btns).closest(".bw").hidden = false;
    $(".comment-wrap", btns).hidden = false;
    $(".ad-go-wrap", btns).hidden = true;
    root.classList.remove("ad-mode");
    draw();
  }

  function draw() {
    const c = cards[0];
    if (adShown || (c && ads.length && sinceAd >= adEvery)) return drawAd(); // перерисовка во время рекламы — та же реклама
    if (!c) {
      thread = null;
      if (skipped && !restarting) {
        // анкеты закончились — сами идём на второй круг: пропущенные показываются снова (лайкнутые — нет, они ждут ответа)
        restarting = true;
        api.post("/api/feed/restart").then(() => {
          skipped = 0;
          toast("Новые анкеты закончились — показываем всех по второму кругу", { timeout: 5000 });
          return load();
        }).catch((ex) => toast(ex.message, { error: true })).finally(() => (restarting = false));
        deck.replaceChildren(h(`<div class="empty"><p class="lead">Начинаем второй круг…</p></div>`));
        return;
      }
      if (onlyFree) return empty("Пока никого", "Сейчас никто рядом не отметил «Свободен(на) сегодня». Отметьте сами — и вас увидят первым.", "Показать всех", () => freeFilter.click());
      if (state.me.search_city) return empty("Пока никого", `В городе ${cityLabel(state.me.search_city)} новых анкет нет. Выберите другой город или ищите рядом с собой.`, "Открыть профиль", () => go("#/settings"));
      return state.me.max_distance_km >= 12000
        ? empty("Пока никого", "Новых анкет пока нет. Загляните позже: люди регистрируются каждый день.", "Открыть профиль", () => go("#/settings"))
        : empty("Рядом пока никого", `В радиусе ${fmtKm(state.me.max_distance_km)} км новых анкет нет. Увеличьте радиус в профиле или добавьте интересов.`, "Открыть профиль", () => go("#/settings"));
    }
    btns.hidden = hint.hidden = false;
    counter.textContent = `${seen + 1} из ${Math.max(total, seen + 1)} рядом`;
    deck.replaceChildren(h(`<div>
      <article class="person enter">
        <button class="ava" aria-label="Открыть анкету: ${esc(c.name)}">
          ${c.photo_url ? `<img src="${esc(c.photo_url)}" alt="">` : esc(c.name.charAt(0))}
          ${c.photos_count ? `<span class="more">+${c.photos_count} фото</span>` : ""}
        </button>
        <div class="pname" translate="no">${esc(c.name)}<span>, ${c.age}</span></div>
        <div class="meta">${verifyBadge(c)}${[c.city ? esc(cityLabel(c.city)) : "", kmText(c.distance_km), isTeen() && c.verified ? "фото подтверждено" : ""].filter(Boolean).join(" · ")}</div>
        ${c.free_today || c.trip ? `<div class="status-row">${freePill(c)}${tripLine(c)}</div>` : ""}
        ${c.liked_before ? `<span class="liked-before">${icons.heart} Вы уже лайкали — ждём ответа</span>` : ""}
        ${c.bio ? `<p class="pbio" translate="no">${esc(c.bio)}</p>` : ""}
        ${promptsHtml(c.prompts, { canLike: true, limit: 1 })}
      </article>
      <div class="shared-lbl">${c.common.length
        ? `У вас общего: <b>${c.common.length} ${plural(c.common.length, "интерес", "интереса", "интересов")}</b> · совпадение ${c.match}%`
        : "Общих интересов пока нет, но можно познакомиться"}</div>
      <div class="thread"></div>
    </div>`));
    $(".ava", deck).onclick = () => { if (!swiped) openProfile(c.id, { onDecide: decide }); };
    $$("[data-prompt]", deck).forEach((b) => (b.onclick = async () => {
      const comment = await askComment(c, b.dataset.prompt);
      if (comment) decide(true, { comment, prompt: b.dataset.prompt });
    }));
    thread = mountThread($(".thread", deck), c.common.slice(0, 5));
  }

  async function decide(like, { silent = false, comment = null, prompt = null } = {}) {
    const c = cards[0];
    if (!c || busy || !thread) return;
    if (silent) { cards.shift(); thread = null; draw(); if (cards.length < 3) load(); return; } // заблокировали из анкеты
    busy = true;
    $$("button", btns).forEach((b) => (b.disabled = true));
    navigator.vibrate?.(like ? 12 : 6);
    const request = api.post("/api/feed/swipe", { user_id: c.id, like, ...(comment ? { comment, prompt } : {}) })
      .catch((ex) => { toast(ex.message, { error: true }); return {}; });
    if (comment) toast("Лайк с комментарием отправлен");
    if (state.me.hidden) { state.me.hidden = false; $("[data-hidden-note]", root)?.remove(); toast("Анкета снова видна в ленте"); }
    const [res] = await Promise.all([request, thread.play(like ? "like" : "skip")]);
    if (res.match) showMatch({ conversation_id: res.conversation_id, user: res.user, common: res.user.common });
    cards.shift();
    seen++;
    sinceAd++;
    if (!res.match) history.push({ id: c.id, like });
    if (history.length > 20) history.shift();
    busy = false;
    $$("button", btns).forEach((b) => (b.disabled = false));
    syncUndo();
    thread = null;
    draw();
    if (cards.length < 3) load();
  }

  async function undo() {
    const last = history.pop();
    if (!last || busy) return;
    try {
      const r = await api.post("/api/feed/undo", { user_id: last.id });
      cards.unshift(r.card);
      seen = Math.max(0, seen - 1);
      toast(r.undone === "like" ? "Лайк отменён" : "Анкета возвращена");
      thread = null;
      draw();
    } catch (ex) {
      toast(ex.message, { error: true });
    }
    syncUndo();
  }
  undoBtn().onclick = undo;

  $(".skip", btns).onclick = () => (adShown ? closeAd() : decide(false));
  $(".like", btns).onclick = () => decide(true);
  $(".comment-like", btns).onclick = async () => {
    const c = cards[0];
    if (!c || busy || !thread || adShown) return;
    const comment = await askComment(c);
    if (comment && cards[0] === c) decide(true, { comment });
  };

  // Свайп по нитке с интересами: вниз — нравится, вверх — дальше.
  // Остальная часть экрана (и фото) прокручивается пальцем как обычно и на анкету не отвечает.
  let g = null, swiped = false;
  const glow = (v) => (v > 30 ? "0 0 0 6px rgba(242, 98, 31, .55)" : v < -30 ? "0 0 0 6px rgba(243, 233, 223, .25)" : "");
  const resetG = () => {
    if (!g) return;
    g.el.style.transition = g.el.style.transform = g.el.style.opacity = "";
    g.el.classList.remove("dragging");
    const ava = $(".ava", deck);
    if (ava) ava.style.boxShadow = "";
    g = null;
  };
  deck.addEventListener("pointerdown", (e) => {
    if (busy || e.button > 0) return;
    const el = e.target.closest(".thread");
    if (!el) return;
    g = { el, y0: e.clientY, id: e.pointerId };
    swiped = false;
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
  });
  deck.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    const v = Math.max(-90, Math.min(90, e.clientY - g.y0));
    if (Math.abs(v) > 6) swiped = true;
    const ava = $(".ava", deck);
    g.el.style.transition = "none";
    g.el.style.transform = `translateY(${v * 0.5}px)`;
    g.el.style.opacity = String(1 - Math.abs(v) / 300);
    if (ava) ava.style.boxShadow = glow(v);
  });
  const endSwipe = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const d = e.clientY - g.y0;
    resetG();
    if (d > 70) decide(true);
    else if (d < -70) decide(false);
    setTimeout(() => (swiped = false), 50); // чтобы свайп не открыл анкету как нажатие
  };
  deck.addEventListener("pointerup", endSwipe);
  deck.addEventListener("pointercancel", resetG);
  const keys = (e) => {
    if (!document.body.contains(deck)) return document.removeEventListener("keydown", keys);
    if (e.target.closest("input, textarea") || $(".profile-view")) return;
    if (adShown) { if (e.key.startsWith("Arrow")) { e.preventDefault(); closeAd(); } return; }
    if (e.key === "ArrowDown" || e.key === "ArrowRight") decide(true);
    if (e.key === "ArrowUp" || e.key === "ArrowLeft") decide(false);
  };
  document.addEventListener("keydown", keys);
  load();
}

// ---------------- Подробная анкета ----------------

/** «Парень · Би · 182 см · 76 кг · Лев» — только то, что человек указал и разрешил показывать. */
const VERIFIED_TIP = "Аккаунт верифицирован: человек прошёл проверку лица камерой, на фото — он сам.";
const UNVERIFIED_TIP = "Аккаунт не верифицирован: человек не проходил проверку лица, фото может быть не его. Будьте внимательнее при общении и встрече.";

/** Значок во взрослой ленте: верифицирован или нет. Подсказка — при наведении или нажатии. */
function verifyBadge(p) {
  if (isTeen()) return ""; // в ленте 14–17 проверку проходят все
  const ok = !!p.verified;
  return `<span class="vbadge ${ok ? "ok" : "no"}" role="button" tabindex="0" data-vbadge aria-label="${ok ? "Аккаунт верифицирован" : "Аккаунт не верифицирован"}">${ok ? icons.check : '<b aria-hidden="true">!</b>'}<span>${ok ? "Верифицирован" : "Не верифицирован"}</span><span class="vb-tip" role="tooltip">${ok ? VERIFIED_TIP : UNVERIFIED_TIP}</span></span>`;
}

// нажатие на значок показывает подсказку и не открывает анкету; нажатие мимо — прячет
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-vbadge]");
  $$(".vbadge.show").forEach((x) => x !== b && x.classList.remove("show"));
  if (!b) return;
  e.stopPropagation();
  e.preventDefault();
  b.classList.toggle("show");
}, true);
document.addEventListener("keydown", (e) => {
  const b = e.target.closest?.("[data-vbadge]");
  if (b && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); b.classList.toggle("show"); }
});

/** Взрослому — не обязательно: можно пропустить проверку лица, тогда в ленте значок «Не верифицирован». */
async function confirmSkipVerify() {
  return confirmDialog("Точно пропустить проверку? Анкета появится в ленте со значком «Не верифицирован», и ей будут меньше доверять. Пройти проверку можно позже в профиле.", "Да, пропустить");
}

const SKIP_NOTE = `<div class="skip-note">${icons.shield}<div><b>Проверка лица — по желанию</b><p>Её можно пропустить, но тогда в ленте у анкеты будет значок «Не верифицирован». С проверкой — значок «Верифицирован», и вам больше доверяют.</p></div></div>`;

/** Поиск города по первым буквам: список под полем, onPick(город) по нажатию. */
function cityPicker(pick, onPick, { scope = "" } = {}) {
  const list = $(".city-list", pick);
  let timer;
  $("input", pick).oninput = (e) => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    if (q.length < 2) { list.innerHTML = ""; return; }
    timer = setTimeout(async () => {
      try {
        const rows = await api.get(`/api/profile/cities?q=${encodeURIComponent(q)}${scope ? `&scope=${scope}` : ""}`);
        list.innerHTML = rows.length
          ? rows.map((c, i) => `<button type="button" class="city-opt" data-i="${i}">${icons.pin}<span>${esc(cityLabel(c.name))}</span><small translate="no">${esc(c.vi || c.country)}</small></button>`).join("")
          : `<p class="muted small">Ничего не нашли. Попробуйте написать иначе</p>`;
        $$(".city-opt", list).forEach((b) => (b.onclick = () => onPick(rows[Number(b.dataset.i)])));
      } catch { /* сеть: попробуем на следующей букве */ }
    }, 250);
  };
}

function aboutLine(p) {
  const zLabel = p.zodiac_label || state.config.zodiac?.[p.zodiac] || "";
  const zodiac = zLabel ? `${ZODIAC_SIGNS[p.zodiac] || ""} ${esc(zLabel)}`.trim() : "";
  return [p.gender_label, p.orientation_label].filter(Boolean).map(esc)
    .concat(p.height_cm ? [`${p.height_cm} см`] : [], p.weight_kg ? [`${p.weight_kg} кг`] : [], zodiac ? [zodiac] : [])
    .join(" · ");
}

/** Чёрный список: человек больше не сможет писать, вы пропадёте из ленты и чатов друг друга. */
async function blockUser(user) {
  if (!(await confirmDialog(`Заблокировать ${user.name}? Он(а) больше не сможет вам писать, вы пропадёте из ленты и чатов друг друга. Разблокировать можно в профиле`, "Заблокировать"))) return false;
  try {
    await api.post(`/api/users/${user.id}/block`);
    toast(`${user.name} в чёрном списке`);
    return true;
  } catch (ex) { toast(ex.message, { error: true }); return false; }
}

async function openProfile(userId, { onDecide = null, preview = false, onCancelLike = null } = {}) {
  let p;
  try {
    p = await api.get(preview ? "/api/profile/preview" : `/api/users/${userId}`);
  } catch (ex) {
    return toast(ex.message, { error: true });
  }
  const goalsSet = new Set(p.common);
  const el = h(`<section class="profile-view" role="dialog" aria-label="Анкета: ${esc(p.name)}">
    <div class="gallery">
      <div class="track">${p.photos.map((u, i) => galleryMedia(u, `Фото ${i + 1}`, !i)).join("")}</div>
      ${p.photos.length > 1 ? `<div class="dots">${p.photos.map((_, i) => `<i class="${i ? "" : "on"}"></i>`).join("")}</div>` : ""}
    </div>
    <button class="icon-btn close" aria-label="Закрыть">${icons.back}</button>
    ${preview ? `<div class="preview-pill">${icons.user} Так вашу анкету видят другие</div>` : ""}
    <div class="profile-body">
      <div class="pname" translate="no">${esc(p.name)}<span>, ${p.age}</span></div>
      <div class="meta muted small" style="margin-top:6px">${verifyBadge(p)}${[p.city ? `${icons.pin} ${esc(cityLabel(p.city))}` : "", kmText(p.distance_km), isTeen() && p.verified ? "фото подтверждено" : "", p.online ? "в сети" : ""].filter(Boolean).join(" · ")}</div>
      ${aboutLine(p) ? `<p class="about-line">${aboutLine(p)}</p>` : ""}
      ${p.free_today || p.trip ? `<div class="status-row">${freePill(p)}${tripLine(p)}</div>` : ""}
      ${p.their_comment ? `<div class="their-comment">${icons.chat}<div><b translate="no">${esc(p.name)}</b> <span>написал(а) вам:</span>
        ${p.their_comment.q ? `<small><span>На ваш ответ</span> «<span>${esc(p.their_comment.q)}</span>»</small>` : ""}
        <p translate="no">${esc(p.their_comment.text)}</p></div></div>` : ""}
      <div class="match-strip">
        <div><b>${preview ? "?" : `${p.match}%`}</b><span>${preview ? "совпадение у каждого своё" : "совпадение"}</span></div>
        ${preview ? `<div><b>${p.interests.length}</b><span>${plural(p.interests.length, "интерес", "интереса", "интересов")}</span></div>` : `<div><b>${p.common.length}</b><span>${plural(p.common.length, "общий интерес", "общих интереса", "общих интересов")}</span></div>`}
        <div><b>${p.photos.length}</b><span>${plural(p.photos.length, "фото", "фото", "фото")}</span></div>
      </div>
      ${p.bio ? `<h3>О себе</h3><p style="font-size:16px;line-height:1.5" translate="no">${esc(p.bio)}</p>` : ""}
      ${p.prompts?.length ? `<div class="prompts">${promptsHtml(p.prompts, { canLike: !!onDecide && !preview && !p.conversation_id })}</div>` : ""}
      ${p.goals.length ? `<h3>Ищет</h3><div class="chips">${p.goals.map((g) => `<span class="chip static ghost">${esc(g)}</span>`).join("")}</div>` : ""}
      <h3>Интересы</h3>
      <div class="chips">${p.interests.map((x) => `<span class="chip static ${goalsSet.has(x) ? "hot" : "ghost"}">${esc(x)}</span>`).join("")}</div>
      ${preview ? "" : `<div class="profile-links">
        <button class="link report" data-report>${icons.flag} Пожаловаться</button>
        <button class="link report" data-block>${icons.block} Заблокировать</button>
      </div>`}
    </div>
    <div class="profile-actions"></div>
  </section>`);

  const actions = $(".profile-actions", el);
  const close = () => { el.remove(); document.removeEventListener("keydown", esc_); };
  $("[data-report]", el)?.addEventListener("click", () => { close(); reportUser(p, go); });
  $("[data-block]", el)?.addEventListener("click", async () => { if (await blockUser(p)) { close(); onDecide?.(false, { silent: true }); } });
  const esc_ = (e) => e.key === "Escape" && close();
  if (preview) {
    actions.innerHTML = `<p class="note">Совпадение и расстояние каждый видит своё. Фото, текст и интересы — как здесь</p>
      <button class="btn block" data-edit>${icons.check} Понятно</button>`;
    $("[data-edit]", actions).onclick = () => close();
  } else if (p.conversation_id) {
    actions.innerHTML = `<button class="btn block" data-write>${icons.chat} Написать сообщение</button>
      ${onCancelLike ? `<button class="btn ghost block" data-unlike>${icons.x} Отменить симпатию</button>` : ""}`;
    $("[data-write]", actions).onclick = () => { close(); go(`#/chat/${p.conversation_id}`); };
    $("[data-unlike]", actions)?.addEventListener("click", async () => {
      if (!(await cancelMutual(p))) return;
      close();
      onCancelLike();
    });
  } else if (onDecide) {
    actions.innerHTML = `<div class="btns">
      <div class="bw"><button class="skip" aria-label="Дальше">${icons.x}</button><span>Дальше</span></div>
      <div class="bw"><button class="like" aria-label="Нравится">${icons.heart}</button><span>Нравится</span></div></div>
      <button type="button" class="btn ghost block" data-comment>${icons.chat} Лайк с комментарием</button>
      <p class="note">Написать можно после взаимной симпатии</p>`;
    $(".skip", actions).onclick = () => { close(); onDecide(false); };
    $(".like", actions).onclick = () => { close(); onDecide(true); };
    const likeWithComment = async (prompt) => {
      const comment = await askComment(p, prompt);
      if (comment) { close(); onDecide(true, { comment, prompt }); }
    };
    $("[data-comment]", actions).onclick = () => likeWithComment(null);
    $$("[data-prompt]", el).forEach((b) => (b.onclick = (e) => { e.stopPropagation(); likeWithComment(b.dataset.prompt); }));
  } else {
    actions.innerHTML = `<p class="note">${p.liked ? "Вы отметили симпатию. Чат откроется, когда она станет взаимной" : "Написать можно после взаимной симпатии"}</p>
      ${p.liked && onCancelLike ? `<button class="btn ghost block" data-unlike>${icons.x} Отменить симпатию</button>` : ""}`;
    $("[data-unlike]", actions)?.addEventListener("click", async () => {
      if (!(await confirmDialog(`Отменить симпатию к ${p.name}?`, "Отменить"))) return;
      try { await api.post("/api/feed/undo", { user_id: p.id }); close(); onCancelLike(); } catch (ex) { toast(ex.message, { error: true }); }
    });
  }

  const track = $(".track", el);
  const dots = $$(".dots i", el);
  track.addEventListener("scroll", () => {
    const i = Math.round(track.scrollLeft / track.clientWidth);
    dots.forEach((d, k) => d.classList.toggle("on", k === i));
  }, { passive: true });
  // тап по левой/правой половине фото листает, как в сторис
  track.addEventListener("click", (e) => {
    const right = e.clientX > track.getBoundingClientRect().left + track.clientWidth / 2;
    track.scrollBy({ left: right ? track.clientWidth : -track.clientWidth, behavior: "smooth" });
  });
  $(".close", el).onclick = close;
  document.addEventListener("keydown", esc_);
  document.body.append(el);
  startClips(el);
  $(".close", el).focus();
}

const isTeen = () => state.me?.age_group === "teen";
const teenLike = () => (isTeen() ? "Дружить" : "Нравится");

function showMatch({ conversation_id, user, common = [] }) {
  if (state.shownMatches.has(conversation_id)) return;
  state.shownMatches.add(conversation_id);
  const el = h(`<div class="overlay match" role="dialog" aria-label="Взаимная симпатия">
    <div class="match-modal">
      <div class="heart-stage" aria-hidden="true"></div>
      <h1 class="match-title">${isTeen() ? "Новый друг" : "Взаимно"}</h1>
      <div class="pair"><img src="${esc(state.me.photo_url)}" alt="Вы"><img src="${esc(user.photo_url)}" alt="${esc(user.name)}"></div>
      <p>${isTeen() ? `Вы и ${esc(user.name)} хотите дружить.` : `Вы и ${esc(user.name)} понравились друг другу.`}${common.length ? " У вас общее:" : ""}</p>
      ${common.length ? `<div class="chips">${common.slice(0, 6).map((x) => `<span class="chip static">${esc(x)}</span>`).join("")}</div>` : ""}
      <button class="btn dark block" data-chat>Написать сообщение</button>
      <button class="btn ghost block" data-close>Смотреть дальше</button>
    </div></div>`);
  document.body.append(el);
  mount3d($(".heart-stage", el), isTeen() ? "knot" : "heart");
  navigator.vibrate?.([20, 60, 30]);
  $("[data-chat]", el).onclick = () => { el.remove(); go(`#/chat/${conversation_id}`); };
  $("[data-close]", el).onclick = () => el.remove();
}

// ---------------- Чаты ----------------

function previewText(m, meId) {
  if (!m) return t("Новая пара, напишите первым");
  const mine = m.sender_id === meId ? t("Вы:") + " " : "";
  const map = { image: "Фото", video: "Видео", voice: "Голосовое", circle: "Видеосообщение", call: m.text === "video" ? "Видеозвонок" : "Звонок" };
  if (m.kind === "sticker" && isKofik(m.text)) return mine + t("Стикер");
  return mine + (m.kind === "text" || m.kind === "sticker" ? m.text : t(map[m.kind] || ""));
}

/** Подключить уведомления в Telegram к аккаунту, созданному по почте. */
async function linkTelegram() {
  try {
    const { url } = await api.post("/api/profile/telegram-link");
    if (tgApp()?.initData !== undefined && tgApp()?.platform && tgApp().platform !== "unknown") tgApp().openTelegramLink(url);
    else if (!window.open(url, "_blank")) location.href = url; // браузер заблокировал новое окно
    toast("Нажмите «Запустить» в боте, и уведомления подключатся", { timeout: 6000 });
  } catch (ex) { toast(ex.message, { error: true }); }
}

/** Почтой приходят только коды, поэтому без Telegram человек не узнает о сообщениях и звонках. */
function telegramNudge() {
  if (state.me.telegram_linked || state.me.is_demo || !state.config.telegram_bot_username) return "";
  return `<div class="tg-nudge">${icons.send}<div><b>Подключите Telegram</b><span>${state.config.calls_enabled ? "В Telegram будут приходить сообщения и пропущенные звонки. На почту — только коды входа" : "В Telegram будут приходить новые сообщения и пары. На почту — только коды входа"}</span></div>
    <button class="btn tg" data-tg-link>Подключить</button></div>`;
}

async function renderChats() {
  const root = screen(`<h1>Чаты</h1>${telegramNudge()}<div id="chats"></div>`, { cls: "chats" });
  $("[data-tg-link]", root)?.addEventListener("click", linkTelegram);
  let chats = [];
  try { chats = await api.get("/api/chats"); } catch (ex) { toast(ex.message, { error: true }); }
  state.unread = chats.reduce((s, c) => s + c.unread, 0);
  updateNavBadge();
  const box = $("#chats", root);
  if (!chats.length) {
    box.replaceChildren(h(`<div class="empty"><h2>Пока без пар</h2><p class="muted">Когда симпатия окажется взаимной, здесь появится чат.</p><a class="btn" href="#/feed">Смотреть анкеты</a></div>`));
    return;
  }
  const fresh = chats.filter((c) => !c.last_message);
  const talks = chats.filter((c) => c.last_message);
  box.replaceChildren(h(`<div>
    ${fresh.length ? `<div class="new-matches" aria-label="Новые пары">${fresh.map((c) =>
      `<a href="#/chat/${c.id}"><img src="${esc(c.user.photo_url)}" alt="">${esc(c.user.name)}</a>`).join("")}</div>` : ""}
    <div class="chat-list">${talks.map((c) => `
      <a class="chat-item${String(c.id) === currentHash().split("/")[2] ? " on" : ""}" href="#/chat/${c.id}">
        <span class="avatar-wrap"><img class="avatar" src="${esc(c.user.photo_url)}" alt="">${c.user.online ? '<i class="dot" title="В сети"></i>' : ""}</span>
        <span class="body">
          <span class="top"><b translate="no">${esc(c.user.name)}</b><span class="time">${fmtShort(c.last_message.created_at)}</span></span>
          <span class="row" style="gap:8px"><span class="preview" style="flex:1" translate="no">${esc(previewText(c.last_message, state.me.id))}</span>${c.unread ? `<span class="unread">${c.unread}</span>`
            : state.config.extra_features && c.last_message.sender_id !== state.me.id && c.last_message.kind !== "call" ? `<span class="your-turn">Ваш ход</span>` : ""}</span>
        </span>
      </a>`).join("")}</div></div>`));
}

// ---------------- Отклики ----------------

/** Отменить взаимную симпатию: пара и чат исчезают у обоих. true — отменили. */
async function cancelMutual(p) {
  if (!(await confirmDialog(`Отменить симпатию к ${p.name}? Пара и переписка исчезнут у вас обоих. Вернуть будет нельзя.`, "Отменить симпатию"))) return false;
  try {
    await api.post("/api/feed/unlike", { user_id: p.id });
    toast("Симпатия отменена");
    return true;
  } catch (ex) { toast(ex.message, { error: true }); return false; }
}

async function renderLikes() {
  const root = screen(`<h1>Отклики</h1><div id="likes"><div class="spinner"></div></div>`);
  let data;
  try { data = await api.get("/api/feed/likes"); } catch (ex) {
    $("#likes", root).innerHTML = `<p class="muted">${esc(ex.message)}</p>`;
    return;
  }
  const row = (p, kind) => `
    <button class="like-item" data-kind="${kind}" data-id="${p.id}" data-conv="${p.conversation_id || ""}">
      <img class="avatar" src="${esc(p.photo_url || "")}" alt="">
      <span class="body"><b translate="no">${esc(p.name)}, ${p.age}</b><span class="muted small">${[p.city ? esc(cityLabel(p.city)) : "", p.verified ? "фото подтверждено" : isTeen() ? "" : "не верифицирован"].filter(Boolean).join(" · ")}</span>
        ${p.comment ? `<span class="like-comment">💬 <span translate="no">«${esc(p.comment.text)}»</span></span>` : ""}</span>
      <span class="act">${kind === "mutual" ? icons.chat : kind === "received" ? icons.heart : ""}</span>
    </button>`;
  const section = (kind, title, hint, list, empty) => `
    <section class="likes-section">
      <h2>${title} <span class="count">${list.length}</span></h2>
      ${hint ? `<p class="hint">${hint}</p>` : ""}
      ${list.length ? `<div class="like-list">${list.map((p) => row(p, kind)).join("")}</div>` : `<p class="muted small empty-line">${empty}</p>`}
    </section>`;
  $("#likes", root).innerHTML =
    section("mutual", "Взаимные", "", data.mutual, "Пока нет. Когда симпатия совпадёт, человек появится здесь — и можно писать") +
    section("sent", "Вы лайкнули", "Написать можно, когда симпатия станет взаимной", data.sent, "Вы ещё никого не лайкнули") +
    section("received", "Вас лайкнули", "Ответьте взаимностью — и откроется чат", data.received, "Пока никто — но всё впереди");
  $$(".like-item", root).forEach((b) => (b.onclick = () => {
    const id = Number(b.dataset.id);
    if (b.dataset.kind === "mutual") return openProfile(id, { onCancelLike: () => renderLikes() });
    if (b.dataset.kind === "sent") return openProfile(id, { onCancelLike: () => { toast("Симпатия отменена"); renderLikes(); } });
    openProfile(id, {
      onDecide: async (like, opts = {}) => {
        try {
          const r = await api.post("/api/feed/swipe", { user_id: id, like, ...(opts.comment ? { comment: opts.comment, prompt: opts.prompt } : {}) });
          state.me.hidden = false;
          if (r.match && r.conversation_id) { toast("Это взаимно! Можно писать"); return go(`#/chat/${r.conversation_id}`); }
          renderLikes();
        } catch (ex) { toast(ex.message, { error: true }); }
      },
    });
  }));
}

let chatCleanup = null;

/** Три подсказки для первого сообщения: от общих интересов к нейтральным. */
function firstHints(other) {
  const mine = new Set(state.me.interests || []);
  const common = (other.interests || []).filter((x) => mine.has(x));
  const L = getLang();
  const tpl = {
    ru: [(i) => `Вижу, ты тоже любишь «${i}». С чего у тебя это началось?`, (i) => `Привет! «${i}» — это и моё. Что посоветуешь?`],
    uk: [(i) => `Бачу, ти теж любиш «${i}». З чого в тебе це почалося?`, (i) => `Привіт! «${i}» — це і моє. Що порадиш?`],
    en: [(i) => `I see you're into “${i}” too. How did that start for you?`, (i) => `Hi! “${i}” is my thing too. Any recommendations?`],
  }[L] || [];
  const base = {
    ru: ["Привет! Какое место во Вьетнаме тебе нравится больше всего?", "Привет! Какой кофе любишь — чёрный, с молоком или кокосовый?", "Привет! Чем любишь заниматься на выходных?"],
    uk: ["Привіт! Яке місце у В'єтнамі тобі подобається найбільше?", "Привіт! Яку каву любиш — чорну, з молоком чи кокосову?", "Привіт! Чим любиш займатися на вихідних?"],
    en: ["Hi! What's your favorite place in Vietnam?", "Hi! What coffee do you like — black, with milk or coconut?", "Hi! What do you like to do on weekends?"],
  }[L];
  const out = common.slice(0, 2).map((x, i) => tpl[i](t(x)));
  return out.concat(base).slice(0, 3);
}

/** «Поделиться встречей»: место и время уходят другу одним сообщением — для безопасности. */
async function shareMeeting(other) {
  const ov = h(`<div class="overlay" role="dialog" aria-label="Поделиться встречей"><form class="modal stack comment-modal">
      <h3>Поделиться встречей</h3>
      <p class="muted small">Отправьте другу или подруге, с кем, где и когда у вас встреча. Так безопаснее</p>
      <label class="field"><span>Где</span><input class="input" name="place" maxlength="120" placeholder="Кафе, адрес или ссылка на карту" required></label>
      <label class="field"><span>Когда</span><input class="input" type="datetime-local" name="when" required></label>
      <div class="row" style="gap:8px;justify-content:flex-end"><button type="button" class="btn quiet" data-x>Отмена</button><button class="btn">Поделиться</button></div>
    </form></div>`);
  document.body.append(ov);
  const when = $("[name=when]", ov);
  const d = new Date(Date.now() + 2 * 3600e3);
  d.setMinutes(0, 0, 0);
  when.value = new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  $("[name=place]", ov).focus();
  $("[data-x]", ov).onclick = () => ov.remove();
  ov.onclick = (e) => { if (e.target === ov) ov.remove(); };
  $("form", ov).onsubmit = async (e) => {
    e.preventDefault();
    const place = $("[name=place]", ov).value.trim();
    const dt = new Date(when.value);
    if (!place || isNaN(dt)) return;
    ov.remove();
    const whenText = dt.toLocaleString(locale(),
      { weekday: "short", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const who = `${other.name}${other.age ? `, ${other.age}` : ""}`;
    const text = {
      ru: `☕ У меня встреча через COFI\n👤 С кем: ${who}\n📍 Где: ${place}\n🕒 Когда: ${whenText}\n\nЕсли не выйду на связь — напиши мне.`,
      uk: `☕ У мене зустріч через COFI\n👤 З ким: ${who}\n📍 Де: ${place}\n🕒 Коли: ${whenText}\n\nЯкщо не вийду на зв'язок — напиши мені.`,
      en: `☕ I have a date via COFI\n👤 With: ${who}\n📍 Where: ${place}\n🕒 When: ${whenText}\n\nIf I don't get in touch — text me.`,
    }[getLang()] || "";
    const url = `https://t.me/share/url?url=${encodeURIComponent(location.origin)}&text=${encodeURIComponent(text)}`;
    if (tgApp()?.initData && tgApp().platform && tgApp().platform !== "unknown") {
      try { return tgApp().openTelegramLink(url); } catch { /* ниже обычный способ */ }
    }
    if (navigator.share) {
      try { return await navigator.share({ text }); } catch (ex) { if (ex?.name === "AbortError") return; }
    }
    try { await navigator.clipboard.writeText(text); toast("Текст скопирован — вставьте его в сообщение другу"); } catch { window.open(url, "_blank"); }
  };
}

function closeChat() {
  chatCleanup?.();
  chatCleanup = null;
  state.openChat = null;
}

async function openChat(convId) {
  let data;
  try {
    data = await api.get(`/api/chats/${convId}`);
  } catch (ex) {
    toast(ex.message, { error: true });
    return go("#/chats");
  }
  state.openChat = convId;
  const other = data.user;
  const el = h(`<section class="chat-screen" aria-label="Чат с ${esc(other.name)}">
    <header class="chat-header">
      <a class="icon-btn" href="#/chats" aria-label="Назад">${icons.back}</a>
      <button class="who-link" data-profile aria-label="Открыть анкету">
        <img class="avatar" src="${esc(other.photo_url)}" alt="">
        <span class="who"><b translate="no">${esc(other.name)}${other.age ? `, ${other.age}` : ""}</b><small class="status">${other.online ? "в сети" : "не в сети"}</small></span>
      </button>
      ${state.config.calls_enabled ? `<button class="icon-btn" data-call="audio" aria-label="Аудиозвонок">${icons.phone}</button>
      <button class="icon-btn" data-call="video" aria-label="Видеозвонок">${icons.video}</button>` : ""}
      <button class="icon-btn" data-menu aria-label="Ещё">${icons.more}</button>
    </header>
    <button class="pinned-bar" data-pinned hidden><span class="pin-ico">${icons.pushPin}</span><span class="pin-body"><b>Закреплено</b><span class="pin-text"></span></span><span class="pin-x" data-unpin aria-label="Открепить">${icons.x}</span></button>
    <div class="messages" tabindex="0" translate="no"></div>
    <div class="typing" aria-live="polite"></div>
    <div class="upload-status" aria-live="polite" hidden><span></span><i><b></b></i>
      <button class="icon-btn" data-cancel-all aria-label="Отменить загрузку">${icons.x}</button></div>
    <div class="sticker-panel" hidden></div>
    <div class="reply-bar" hidden><span class="rb-ico"></span><span class="rb-body"><b></b><span class="rb-text"></span></span><button class="icon-btn" data-rb-close aria-label="Отменить">${icons.x}</button></div>
    <div class="composer"></div>
    <input type="file" accept="image/*,video/*" multiple hidden>
    <input type="file" accept="video/*" capture="environment" hidden data-video-capture>
  </section>`);
  document.body.append(el);
  const list = $(".messages", el);
  const typing = $(".typing", el);
  const composer = $(".composer", el);
  const stickerPanel = $(".sticker-panel", el);
  const fileInput = $("input[type=file]", el);
  const seen = new Set();
  let lastDay = null;
  const pendingBox = h(`<div class="pending-box"></div>`);

  const atBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const scrollDown = () => (list.scrollTop = list.scrollHeight);

  function append(m) {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    const day = fmtDay(m.created_at);
    // новые сообщения встают перед плитками ещё не отправленных файлов
    const put = (node) => (pendingBox.isConnected ? pendingBox.before(node) : list.append(node));
    if (day !== lastDay) {
      put(h(`<div class="day-sep">${day}</div>`));
      lastDay = day;
    }
    const stick = atBottom();
    put(decorate(messageEl(m, m.sender_id === state.me.id), m));
    if (stick || m.sender_id === state.me.id) scrollDown();
  }

  // ---- Ответ, изменение, закрепление (долгое нажатие на сообщение) ----
  const msgs = new Map(); // id → сообщение (для меню и правки)
  const who = (senderId) => (senderId === state.me.id ? "Вы" : other.name);
  function decorate(node, m) {
    msgs.set(m.id, m);
    node.dataset.mid = m.id;
    if (m.reply_to) {
      const q = h(`<button class="reply-quote" type="button"><b>${esc(who(m.reply_to.sender_id))}</b><span>${esc(m.reply_to.text || "Сообщение")}</span></button>`);
      q.onclick = (e) => { e.stopPropagation(); jumpTo(m.reply_to.id); };
      const bubble = $(".bubble", node);
      if (bubble) bubble.prepend(q); else node.prepend(q);
    }
    if (m.edited) $(".time", node)?.insertAdjacentHTML("afterbegin", '<span class="edited">изм. </span>');
    const counts = {};
    for (const [uid, r] of Object.entries(m.reactions || {})) (counts[r] ||= []).push(Number(uid));
    const keys = REACTIONS.map((r) => r.id).filter((k) => counts[k]);
    if (keys.length) {
      const bar = h(`<div class="reacts">${keys.map((k) => `<button type="button" class="react${counts[k].includes(state.me.id) ? " mine" : ""}" data-react="${k}"
        aria-label="${esc(REACTIONS.find((r) => r.id === k).title)}"><img src="${reactionUrl(k)}" alt=""><span>${counts[k].length}</span></button>`).join("")}</div>`);
      bar.onclick = (e) => {
        const b = e.target.closest("[data-react]");
        if (!b) return;
        e.stopPropagation();
        react(m, b.classList.contains("mine") ? null : b.dataset.react); // своя — убрать, чужая — поставить такую же
      };
      node.append(bar);
    }
    return node;
  }
  async function react(m, reaction) {
    try {
      replaceMessage(await api.post(`/api/chats/${convId}/messages/${m.id}/react`, { reaction }));
    } catch (ex) { toast(ex.message, { error: true }); }
  }
  // Удалить может любой из двоих — сообщение пропадает у обоих
  async function removeMessage(m) {
    if (!(await confirmDialog("Вы уверены, что хотите удалить сообщение? Оно удалится у обоих.", "Удалить"))) return;
    try {
      await api.del(`/api/chats/${convId}/messages/${m.id}`);
      dropMessage(m.id);
    } catch (ex) { toast(ex.message, { error: true }); }
  }
  function dropMessage(id) {
    msgs.delete(id);
    const node = $(`[data-mid="${id}"]`, list);
    if (node) {
      const prev = node.previousElementSibling;
      node.remove();
      // разделитель дня без сообщений под ним больше не нужен
      if (prev?.classList.contains("day-sep") && !prev.nextElementSibling?.matches(".msg")) {
        if (!prev.nextElementSibling || prev.nextElementSibling === pendingBox) lastDay = null;
        prev.remove();
      }
    }
    if (pinned?.id === id) { pinned = null; drawPinned(); }
    if (!$(".msg", list)) showEmpty();
  }
  function showEmpty() {
    if ($(".empty", list)) return;
    const box = h(`<div class="empty" style="text-align:center"><h3>${t("Вы понравились друг другу")}</h3><p class="muted small">${t("Начните с общего интереса или запишите кружочек.")}</p>
      <div class="hint-chips" translate="no">${firstHints(other).map((x) => `<button type="button" class="hint-chip">${esc(x)}</button>`).join("")}</div>
      <p class="muted small">${t("Нажмите на подсказку — текст появится в поле ввода, его можно изменить")}</p></div>`);
    $$(".hint-chip", box).forEach((b) => (b.onclick = () => {
      const ta = $("textarea", composer);
      if (!ta) return;
      ta.value = b.textContent;
      ta.dispatchEvent(new Event("input"));
      ta.focus();
    }));
    list.prepend(box);
  }
  function clearAll() {
    msgs.clear();
    $$(".msg, .day-sep", list).forEach((n) => n.remove());
    lastDay = null;
    pinned = null;
    drawPinned();
    showEmpty();
  }
  function replaceMessage(m) {
    const old = $(`[data-mid="${m.id}"]`, list);
    if (old) old.replaceWith(decorate(messageEl(m, m.sender_id === state.me.id), m));
    else msgs.set(m.id, m);
  }

  // Переход к сообщению (из цитаты или закрепа). Если оно старое и ещё не загружено — догружаем историю
  async function jumpTo(id) {
    let node = $(`[data-mid="${id}"]`, list);
    for (let guard = 0; !node && guard < 20; guard++) {
      const firstId = Math.min(...[...msgs.keys()]);
      if (!Number.isFinite(firstId)) break;
      const older = await api.get(`/api/chats/${convId}?before_id=${firstId}&limit=100`).catch(() => null);
      if (!older?.messages?.length) break;
      const frag = document.createDocumentFragment();
      let day = null;
      for (const m of older.messages) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        const d = fmtDay(m.created_at);
        if (d !== day) { frag.append(h(`<div class="day-sep">${d}</div>`)); day = d; }
        frag.append(decorate(messageEl(m, m.sender_id === state.me.id), m));
      }
      list.prepend(frag);
      node = $(`[data-mid="${id}"]`, list);
    }
    if (!node) return toast("Сообщение не найдено — возможно, его удалили");
    node.scrollIntoView({ block: "center", behavior: "smooth" });
    node.classList.remove("flash");
    void node.offsetWidth;
    node.classList.add("flash");
  }

  // Закреплённое — плашка под шапкой
  const pinnedBar = $("[data-pinned]", el);
  let pinned = data.pinned || null;
  function drawPinned() {
    pinnedBar.hidden = !pinned;
    if (pinned) $(".pin-text", pinnedBar).textContent = pinned.text || "Сообщение";
  }
  pinnedBar.onclick = (e) => {
    if (e.target.closest("[data-unpin]")) return setPin(null);
    if (pinned) jumpTo(pinned.id);
  };
  async function setPin(messageId) {
    try {
      pinned = (await api.post(`/api/chats/${convId}/pin`, { message_id: messageId })).pinned;
      drawPinned();
      if (messageId) toast("Сообщение закреплено");
    } catch (ex) { toast(ex.message, { error: true }); }
  }
  drawPinned();

  // Ответ / правка — полоса над полем ввода
  let replyTo = null, editing = null;
  const replyBar = $(".reply-bar", el);
  function drawReplyBar() {
    const m = editing || replyTo;
    replyBar.hidden = !m;
    replyBar.classList.toggle("editing", !!editing);
    if (!m) return;
    $(".rb-ico", replyBar).innerHTML = editing ? icons.pencil : icons.reply;
    $(".rb-body b", replyBar).textContent = editing ? "Редактирование" : `Ответ: ${who(m.sender_id)}`;
    $(".rb-text", replyBar).textContent = m.kind === "sticker" && isKofik(m.text) ? t("Стикер") : m.kind === "text" || m.kind === "sticker" ? m.text : (m.text || "Вложение");
  }
  $("[data-rb-close]", replyBar).onclick = () => {
    if (editing) draft = "";
    replyTo = editing = null;
    drawReplyBar();
    drawComposer();
  };
  function startReply(m) {
    editing = null;
    replyTo = { id: m.id, sender_id: m.sender_id, kind: m.kind, text: m.kind === "sticker" && isKofik(m.text) ? "Стикер" : m.kind === "text" || m.kind === "sticker" ? m.text : ({ image: "📷 Фото", video: "🎬 Видео", voice: "🎤 Голосовое", circle: "⭕ Кружок" }[m.kind] || "") };
    drawReplyBar();
    drawComposer();
    $("textarea", composer)?.focus();
  }
  function startEdit(m) {
    replyTo = null;
    editing = m;
    draft = m.text;
    drawReplyBar();
    drawComposer();
    const ta = $("textarea", composer);
    ta?.focus();
    ta?.setSelectionRange(ta.value.length, ta.value.length);
  }

  // Меню сообщения
  function openMsgMenu(m, y) {
    const mine = m.sender_id === state.me.id;
    const isPinned = pinned?.id === m.id;
    const myReact = (m.reactions || {})[String(state.me.id)];
    const menu = h(`<div class="msg-menu-overlay" role="dialog" aria-label="Действия с сообщением">
      <div class="react-bar${mine ? " right" : ""}" role="group" aria-label="Реакции">${REACTIONS.map((r) =>
        `<button type="button" data-r="${r.id}" class="${r.id === myReact ? "on" : ""}" aria-label="${esc(r.title)}"><img src="${reactionUrl(r.id)}" alt=""></button>`).join("")}</div>
      <div class="msg-menu" role="menu">
        <button role="menuitem" data-a="reply">${icons.reply}<span>Ответить</span></button>
        ${mine && m.kind === "text" ? `<button role="menuitem" data-a="edit">${icons.pencil}<span>Изменить</span></button>` : ""}
        <button role="menuitem" data-a="pin">${icons.pushPin}<span>${isPinned ? "Открепить" : "Закрепить"}</span></button>
        ${m.kind === "text" ? `<button role="menuitem" data-a="copy">${icons.copy}<span>Копировать</span></button>` : ""}
        <button role="menuitem" data-a="remove" class="danger">${icons.trash}<span>Удалить</span></button>
      </div></div>`);
    document.body.append(menu);
    const box = $(".msg-menu", menu);
    const top = Math.min(Math.max(12, y - 20), window.innerHeight - box.offsetHeight - 12);
    const bar = $(".react-bar", menu);
    const barTop = Math.max(12, top - bar.offsetHeight - 10);
    box.style.top = `${Math.max(top, barTop + bar.offsetHeight + 10)}px`;
    bar.style.top = `${barTop}px`;
    box.classList.toggle("right", mine);
    requestAnimationFrame(() => menu.classList.add("show"));
    menu.onclick = (e) => {
      const r = e.target.closest("[data-r]")?.dataset.r;
      if (r) {
        menu.remove();
        navigator.vibrate?.(10);
        return react(m, r === myReact ? null : r);
      }
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (!a && e.target !== menu) return;
      menu.remove();
      if (a === "reply") startReply(m);
      else if (a === "edit") startEdit(m);
      else if (a === "pin") setPin(isPinned ? null : m.id);
      else if (a === "copy") navigator.clipboard?.writeText(m.text).then(() => toast("Скопировано"), () => {});
      else if (a === "remove") removeMessage(m);
    };
  }
  // долгое нажатие на телефоне, правая кнопка мыши на компьютере
  let pressTimer = 0, pressStart = null, suppressClick = false;
  list.addEventListener("pointerdown", (e) => {
    const node = e.target.closest(".msg[data-mid]");
    if (!node || e.target.closest(".reply-quote")) return;
    pressStart = { x: e.clientX, y: e.clientY };
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      const m = msgs.get(Number(node.dataset.mid));
      if (!m || m.kind === "call") return;
      suppressClick = true;
      navigator.vibrate?.(15);
      openMsgMenu(m, pressStart.y);
    }, 450);
  });
  const cancelPress = (e) => {
    if (e?.type === "pointermove" && pressStart && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) < 10) return;
    clearTimeout(pressTimer);
  };
  list.addEventListener("pointermove", cancelPress);
  list.addEventListener("pointerup", cancelPress);
  list.addEventListener("pointercancel", cancelPress);
  list.addEventListener("click", (e) => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); suppressClick = false; } }, true);
  list.addEventListener("contextmenu", (e) => {
    const node = e.target.closest(".msg[data-mid]");
    const m = node && msgs.get(Number(node.dataset.mid));
    if (!m || m.kind === "call") return;
    e.preventDefault();
    clearTimeout(pressTimer);
    openMsgMenu(m, e.clientY);
  });

  if (!data.messages.length) showEmpty();
  data.messages.forEach(append);
  list.append(pendingBox);
  const uploader = createUploader({
    box: pendingBox, status: $(".upload-status", el), convId,
    onSent: (m) => { $(".empty", list)?.remove(); append(m); scrollDown(); },
  });
  uploader.restore().then(() => requestAnimationFrame(scrollDown));
  requestAnimationFrame(scrollDown);
  const markRead = () => api.post(`/api/chats/${convId}/read`).then(refreshUnread).catch(() => {});
  markRead();

  // --- События ---
  let typingTimer;
  const offs = [
    on("message_edit", (d) => { if (d.message.conversation_id === convId) replaceMessage(d.message); }),
    on("pin", (d) => { if (d.conversation_id === convId) { pinned = d.message; drawPinned(); } }),
    on("message_delete", (d) => { if (d.conversation_id === convId) dropMessage(d.message_id); }),
    on("chat_cleared", (d) => { if (d.conversation_id === convId) clearAll(); }),
    on("message", (d) => {
      if (d.message.conversation_id !== convId) return;
      $(".empty", list)?.remove();
      append(d.message);
      if (d.message.sender_id !== state.me.id) { typing.textContent = ""; markRead(); }
    }),
    on("typing", (d) => {
      if (d.conversation_id !== convId) return;
      typing.textContent = `${other.name} печатает…`;
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => (typing.textContent = ""), 4000);
    }),
    on("unmatch", (d) => {
      if (d.conversation_id !== convId) return;
      toast(`${other.name} удалил(а) пару`);
      go("#/chats");
    }),
  ];
  chatCleanup = () => { offs.forEach((f) => f()); voice?.cancel(); uploader.stop(); el.remove(); };

  $$("[data-call]", el).forEach((b) => (b.onclick = () => startCall(convId, other, b.dataset.call === "video")));
  $("[data-profile]", el).onclick = () => openProfile(other.id);
  $("[data-menu]", el).onclick = () => {
    const sheet = h(`<div class="overlay sheet-overlay" role="dialog" aria-label="Действия с чатом">
      <div class="bottom-sheet stack">
        ${state.config.extra_features ? `<button class="btn ghost block" data-a="meet">${icons.send} Поделиться встречей</button>` : ""}
        <button class="btn ghost block" data-a="clear">${icons.trash} Очистить переписку</button>
        <button class="btn ghost block" data-a="unmatch">${icons.x} Отменить симпатию</button>
        <button class="btn danger block" data-a="block">${icons.block} Заблокировать</button>
        <button class="btn quiet block" data-a="close">Отмена</button>
      </div></div>`);
    document.body.append(sheet);
    sheet.onclick = async (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (!a && e.target !== sheet) return;
      sheet.remove();
      if (a === "meet") return shareMeeting(other);
      if (a === "clear") {
        if (!(await confirmDialog("Вы уверены, что хотите удалить всю переписку? Сообщения и файлы удалятся у обоих.", "Удалить всё"))) return;
        try {
          await api.del(`/api/chats/${convId}/messages`);
          clearAll();
          toast("Переписка удалена");
        } catch (ex) { toast(ex.message, { error: true }); }
      } else if (a === "unmatch" && (await cancelMutual(other))) go("#/chats"); else if (a === "block" && (await blockUser(other))) go("#/chats");
    };
  };

  // --- Стикеры ---
  let pack = KOFIK_PACKS[0].id;
  function drawStickers() {
    const kp = KOFIK_PACKS.find((p) => p.id === pack);
    stickerPanel.classList.add("kofik");
    stickerPanel.innerHTML = `<div class="packs">${KOFIK_PACKS.map((p) =>
      `<button data-pack="${p.id}" class="pack-img ${p.id === pack ? "on" : ""}"><img src="${kofikUrl(`${p.id}-${p.icon}`)}" alt="">${p.title}</button>`).join("")}</div>
      ${Array.from({ length: KOFIK_SIZE }, (_, i) => `kofik:${kp.id}-${i + 1}`).map((s) =>
        `<button class="st-btn st-img-btn" data-st="${s}" aria-label="Стикер"><img src="${kofikUrl(s)}" alt="" loading="lazy" draggable="false"></button>`).join("")}`;
    $$("[data-pack]", stickerPanel).forEach((b) => (b.onclick = () => { pack = b.dataset.pack; drawStickers(); }));
    $$("[data-st]", stickerPanel).forEach((b) => (b.onclick = () => {
      api.post(`/api/chats/${convId}/messages`, { kind: "sticker", text: b.dataset.st }).catch((ex) => toast(ex.message, { error: true }));
      stickerPanel.hidden = true;
    }));
  }
  drawStickers();

  // --- Отправка файлов: очередь с паузой и продолжением (uploads.js) ---
  async function upload(kind, blob, duration, filename) {
    $(".empty", list)?.remove();
    const file = kind === "image" ? await shrinkImage(blob) : blob;
    uploader.add(kind, file, { name: kind === "image" && file !== blob ? "photo.jpg" : filename, duration });
  }
  const MAX_PICK = 10;
  // iPhone при выборе из галереи иногда не указывает тип файла: тогда узнаём видео по расширению
  const isVideo = (f) => f.type.startsWith("video/") || /\.(mov|mp4|m4v|webm|3gp)$/i.test(f.name || "");
  const videoCapture = $("[data-video-capture]", el);
  videoCapture.onchange = () => { sendFiles([...videoCapture.files]); videoCapture.value = ""; };
  fileInput.onchange = () => { sendFiles([...fileInput.files]); fileInput.value = ""; };
  async function sendFiles(files) {
    if (files.length > MAX_PICK) toast(`За раз можно отправить до ${MAX_PICK} файлов, отправляем первые ${MAX_PICK}`);
    for (const f of files.slice(0, MAX_PICK)) await upload(isVideo(f) ? "video" : "image", f, null, f.name || "file"); // по порядку выбора
  }

  // --- Поле ввода ---
  let voice = null;
  let draft = "";
  let lastTypingSent = 0;

  function drawComposer() {
    if (voice) {
      composer.innerHTML = `<div class="rec-bar"><span>●</span><span class="t">0:00</span><button class="cancel" data-cancel>Отмена</button></div>
        <button class="icon-btn send" data-stop aria-label="Отправить голосовое">${icons.send}</button>`;
      const t = $(".t", composer);
      const tick = setInterval(() => (voice ? (t.textContent = fmtDur(voice.elapsed())) : clearInterval(tick)), 200);
      $("[data-cancel]", composer).onclick = () => { voice.cancel(); voice = null; drawComposer(); };
      $("[data-stop]", composer).onclick = stopVoice;
      return;
    }
    composer.innerHTML = `
      <button class="icon-btn" data-attach aria-label="Фото или видео">${icons.clip}</button>
      <textarea rows="1" placeholder="Сообщение" aria-label="Сообщение" maxlength="4000"></textarea>
      <button class="icon-btn" data-stickers aria-label="Стикеры">${icons.smile}</button>
      <span class="row" style="gap:6px" data-media>
        <button class="icon-btn" data-circle aria-label="Записать кружочек">${icons.circle}</button>
        <button class="icon-btn" data-voice aria-label="Записать голосовое">${icons.mic}</button>
      </span>
      <button class="icon-btn send" data-send aria-label="Отправить" hidden>${icons.send}</button>`;
    const ta = $("textarea", composer);
    ta.value = draft;
    const sync = () => {
      const has = ta.value.trim().length > 0;
      $("[data-send]", composer).hidden = !has;
      $("[data-media]", composer).hidden = has;
      ta.style.height = "auto";
      ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
    };
    sync();
    ta.addEventListener("input", () => {
      draft = ta.value;
      sync();
      if (Date.now() - lastTypingSent > 3000) {
        send({ type: "typing", conversation_id: convId });
        lastTypingSent = Date.now();
      }
    });
    const sendText = async () => {
      const text = ta.value.trim();
      if (!text) return;
      draft = ""; ta.value = ""; sync();
      const editingNow = editing, replyNow = replyTo;
      editing = replyTo = null;
      drawReplyBar();
      try {
        if (editingNow) {
          replaceMessage(await api.patch(`/api/chats/${convId}/messages/${editingNow.id}`, { text }));
          return;
        }
        const m = await api.post(`/api/chats/${convId}/messages`, { text, reply_to: replyNow?.id || null });
        $(".empty", list)?.remove();
        append(m);
      } catch (ex) {
        toast(ex.message, { error: true });
        draft = text; ta.value = text; sync();
      }
    };
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); sendText(); }
    });
    $("[data-send]", composer).onclick = sendText;
    $("[data-attach]", composer).onclick = () => openAttachSheet({
      onPick: sendFiles,
      pickGallery: () => fileInput.click(),
      pickVideo: () => videoCapture.click(),
    });
    $("[data-stickers]", composer).onclick = () => (stickerPanel.hidden = !stickerPanel.hidden);
    $("[data-voice]", composer).onclick = startVoice;
    $("[data-circle]", composer).onclick = async () => {
      const res = await recordCircle();
      if (res && res.duration > 0.6) upload("circle", res.blob, res.duration, "circle.webm");
    };
  }

  async function startVoice() {
    voice = new VoiceRecorder();
    try {
      await voice.start();
    } catch {
      voice = null;
      return toast("Нет доступа к микрофону", { error: true });
    }
    voice.onLimit = stopVoice;
    drawComposer();
  }
  async function stopVoice() {
    if (!voice) return;
    const v = voice;
    voice = null;
    drawComposer();
    const { blob, duration } = await v.stop();
    if (duration > 0.6) upload("voice", blob, duration, "voice.webm");
  }
  drawComposer();
}

function messageEl(m, mine) {
  const time = `<span class="time">${fmtTime(m.created_at)}${mine && m.read_at ? " ✓✓" : ""}</span>`;
  const wrap = (cls, inner) => h(`<div class="msg ${cls} ${mine ? "mine" : ""}">${inner}</div>`);
  switch (m.kind) {
    case "sticker":
      if (isKofik(m.text)) return wrap("sticker kofik", `<img class="st-img" src="${esc(kofikUrl(m.text))}" alt="Стикер" draggable="false">${time}`);
      return wrap("sticker", `<div class="st" role="img" aria-label="Стикер">${esc(m.text)}</div>${time}`);
    case "image": {
      const el = wrap("media", `<div class="bubble"><img src="${esc(m.media_url)}" alt="Фото" decoding="async">${m.text ? `<div class="caption">${esc(m.text)}</div>` : ""}</div>`);
      $("img", el).onclick = () => {
        const lb = h(`<div class="lightbox" role="dialog"><img src="${esc(m.media_url)}" alt="Фото"></div>`);
        lb.onclick = () => lb.remove();
        document.body.append(lb);
      };
      return el;
    }
    case "video":
      if (m.processing) {
        return wrap("media", `<div class="bubble video-processing"><span class="spin" aria-hidden="true"></span>
          <span>Видео обрабатывается…<small>Появится здесь само, можно продолжать переписку</small></span>${m.text ? `<div class="caption">${esc(m.text)}</div>` : ""}</div>`);
      }
      // poster — первый кадр с сервера; #t=0.1 — запасной способ, чтобы iPhone показал кадр, а не серый квадрат
      return wrap("media", `<div class="bubble"><video src="${esc(m.media_url)}#t=0.1" ${m.poster_url ? `poster="${esc(m.poster_url)}"` : ""} controls playsinline preload="metadata"></video></div>`);
    case "voice":
      return voiceEl(m, mine, time);
    case "circle":
      return circleEl(m, mine, time);
    case "call":
      return wrap("", `<div class="bubble"><span class="call-line">${m.text === "video" ? icons.video : icons.phone}${
        mine ? "Исходящий" : "Входящий"} ${m.text === "video" ? "видеозвонок" : "звонок"}</span>${time}</div>`);
    default:
      return wrap("", `<div class="bubble text">${esc(m.text)}${time}</div>`);
  }
}

/** Перед проигрыванием со звуком: на iOS 17+ включаем режим, который беззвучный режим не глушит (как в Telegram).
 *  На старых iPhone так нельзя — тогда один раз подсказываем про переключатель. */
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
function silentModeHint() {
  audioMode("playback");
  if (!IOS || audioSessionSupported()) return;
  try {
    if (localStorage.getItem("cofi.silentHint")) return;
    localStorage.setItem("cofi.silentHint", "1");
  } catch { return; }
  toast("Не слышно звук? Выключите беззвучный режим на iPhone (переключатель сбоку) и прибавьте громкость", { timeout: 7000 });
}

function voiceEl(m, mine, time) {
  let seed = m.id * 9301;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const bars = Array.from({ length: 30 }, () => `<i style="height:${20 + rnd() * 80}%"></i>`).join("");
  const el = h(`<div class="msg ${mine ? "mine" : ""}"><div class="bubble">
    <div class="voice"><button class="play" aria-label="Слушать">${icons.play}</button><div class="bars">${bars}</div><span class="len">${fmtDur(m.duration)}</span></div>
    ${time}<audio preload="none" src="${esc(m.media_url)}"></audio></div></div>`);
  const audio = $("audio", el), btn = $(".play", el), len = $(".len", el), ticks = $$(".bars i", el);
  btn.onclick = () => {
    if (!audio.paused) return audio.pause();
    silentModeHint();
    audio.play().catch((ex) => mediaFailed(el, audio, "voice", ex));
  };
  audio.onerror = () => mediaFailed(el, audio, "voice");
  audio.onplay = () => (btn.innerHTML = icons.pause);
  audio.onpause = () => (btn.innerHTML = icons.play);
  audio.ontimeupdate = () => {
    const total = Number.isFinite(audio.duration) ? audio.duration : m.duration || 1;
    const k = audio.currentTime / total;
    ticks.forEach((t, i) => t.classList.toggle("on", i / ticks.length < k));
    len.textContent = fmtDur(audio.currentTime);
  };
  audio.onended = () => { ticks.forEach((t) => t.classList.remove("on")); len.textContent = fmtDur(m.duration); };
  return el;
}

/** Не проигрывается: пишем причину в журнал сервера (journalctl -u cofi | grep МЕДИА) и даём открыть файл напрямую. */
const reportedMedia = new Set();
function mediaFailed(el, media, kind, ex) {
  if (ex && ex.name === "NotAllowedError") return; // браузер ждёт нажатия — это не поломка
  const src = (media.currentSrc || media.src || "").split("#")[0];
  if (src && !reportedMedia.has(src)) {
    reportedMedia.add(src);
    const err = media.error ? `code ${media.error.code} ${media.error.message || ""}` : ex ? `${ex.name}: ${ex.message}` : "?";
    fetch("/api/client-log", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "media", message: `МЕДИА ${kind}: ${err}`.slice(0, 500), extra: src.split("/").pop().slice(0, 80),
        url: location.hash.slice(0, 40), ua: navigator.userAgent.slice(0, 400) }) }).catch(() => {});
  }
  if (!src || $(".media-fallback", el)) return;
  el.querySelector(".bubble, .circle-msg")?.after(h(`<a class="media-fallback" href="${esc(src)}" target="_blank" rel="noopener">Не воспроизводится? Открыть файл</a>`));
}

const isClip = (url) => /\.(mp4|webm|mov)(\?|#|$)/i.test(url || "");
const posterOf = (url) => url.replace(/\.(mp4|webm|mov)(?=$|[?#])/i, ".poster.jpg");
/** Фото или клип (GIF/короткое видео уже перекодированы в mp4) для галереи анкеты.
 *  У клипа есть первый кадр картинкой: если телефон не запускает видео сам (Telegram на iPhone), видно кадр, а не пустоту. */
function galleryMedia(url, alt = "", eager = false) {
  return isClip(url)
    ? `<video src="${esc(url)}#t=0.1" poster="${esc(posterOf(url))}" muted loop autoplay playsinline preload="auto" aria-label="${esc(alt)}"></video>`
    : `<img src="${esc(url)}" alt="${esc(alt)}" loading="${eager ? "eager" : "lazy"}">`;
}
/** Миниатюра в сетке «Ещё фото»: у клипа — первый кадр и значок ▶ (видео в маленькой ячейке не нужно гонять). */
/** Фото или видео из «Ещё фото» на весь экран: нажатие на ячейку (и на значок ▶) открывает просмотр. */
function openMediaViewer(url) {
  const el = h(`<div class="overlay media-viewer" role="dialog" aria-label="Просмотр">
    <button class="icon-btn close" aria-label="Закрыть">${icons.x}</button>
    ${isClip(url) ? `<video src="${esc(url)}" poster="${esc(posterOf(url))}" autoplay loop playsinline muted preload="auto"></video>` : `<img src="${esc(url)}" alt="">`}</div>`);
  const close = () => { el.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => e.key === "Escape" && close();
  el.onclick = (e) => { if (e.target === el || e.target.closest(".close")) close(); };
  document.addEventListener("keydown", onKey);
  document.body.append(el);
  startClips(el);
}
/** Крестик в «Ещё фото» — только после подтверждения: случайное нажатие не должно удалять видео. */
function confirmGalleryDelete(btn) {
  const url = btn.closest(".ph-cell")?.dataset.view || "";
  return confirmDialog(isClip(url) ? "Удалить это видео из анкеты? Вернуть его будет нельзя" : "Удалить это фото из анкеты? Вернуть его будет нельзя", "Удалить");
}

/** Ячейки «Ещё фото»: нажатие (кроме крестика) открывает фото или видео на весь экран. */
function bindGalleryView(root) {
  $$(".gallery-edit .ph-cell[data-view]", root).forEach((c) => (c.onclick = (e) => {
    if (!e.target.closest(".del")) openMediaViewer(c.dataset.view);
  }));
}
function galleryThumb(url) {
  return isClip(url)
    ? `<img src="${esc(posterOf(url))}" alt=""><span class="clip-badge">${icons.play}</span>`
    : `<img src="${esc(url)}" alt="" loading="lazy">`;
}

// ---- загрузка в «Ещё фото»: проверка до отправки, проценты, «обрабатываем видео» ----
const CLIP_SEC = 15, CLIP_SRC_MAX_SEC = 60, CLIP_MAX_MB = 100, PHOTO_MAX_MB = 10, GALLERY_MAX = 6;
const isVideoFile = (f) => /^video\//.test(f.type) || /\.(mp4|mov|m4v|webm|3gp)$/i.test(f.name);
const isGifFile = (f) => f.type === "image/gif" || /\.gif$/i.test(f.name);
const mb = (bytes) => (bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0).replace(".0", "");

/** Длительность видео до загрузки (читаем только заголовок файла). null — телефон не смог прочитать. */
function videoDuration(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (d) => { URL.revokeObjectURL(url); resolve(d); };
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? v.duration : null);
    v.onerror = () => done(null);
    setTimeout(() => done(null), 6000);
    v.src = url;
  });
}

/** Проверка файла до загрузки: понятная подсказка вместо долгой загрузки и отказа сервера. */
async function checkGalleryFile(file) {
  if (isVideoFile(file) || isGifFile(file)) {
    const what = isGifFile(file) ? "GIF" : "Видео";
    if (file.size > CLIP_MAX_MB * 1048576) {
      return { error: `${what} весит ${mb(file.size)} МБ, а можно до ${CLIP_MAX_MB} МБ. Обрежьте его в галерее телефона или снимите покороче` };
    }
    if (isVideoFile(file)) {
      const d = await videoDuration(file);
      if (d && d > CLIP_SRC_MAX_SEC + 0.5) {
        return { error: `Видео длится ${Math.round(d)} с — это дольше минуты. Обрежьте его в галерее телефона до ${CLIP_SEC} секунд и выберите снова` };
      }
      if (d && d > CLIP_SEC + 0.5) return { note: `Видео длится ${Math.round(d)} с — в анкету попадут первые ${CLIP_SEC} секунд` };
    }
    return {};
  }
  if (!/^image\//.test(file.type) && !/\.(jpe?g|png|heic|heif|webp)$/i.test(file.name)) {
    return { error: "Этот файл не фото и не видео. Выберите фото, GIF или видео" };
  }
  if (file.size > PHOTO_MAX_MB * 1048576) return { error: `Фото весит ${mb(file.size)} МБ, а можно до ${PHOTO_MAX_MB} МБ` };
  return {};
}

// Очередь «Ещё фото»: файлы уходят кусками по 1 МБ. Пропала связь — загрузка на паузе (нажмите на ячейку или
// дождитесь связи — продолжится сама с того же места). Очередь живёт, пока открыто приложение: перерисовка экрана её не теряет.
const GALLERY_CHUNK = 1024 * 1024;
const galleryQueue = [];
let galleryRoot = null, galleryAfter = null, galleryRunning = false;

function gallerySend(method, url, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.withCredentials = true;
    xhr.responseType = "json";
    xhr.timeout = 120000;
    if (EMBEDDED) xhr.setRequestHeader("X-COFI-Embedded", "1");
    if (body && !(body instanceof Blob)) xhr.setRequestHeader("Content-Type", "application/json");
    xhr.upload.onprogress = (e) => onProgress?.(e.loaded);
    xhr.onerror = xhr.ontimeout = () => reject(new ApiError(0, "Нет соединения с сервером"));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.response);
      reject(new ApiError(xhr.status, xhr.response?.detail ?? (xhr.status === 413 ? "Файл слишком большой" : "Ошибка сервера")));
    };
    xhr.send(body instanceof Blob ? body : body ? JSON.stringify(body) : null);
  });
}

function paintUpload(it) {
  if (!it.el) return;
  const pct = it.file.size ? Math.min(99, Math.floor((it.shown / it.file.size) * 100)) : 0;
  it.el.classList.toggle("processing", it.state === "processing");
  it.el.classList.toggle("paused", it.state === "paused");
  $(".bar", it.el).style.strokeDasharray = `${it.state === "processing" ? 30 : pct} 100`;
  $(".up-pct", it.el).textContent = it.state === "paused" ? "" : it.state === "processing" ? "" : `${pct}%`;
  $(".up-play", it.el).hidden = it.state !== "paused";
  $(".up-text", it.el).textContent = it.state === "paused" ? `Пауза · ${pct}%\nНажмите, чтобы продолжить`
    : it.state === "processing" ? (it.clip ? "Обрабатываем видео…" : "Сохраняем…")
      : it.state === "waiting" ? "В очереди" : it.clip ? "Загружаем видео" : "Загружаем фото";
}

function uploadCell(it) {
  const el = h(`<div class="ph-cell uploading" role="button" tabindex="0">${it.clip ? "" : `<img src="${it.preview}" alt="">`}
    <div class="up-veil"><svg class="up-ring" viewBox="0 0 36 36"><circle cx="18" cy="18" r="15.5"/><circle class="bar" cx="18" cy="18" r="15.5" pathLength="100"/></svg>
    <b class="up-pct"></b><span class="up-play" hidden>${icons.play}</span><small class="up-text"></small></div>
    <button class="del" aria-label="Отменить загрузку">${icons.x}</button></div>`);
  el.onclick = (e) => {
    if (e.target.closest(".del")) {
      return confirmDialog(it.clip ? "Отменить загрузку видео?" : "Отменить загрузку фото?", "Отменить загрузку").then((ok) => ok && cancelUpload(it));
    }
    if (it.state === "paused") { it.state = "waiting"; paintUpload(it); pumpGallery(); }
  };
  it.el = el;
  paintUpload(it);
  return el;
}

/** Вставить ячейки очереди в сетку (после перерисовки экрана — снова). */
function mountGalleryQueue(root, after) {
  galleryRoot = root;
  galleryAfter = after;
  const grid = $(".gallery-edit", root);
  if (!grid) return;
  const add = $("[data-add]", root);
  for (const it of galleryQueue) {
    const el = uploadCell(it);
    if (add) add.before(el); else grid.append(el);
  }
  if (add) add.hidden = state.me.photos.length + galleryQueue.length >= GALLERY_MAX;
}

function cancelUpload(it) {
  const i = galleryQueue.indexOf(it);
  if (i < 0) return;
  galleryQueue.splice(i, 1);
  it.cancelled = true;
  if (it.uid) api.del(`/api/profile/uploads/${it.uid}`).catch(() => {});
  if (it.preview) URL.revokeObjectURL(it.preview);
  it.el?.remove();
  const add = galleryRoot && $("[data-add]", galleryRoot);
  if (add) add.hidden = state.me.photos.length + galleryQueue.length >= GALLERY_MAX;
}

async function sendGalleryItem(it) {
  const base = "/api/profile/uploads";
  if (it.uid) {
    try { it.sent = (await gallerySend("GET", `${base}/${it.uid}`)).received; } catch (ex) {
      if (ex.status !== 404) throw ex;
      it.uid = null; // на сервере загрузка устарела — начинаем заново
    }
  }
  if (!it.uid) {
    const r = await gallerySend("POST", base, { size: it.file.size, filename: it.file.name, content_type: it.file.type });
    it.uid = r.id;
    it.sent = 0;
  }
  while (it.sent < it.file.size) {
    if (it.cancelled) return null;
    const from = it.sent;
    try {
      const r = await gallerySend("PUT", `${base}/${it.uid}?offset=${from}`, it.file.slice(from, from + GALLERY_CHUNK), (loaded) => {
        it.shown = from + loaded;
        paintUpload(it);
      });
      it.sent = it.shown = r.received;
    } catch (ex) {
      if (ex.status === 409 && ex.detail?.received != null) { it.sent = it.shown = ex.detail.received; continue; }
      throw ex;
    }
  }
  it.state = "processing";
  paintUpload(it);
  return gallerySend("POST", `${base}/${it.uid}/finish`);
}

async function pumpGallery() {
  if (galleryRunning) return;
  galleryRunning = true;
  let changed = false;
  try {
    for (;;) {
      const it = galleryQueue.find((x) => x.state === "waiting");
      if (!it) break;
      it.state = "running";
      paintUpload(it);
      try {
        const me = await sendGalleryItem(it);
        if (!me) continue; // отменили
        state.me = me;
        changed = true;
        cancelUpload(it);
      } catch (ex) {
        if (it.cancelled) continue;
        if (ex.status === 0 || ex.status >= 502) { // нет связи или сервер недоступен — пауза, кусок не потерян
          it.state = "paused";
          paintUpload(it);
          continue;
        }
        cancelUpload(it);
        toast(typeof ex.message === "string" ? ex.message : "Не получилось загрузить файл", { error: true });
      }
    }
  } finally {
    galleryRunning = false;
  }
  if (changed && galleryRoot?.isConnected) galleryAfter?.();
}

// связь вернулась — паузы, поставленные из-за обрыва, продолжают сами
addEventListener("online", () => {
  galleryQueue.filter((x) => x.state === "paused").forEach((x) => { x.state = "waiting"; paintUpload(x); });
  pumpGallery();
});

/** Выбранные файлы → проверка → очередь загрузки в «Ещё фото». */
async function uploadGallery(root, files, onDone) {
  const room = GALLERY_MAX - state.me.photos.length - galleryQueue.length;
  if (files.length > room) toast(room > 0 ? `Можно добавить ещё ${room} — остальные не поместятся` : "Уже 6 — больше не поместится");
  for (const file of files.slice(0, Math.max(0, room))) {
    const check = await checkGalleryFile(file);
    if (check.error) { toast(check.error, { error: true }); continue; }
    if (check.note) toast(check.note);
    const clip = isVideoFile(file) || isGifFile(file);
    const it = { file, clip, preview: clip ? "" : URL.createObjectURL(file), state: "waiting", sent: 0, shown: 0, uid: null };
    galleryQueue.push(it);
    galleryRoot = root;
    galleryAfter = onDone;
    const grid = $(".gallery-edit", root), add = $("[data-add]", root);
    const el = uploadCell(it);
    if (add) add.before(el); else grid.append(el);
    if (add) add.hidden = state.me.photos.length + galleryQueue.length >= GALLERY_MAX;
  }
  pumpGallery();
}

/** iPhone учитывает «без звука» только как свойство, а не атрибут из разметки — без этого клип не стартует сам. */
function startClips(root) {
  root.querySelectorAll("video[autoplay]").forEach((v) => { v.muted = true; v.playsInline = true; v.play().catch(() => {}); });
}

function circleEl(m, mine, time) {
  const C = 2 * Math.PI * 48;
  const el = h(`<div class="msg circle ${mine ? "mine" : ""}">
    <div class="circle-msg" role="button" tabindex="0" aria-label="Видеосообщение, нажмите для звука">
      <video src="${esc(m.media_url)}#t=0.1" ${m.poster_url ? `poster="${esc(m.poster_url)}"` : ""} muted loop playsinline autoplay preload="metadata"></video>
      <svg class="ring" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="none" stroke="var(--orange)" stroke-width="2.5" stroke-dasharray="${C}" stroke-dashoffset="${C}"/></svg>
      <span class="dur">${fmtDur(m.duration)}</span>
    </div>${time}</div>`);
  const v = $("video", el), ring = $("circle", el);
  // iPhone: muted нужно выставить свойством, атрибут из разметки WebKit не учитывает — без этого кружок не стартует
  v.muted = true;
  v.playsInline = true;
  v.play().catch(() => {});
  v.onerror = () => mediaFailed(el, v, "circle");
  const toggle = () => {
    if (v.muted) {
      silentModeHint();
      v.muted = false; v.loop = false; v.currentTime = 0; v.play().catch((ex) => mediaFailed(el, v, "circle", ex));
    } else {
      v.muted = true; v.loop = true; ring.setAttribute("stroke-dashoffset", C); v.play().catch(() => {});
    }
  };
  $(".circle-msg", el).onclick = toggle;
  v.ontimeupdate = () => {
    if (v.muted) return;
    const total = Number.isFinite(v.duration) ? v.duration : m.duration || 1;
    ring.setAttribute("stroke-dashoffset", C * (1 - v.currentTime / total));
  };
  v.onended = () => { v.muted = true; v.loop = true; ring.setAttribute("stroke-dashoffset", C); v.play(); };
  return el;
}

// ---------------- Профиль и настройки ----------------

// Радиус поиска: ступени вместо сплошной шкалы — и 5 км, и 12 000 км выставляются одним движением
const RADIUS_STEPS = [1, 2, 3, 5, 10, 15, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 7000, 10000, 12000];
const radiusIndex = (km) => RADIUS_STEPS.reduce((best, v, i) => (Math.abs(v - km) < Math.abs(RADIUS_STEPS[best] - km) ? i : best), 0);
const fmtKm = (km) => Number(km).toLocaleString("ru-RU");
const ageHi = (n) => (Number(n) >= 65 ? "65+" : String(n));

function renderSettings() {
  const me = state.me;
  const step = onboardingStep(me);
  const pick = identityPick(me);
  const inTelegram = !!tgApp()?.initData;
  const root = screen(`
    <h1>Профиль ${me.is_admin ? `<span class="admin-badge">${icons.shield} Администрация</span>` : ""}</h1>
    ${me.is_demo ? `<div class="demo-banner" style="margin-top:14px">${icons.sparkle}<span>Вы в демо-режиме. Боты отвечают в чате, данные удалятся через сутки.</span></div>` : ""}
    ${step ? `<p class="badge-warn" style="margin-top:10px">Анкета не завершена. <a href="#/feed">Продолжить настройку</a></p>` : ""}
    <div class="section profile-hero">
      ${me.photo_url ? `<img src="${esc(me.photo_url)}" alt="Ваше фото">` : "<span></span>"}
      <div class="stack" style="gap:8px">
        ${me.photo_verified ? `<span class="badge-ok">${icons.check} Аккаунт верифицирован</span>` : `<span class="badge-warn">${me.verify_skipped ? "Аккаунт не верифицирован" : "Фото не подтверждено"}</span>`}
        ${me.verify_skipped ? `<a class="btn" href="#/settings/verify">${icons.shield} Пройти проверку лица</a>` : ""}
        <button class="btn quiet" id="change-photo">Заменить фото</button>
        ${me.name && me.photo_url ? `<button class="btn ghost" id="preview-profile">${icons.user} Как видят мою анкету</button>` : ""}
        <p class="hint">${me.verify_skipped ? "Без проверки подойдёт любое фото, кроме обнажённого и с оружием. После проверки появится значок «Верифицирован»." : "Новое фото снова нужно будет подтвердить камерой."}</p>
      </div>
      <input type="file" accept="image/*" hidden>
    </div>

    ${me.age_group && step == null ? `<div class="section stack">
      <h3>Видимость анкеты</h3>
      <label class="switch"><input type="checkbox" name="hideme" ${me.hidden ? "checked" : ""}>
        <span class="label">Скрыть анкету из ленты<small>Вас не увидят в ленте знакомств, а чаты, пары и анкета сохранятся. Как только вы поставите лайк или крестик в ленте, анкета снова станет видна. Раздел «Питомцы» это не затрагивает.</small></span></label>
    </div>` : ""}

    <div class="section">
      <h3>Ещё фото</h3>
      <p class="hint" style="margin:-4px 0 12px">До 6 фото, GIF или коротких видео (до 15 секунд): хобби, поездки, друзья. Их видно в подробной анкете.</p>
      <div class="gallery-edit">${me.photos.map((p) => `<div class="ph-cell" data-view="${esc(p.url)}" role="button" tabindex="0">${galleryThumb(p.url)}<button class="del" data-del="${p.id}" aria-label="Удалить фото">${icons.x}</button></div>`).join("")}${
        me.photos.length < 6 ? `<button class="ph-cell add" data-add aria-label="Добавить фото">${icons.plus}</button>` : ""}</div>
      <input type="file" accept="image/*,video/*" multiple hidden id="gallery-input">
    </div>

    <div class="section">
      <h3>Интересы</h3>
      <div class="chips" style="margin-bottom:12px">${[...me.goals, ...me.interests].map((x, i) =>
        `<span class="chip static ${i < me.goals.length ? "hot" : ""}">${esc(x)}</span>`).join("")}</div>
      <a class="btn ghost" href="#/settings/interests">Изменить интересы</a>
      <p class="hint" style="margin-top:10px">Если ваших интересов нет в списке, напишите их в описании</p>
    </div>

    ${step == null ? `<div class="section stack" data-prompts-box>
      <h3>Вопросы в анкете</h3>
      <p class="hint" style="margin-top:-6px">Добавьте до 5 вопросов — из списка или свои — и ответьте на них. На ответ можно поставить лайк с комментарием — так проще начать разговор</p>
      <div class="prompt-edit-list"></div>
      <button type="button" class="btn ghost" data-add-prompt>${icons.plus} Добавить вопрос</button>
      <button type="button" class="btn" data-save-prompts>Сохранить ответы</button>
    </div>

    ${state.config.extra_features ? `<div class="section stack" data-trip-box>
      <h3>Поездка</h3>
      <p class="hint" style="margin-top:-6px">Собираетесь в другой город? Люди оттуда увидят вашу анкету заранее — с пометкой, когда вы приедете</p>
      <p class="trip-now" data-trip-now></p>
      <div class="city-pick"><input class="input" type="search" placeholder="Куда едете: Нячанг, Дананг, Фукуок…" autocomplete="off" enterkeyhint="search"><div class="city-list" role="listbox"></div></div>
      <div class="extras-row">
        <label class="field"><span>Приезжаю</span><input class="input" type="date" name="tripfrom"></label>
        <label class="field"><span>Уезжаю</span><input class="input" type="date" name="tripto"></label>
      </div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button type="button" class="btn" data-save-trip>Сохранить поездку</button>
        <button type="button" class="btn ghost" data-clear-trip ${me.trip ? "" : "hidden"}>${icons.x} Убрать поездку</button>
      </div>
    </div>` : ""}` : ""}

    <form class="section stack" id="profile-form">
      <h3>О себе</h3>
      <label class="field"><span>Имя</span><input class="input" name="name" maxlength="64" value="${esc(me.name)}"></label>
      <div class="field"><span>Дата рождения</span>
        <div class="readonly">${me.birth_date ? new Date(me.birth_date).toLocaleDateString(locale()) : "—"}</div>
        <span class="hint">Изменить дату можно только через <a href="#/support">поддержку</a></span></div>
      <div class="stack" data-identity></div>
      <div class="field"><span>Кого ищу</span>${choiceGroup("looking_for", state.config.looking_for, me.looking_for)}</div>
      <label class="field"><span>Описание</span><textarea class="input" name="bio" maxlength="500" placeholder="О себе и интересах, которых нет в списке">${esc(me.bio)}</textarea></label>
      <div class="extras-row">
        <label class="field"><span>Рост, см</span><input class="input" name="height" type="number" inputmode="numeric" min="100" max="250" placeholder="—" value="${me.height_cm ?? ""}"></label>
        ${me.age_group === "teen" ? "" : `<label class="field"><span>Вес, кг</span><input class="input" name="weight" type="number" inputmode="numeric" min="30" max="250" placeholder="—" value="${me.weight_kg ?? ""}"></label>`}
        <label class="field"><span>Знак</span><select class="input" name="zodiac"><option value="">—</option>${Object.entries(state.config.zodiac || {}).map(([k, l]) =>
          `<option value="${k}" ${k === me.zodiac ? "selected" : ""}>${ZODIAC_SIGNS[k] || ""} ${esc(l)}</option>`).join("")}</select></label>
      </div>
      ${me.age_group === "adult" ? `<div class="field age-range"><span>Возраст: от <b id="age-lo">${me.age_min}</b> до <b id="age-hi">${ageHi(me.age_max)}</b></span>
        <div class="dual-range"><div class="dr-track"><i class="dr-fill"></i></div>
          <input type="range" name="agemin" min="18" max="65" step="1" value="${me.age_min}" aria-label="Возраст от">
          <input type="range" name="agemax" min="18" max="65" step="1" value="${me.age_max}" aria-label="Возраст до"></div>
        <div class="dr-scale" aria-hidden="true"><span>18</span><span>65+</span></div></div>` : ""}
      <div class="field"><span>Где искать людей</span>
        <div class="choice-grid" style="grid-template-columns:1fr 1fr" role="radiogroup" aria-label="Где искать людей">
          <button type="button" class="chip" data-where="near" aria-pressed="${!me.search_city}">${icons.pin} Рядом со мной</button>
          <button type="button" class="chip" data-where="city" aria-pressed="${!!me.search_city}">${icons.globe} В городе</button>
        </div></div>
      <label class="field" data-radius ${me.search_city ? "hidden" : ""}><span>Искать в радиусе <b id="dist-val">${fmtKm(me.max_distance_km)}</b> км</span>
        <input type="range" name="dist" min="0" max="${RADIUS_STEPS.length - 1}" step="1" value="${radiusIndex(me.max_distance_km)}"></label>
      <div class="field" data-search-city ${me.search_city ? "" : "hidden"}>
        <p class="hint" data-city-now>${me.search_city ? `${icons.pin} Ищем в городе <b>${esc(cityLabel(me.search_city))}</b> и пригородах (до 40 км)` : "Выберите город или курорт Вьетнама — покажем людей оттуда"}</p>
        <div class="city-pick"><input class="input" type="search" placeholder="Например, Нячанг, Муйне, Намбан" autocomplete="off" enterkeyhint="search"><div class="city-list" role="listbox"></div></div>
      </div>
      <p class="hint" id="my-city">${me.city_name ? `${icons.pin} Ваш город: <b>${esc(cityLabel(me.city_name))}</b> — определён по геопозиции` : "Город определится по геопозиции"}</p>
      <label class="switch"><input type="checkbox" name="showcity" ${me.show_city ? "checked" : ""}>
        <span class="label">Показывать город в анкете<small>Другие увидят только название города, точное место — никогда</small></span></label>
      <button type="button" class="btn ghost" id="relocate">${icons.pin} Обновить геопозицию</button>
      ${me.telegram_linked ? `<label class="switch"><input type="checkbox" name="tgnotify" ${me.tg_notifications ? "checked" : ""}>
        <span class="label">Уведомления в Telegram<small>${state.config.calls_enabled ? "Непрочитанные сообщения, пропущенные звонки и пары, когда вы не в приложении" : "Непрочитанные сообщения и пары, когда вы не в приложении"}</small></span></label>
        <div class="notify-subs" ${me.tg_notifications ? "" : "hidden"}>
          <label class="switch"><input type="checkbox" name="notifylikes" ${me.notify_likes ? "checked" : ""}>
            <span class="label">О лайках<small>Включено — бот напишет, когда кто-то поставит вам лайк (не чаще раза в 10 минут). Выключено — лайки будут видны только в «Откликах»</small></span></label>
          <label class="switch"><input type="checkbox" name="notifymsgs" ${me.notify_messages ? "checked" : ""}>
            <span class="label">О сообщениях<small>${state.config.extra_features ? "Включено — бот напишет о новых сообщениях, стикерах и реакциях, когда вы не в приложении, и напомнит, если вам ответили, а вы молчите больше суток. Выключено — новые сообщения увидите, только открыв COFI" : "Включено — бот напишет о новых сообщениях, стикерах и реакциях, когда вы не в приложении. Выключено — новые сообщения увидите, только открыв COFI"}</small></span></label>
          ${state.config.extra_features ? `<label class="switch"><input type="checkbox" name="notifydigest" ${me.notify_digest ? "checked" : ""}>
            <span class="label">Подборка недели<small>Включено — раз в неделю бот пришлёт трёх человек рядом с самым большим совпадением интересов. Выключено — подборка не приходит</small></span></label>` : ""}
        </div>`
        : state.config.telegram_bot_username ? `<button type="button" class="btn ghost" id="tg-link">${icons.send} Подключить уведомления в Telegram</button>` : ""}
      <button class="btn block">Сохранить изменения</button>
    </form>

    <div class="section">
      <h3>Оформление</h3>
      <div class="choice-grid" style="grid-template-columns:repeat(3,1fr)" role="radiogroup" aria-label="Тема">
        ${[["dark", "Тёмная"], ["light", "Светлая"], ["system", "Как в системе"]].map(([k, l]) =>
          `<button type="button" class="chip" data-theme-pick="${k}" aria-pressed="${getThemePref() === k}">${l}</button>`).join("")}
      </div>
    </div>

    <div class="section">
      <h3>Язык</h3>
      <div class="choice-grid" style="grid-template-columns:repeat(3,1fr)" role="radiogroup" aria-label="Язык">
        ${[["ru", "Русский"], ["uk", "Українська"], ["en", "English"]].map(([k, l]) => `<button type="button" class="chip" data-lang="${k}" translate="no" aria-pressed="${getLang() === k}">${l}</button>`).join("")}
      </div>
    </div>

    <div class="section stack">
      <h3>Чёрный список</h3>
      <div class="stack" data-blocks><p class="muted small">Загрузка…</p></div>
    </div>

    <div class="section stack">
      <h3>Ярлык на экране телефона</h3>
      <p class="hint" style="margin-top:-4px">COFI откроется одним нажатием, как обычное приложение</p>
      ${inTelegram && canShortcut() ? `<button type="button" class="btn ghost" id="tg-home">${icons.phoneApp} Добавить ярлык из Telegram</button>` : ""}
      ${inTelegram ? `<button type="button" class="btn ghost" id="open-browser">${icons.globe} Открыть COFI в браузере</button>` : ""}
      <details class="soft-details">
        <summary><span>iPhone и iPad (Safari)</span></summary>
        <ol class="howto">
          <li>Откройте COFI в Safari${inTelegram ? " (кнопка «Открыть COFI в браузере» выше)" : ""}</li>
          <li>Нажмите «Поделиться» — квадрат со стрелкой вверх внизу экрана</li>
          <li>Пролистайте вниз и выберите «На экран „Домой“»</li>
          <li>Нажмите «Добавить» — значок COFI появится на рабочем столе</li>
        </ol>
      </details>
      <details class="soft-details">
        <summary><span>Android (Chrome)</span></summary>
        <ol class="howto">
          <li>Откройте COFI в Chrome${inTelegram ? " (кнопка «Открыть COFI в браузере» выше)" : ""}</li>
          <li>Нажмите меню ⋮ в правом верхнем углу</li>
          <li>Выберите «Добавить на главный экран» или «Установить приложение»</li>
          <li>Подтвердите «Добавить» — значок COFI появится на рабочем столе</li>
        </ol>
      </details>
    </div>

    <div class="section stack">
      <a class="row-link" href="#/guide"><span><b>Как пользоваться</b><br><span class="muted small">${state.config.calls_enabled ? "Жесты, пары, чат и звонки" : "Жесты, пары и чат"}</span></span>${icons.arrow}</a>
      <a class="row-link" href="#/support"><span><b>Поддержка</b><br><span class="muted small">Помощь, жалобы и предложения</span></span>${icons.headset}</a>
      <details class="soft-details docs-list">
        <summary><span><b>Документы</b><br><span class="muted small">Соглашение, правила, персональные данные</span></span></summary>
        ${LEGAL_DOCS.map((d) => `<a class="doc-link" href="#/legal/${d.key}" data-doc="${d.key}">${d.title}</a>`).join("")}
      </details>
    </div>

    <a class="section ad-offer" href="#/ads">
      <span class="ad-offer-icon">${icons.megaphone}</span>
      <span><b>Реклама в COFI</b><br>Разместить рекламу или предложить сотрудничество — напишите в этот чат или на craftycat119@mail.ru.</span>
      ${icons.arrow}
    </a>

    <div class="section stack">
      <h3>Аккаунт</h3>
      <p class="muted small">${me.is_demo ? "Демо-аккаунт без регистрации" : me.auth_provider === "telegram" ? `Вход через Telegram${me.telegram_username ? ` (@${esc(me.telegram_username)})` : ""}` : `Вход по почте ${esc(me.email)}`}</p>
      ${me.is_admin ? `<a class="btn quiet" href="/admin">Админ-панель</a>` : ""}
      ${me.is_demo ? `<button class="btn" id="leave-demo">Зарегистрироваться</button>` : ""}
      <button class="btn ghost" id="logout">Выйти</button>
      <button class="btn danger" id="delete">Удалить анкету</button>
    </div>`);

  identityFields($("[data-identity]", root), pick, me.age);
  bindChoice(root, "looking_for", (v) => (pick.looking_for = v));
  $$("[data-lang]", root).forEach((b) => (b.onclick = () => {
    if (b.dataset.lang === getLang()) return;
    setLang(b.dataset.lang);
    api.put("/api/profile", { language: b.dataset.lang }).catch(() => {});
    rerender();
  }));
  $$("[data-theme-pick]", root).forEach((b) => (b.onclick = () => {
    setTheme(b.dataset.themePick);
    $$("[data-theme-pick]", root).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  }));
  const form = $("#profile-form", root);
  // где искать: рядом (радиус) или в выбранном городе
  let searchCity = me.search_city ? { name: me.search_city, lat: me.search_lat, lon: me.search_lon } : null;
  let where = searchCity ? "city" : "near";
  const paintWhere = () => {
    $$("[data-where]", root).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.where === where)));
    $("[data-radius]", root).hidden = where === "city";
    $("[data-search-city]", root).hidden = where !== "city";
  };
  $$("[data-where]", root).forEach((b) => (b.onclick = () => { where = b.dataset.where; paintWhere(); }));
  cityPicker($("[data-search-city] .city-pick", root), (c) => {
    searchCity = c;
    $("[data-city-now]", root).innerHTML = `${icons.pin} Ищем в городе <b>${esc(cityLabel(c.name))}</b> и пригородах (до 40 км). Нажмите «Сохранить изменения»`;
    $("[data-search-city] .city-list", root).innerHTML = "";
    $("[data-search-city] input", root).value = "";
  }, { scope: "vn" }); // пока только Вьетнам
  // ---- вопросы в анкете ----
  const promptsBox = $("[data-prompts-box]", root);
  if (promptsBox) {
    const listEl = $(".prompt-edit-list", promptsBox);
    const addBtn = $("[data-add-prompt]", promptsBox);
    let questions = [], maxQ = 5, qMax = 80;
    const OWN = "__own";
    const slot = (x = {}) => {
      const own = !!x.q && !questions.includes(x.q);
      const el = h(`<div class="prompt-edit">
        <div class="row" style="gap:8px">
          <select class="input" data-q style="flex:1;min-width:0"><option value="">— выберите вопрос —</option>${questions.map((q) =>
            `<option value="${esc(q)}" ${q === x.q ? "selected" : ""}>${esc(q)}</option>`).join("")}
            <option value="${OWN}" ${own ? "selected" : ""}>✏️ Свой вопрос</option></select>
          <button type="button" class="icon-btn" data-del aria-label="Убрать вопрос">${icons.x}</button>
        </div>
        <input class="input" data-own maxlength="${qMax}" placeholder="Напишите свой вопрос, например: «Чай или кофе?»" value="${own ? esc(x.q) : ""}" ${own ? "" : "hidden"}>
        <textarea class="input" data-a maxlength="200" rows="2" placeholder="Ваш ответ">${esc(x.a || "")}</textarea></div>`);
      const sel = $("[data-q]", el), ownIn = $("[data-own]", el);
      sel.onchange = () => { ownIn.hidden = sel.value !== OWN; if (!ownIn.hidden) ownIn.focus(); };
      $("[data-del]", el).onclick = () => { el.remove(); syncAdd(); };
      return el;
    };
    const syncAdd = () => { addBtn.hidden = $$(".prompt-edit", listEl).length >= maxQ; };
    addBtn.onclick = () => {
      const el = slot();
      listEl.append(el);
      syncAdd();
      $("[data-q]", el).focus();
    };
    api.get("/api/profile/questions").then((r) => {
      questions = r.questions;
      maxQ = r.max || maxQ;
      qMax = r.question_max || qMax;
      const mine = me.prompts || [];
      listEl.replaceChildren(...(mine.length ? mine : [{}]).map((x) => slot(x)));
      syncAdd();
    }).catch(() => promptsBox.remove());
    $("[data-save-prompts]", promptsBox).onclick = async () => {
      const prompts = $$(".prompt-edit", listEl).map((r) => {
        const v = $("[data-q]", r).value;
        return { q: v === OWN ? $("[data-own]", r).value.trim() : v, a: $("[data-a]", r).value.trim(), own: v === OWN };
      }).filter((x) => x.a || (x.q && !x.own));
      if (prompts.some((x) => x.a && !x.q)) return toast("Выберите вопрос для каждого ответа или напишите свой", { error: true });
      try {
        state.me = await api.put("/api/profile", { prompts: prompts.filter((x) => x.a).map(({ q, a }) => ({ q, a })) });
        toast(state.me.prompts.length ? "Ответы сохранены" : "Ответы убраны из анкеты");
      } catch (ex) { toast(ex.message, { error: true }); }
    };
  }

  // ---- поездка ----
  const tripBox = $("[data-trip-box]", root);
  if (tripBox) {
    let tripCity = me.trip ? { name: me.trip.city, lat: me.trip_lat, lon: me.trip_lon } : null;
    const iso = (d) => d.toISOString().slice(0, 10);
    const today = new Date();
    const fromIn = $("[name=tripfrom]", tripBox), toIn = $("[name=tripto]", tripBox);
    fromIn.min = toIn.min = iso(today);
    fromIn.max = toIn.max = iso(new Date(today.getTime() + 150 * 864e5));
    if (me.trip) { fromIn.value = me.trip.from || ""; toIn.value = me.trip.to; }
    const paintTrip = () => {
      $("[data-trip-now]", tripBox).innerHTML = tripCity
        ? `✈️ <span>Город:</span> <b>${esc(cityLabel(tripCity.name))}</b>` : `<span class="muted">Поездка не указана</span>`;
    };
    paintTrip();
    fromIn.onchange = () => { if (!toIn.value || toIn.value < fromIn.value) toIn.value = fromIn.value; };
    cityPicker($(".city-pick", tripBox), (c) => {
      tripCity = c;
      paintTrip();
      $(".city-list", tripBox).innerHTML = "";
      $(".city-pick input", tripBox).value = "";
    }, { scope: "vn" });
    $("[data-save-trip]", tripBox).onclick = async () => {
      if (!tripCity) return toast("Выберите город поездки из списка", { error: true });
      if (!fromIn.value || !toIn.value) return toast("Укажите даты поездки", { error: true });
      try {
        state.me = await api.put("/api/profile", { trip_city: tripCity.name, trip_lat: tripCity.lat, trip_lon: tripCity.lon,
          trip_from: fromIn.value, trip_to: toIn.value });
        $("[data-clear-trip]", tripBox).hidden = false;
        toast("Поездка сохранена: люди оттуда увидят вашу анкету заранее", { timeout: 4500 });
      } catch (ex) { toast(ex.message, { error: true }); }
    };
    $("[data-clear-trip]", tripBox).onclick = async () => {
      try {
        state.me = await api.put("/api/profile", { trip_city: "" });
        tripCity = null; fromIn.value = toIn.value = "";
        paintTrip();
        $("[data-clear-trip]", tripBox).hidden = true;
        toast("Поездка убрана");
      } catch (ex) { toast(ex.message, { error: true }); }
    };
  }

  const hideBox = $("[name=hideme]", root);
  if (hideBox) hideBox.onchange = async () => {
    try {
      state.me = await api.put("/api/profile", { hidden: hideBox.checked });
      toast(hideBox.checked ? "Анкета скрыта из ленты" : "Анкета снова видна в ленте");
    } catch (ex) { hideBox.checked = !hideBox.checked; toast(ex.message, { error: true }); }
  };
  // уведомления о лайках и сообщениях — сохраняются сразу
  for (const [name, key, on, off] of [["notifylikes", "notify_likes", "Бот будет писать о лайках", "Бот не будет писать о лайках"],
    ["notifymsgs", "notify_messages", "Бот будет писать о сообщениях", "Бот не будет писать о сообщениях"],
    ["notifydigest", "notify_digest", "Подборка недели включена", "Подборка недели выключена"]]) {
    const box = $(`[name=${name}]`, root);
    if (box) box.onchange = async () => {
      try {
        state.me = await api.put("/api/profile", { [key]: box.checked });
        toast(box.checked ? on : off);
      } catch (ex) { box.checked = !box.checked; toast(ex.message, { error: true }); }
    };
  }
  if (form.tgnotify) form.tgnotify.addEventListener("change", () => ($(".notify-subs", root).hidden = !form.tgnotify.checked));
  form.dist.oninput = () => ($("#dist-val", root).textContent = fmtKm(RADIUS_STEPS[form.dist.value]));
  if (form.agemin) {
    // ползунки не заходят друг за друга: «от» не больше «до»
    const syncAge = (moved) => {
      let lo = Number(form.agemin.value), hi = Number(form.agemax.value);
      if (lo > hi) { if (moved === "lo") hi = lo; else lo = hi; form.agemin.value = lo; form.agemax.value = hi; }
      $("#age-lo", root).textContent = lo;
      $("#age-hi", root).textContent = ageHi(hi);
      // закрашенный отрезок между бегунками; если «от» упёрся вправо — он сверху, иначе его не сдвинуть
      const pct = (v) => ((v - 18) / (65 - 18)) * 100;
      const fill = $(".dr-fill", root);
      fill.style.left = `${pct(lo)}%`;
      fill.style.right = `${100 - pct(hi)}%`;
      form.agemin.style.zIndex = lo >= 60 ? 3 : 2;
    };
    syncAge();
    form.agemin.oninput = () => syncAge("lo");
    form.agemax.oninput = () => syncAge("hi");
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = {
      name: form.name.value,
      bio: form.bio.value,
      max_distance_km: RADIUS_STEPS[Number(form.dist.value)],
      ...(form.agemin ? { age_min: Number(form.agemin.value), age_max: Number(form.agemax.value) } : {}),
      show_city: form.showcity.checked,
      ...pick,
    };
    if (where === "city" && !searchCity) { toast("Выберите город из списка", { error: true }); return; }
    Object.assign(data, where === "city" ? { search_city: searchCity.name, search_lat: searchCity.lat, search_lon: searchCity.lon } : { search_city: "" });
    if (form.tgnotify) data.tg_notifications = form.tgnotify.checked;
    data.height_cm = Number(form.height.value) || 0;
    if (form.weight) data.weight_kg = Number(form.weight.value) || 0;
    data.zodiac = form.zodiac.value;
    try {
      state.me = await api.put("/api/profile", data);
      toast("Изменения сохранены");
    } catch (ex) { toast(ex.message, { error: true }); }
  };

  $("#tg-link", root)?.addEventListener("click", linkTelegram);
  $("#tg-home", root)?.addEventListener("click", addShortcut);
  $("#preview-profile", root)?.addEventListener("click", () => openProfile(me.id, { preview: true }));
  $("#open-browser", root)?.addEventListener("click", openInBrowser);

  const drawBlocks = async () => {
    const box = $("[data-blocks]", root);
    let list = [];
    try { list = await api.get("/api/blocks"); } catch { /* офлайн */ }
    box.innerHTML = list.length ? list.map((u) => `<div class="block-row"><img class="avatar" src="${esc(u.photo_url || "")}" alt=""><b translate="no">${esc(u.name || "Без имени")}</b>
      <button type="button" class="btn quiet" data-unblock="${u.id}">Разблокировать</button></div>`).join("")
      : `<p class="muted small">Пусто. Заблокировать человека можно в его анкете или в меню чата</p>`;
    $$("[data-unblock]", box).forEach((b) => (b.onclick = async () => {
      try { await api.del(`/api/users/${b.dataset.unblock}/block`); toast("Разблокировано"); drawBlocks(); } catch (ex) { toast(ex.message, { error: true }); }
    }));
  };
  drawBlocks();

  $("#relocate", root).onclick = async () => {
    try {
      const r = await api.post("/api/profile/location", await getPosition());
      state.me.city_name = r.city || null;
      $("#my-city", root).innerHTML = r.city ? `${icons.pin} Ваш город: <b>${esc(cityLabel(r.city))}</b> — определён по геопозиции` : "Город по этой геопозиции не определился";
      toast(r.city ? `Геопозиция обновлена: ${cityLabel(r.city)}` : "Геопозиция обновлена");
    } catch (ex) { toast(ex.message, { error: true }); }
  };

  startClips(root);
  bindGalleryView(root);
  mountGalleryQueue(root, renderSettings);
  const galleryInput = $("#gallery-input", root);
  $("[data-add]", root)?.addEventListener("click", () => galleryInput.click());
  galleryInput.onchange = () => {
    const files = [...galleryInput.files];
    galleryInput.value = "";
    uploadGallery(root, files, renderSettings);
  };
  $$("[data-del]", root).forEach((b) => (b.onclick = async (e) => {
    e.stopPropagation();
    if (!(await confirmGalleryDelete(b))) return;
    try { state.me = await api.del(`/api/profile/photos/${b.dataset.del}`); renderSettings(); } catch (ex) { toast(ex.message, { error: true }); }
  }));

  const input = $(".profile-hero input[type=file]", root);
  $("#change-photo", root).onclick = () => input.click();
  input.onchange = async () => {
    const fd = new FormData();
    fd.append("file", input.files[0]);
    try {
      // без проверки лица подойдёт любое фото (кроме обнажёнки и оружия) и сканер не нужен
      await api.post(`/api/profile/photo${me.verify_skipped ? "?skip_face=1" : ""}`, fd);
      await reloadMe();
      if (me.verify_skipped) { toast("Фото обновлено"); return renderSettings(); }
      go("#/feed"); // онбординг сам откроет сканер
    } catch (ex) { toast(ex.message, { error: true }); }
  };

  $("#leave-demo", root)?.addEventListener("click", async () => {
    await api.del("/api/profile");
    disconnectSocket();
    state.me = null;
    go("#/");
  });
  $("#logout", root).onclick = async () => {
    await api.post("/api/auth/logout");
    disconnectSocket();
    state.me = null;
    go("#/");
  };
  $("#delete", root).onclick = async () => {
    if (!(await confirmDialog("Удалить анкету навсегда? Чаты и пары тоже удалятся.", "Удалить навсегда"))) return;
    await api.del("/api/profile");
    disconnectSocket();
    state.me = null;
    go("#/");
  };
}

// ---------------- Глобальные события ----------------

on("match", (d) => {
  if (!state.me) return;
  showMatch({ conversation_id: d.conversation_id, user: d.user, common: d.common });
  notifyBrowser("Взаимная симпатия!", `Вы понравились ${d.user.name}`);
});

on("message", (d) => {
  const m = d.message;
  if (!state.me || m.sender_id === state.me.id || state.openChat === m.conversation_id) return;
  refreshUnread();
  if (currentHash().startsWith("#/chats")) renderChats();
  api.get(`/api/chats/${m.conversation_id}?limit=1`).then((c) => {
    const text = previewText(m, state.me.id);
    toast(`${c.user.name}: ${text}`, { image: c.user.photo_url, onClick: () => go(`#/chat/${m.conversation_id}`) });
    notifyBrowser(c.user.name, text);
  }).catch(() => {});
});

function notifyBrowser(title, body) {
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    try { new Notification(title, { body, icon: "/static/img/logo-192.png" }); } catch { /* мобильные браузеры */ }
  }
}

document.addEventListener("click", () => {
  if ("Notification" in window && Notification.permission === "default" && state.me) Notification.requestPermission();
}, { once: true });

window.addEventListener("unhandledrejection", (e) => {
  if (e.reason instanceof ApiError && e.reason.status === 401) {
    state.me = null;
    disconnectSocket();
    go("#/");
  }
});

// Если внешнее фото не загрузилось (нет сети), показываем фирменную заглушку
const PLACEHOLDER = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="50"><defs><pattern id="p" width="11" height="11" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="11" height="11" fill="#c9461a"/><rect width="3" height="11" fill="#a9380f"/></pattern></defs><rect width="40" height="50" fill="url(#p)"/></svg>');
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img.tagName === "IMG" && !img.dataset.fallback) {
    img.dataset.fallback = "1";
    img.src = PLACEHOLDER;
  }
}, true);

/** Сервер не ответил: понятный экран вместо вечной загрузки. */
function offlineScreen() {
  const app = document.getElementById("app");
  app.innerHTML = `<div class="screen offline-screen"><div class="empty">
    <h1>Нет связи с COFI</h1>
    <p class="lead">Сервер не ответил. Проверьте интернет и попробуйте ещё раз. Если не помогает — откройте COFI в браузере.</p>
    <button class="btn block" data-retry>Повторить</button>
    <button class="btn ghost block" data-browser>${icons.globe} Открыть в браузере</button>
  </div></div>`;
  app.querySelector("[data-retry]").onclick = () => location.reload();
  app.querySelector("[data-browser]").onclick = openInBrowser;
}

boot();
