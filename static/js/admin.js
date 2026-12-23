window.__cofiBooted = true; // для boot-guard.js
import { api, connectSocket, on } from "./api.js";
import "./theme.js";
import { icons } from "./icons.js";
import { $, $$, confirmDialog, esc, h, toast } from "./ui.js";

const view = $("#view");
const drawer = $("#drawer");
const usersState = { q: "", interest: "", kind: "people", step: "", age: "", page: 1 };
const STEP_LABELS = { email: "Подтверждение почты", about: "Имя, дата рождения, согласия", identity: "Пол и кого ищет", extras: "Рост, вес, знак",
  survey: "Интересы", photo: "Фото", scan: "Проверка лица", location: "Геопозиция", done: "Регистрация завершена" };
let catalog = [];
let readChats = false; // можно ли видеть переписки (ADMIN_READ_CHATS на сервере); выключено — раздела нет совсем
let cfg = {}; // настройки приложения: пол, сексуальность, знаки, опрос — для форм редактирования

// Время в админке — в часовом поясе статистики (STATS_TZ_HOURS, по умолчанию Вьетнам), а не компьютера, с которого открыли
let adminTz;
const dt = (iso) => (iso ? new Date(iso).toLocaleString("ru-RU", { dateStyle: "medium", timeStyle: "short", timeZone: adminTz }) : "—");
const tags = (items, cls = "") => items.map((f) => `<span class="tag ${cls}">${esc(f)}</span>`).join("");
const mapLink = (lat, lon) => (lat == null ? "—" : `<a href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=12/${lat}/${lon}" target="_blank" rel="noopener">${lat.toFixed(4)}, ${lon.toFixed(4)}</a>`);

async function boot() {
  try {
    const me = await api.get("/api/auth/me");
    if (!me.is_admin) throw new Error();
    cfg = await api.get("/api/config");
    const h = cfg.stats_tz_hours ?? 7;
    adminTz = h === 0 ? "UTC" : `Etc/GMT${h > 0 ? "-" : "+"}${Math.abs(h)}`; // у Etc/GMT знак наоборот: GMT-7 = UTC+7
    catalog = cfg.survey.slice(1).flatMap((q) => q.options);
  } catch {
    view.innerHTML = `<h1>Нет доступа</h1><p class="muted">Войдите в приложение под аккаунтом администратора.</p><p style="margin-top:16px"><a class="btn" href="/#/admin-login">Войти</a></p>`;
    $(".rail nav").hidden = true;
    return;
  }
  readChats = (await api.get("/api/admin/privacy").catch(() => ({ read_chats: false }))).read_chats;
  const chatsLink = $('.rail nav a[data-view="chats"]');
  if (chatsLink) chatsLink.hidden = !readChats; // переписки скрыты полностью, пока ADMIN_READ_CHATS выключен
  window.addEventListener("hashchange", route);
  connectSocket();
  route();
  api.get("/api/admin/help-requests?status=new").then((r) => setHelpBadge(r.new)).catch(() => {});
}

function route() {
  const [name, arg] = (location.hash.slice(1) || "overview").split("/");
  $$(".rail nav a").forEach((a) => a.classList.toggle("on", a.dataset.view === name));
  closeDrawer();
  // раздел по адресу; неизвестный — «Обзор». (Раньше «?? overview()» срабатывал и после разделов,
  // которые ничего не возвращают, — «Рассылка» сразу затиралась «Обзором»)
  const view = { overview, users, chats: readChats ? chats : null, mail, support, animals, feedads, guests, blocks }[name];
  if (view) view(arg); else overview();
}

// ---------- Обзор ----------
function pairsHtml(p) {
  if (!p) return "";
  return `<h3 style="margin-top:28px">Пары <span class="muted small">взаимные симпатии настоящих людей, без ботов и демо · только цифры, без имён</span></h3>
    <div class="kpis">
      <div><b>${p.total}</b><span>Всего пар</span></div>
      <div><b>${p.talking}</b><span>Переписываются</span></div>
      <div><b>${p.silent}</b><span>Ещё не написали друг другу</span></div>
      <div><b>${p.avg_messages}</b><span>Сообщений в среднем на пару</span></div>
    </div>
    <table class="grid audience" style="margin-top:12px">
      <thead><tr><th>Новых пар</th><th>За сутки</th><th>За 7 дней</th><th>За 30 дней</th></tr></thead>
      <tbody><tr><td>Количество</td><td><b>${p.new_24h}</b></td><td><b>${p.new_7d}</b></td><td><b>${p.new_30d}</b></td></tr></tbody>
    </table>
    ${p.total - p.active ? `<p class="muted small" style="margin-top:8px">Из них отменили симпатию: ${p.total - p.active}</p>` : ""}`;
}

function feedHtml(f) {
  if (!f) return "";
  const hidden = Object.entries(f.hidden || {});
  return `<h3 style="margin-top:28px">Видимость в ленте <span class="muted small">кого видят другие · подростки и взрослые друг друга не видят</span></h3>
    <div class="kpis">
      <div><b>${f.visible.adult}</b><span>Взрослых в ленте</span></div>
      <div><b>${f.visible.teen}</b><span>Подростков в ленте</span></div>
      <div><b>${hidden.reduce((s, [, n]) => s + n, 0)}</b><span>Не видны в ленте</span></div>
    </div>
    ${hidden.length ? `<p class="muted small" style="margin-top:8px">Почему не видны: ${hidden.map(([k, n]) => `${esc(k)} — ${n}`).join(" · ")}</p>` : ""}
    <p class="muted small">Ещё лента учитывает, кого ищет каждый из двух (парня, девушку, всех), и радиус до 12 000 км: Россия и Вьетнам дальше друг от друга.</p>`;
}

function funnelHtml(f) {
  if (!f || !f.total) return "";
  const pct = Math.round((100 * f.done) / f.total);
  return `<h3 style="margin-top:28px">Регистрация <span class="muted small">кто дошёл до конца, а кто остановился · без админов, ботов и демо</span></h3>
    <div class="kpis">
      <div><b>${f.done}</b><span>Прошли до конца (${pct}%)</span></div>
      <div><b>${f.total - f.done}</b><span>Остановились на полпути</span></div>
    </div>
    <table class="grid funnel" style="margin-top:12px">
      <thead><tr><th>Шаг</th><th>Дошли до шага</th><th></th><th>Остановились здесь</th></tr></thead>
      <tbody>${f.steps.map((r) => `<tr>
        <td>${r.step === "done" ? `<b>${esc(r.label)}</b>` : esc(r.label)}</td>
        <td>${r.reached} <span class="muted small">(${r.reached_pct}%)</span></td>
        <td style="width:34%"><div class="bar"><i style="width:${r.reached_pct}%"></i></div></td>
        <td>${r.stuck && r.step !== "done" ? `<a href="#users" data-step="${r.step}">${r.stuck} — показать</a>` : r.step === "done" ? r.stuck : '<span class="muted">0</span>'}</td>
      </tr>`).join("")}</tbody>
    </table>
    <p class="muted small">«Рост, вес, знак» можно пропустить — там обычно не застревают. Нажмите «показать», чтобы увидеть этих людей в «Анкетах».</p>`;
}

function deletionsHtml(d) {
  if (!d) return "";
  const days = (n) => (n === 0 ? "меньше дня" : `${n} ${plural(n, "день", "дня", "дней")}`);
  return `<h3 style="margin-top:28px">Удалили анкету <span class="muted small">без имён и фото — учёт с 16.11.2026</span></h3>
    <div class="kpis">
      <div><b>${d.today}</b><span>За сутки</span></div>
      <div><b>${d.week}</b><span>За 7 дней</span></div>
      <div><b>${d.month}</b><span>За 30 дней</span></div>
      <div><b>${d.self_total}</b><span>Всего удалили сами</span></div>
      <div><b>${d.admin_total}</b><span>Удалила администрация</span></div>
    </div>
    ${d.recent.length ? `<table class="grid" style="margin-top:12px">
      <thead><tr><th>Кто</th><th>Когда удалил(а)</th><th>Был(а) в COFI</th><th>Группа</th><th>Вход</th><th>Удалил(а)</th></tr></thead>
      <tbody>${d.recent.map((r) => `<tr><td>Ушедший №${r.n}</td><td>${dt(r.deleted_at)}</td><td>${days(r.days)}</td>
        <td>${r.age_group === "teen" ? "подросток" : r.age_group === "adult" ? "взрослый" : "—"}</td>
        <td>${r.provider === "telegram" ? "Telegram" : r.provider === "email" ? "почта" : "—"}</td>
        <td>${r.by === "admin" ? '<span class="tag warn">администрация</span>' : "сам(а)"}</td></tr>`).join("")}</tbody></table>`
    : '<p class="muted small">Пока никто не удалял анкету.</p>'}`;
}

async function overview() {
  const s = await api.get("/api/admin/stats");
  const max = Math.max(1, ...s.top_interests.map((x) => x.count));
  const a = s.audience;
  view.innerHTML = `<h1>Обзор</h1>
    <h3>Аудитория <span class="muted small">без ботов и гостей демо · время UTC${(cfg.stats_tz_hours ?? 7) >= 0 ? "+" : ""}${cfg.stats_tz_hours ?? 7}${(cfg.stats_tz_hours ?? 7) === 7 ? " (Вьетнам)" : ""}</span></h3>
    <div class="kpis">
      <div><b>${a.registered}</b><span>Зарегистрировано</span></div>
      <div><b>${a.online}</b><span>Сейчас онлайн</span></div>
    </div>
    <table class="grid audience">
      <thead><tr><th>Период</th><th>Заходили (уникальные)</th><th>Посещений</th><th>Новых регистраций</th></tr></thead>
      <tbody>${a.periods.map((p) => `<tr><td>${p.label}</td><td><b>${p.unique}</b></td><td>${p.visits}</td><td>${p.new}</td></tr>`).join("")}</tbody>
    </table>
    <p class="muted small">Уникальные — сколько разных людей открывали COFI. Посещение — заход после перерыва больше 30 минут, один человек может зайти несколько раз в день. Сутки считаются по московскому времени.</p>
    <h3 style="margin-top:28px">Активность</h3>
    <div class="kpis">
      <div><b>${s.users}</b><span>Всего анкет (с ботами и демо)</span></div>
      <div><b>${s.verified}</b><span>С подтверждённым фото (люди, без ботов)</span></div>
      <div><b>${s.matches}</b><span>Пар</span></div>
      <div><b>${s.messages}</b><span>Сообщений</span></div>
      <div><b>${s.banned}</b><span>Заблокировано</span></div>
    </div>
    ${pairsHtml(s.pairs)}
    ${feedHtml(s.feed)}
    ${funnelHtml(s.funnel)}
    ${deletionsHtml(s.deletions)}
    <h3 style="margin-top:32px">Популярные интересы</h3>
    <div class="feed-bars">${s.top_interests.map((x) => `
      <div class="r"><span>${esc(x.name)}</span><div class="track"><div class="fill" style="width:${(x.count / max) * 100}%"></div></div><b>${x.count}</b></div>`).join("") || '<p class="muted">Пока нет данных</p>'}
    </div>`;
  $$("[data-step]", view).forEach((a) => (a.onclick = (e) => {
    e.preventDefault();
    usersState.kind = "people"; usersState.step = a.dataset.step; usersState.page = 1;
    location.hash = "#users";
  }));
}

// ---------- Анкеты ----------
async function users(arg) {
  if (/^\d+$/.test(arg || "")) setTimeout(() => openUser(Number(arg)), 0); // ссылка из бота: #users/12
  view.innerHTML = `<h1>Анкеты</h1>
    <div class="user-kinds" role="tablist">
      <button data-kind="people">Люди <span></span></button>
      <button data-kind="bots">Боты демо <span></span></button>
      <button data-kind="guests">Демо-гости <span></span></button>
    </div>
    <p class="muted small kind-hint"></p>
    <div class="user-kinds age-tabs" role="tablist" aria-label="Возраст">
      <button data-age="">Все</button>
      <button data-age="adult">Взрослые 18+ <span></span></button>
      <button data-age="teen">Подростки 14–17 <span></span></button>
      <button data-age="none">Без даты рождения <span></span></button>
      <button data-age="review" class="review-tab">🔞 Проверка возраста <span></span></button>
    </div>
    <div class="toolbar">
      <input class="input" type="search" placeholder="Имя, почта, @telegram или ID" value="${esc(usersState.q)}">
      <select class="input" data-step-filter><option value="">Любой шаг регистрации</option>${Object.entries(STEP_LABELS).map(([k, l]) =>
        `<option value="${k}" ${usersState.step === k ? "selected" : ""}>${k === "done" ? "Полностью прошли регистрацию (видят ленту)" : "Остановились: " + l}</option>`).join("")}<option value="verified" ${usersState.step === "verified" ? "selected" : ""}>Прошли регистрацию и подтвердили фото</option></select>
      <select class="input" data-interest><option value="">Любые интересы</option>${catalog.map((k) => `<option ${usersState.interest === k ? "selected" : ""}>${esc(k)}</option>`).join("")}</select>
    </div>
    <details class="add-admin">
      <summary>${icons.plus} Добавить администратора</summary>
      <form class="stack">
        <p class="muted small">Анкету заполнять не нужно: только имя и значок «Администрация». Укажите почту и пароль для входа
          или @username человека, который уже входил в COFI через Telegram.</p>
        <input class="input" name="name" placeholder="Имя" required maxlength="64">
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <input class="input" name="email" type="email" placeholder="Почта" style="flex:1;min-width:180px">
          <input class="input" name="password" type="text" placeholder="Пароль (8+ символов, заглавная, цифра)" style="flex:1;min-width:180px">
        </div>
        <input class="input" name="telegram" placeholder="…или Telegram: @username">
        <button class="btn">Добавить</button>
      </form>
    </details>
    <div id="table"><div class="spinner"></div></div>`;
  $(".add-admin form", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const u = await api.post("/api/admin/admins", { name: f.name.value, email: f.email.value, password: f.password.value, telegram: f.telegram.value });
      toast(`${u.name} теперь администратор`);
      f.reset();
      loadUsers();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  const search = $("input[type=search]", view);
  let t;
  search.oninput = () => { clearTimeout(t); t = setTimeout(() => { usersState.q = search.value; usersState.page = 1; loadUsers(); }, 300); };
  $$("[data-kind]", view).forEach((b) => (b.onclick = () => { usersState.kind = b.dataset.kind; usersState.page = 1; loadUsers(); }));
  $$("[data-age]", view).forEach((b) => (b.onclick = () => { usersState.age = b.dataset.age; usersState.page = 1; loadUsers(); }));
  $("[data-interest]", view).onchange = (e) => { usersState.interest = e.target.value; usersState.page = 1; loadUsers(); };
  $("[data-step-filter]", view).onchange = (e) => { usersState.step = e.target.value; usersState.page = 1; loadUsers(); };
  loadUsers();
}

// Список анкет обновляется сам: раз в 20 секунд и при возвращении на вкладку,
// иначе удалённые пользователями анкеты оставались в таблице до перезагрузки страницы
let usersTimer = null;
function watchUsers() {
  clearInterval(usersTimer);
  usersTimer = setInterval(() => (document.hidden || !$("#table") ? null : loadUsers()), 20000);
}
document.addEventListener("visibilitychange", () => !document.hidden && $("#table") && loadUsers());

let lastUsersSig = "";
async function loadUsers() {
  watchUsers();
  const p = new URLSearchParams({ q: usersState.q, interest: usersState.interest, kind: usersState.kind, step: usersState.step, age: usersState.age, page: usersState.page, per_page: 30 });
  const res = await api.get(`/api/admin/users?${p}`);
  const box = $("#table");
  if (!box) return;
  // автообновление раз в 20 с: если ничего не изменилось — не перерисовываем (фото не мигают)
  const sig = JSON.stringify([p.toString(), res]);
  if (sig === lastUsersSig && box.querySelector("table")) return;
  lastUsersSig = sig;
  $$("[data-age]").forEach((b) => {
    b.classList.toggle("on", b.dataset.age === usersState.age);
    const s = $("span", b);
    if (s) s.textContent = res.ages?.[b.dataset.age] ?? "";
  });
  $$("[data-kind]").forEach((b) => {
    b.classList.toggle("on", b.dataset.kind === usersState.kind);
    $("span", b).textContent = res.counts?.[b.dataset.kind] ?? "";
  });
  const hint = $(".kind-hint");
  if (hint) hint.textContent = { people: "", bots: "Один общий набор ботов на всех гостей демо-версии. Создаётся при запуске сервера, настоящие люди их не видят.", guests: "Временные аккаунты демо-версии: удаляются сами через сутки. Видят только ботов." }[usersState.kind];
  if (!res.items.length) {
    box.innerHTML = `<p class="muted">Никого не нашли. Попробуйте другой запрос.</p>`;
    return;
  }
  const pages = Math.ceil(res.total / res.per_page);
  box.innerHTML = `<table class="grid"><thead><tr>
      <th></th><th>Имя</th><th>Дата рождения</th><th>Вход</th><th>Регистрация</th><th>IP</th><th>Ищет</th><th>Статус</th></tr></thead>
    <tbody>${res.items.map((u) => `<tr data-id="${u.id}">
      <td>${pic(u.photo_url, "", true)}</td>
      <td><b>${esc(u.name || "Без имени")}</b>${u.is_admin ? ' <span class="tag hot">Админ</span>' : ""}<br><span class="muted small">#${u.id}</span></td>
      <td>${u.birth_date ? `${new Date(u.birth_date).toLocaleDateString("ru-RU")}<br><span class="muted small">${u.age} ${plural(u.age, "год", "года", "лет")}</span>` : '<span class="muted">—</span>'}</td>
      <td>${u.is_bot ? '<span class="tag">Бот</span>' : u.is_demo ? '<span class="tag">Демо</span>' : u.email ? esc(u.email) : u.telegram_username ? `@${esc(u.telegram_username)}` : `Telegram ${u.telegram_id}`}</td>
      <td>${dt(u.created_at)}</td>
      <td>${esc(u.registration_ip || "—")}</td>
      <td>${tags(u.goals)}</td>
      <td>${u.reg_step && u.reg_step !== "done" ? `<span class="tag warn">Остановился: ${esc(u.reg_step_label)}</span>` : u.reg_step === "done" ? '<span class="tag ok">Регистрация ✓</span>' : ""}${u.feed_problem && u.reg_step === "done" ? `<span class="tag warn">Не в ленте: ${esc(u.feed_problem)}</span>` : u.reg_step === "done" && !u.feed_problem ? '<span class="tag ok">В ленте</span>' : ""}${u.age_review === "pending" ? '<span class="tag warn">🔞 Проверить возраст</span>' : ""}${u.is_banned ? '<span class="tag warn">Заблокирован</span>' : ""}${u.photo_verified ? '<span class="tag ok">Фото ✓</span>' : u.verify_skipped ? '<span class="tag ok" title="Сам отказался от проверки лица: в ленте со значком «не подтверждён»">Фото не подтверждено</span>' : '<span class="tag warn">Фото не проверено</span>'}${u.online ? '<span class="tag ok">В сети</span>' : ""}</td>
    </tr>`).join("")}</tbody></table>
    <div class="pager"><button data-p="-1" ${usersState.page <= 1 ? "disabled" : ""}>Назад</button>
      <span>Страница ${usersState.page} из ${pages} · всего ${res.total}</span>
      <button data-p="1" ${usersState.page >= pages ? "disabled" : ""}>Вперёд</button></div>`;
  $$("tbody tr", box).forEach((tr) => (tr.onclick = () => openUser(Number(tr.dataset.id))));
  $$("[data-p]", box).forEach((b) => (b.onclick = () => { usersState.page += Number(b.dataset.p); loadUsers(); }));
}

const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};

/** Фото или аккуратная заглушка: пустой src давал значок «битой» картинки. */
// Фото не загрузилось — заглушка «Файл не найден» (без встроенного onerror: его запрещает CSP)
document.addEventListener("error", (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.fallback) return;
  img.replaceWith(Object.assign(document.createElement("div"), { className: `pic-empty${img.dataset.fallback === "small" ? " small" : ""}`, textContent: "Файл не найден" }));
}, true);

function pic(url, empty, small = false) {
  if (!url) return small ? `<span class="pic-empty small">${icons.user}</span>` : `<div class="pic-empty">${icons.user}<span>${esc(empty)}</span></div>`;
  // маленькие фото в таблице — без lazy: их немного, а с lazy при смене фильтра они пропадали и мигали
  return `<img src="${esc(url)}" alt="" ${small ? "" : 'loading="lazy"'} decoding="async" data-fallback="${small ? "small" : "big"}">`;
}

function closeDrawer() { drawer.hidden = true; drawer.innerHTML = ""; }

async function openUser(id) {
  let u;
  try {
    u = await api.get(`/api/admin/users/${id}`);
  } catch (e) {
    toast(e.status === 404 ? "Эта анкета уже удалена" : e.message, { error: e.status !== 404 });
    closeDrawer();
    return loadUsers();
  }
  drawer.hidden = false;
  drawer.innerHTML = `
    <button class="icon-btn close" aria-label="Закрыть">${icons.x}</button>
    <h2>${esc(u.name || "Без имени")}${u.age > 0 ? `, ${u.age}` : ""}</h2>
    <p class="muted small">#${u.id} · ${u.online ? "в сети" : `был(а) ${dt(u.last_seen_at)}`}</p>
    <div class="photos">
      <figure>${pic(u.photo_url, "Фото ещё не загружено")}<figcaption>Фото анкеты
        <span class="photo-tools"><button class="link" data-photo-replace>Заменить</button>${u.photo_url ? `<button class="link danger-link" data-photo-remove>Удалить</button>` : ""}</span></figcaption></figure>
      <figure>${pic(u.selfie_url, "Проверку лица ещё не проходил(а)")}<figcaption>Кадр со сканера${u.face_score != null ? `, сходство ${u.face_score.toFixed(2)}` : ""}</figcaption></figure>
    </div>
    <div class="photos gallery-admin">${u.gallery_items.map((g) => `<figure><a href="${esc(g.url)}" target="_blank"><img src="${esc(g.url)}" alt=""></a>
      <button class="icon-btn tiny-x" data-gallery-del="${g.id}" aria-label="Удалить фото">${icons.x}</button></figure>`).join("")}
      ${u.gallery_items.length < 6 ? `<button class="add-photo" data-gallery-add>${icons.plus}<span>Фото в галерею</span></button>` : ""}</div>
    <input type="file" accept="image/*" hidden data-file-main><input type="file" accept="image/*" hidden data-file-gallery>
    ${u.age_review === "pending" ? `<div class="age-review">
      <b>🔞 Проверьте возраст</b>
      <p>По дате рождения ${u.age} ${plural(u.age, "год", "года", "лет")}, а сканеру лицо показалось взрослым${u.face_age ? `: примерно ${Math.round(u.face_age)} лет` : ""}${u.face_older != null ? ` (вероятность 35+ — ${Math.round(u.face_older * 100)}%)` : ""}.
        Пока вы не решите, анкета не видна в ленте 14–17. Сравните кадр со сканера и фото анкеты.</p>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button class="btn" data-age-clear>Это подросток, пустить</button>
        <button class="btn danger" data-age-reject>Взрослый, заблокировать</button>
      </div>
      <p class="muted small">Если человеку на самом деле 18+, но он честно ошибся датой, исправьте дату рождения ниже: он перейдёт во взрослую ленту.</p>
    </div>` : u.age_review === "cleared" && u.age_group === "teen" ? `<p class="muted small">🔞 Возраст проверен администрацией вручную${u.face_age ? `, сканер оценивал примерно в ${Math.round(u.face_age)} лет` : ""}</p>` : ""}
    <div class="actions">
      <button class="btn" data-edit>Редактировать анкету</button>
      ${u.photo_url && !u.photo_verified ? `<button class="btn quiet" data-verify-photo>Подтвердить фото вручную</button>` : ""}
      <button class="btn quiet" data-ban>${u.is_banned ? "Разблокировать" : "Заблокировать"}</button>
      <button class="btn quiet" data-reverify>Сбросить проверку фото</button>
      <button class="btn danger" data-delete>Удалить анкету</button>
    </div>
    <h3>Регистрация</h3>
    <dl class="kv">
      <dt>Когда</dt><dd>${dt(u.created_at)}</dd>
      <dt>Способ</dt><dd>${u.auth_provider === "telegram" ? `Telegram ${u.telegram_username ? "@" + esc(u.telegram_username) : ""} (ID ${u.telegram_id})` : "Почта"}</dd>
      <dt>Почта</dt><dd>${esc(u.email || "—")} ${u.email ? (u.email_verified ? '<span class="tag ok">подтверждена</span>' : '<span class="tag warn">не подтверждена</span>') : ""}</dd>
      <dt>IP при регистрации</dt><dd>${esc(u.registration_ip || "—")}</dd>
      <dt>Место регистрации</dt><dd>${mapLink(u.registration_lat, u.registration_lon)}</dd>
      <dt>Текущее место</dt><dd>${mapLink(u.lat, u.lon)} <span class="muted small">${u.location_updated_at ? dt(u.location_updated_at) : ""}</span></dd>
      <dt>Устройство</dt><dd class="small muted">${esc(u.registration_user_agent || "—")}</dd>
      <dt>Фото подтверждено</dt><dd>${u.photo_verified ? dt(u.photo_verified_at) : "нет"}</dd>
      <dt>Лайки</dt><dd>поставил(а) ${u.likes_given}, получил(а) ${u.likes_received}</dd>
      <dt>Последние входы</dt><dd>${u.sessions.map((s) => `${esc(s.ip || "?")}, ${dt(s.created_at)}`).join("<br>") || "—"}</dd>
    </dl>
    <h3>Анкета</h3>
    <dl class="kv">
      <dt>Дата рождения</dt><dd>${u.birth_date && u.age < 0
        ? `<span class="tag warn">${new Date(u.birth_date).toLocaleDateString("ru-RU")} — дата в будущем, исправьте ниже</span>`
        : u.birth_date
        ? `${new Date(u.birth_date).toLocaleDateString("ru-RU")}, ${u.age} ${plural(u.age, "год", "года", "лет")} <span class="tag">${u.age_group === "teen" ? "14–17, «Дружба»" : "18+, «Знакомства»"}</span>`
        : '<span class="muted">не указана: человек ещё не прошёл шаг «Знакомимся»</span>'}
        ${u.age_verified ? '<span class="tag ok">проверен по документу</span>' : ""}
        <form class="row" data-birth style="margin-top:8px;gap:8px"><input class="input" type="date" name="d" value="${u.birth_date || ""}" style="padding:8px 10px;max-width:170px">
        <button class="btn quiet" style="min-height:38px;padding:0 14px;font-size:13px">Исправить и отметить проверенным</button></form></dd>
      <dt>Пол</dt><dd>${esc(u.gender_label || "—")}${u.show_identity === false ? ' <span class="muted small">(скрыт в анкете)</span>' : ""}</dd>
      <dt>Сексуальность</dt><dd>${esc(u.orientation_label || "—")}${u.show_orientation === false ? ' <span class="muted small">(скрыта в анкете)</span>' : ""}</dd>
      <dt>Кого ищет</dt><dd>${esc(u.looking_for_label || "—")}</dd>
      <dt>Цель</dt><dd>${tags(u.goals, "hot") || "—"}</dd>
      <dt>Интересы</dt><dd>${tags(u.interests) || "—"}</dd>
      <dt>О себе</dt><dd>${esc(u.bio || "—")}</dd>
    </dl>
    ${readChats ? `<h3>Переписки (${u.conversations.length})</h3>
    <div>${u.conversations.map((c) => convRow(c)).join("") || '<p class="muted small">Пар пока нет</p>'}</div>` : `<h3>Пары</h3><p>${u.pairs_count ?? 0}</p>`}`;
  $(".close", drawer).onclick = closeDrawer;
  const run = async (fn, ok) => { try { await fn(); toast(ok); openUser(id); loadUsers(); } catch (ex) { toast(ex.message, { error: true }); } };
  const upload = (input, url, extra = {}) => {
    input.onchange = () => {
      if (!input.files[0]) return;
      const fd = new FormData();
      fd.append("file", input.files[0]);
      for (const [k, v] of Object.entries(extra)) fd.append(k, v);
      run(() => api.post(url, fd), "Фото загружено");
    };
    input.click();
  };
  $("[data-edit]", drawer).onclick = () => editUser(u);
  $("[data-age-clear]", drawer)?.addEventListener("click", () => run(() => api.post(`/api/admin/users/${id}/age-review`, { decision: "clear" }), "Возраст подтверждён, анкета видна в ленте 14–17"));
  $("[data-age-reject]", drawer)?.addEventListener("click", async () => {
    if (!(await confirmDialog("Заблокировать анкету как взрослого в ленте подростков?", "Заблокировать"))) return;
    run(() => api.post(`/api/admin/users/${id}/age-review`, { decision: "reject" }), "Анкета заблокирована");
  });
  $("[data-verify-photo]", drawer)?.addEventListener("click", () => run(() => api.post(`/api/admin/users/${id}/verify-photo`), "Фото подтверждено, анкета видна в ленте"));
  $("[data-photo-replace]", drawer).onclick = async () => {
    const keep = u.photo_verified && await confirmDialog("Оставить отметку «фото подтверждено»? Если нет, человеку придётся снова пройти сканер", "Оставить отметку");
    upload($("[data-file-main]", drawer), `/api/admin/users/${id}/photo`, { keep_verified: keep ? "true" : "false" });
  };
  $("[data-photo-remove]", drawer)?.addEventListener("click", async () => {
    if (await confirmDialog("Удалить фото анкеты? Анкета скроется из ленты, пока человек не загрузит новое", "Удалить фото")) run(() => api.del(`/api/admin/users/${id}/photo`), "Фото удалено");
  });
  $("[data-gallery-add]", drawer)?.addEventListener("click", () => upload($("[data-file-gallery]", drawer), `/api/admin/users/${id}/photos`));
  $$("[data-gallery-del]", drawer).forEach((b) => (b.onclick = async () => {
    if (await confirmDialog("Удалить это фото из галереи?", "Удалить")) run(() => api.del(`/api/admin/users/${id}/photos/${b.dataset.galleryDel}`), "Фото удалено");
  }));
  $("[data-birth]", drawer).onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api.post(`/api/admin/users/${id}/birth-date`, { birth_date: e.target.d.value, verified: true });
      toast("Дата рождения обновлена");
      openUser(id);
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  $$(".conv-row", drawer).forEach((r) => (r.onclick = () => openConversation(Number(r.dataset.id))));
  $("[data-ban]", drawer).onclick = async () => {
    try {
      let reason = "";
      if (!u.is_banned) {
        reason = prompt("За что блокируем? (видно только администрации, можно оставить пустым)", "");
        if (reason === null) return;
      }
      await api.post(`/api/admin/users/${id}/ban`, { banned: !u.is_banned, reason });
      toast(u.is_banned ? "Пользователь разблокирован" : "Пользователь заблокирован");
      openUser(id); loadUsers();
    } catch (e) { toast(e.message, { error: true }); }
  };
  $("[data-reverify]", drawer).onclick = async () => {
    await api.post(`/api/admin/users/${id}/reset-verification`);
    toast("Проверка сброшена. Анкета скрыта до повторного сканирования");
    openUser(id); loadUsers();
  };
  $("[data-delete]", drawer).onclick = async () => {
    if (!(await confirmDialog(`Удалить анкету «${u.name}» со всеми чатами и файлами?`, "Удалить анкету"))) return;
    try {
      await api.del(`/api/admin/users/${id}`);
      toast("Анкета удалена");
      closeDrawer(); loadUsers();
    } catch (e) { toast(e.message, { error: true }); }
  };
}

/** Форма редактирования анкеты: те же поля и правила, что у самого человека. */
function editUser(u) {
  const pr = u.profile;
  const teen = u.age_group === "teen";
  const opts = (map, value, empty) => (empty ? `<option value="">${empty}</option>` : "") +
    Object.entries(map).map(([k, l]) => `<option value="${esc(k)}" ${k === value ? "selected" : ""}>${esc(l)}</option>`).join("");
  const goals = teen ? cfg.teen_goals : cfg.survey[0].options;
  const sexOptions = (gender) => {
    const keys = cfg.orientations_by_gender?.[gender] || Object.keys(cfg.orientations);
    // без согласия человека новую сексуальность поставить нельзя — только оставить текущую или убрать
    const allowed = pr.consent_sexuality ? keys : keys.filter((k) => k === pr.orientation);
    return opts(Object.fromEntries(allowed.map((k) => [k, cfg.orientations[k]])), pr.orientation, "не указана");
  };
  drawer.innerHTML = `
    <button class="icon-btn close" aria-label="Закрыть">${icons.x}</button>
    <h2>Редактирование: ${esc(u.name || "без имени")}</h2>
    <p class="muted small">#${u.id}. Дата рождения меняется в карточке анкеты, согласия за человека дать нельзя.</p>
    <form class="stack edit-form">
      <label class="field"><span>Имя</span><input class="input" name="name" maxlength="64" value="${esc(u.name || "")}"></label>
      <label class="field"><span>О себе</span><textarea class="input" name="bio" rows="5" maxlength="500">${esc(u.bio || "")}</textarea></label>
      <div class="grid2">
        <label class="field"><span>Пол</span><select class="input" name="gender">${opts(teen ? cfg.teen_genders : cfg.genders, pr.gender, "—")}</select></label>
        <label class="field"><span>Кого ищет</span><select class="input" name="looking_for">${opts(cfg.looking_for, pr.looking_for, "—")}</select></label>
        ${teen ? "" : `<label class="field"><span>Сексуальность${pr.consent_sexuality ? "" : " <small class=\"muted\">(нет согласия: можно только убрать)</small>"}</span><select class="input" name="orientation">${sexOptions(pr.gender)}</select></label>`}
        <label class="field"><span>Знак зодиака</span><select class="input" name="zodiac">${opts(cfg.zodiac, pr.zodiac, "—")}</select></label>
        <label class="field"><span>Рост, см</span><input class="input" type="number" name="height_cm" min="100" max="250" value="${pr.height_cm ?? ""}"></label>
        ${teen ? "" : `<label class="field"><span>Вес, кг</span><input class="input" type="number" name="weight_kg" min="30" max="250" value="${pr.weight_kg ?? ""}"></label>`}
        <label class="field"><span>Радиус поиска, км</span><input class="input" type="number" name="max_distance_km" min="1" max="12000" value="${pr.max_distance_km ?? 50}"></label>
      </div>
      <label class="check-row"><input type="checkbox" name="show_identity" ${pr.show_identity !== false ? "checked" : ""}> Показывать пол в анкете</label>
      ${teen ? "" : `<label class="check-row"><input type="checkbox" name="show_orientation" ${pr.show_orientation !== false ? "checked" : ""}> Показывать сексуальность</label>`}
      <div class="field"><span>Что ищет</span><div class="checks">${goals.map((g) => `<label class="chip"><input type="checkbox" name="goals" value="${esc(g)}" ${u.goals.includes(g) ? "checked" : ""}> ${esc(g)}</label>`).join("")}</div></div>
      <div class="field"><span>Интересы <small class="muted">(не меньше ${cfg.min_interests})</small></span>
        ${cfg.survey.slice(1).map((q) => `<details class="int-group" ${q.options.some((o) => u.interests.includes(o)) ? "open" : ""}><summary>${esc(q.title)}</summary><div class="checks">${q.options.map((o) =>
          `<label class="chip"><input type="checkbox" name="interests" value="${esc(o)}" ${u.interests.includes(o) ? "checked" : ""}> ${esc(o)}</label>`).join("")}</div></details>`).join("")}</div>
      <div class="row" style="gap:10px"><button class="btn">Сохранить</button><button type="button" class="btn quiet" data-cancel>Отмена</button></div>
    </form>`;
  const f = $(".edit-form", drawer);
  $(".close", drawer).onclick = closeDrawer;
  $("[data-cancel]", drawer).onclick = () => openUser(u.id);
  f.gender.onchange = () => { if (f.orientation) f.orientation.innerHTML = sexOptions(f.gender.value); };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const num = (el) => (el && el.value !== "" ? Number(el.value) : el ? 0 : undefined);
    const data = {
      name: f.name.value, bio: f.bio.value, gender: f.gender.value || undefined, looking_for: f.looking_for.value || undefined,
      zodiac: f.zodiac.value, height_cm: num(f.height_cm), weight_kg: num(f.weight_kg), max_distance_km: num(f.max_distance_km) || undefined,
      show_identity: f.show_identity.checked, show_orientation: f.show_orientation?.checked,
      goals: [...f.querySelectorAll("[name=goals]:checked")].map((x) => x.value),
      interests: [...f.querySelectorAll("[name=interests]:checked")].map((x) => x.value),
    };
    if (f.orientation) data.orientation = f.orientation.value;
    try {
      await api.put(`/api/admin/users/${u.id}/profile`, data);
      toast("Анкета сохранена");
      openUser(u.id);
      loadUsers();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
}

function convRow(c) {
  return `<div class="conv-row" data-id="${c.id}">
    ${c.users.map((x) => `<img src="${esc(x.photo_url || "")}" alt="">`).join("")}
    <span style="flex:1">${c.users.map((x) => esc(x.name)).join(" и ")}<br><span class="muted">${c.messages} сообщ.</span> ${c.active ? "" : '<span class="tag warn">пара удалена</span>'}</span>
    <span class="muted">${dt(c.last_message_at || c.created_at)}</span></div>`;
}

// ---------- Переписки ----------
async function chats(arg) {
  view.innerHTML = `<h1>Переписки</h1><div id="convs"><div class="spinner"></div></div>`;
  const list = await api.get("/api/admin/conversations");
  $("#convs").innerHTML = list.map(convRow).join("") || '<p class="muted">Переписок пока нет.</p>';
  $$(".conv-row", view).forEach((r) => (r.onclick = () => openConversation(Number(r.dataset.id))));
  if (arg) openConversation(Number(arg));
}

async function openConversation(id) {
  let c;
  try { c = await api.get(`/api/admin/conversations/${id}`); } catch (ex) {
    return toast(ex.status === 403 ? "Просмотр переписок временно отключён" : ex.message, { error: true });
  }
  const [a] = c.users;
  const names = Object.fromEntries(c.users.map((u) => [u.id, u.name]));
  const body = (m) => {
    switch (m.kind) {
      case "image": return `<a href="${esc(m.media_url)}" target="_blank"><img src="${esc(m.media_url)}" alt="Фото"></a>`;
      case "video": return `<video src="${esc(m.media_url)}" controls preload="metadata"></video>`;
      case "circle": return `<video class="circlev" src="${esc(m.media_url)}" controls preload="metadata"></video>`;
      case "voice": return `<audio src="${esc(m.media_url)}" controls preload="none"></audio>`;
      case "sticker": return /^kofik:[a-z]+-\d+$/.test(m.text)
        ? `<img src="/static/img/kofik/${esc(m.text.slice(6))}.webp" alt="Стикер" style="width:120px;height:120px;object-fit:contain">`
        : `<span style="font-size:48px">${esc(m.text)}</span>`;
      case "call": return `<div class="bubble">${m.text === "video" ? "Видеозвонок" : "Аудиозвонок"}</div>`;
      default: return `<div class="bubble">${esc(m.text)}</div>`;
    }
  };
  drawer.hidden = false;
  drawer.innerHTML = `<button class="icon-btn close" aria-label="Закрыть">${icons.x}</button>
    <h2>${c.users.map((u) => esc(u.name)).join(" и ")}</h2>
    <p class="muted small">Пара с ${dt(c.created_at)}</p>
    <div class="transcript">${c.items.map((m) => `<div class="msg ${m.sender_id === a.id ? "" : "mine"}">
      <div class="who">${esc(names[m.sender_id] || "?")} · ${dt(m.created_at)}</div>${body(m)}</div>`).join("") || '<p class="muted">Сообщений нет</p>'}</div>`;
  $(".close", drawer).onclick = closeDrawer;
}

// ---------- Обращения: поддержка и реклама ----------
const CAT = { help: "Помощь", complaint: "Жалоба", suggestion: "Предложение", ads: "Реклама" };
const supportState = { topic: "", status: "talking" };
const ST = { open: ["Новое", "hot"], in_work: ["В работе", "warn"], answered: ["Ответ отправлен", "ok"], closed: ["Решено", ""], noreply: ["Закрыто без ответа", ""] };

async function support(arg) {
  view.innerHTML = `<h1>Обращения</h1>
    <div class="toolbar">
      <select class="input" data-topic><option value="">Все разделы</option><option value="support">Поддержка</option><option value="ads">Реклама</option></select>
      <select class="input" data-status><option value="talking">Открытые (все, кроме закрытых)</option><option value="active">Ждут ответа (новые и в работе)</option><option value="open">Новые</option><option value="in_work">В работе</option><option value="answered">Ответ отправлен</option><option value="done">Закрытые</option><option value="">Все</option></select>
    </div>
    <div id="threads"><div class="spinner"></div></div>`;
  $("[data-topic]", view).value = supportState.topic;
  $("[data-status]", view).value = supportState.status;
  $("[data-topic]", view).onchange = (e) => { supportState.topic = e.target.value; loadThreads(); };
  $("[data-status]", view).onchange = (e) => { supportState.status = e.target.value; loadThreads(); };
  await loadThreads();
  if (arg) openThread(Number(arg));
}

async function loadThreads() {
  const list = await api.get(`/api/admin/support?topic=${supportState.topic}&status=${supportState.status}`);
  const box = $("#threads");
  if (!box) return;
  box.innerHTML = list.map((t) => `<div class="conv-row" data-id="${t.id}">
      <span class="tag ${t.topic === "ads" ? "hot" : t.category === "complaint" ? "warn" : ""}">${CAT[t.category]}</span>
      <span class="tag ${(ST[t.status] || ["", ""])[1]}">${(ST[t.status] || [t.status])[0]}</span>
      <span style="flex:1"><b>${t.user ? esc(t.user.name || t.user.email || "#" + t.user.id) : "Гость" + (t.contact ? `, ${esc(t.contact)}` : "")}</b> №${t.id}
      ${t.user && (t.user.telegram_username || t.user.email) ? `<span class="muted small"> · ${esc(t.user.telegram_username ? "@" + t.user.telegram_username : t.user.email)}</span>` : ""}<br>
      <span class="muted">${t.last ? esc(((t.last.author === "user" ? "" : t.last.author === "staff" ? "Вы: " : "Бот: ") + (t.last.image_url ? "📎 Скриншот" : t.last.text)).slice(0, 90)) : ""}</span></span>
      <span class="muted">${dt(t.updated_at)}</span></div>`).join("") || '<p class="muted">Обращений нет.</p>';
  $$(".conv-row", box).forEach((r) => (r.onclick = () => openThread(Number(r.dataset.id))));
}

/** Telegram и почта автора обращения: ссылками, чтобы ответить в один клик. */
function contactLinks(t) {
  const u = t.user || {};
  const items = [];
  if (u.telegram_username) items.push(`<a href="https://t.me/${encodeURIComponent(u.telegram_username)}" target="_blank" rel="noopener">Telegram @${esc(u.telegram_username)}</a>`);
  else if (u.telegram_id) items.push(`<span>Telegram id ${esc(String(u.telegram_id))} (без username)</span>`);
  if (u.email) items.push(`<a href="mailto:${esc(u.email)}">${esc(u.email)}</a>`);
  if (t.contact) items.push(`<span>Контакт: ${esc(t.contact)}</span>`);
  return items.length ? items.join("") : '<span class="muted">Контактов нет: ответить можно только здесь</span>';
}

async function openThread(id) {
  let t;
  try { t = await api.get(`/api/admin/support/${id}`); } catch (ex) {
    // обращения нет — чаще всего человек удалил аккаунт, и обращение удалилось вместе с ним
    return toast(ex.status === 404 ? `Обращения №${id} больше нет — скорее всего, человек удалил аккаунт` : ex.message, { error: true });
  }
  const who = { user: t.user ? t.user.name || "Пользователь" : "Гость", bot: "Бот", staff: "Вы" };
  drawer.hidden = false;
  drawer.innerHTML = `<button class="icon-btn close" aria-label="Закрыть">${icons.x}</button>
    <h2>${CAT[t.category]} №${t.id}</h2>
    <div class="sender">${t.user ? `<b>${esc(t.user.name || "Без имени")}</b> <a href="#users" data-user="${t.user.id}">#${t.user.id}</a>` : "<b>Гость без аккаунта</b>"}
      ${contactLinks(t)}
      ${t.about_user_id ? `<span>Жалоба на <a href="#users" data-user="${t.about_user_id}">анкету #${t.about_user_id}</a></span>` : ""}</div>
    <div class="transcript">${t.messages.map((m) => `<div class="msg ${m.author === "staff" ? "mine" : ""}">
      <div class="who">${esc(who[m.author])} · ${dt(m.created_at)}</div>${m.image_url
        ? `<a href="${esc(m.image_url)}" target="_blank" rel="noopener" class="bubble shot"><img src="${esc(m.image_url)}" alt="Скриншот"></a><a class="shot-link" href="${esc(m.image_url)}" target="_blank" rel="noopener">Открыть скриншот в полном размере</a>`
        : `<div class="bubble">${esc(m.text)}</div>`}</div>`).join("")}</div>
    <form class="stack" style="margin-top:16px" data-reply>
      <textarea class="input" name="text" rows="3" placeholder="Ответ пользователю" required></textarea>
      <div class="row"><button class="btn">Ответить</button></div>
      <p class="muted small">После ответа статус сам станет «Ответ отправлен». Напишет человек снова — обращение вернётся в «Новые».</p>
    </form>
    <div class="status-row"><span class="muted small">Статус:</span>${Object.entries(ST).map(([k, [l]]) =>
      `<button type="button" class="chip ${t.status === k ? "on" : ""}" data-status-set="${k}">${l}</button>`).join("")}</div>`;
  $(".close", drawer).onclick = closeDrawer;
  $$("[data-user]", drawer).forEach((a) => (a.onclick = (e) => { e.preventDefault(); openUser(Number(a.dataset.user)); }));
  $("[data-reply]", drawer).onsubmit = async (e) => {
    e.preventDefault();
    await api.post(`/api/admin/support/${id}/reply`, { text: e.target.text.value });
    openThread(id);
    loadThreads();
  };
  $$("[data-status-set]", drawer).forEach((b) => (b.onclick = async () => {
    await api.post(`/api/admin/support/${id}/status`, { status: b.dataset.statusSet });
    openThread(id);
    loadThreads();
  }));
  const tr = $(".transcript", drawer);
  tr.lastElementChild?.scrollIntoView({ block: "end" });
}

// новые сообщения в обращениях приходят в реальном времени
on("support", (d) => {
  if (!d.admin) return;
  if (location.hash.startsWith("#support")) loadThreads();
  const open = $(".drawer h2");
  if (open && open.textContent.endsWith(`№${d.thread_id}`)) openThread(d.thread_id);
  else toast(`Новое сообщение в обращении №${d.thread_id}`);
});

// ---------- Питомцы: объявления добавляет только администрация ----------
const PET_CATS = { adoption: "Ищет хозяина", foster: "Передержка", charity: "Помощь и сборы" };

async function animals() {
  view.innerHTML = `<h1>Питомцы</h1>
    <details class="pet-form">
      <summary class="btn">${icons.plus} Добавить объявление</summary>
      <form class="stack" style="max-width:640px;margin-top:16px">
        <div class="row" style="gap:8px;flex-wrap:wrap">${Object.entries(PET_CATS).map(([k, l], i) =>
          `<label class="chip"><input type="radio" name="category" value="${k}" ${i ? "" : "checked"}> ${l}</label>`).join("")}</div>
        <div class="row" style="gap:10px;align-items:flex-start">
          <label class="field" style="flex:2"><span>Кличка или название</span><input class="input" name="name" maxlength="64" required></label>
          <label class="field" style="flex:1"><span>Кто это</span><select class="input" name="species"><option>Кошка</option><option>Собака</option><option>Другое</option></select></label>
        </div>
        <div class="row" style="gap:10px;align-items:flex-start">
          <label class="field" style="flex:1"><span>Возраст</span><input class="input" name="age_text" maxlength="32" placeholder="2 года"></label>
          <label class="field" style="flex:1"><span>Город</span><input class="input" name="city" maxlength="64" value="Москва"></label>
          <label class="field" style="flex:1" data-goal><span>Цель сбора</span><input class="input" name="fundraising_goal" maxlength="64" placeholder="20 000 ₽"></label>
        </div>
        <label class="field"><span>Описание</span><textarea class="input" name="description" rows="6" maxlength="3000"></textarea></label>
        <label class="field"><span>Telegram для заявок</span><input class="input" name="contact" maxlength="128" required placeholder="@username или t.me/… группы"></label>
        <label class="field"><span>Фото, до 5</span><input type="file" name="photos" accept="image/*" multiple></label>
        <button class="btn">Опубликовать</button>
      </form>
    </details>
    <h3 style="margin-top:22px">Заявки «Помочь» из приложения</h3>
    <div class="toolbar"><select class="input" data-help-status><option value="new">Новые</option><option value="done">Обработанные</option><option value="">Все</option></select></div>
    <div id="help-requests"><div class="spinner"></div></div>
    <h3 style="margin-top:22px">Объявления</h3>
    <div id="pets"><div class="spinner"></div></div>`;
  $("[data-help-status]", view).value = helpState.status;
  $("[data-help-status]", view).onchange = (e) => { helpState.status = e.target.value; loadHelp(); };
  loadHelp();
  const form = $(".pet-form form", view);
  const syncGoal = () => ($("[data-goal]", form).hidden = form.category.value !== "charity");
  $$("input[name=category]", form).forEach((r) => (r.onchange = syncGoal));
  syncGoal();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const files = [...form.photos.files];
    if (files.length > 5) return toast("Не больше 5 фото", { error: true });
    const fd = new FormData();
    for (const k of ["category", "name", "species", "age_text", "city", "description", "contact"]) fd.append(k, form[k].value);
    if (form.category.value === "charity") fd.append("fundraising_goal", form.fundraising_goal.value);
    files.forEach((f) => fd.append("files", f));
    try {
      await api.post("/api/animals", fd);
      toast("Объявление опубликовано");
      form.reset();
      syncGoal();
      loadPets();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  loadPets();
}

const helpState = { status: "new" };

async function loadHelp() {
  const res = await api.get(`/api/admin/help-requests?status=${helpState.status}`);
  setHelpBadge(res.new);
  const box = $("#help-requests");
  if (!box) return;
  const who = (u) => (u ? `${esc(u.name || "Без имени")} <a href="#users" data-user="${u.id}">#${u.id}</a>` : "Анкета удалена");
  box.innerHTML = res.items.length ? `<table class="grid"><thead><tr><th>Когда</th><th>Объявление</th><th>Кто</th><th>Связь</th><th>Сообщение</th><th></th></tr></thead><tbody>
    ${res.items.map((r) => `<tr class="${r.status === "new" ? "row-new" : ""}"><td class="small">${dt(r.created_at)}</td>
      <td>${r.post ? `<b>${esc(r.post.name)}</b><br><span class="muted small">${esc(r.post.category)}</span>` : "Удалено"}</td>
      <td>${who(r.user)}</td>
      <td>${esc(r.contact || "—")}${r.user?.telegram_username ? `<br><a href="https://t.me/${encodeURIComponent(r.user.telegram_username)}" target="_blank" rel="noopener">написать в Telegram</a>` : ""}</td>
      <td>${esc(r.message || "—")}</td>
      <td><button class="btn ${r.status === "new" ? "dark" : "quiet"} tiny" data-help="${r.id}" data-st="${r.status}">${r.status === "new" ? "Обработано" : "Вернуть в новые"}</button></td></tr>`).join("")}</tbody></table>`
    : `<p class="muted">${helpState.status === "new" ? "Новых заявок нет." : "Заявок нет."}</p>`;
  $$("[data-help]", box).forEach((b) => (b.onclick = async () => {
    await api.post(`/api/admin/help-requests/${b.dataset.help}/status`, { status: b.dataset.st === "new" ? "done" : "new" });
    loadHelp();
  }));
  $$("[data-user]", box).forEach((a) => (a.onclick = (e) => { e.preventDefault(); openUser(Number(a.dataset.user)); }));
}

/** Число новых заявок рядом с «Питомцы» в меню. */
function setHelpBadge(n) {
  const a = $('.rail nav a[data-view="animals"]');
  if (a) a.innerHTML = `Питомцы${n ? ` <span class="nav-badge">${n}</span>` : ""}`;
}

// заявка «Помочь» из приложения появляется сразу
on("help_request", (d) => {
  toast(`Заявка «Помочь»: ${d.from || "пользователь"} → ${d.post}`);
  if (location.hash.startsWith("#animals")) loadHelp();
  else api.get("/api/admin/help-requests?status=new").then((r) => setHelpBadge(r.new)).catch(() => {});
});

async function loadPets() {
  const list = await api.get("/api/admin/animals");
  const box = $("#pets");
  if (!box) return;
  box.innerHTML = list.length ? `<table class="grid"><thead><tr><th></th><th>Кличка</th><th>Категория</th><th>Telegram</th><th>Заявки</th><th>Сбор</th><th>Публикация</th><th></th></tr></thead><tbody>
    ${list.map((p) => `<tr><td>${p.photos[0] ? `<img src="${esc(p.photos[0])}" alt="">` : ""}</td><td><b>${esc(p.name)}</b><br><span class="muted small">${dt(p.created_at)}</span></td>
      <td>${esc(p.category)}</td><td>${esc(p.contact)}</td><td>${p.requests}</td>
      <td>${p.fundraising_open === null ? "—" : `<button class="btn ${p.fundraising_open ? "quiet" : "dark"} tiny" data-fund="${p.id}" data-open="${p.fundraising_open}">${p.fundraising_open ? "Открыт: закрыть" : "Закрыт: открыть"}</button>`}</td>
      <td><button class="btn quiet tiny" data-active="${p.id}" data-on="${p.active}">${p.active ? "Снять" : "Вернуть"}</button></td>
      <td><button class="btn quiet tiny" data-edit-pet="${p.id}">Изменить</button> <button class="btn danger tiny" data-del="${p.id}">Удалить</button></td></tr>`).join("")}</tbody></table>`
    : '<p class="muted">Объявлений пока нет. Добавьте первое кнопкой выше.</p>';
  $$("[data-fund]", box).forEach((b) => (b.onclick = async () => {
    await api.patch(`/api/animals/${b.dataset.fund}`, { fundraising_open: b.dataset.open !== "true" });
    loadPets();
  }));
  $$("[data-active]", box).forEach((b) => (b.onclick = async () => {
    await api.patch(`/api/animals/${b.dataset.active}`, { active: b.dataset.on !== "true" });
    loadPets();
  }));
  $$("[data-edit-pet]", box).forEach((b) => (b.onclick = () => editPet(Number(b.dataset.editPet))));
  $$("[data-del]", box).forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog("Удалить объявление вместе с фото?", "Удалить"))) return;
    await api.del(`/api/admin/animals/${b.dataset.del}`);
    loadPets();
  }));
}

/** Редактор объявления о питомце: все поля, порядок и состав фото. */
async function editPet(id) {
  let p;
  try { p = await api.get(`/api/animals/${id}`); } catch (ex) { return toast(ex.message, { error: true }); }
  drawer.hidden = false;
  drawer.innerHTML = `
    <button class="icon-btn close" aria-label="Закрыть">${icons.x}</button>
    <h2>${esc(p.name)}</h2>
    <p class="muted small">Первое фото видно в ленте</p>
    <div class="photos pet-admin-photos">${p.photos.map((url, i) => `<figure><img src="${esc(url)}" alt="">
      <figcaption>${i === 0 ? '<span class="tag hot">В ленте</span>' : `<button class="link" data-first="${i}">Сделать первым</button>`}
      <button class="link danger-link" data-del-photo="${i}">Удалить</button></figcaption></figure>`).join("")}
      ${p.photos.length < 5 ? `<button class="add-photo" data-add-photos>${icons.plus}<span>Добавить фото</span></button>` : ""}</div>
    <input type="file" accept="image/*" multiple hidden data-pet-files>
    <form class="stack edit-form">
      <div class="row" style="gap:8px;flex-wrap:wrap">${Object.entries(PET_CATS).map(([k, l]) =>
        `<label class="chip"><input type="radio" name="category" value="${k}" ${p.category === k ? "checked" : ""}> ${l}</label>`).join("")}</div>
      <div class="grid2">
        <label class="field"><span>Кличка или название</span><input class="input" name="name" maxlength="64" required value="${esc(p.name)}"></label>
        <label class="field"><span>Кто это</span><input class="input" name="species" maxlength="32" value="${esc(p.species || "")}"></label>
        <label class="field"><span>Возраст</span><input class="input" name="age_text" maxlength="32" value="${esc(p.age_text || "")}"></label>
        <label class="field"><span>Город</span><input class="input" name="city" maxlength="64" value="${esc(p.city || "")}"></label>
        <label class="field"><span>Telegram для связи <small class="muted">(можно пусто)</small></span><input class="input" name="contact" maxlength="128" value="${esc(p.contact || "")}" placeholder="@username"></label>
        <label class="field" data-goal><span>Цель сбора</span><input class="input" name="fundraising_goal" maxlength="64" value="${esc(p.fundraising_goal || "")}"></label>
      </div>
      <label class="field"><span>Описание</span><textarea class="input" name="description" rows="12" maxlength="3000">${esc(p.description || "")}</textarea></label>
      <div class="row" style="gap:10px"><button class="btn">Сохранить</button><button type="button" class="btn quiet" data-cancel>Закрыть</button></div>
    </form>`;
  const f = $(".edit-form", drawer);
  const syncGoal = () => ($("[data-goal]", f).hidden = f.category.value !== "charity");
  $$("input[name=category]", f).forEach((r) => (r.onchange = syncGoal));
  syncGoal();
  $(".close", drawer).onclick = closeDrawer;
  $("[data-cancel]", drawer).onclick = closeDrawer;
  const act = async (fn, ok) => { try { await fn(); toast(ok); editPet(id); loadPets(); } catch (ex) { toast(ex.message, { error: true }); } };
  $$("[data-first]", drawer).forEach((b) => (b.onclick = () => act(() => api.post(`/api/animals/${id}/photos/${b.dataset.first}/first`), "Фото стало первым")));
  $$("[data-del-photo]", drawer).forEach((b) => (b.onclick = async () => {
    if (await confirmDialog("Удалить это фото?", "Удалить")) act(() => api.del(`/api/animals/${id}/photos/${b.dataset.delPhoto}`), "Фото удалено");
  }));
  const input = $("[data-pet-files]", drawer);
  $("[data-add-photos]", drawer)?.addEventListener("click", () => input.click());
  input.onchange = () => {
    const fd = new FormData();
    [...input.files].forEach((file) => fd.append("files", file));
    act(() => api.post(`/api/animals/${id}/photos`, fd), "Фото добавлены");
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(["name", "species", "age_text", "city", "contact", "description", "fundraising_goal"].map((k) => [k, f[k].value]));
    data.category = f.category.value;
    try {
      await api.patch(`/api/animals/${id}`, data);
      toast("Объявление сохранено");
      loadPets();
      editPet(id);
    } catch (ex) { toast(ex.message, { error: true }); }
  };
}

// ---------- Рассылка ----------
function mail() {
  view.innerHTML = `<h1>Рассылка</h1>
    <form class="stack" style="max-width:560px">
      <p class="muted">Сообщение придёт через Telegram-бота всем, у кого подключён Telegram и включены уведомления. На почту рассылки не отправляются: почтой уходят только коды входа.</p>
      <label class="field"><span>Тема</span><input class="input" name="subject" maxlength="200" required placeholder="Например: в COFI появились кружочки"></label>
      <div class="field"><span>Текст</span>${fmtBar()}<textarea class="input" name="body" rows="10" maxlength="3900" required></textarea></div>
      <p class="muted small">Оформление: <b>**жирный**</b>, <i>*курсив*</i>, строка с «&gt; » в начале — цитата-блок. Шрифт в Telegram поменять нельзя — он у всех системный.</p>
      <label class="field"><span>Картинка (необязательно)</span><input class="input" type="file" name="image" accept="image/*"></label>
      <div class="bc-preview" hidden><img alt="Картинка рассылки"><button type="button" class="btn quiet" data-clear-image>Убрать картинку</button></div>
      <label class="field"><span>Видео (необязательно, вместо картинки)</span><input class="input" type="file" name="video" accept="video/*"></label>
      <div class="bc-preview" data-vprev hidden><video muted playsinline controls preload="metadata"></video><button type="button" class="btn quiet" data-clear-video>Убрать видео</button></div>
      <p class="muted small">Видео сожмём под Telegram (до 20 МБ). Короткий текст — до 1000 символов с заголовком — придёт подписью под видео,
        длинный — отдельным сообщением сразу после видео. Видео потом не заменить, текст — можно.</p>
      <p class="muted small">Картинка и текст придут одним сообщением: картинка крупно над текстом. Текст — до 3900 символов. Отправленную рассылку можно изменить или удалить у всех — внизу страницы.</p>
      <label class="check"><input type="checkbox" name="pin"><span><b>Закрепить в чате</b><br>
        <span class="muted small">Пост закрепится вверху чата с ботом у каждого получателя.</span></span></label>
      <label class="check"><input type="checkbox" name="newcomers"><span><b>Новым пользователям</b><br>
        <span class="muted small">Каждый, кто впервые напишет боту или войдёт через Telegram, получит этот пост закреплённым — отдельно от приветствия. Такой пост только один: новый заменит прежний.</span></span></label>
      <label class="check" style="margin-left:28px"><input type="checkbox" name="only_new"><span><b>Только новым — сейчас никому не рассылать</b><br>
        <span class="muted small">Если этот пост уже приходил всем раньше.</span></span></label>
      <label class="check"><input type="checkbox" name="loud"><span><b>Со звуком даже тем, кто выключил уведомления</b><br>
        <span class="muted small">Без галочки они получат пост беззвучно<span data-count="muted"></span>. Ставьте только для важного: технические работы, сбои, изменения правил.</span></span></label>
      <div class="field"><span>Тип рассылки</span>
        <div class="bc-kind" role="radiogroup">
          <label class="check"><input type="radio" name="kind" value="news" checked><span><b>Новости COFI</b><br><span class="muted small">Изменения, новые функции, техработы</span></span></label>
          <label class="check"><input type="radio" name="kind" value="ads"><span><b>Реклама</b><br><span class="muted small">Внизу сообщения будет пометка «Реклама»</span></span></label>
        </div></div>
      <label class="field" data-ad-only hidden><span>Рекламодатель и erid (необязательно)</span>
        <input class="input" name="advertiser" maxlength="300" placeholder="Например: ООО «Кофейня», ИНН 1234567890, erid: 2Vtzqx…"></label>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <label class="field" style="flex:2;min-width:220px"><span>Ссылка для кнопки (необязательно)</span><input class="input" name="link" maxlength="500" placeholder="https://t.me/канал_рекламодателя"></label>
        <label class="field" style="flex:1;min-width:140px"><span>Текст кнопки</span><input class="input" name="button" maxlength="40" value="Перейти"></label>
      </div>
      <p class="muted small">Под сообщением появится кнопка, по нажатию человек перейдёт по ссылке (канал Telegram откроется прямо в Telegram). Ниже — кнопка «Открыть COFI».</p>
      <button class="btn" data-send="everyone">Отправить всем, кто писал боту <span data-count="everyone"></span></button>
      <p class="muted small">Если человек сам выключил звук у чата с ботом в Telegram, сообщение придёт без звука — бот это изменить не может.</p>
    </form>
    <h2 style="margin-top:36px">Отправленные</h2>
    <div class="bc-list"><p class="muted">Загрузка…</p></div>`;
  loadBroadcasts();
  loadCommunity();
  const fileIn = $("input[name=image]", view), prev = $(".bc-preview", view);
  fileIn.onchange = () => {
    const file = fileIn.files[0];
    prev.hidden = !file;
    if (file) $("img", prev).src = URL.createObjectURL(file);
  };
  $("[data-clear-image]", view).onclick = () => { fileIn.value = ""; prev.hidden = true; };
  const vidIn = $("input[name=video]", view), vprev = $("[data-vprev]", view);
  vidIn.onchange = () => {
    const file = vidIn.files[0];
    vprev.hidden = !file;
    if (file) { $("video", vprev).src = URL.createObjectURL(file); fileIn.value = ""; prev.hidden = true; } // что-то одно
  };
  fileIn.addEventListener("change", () => { if (fileIn.files[0]) { vidIn.value = ""; vprev.hidden = true; } });
  $("[data-clear-video]", view).onclick = () => { vidIn.value = ""; vprev.hidden = true; };
  const counts = {};
  // реклама: свой счётчик, поле маркировки, без «новым пользователям»
  const syncKind = () => {
    const f = $("form", view), ads = f.kind.value === "ads";
    $("[data-ad-only]", view).hidden = !ads;
    f.newcomers.disabled = f.only_new.disabled = ads;
    if (ads) f.newcomers.checked = f.only_new.checked = false;
    const btn = $('[data-send="everyone"]', view);
    btn.firstChild.textContent = ads ? "Отправить рекламу " : "Отправить всем, кто писал боту ";
    const n = ads ? counts.ads : counts.everyone;
    $('[data-count="everyone"]', view).textContent = n != null ? `(${n})` : "";
  };
  $$("[name=kind]", view).forEach((r) => (r.onchange = syncKind));
  api.get("/api/admin/broadcast/audience").then((c) => {
    Object.assign(counts, c);
    const e1 = $('[data-count="everyone"]', view), e2 = $('[data-count="muted"]', view);
    if (e1) e1.textContent = `(${c.everyone})`;
    syncKind();
    if (e2) e2.textContent = ` (сейчас таких ${c.muted})`;
  }).catch(() => {});
  $("form", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const everyone = true;
    const loud = f.loud.checked;
    const onlyNew = f.newcomers.checked && f.only_new.checked;
    const ads = f.kind.value === "ads";
    const n = ads ? counts.ads : counts.everyone;
    const how = loud ? "Со звуком у всех, даже у тех, кто выключил уведомления." : "Кто выключил уведомления — получит беззвучно.";
    const question = ads
      ? `Отправить рекламу${n != null ? ` (${n})` : ""}? ${how}`
      : `Отправить рассылку всем, кто писал боту${n != null ? ` (${n})` : ""}? ${how}`;
    if (!(await confirmDialog(onlyNew ? "Сохранить пост для новых пользователей? Сейчас он никому не уйдёт." : question, onlyNew ? "Сохранить" : "Отправить"))) return;
    try {
      const fd = new FormData();
      fd.append("subject", f.subject.value);
      fd.append("body", f.body.value);
      fd.append("everyone", everyone ? "true" : "false");
      fd.append("loud", loud ? "true" : "false");
      fd.append("kind", ads ? "ads" : "news");
      fd.append("advertiser", ads ? f.advertiser.value : "");
      fd.append("link", f.link.value.trim());
      fd.append("button", f.button.value);
      fd.append("pin", f.pin.checked ? "true" : "false");
      fd.append("newcomers", f.newcomers.checked ? "true" : "false");
      fd.append("only_new", f.newcomers.checked && f.only_new.checked ? "true" : "false");
      if (fileIn.files[0]) fd.append("image", fileIn.files[0]);
      if (vidIn.files[0]) { fd.append("video", vidIn.files[0]); toast("Загружаем и сжимаем видео — это может занять минуту…"); }
      const r = await api.post("/api/admin/broadcast", fd);
      toast(onlyNew ? "Пост сохранён: его получат новые пользователи" : `Рассылка поставлена в очередь: ${r.recipients} получателей`);
      f.reset();
      prev.hidden = true;
      vprev.hidden = true;
      syncKind();
      setTimeout(loadBroadcasts, 1500);
    } catch (ex) { toast(ex.message, { error: true }); }
  };
}

/** Кнопки оформления над текстом рассылки: оборачивают выделенное. */
function fmtBar() {
  return `<span class="fmt-bar" role="toolbar" aria-label="Оформление">
    <button type="button" class="btn quiet" data-fmt="**" title="Жирный"><b>Ж</b></button>
    <button type="button" class="btn quiet" data-fmt="*" title="Курсив"><i>К</i></button>
    <button type="button" class="btn quiet" data-fmt="&gt; " title="Цитата">❝ Цитата</button></span>`;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-fmt]");
  if (!btn) return;
  e.preventDefault();
  const ta = btn.closest(".field")?.querySelector("textarea");
  if (!ta) return;
  const mark = btn.dataset.fmt, [a, z] = [ta.selectionStart, ta.selectionEnd];
  const sel = ta.value.slice(a, z);
  let ins;
  if (mark === "> ") ins = (sel || "Текст цитаты").split("\n").map((l) => "> " + l).join("\n");
  else ins = mark + (sel || "текст") + mark;
  ta.setRangeText(ins, a, z, "select");
  ta.focus();
});

async function loadBroadcasts() {
  const box = $(".bc-list", view);
  if (!box) return;
  let list;
  try { list = await api.get("/api/admin/broadcasts"); } catch (ex) { box.innerHTML = `<p class="error-text">${esc(ex.message)}</p>`; return; }
  if (!list.length) { box.innerHTML = `<p class="muted">Рассылок пока не было.</p>`; return; }
  const forNew = list.find((b) => b.newcomers && b.status !== "deleted");
  const st = (b) => b.status === "deleted" ? '<span class="tag warn">удалена у всех</span>'
    : b.status === "sending" ? '<span class="tag">отправляется…</span>'
    : `<span class="tag ok">доставлено ${b.sent} из ${b.recipients}</span>${b.failed ? ` <span class="tag warn">не дошло ${b.failed}</span>` : ""}`;
  box.innerHTML = (forNew
    ? `<p class="notice">📌 Новым пользователям после приветствия приходит и закрепляется: «${esc(forNew.subject)}». Если человек очистит чат с ботом, при следующем /start пост придёт и закрепится снова.</p>`
    : `<p class="notice">⚠️ Новым пользователям сейчас ничего не закрепляется. Нажмите «📌 Показывать новым» у поста о безопасности — он будет приходить каждому новому после приветствия.</p>`)
    + list.map((b) => `
    <div class="bc-item" data-id="${b.id}">
      ${b.video_url ? `<video src="${esc(b.video_url)}" muted playsinline preload="metadata"></video>` : b.image_url ? `<img src="${esc(b.image_url)}" alt="">` : ""}
      <div class="bc-body">
        <b>${esc(b.subject)}</b> ${st(b)}${b.edited_at ? ' <span class="muted small">изменена</span>' : ""}
        ${b.newcomers ? ' <span class="tag hot">📌 новым пользователям</span>' : b.pin ? ' <span class="tag">📌 закреплена</span>' : ""}
        <p class="muted small">${dt(b.created_at)}${b.kind === "ads" ? " · реклама" : b.everyone ? " · всем, кто писал боту" : " · подписанным"}${b.loud ? " · со звуком всем" : ""}</p>
        ${Object.keys(b.reasons || {}).length ? `<p class="muted small">Почему не дошло: ${Object.entries(b.reasons).map(([k, n]) => `${esc(k)} — ${n}`).join(" · ")}</p>` : ""}
        <p class="bc-text">${esc(b.body).slice(0, 300)}${b.body.length > 300 ? "…" : ""}</p>
        ${b.status === "sent" ? `<div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn quiet" data-edit>Изменить</button>
          ${b.missing ? `<button class="btn quiet" data-resend>Дослать, кому не дошло (${b.missing})</button>` : ""}
          <button class="btn quiet" data-newcomers>${b.newcomers ? "Не показывать новым" : "📌 Показывать новым"}</button>
          ${b.can_delete ? `<button class="btn danger" data-del>Удалить у всех</button>` : '<span class="muted small">Удалить можно только 48 часов после отправки</span>'}
        </div>` : ""}
      </div>
    </div>`).join("");
  $$(".bc-item", box).forEach((el) => {
    const b = list.find((x) => x.id === Number(el.dataset.id));
    $("[data-del]", el)?.addEventListener("click", async () => {
      if (!(await confirmDialog(`Удалить рассылку «${b.subject}» у всех ${b.sent} получателей? Вернуть будет нельзя.`, "Удалить у всех"))) return;
      try { await api.del(`/api/admin/broadcasts/${b.id}`); toast("Удаляем у всех получателей…"); setTimeout(loadBroadcasts, 1500); } catch (ex) { toast(ex.message, { error: true }); }
    });
    $("[data-resend]", el)?.addEventListener("click", async () => {
      if (!(await confirmDialog(`Дослать «${b.subject}» ещё ${b.missing} получателям? Кому уже пришло — повторно не придёт. Тем, кто заблокировал бота, не отправляем.`, "Дослать"))) return;
      try {
        const r = await api.post(`/api/admin/broadcasts/${b.id}/resend`, {});
        toast(r.recipients ? `Досылаем: ${r.recipients}` : "Досылать некому");
        setTimeout(loadBroadcasts, 1500);
      } catch (ex) { toast(ex.message, { error: true }); }
    });
    $("[data-newcomers]", el)?.addEventListener("click", async () => {
      try {
        await api.post(`/api/admin/broadcasts/${b.id}/newcomers`, { on: !b.newcomers });
        toast(b.newcomers ? "Новым пользователям больше не присылается" : "Теперь новые пользователи получат этот пост закреплённым");
        loadBroadcasts();
      } catch (ex) { toast(ex.message, { error: true }); }
    });
    $("[data-edit]", el)?.addEventListener("click", () => {
      const body = $(".bc-body", el);
      body.innerHTML = `<form class="stack">
        <label class="field"><span>Тема</span><input class="input" name="subject" maxlength="200" required value="${esc(b.subject)}"></label>
        <div class="field"><span>Текст</span>${fmtBar()}<textarea class="input" name="body" rows="8" maxlength="3900" required>${esc(b.body)}</textarea></div>
        ${b.video_url ? `<div class="field"><span>Видео</span><video src="${esc(b.video_url)}" muted playsinline controls preload="metadata" style="max-width:320px;border-radius:12px"></video>
          <span class="muted small">Видео не меняется — только текст</span></div>` : ""}
        <div class="field" ${b.video_url ? "hidden" : ""}><span>Картинка</span>
          <div class="bc-preview" ${b.image_url ? "" : "hidden"}><img alt="" src="${esc(b.image_url || "")}"><button type="button" class="btn quiet" data-drop>Убрать картинку</button></div>
          <input class="input" type="file" name="image" accept="image/*">
          <span class="muted small" data-img-hint>${b.image_url ? "Выберите файл, чтобы заменить картинку" : "Выберите файл, чтобы добавить картинку"}</span></div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <label class="field" style="flex:2;min-width:200px"><span>Ссылка для кнопки</span><input class="input" name="link" maxlength="500" placeholder="https://t.me/…" value="${esc(b.link || "")}"></label>
          <label class="field" style="flex:1;min-width:120px"><span>Текст кнопки</span><input class="input" name="button" maxlength="40" value="${esc(b.button || "Перейти")}"></label>
        </div>
        <div class="row" style="gap:8px"><button class="btn">Сохранить у всех</button><button type="button" class="btn quiet" data-cancel>Отмена</button></div>
        <p class="muted small">Текст и картинка изменятся у всех ${b.sent} получателей.</p>
      </form>`;
      const f = $("form", body), fileIn = $("input[name=image]", f), prev = $(".bc-preview", f), hint = $("[data-img-hint]", f);
      let removeImage = false;
      fileIn.onchange = () => {
        const file = fileIn.files[0];
        if (!file) return;
        removeImage = false;
        $("img", prev).src = URL.createObjectURL(file);
        prev.hidden = false;
        hint.textContent = "Новая картинка — придёт у всех после сохранения";
      };
      $("[data-drop]", f).onclick = () => {
        fileIn.value = ""; removeImage = true; prev.hidden = true;
        hint.textContent = "Картинка будет убрана. Выберите файл, чтобы добавить другую";
      };
      $("[data-cancel]", body).onclick = loadBroadcasts;
      f.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const fd = new FormData();
          fd.append("subject", f.subject.value);
          fd.append("body", f.body.value);
          fd.append("remove_image", removeImage ? "true" : "false");
          fd.append("link", f.link.value.trim());
          fd.append("button", f.button.value);
          if (fileIn.files[0]) fd.append("image", fileIn.files[0]);
          await api.post(`/api/admin/broadcasts/${b.id}/edit`, fd);
          toast("Меняем у всех получателей");
          loadBroadcasts();
        } catch (ex) { toast(ex.message, { error: true }); }
      };
    });
  });
}


// ---------- Гостевой доступ: ссылка без регистрации, только просмотр «Питомцев» ----------
async function guests() {
  view.innerHTML = `<h1>Гостевой доступ</h1>
    <p class="muted">Ссылка для отдельного человека без регистрации. По ней открывается только лента «Питомцы» — смотреть объявления и фото.
      Знакомства, чаты, анкеты людей, кнопка «Помочь» и контакты гостю недоступны. Доступ можно закрыть в любой момент — ссылка перестанет работать сразу.</p>
    <form class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end;max-width:640px" data-guest-form>
      <label class="field" style="flex:2;min-width:220px"><span>Для кого (видите только вы)</span><input class="input" name="name" maxlength="120" required placeholder="Например: Мария, приют «Лапки»"></label>
      <label class="field" style="flex:1;min-width:140px"><span>Срок, дней</span><input class="input" type="number" name="days" min="1" max="3650" placeholder="бессрочно"></label>
      <button class="btn">Создать ссылку</button>
    </form>
    <h2 style="margin-top:32px">Ссылки</h2>
    <div class="guest-list"><p class="muted">Загрузка…</p></div>`;
  $("[data-guest-form]", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const g = await api.post("/api/admin/guests", { name: f.name.value, days: f.days.value ? Number(f.days.value) : null });
      try { await navigator.clipboard.writeText(g.link); toast("Ссылка создана и скопирована — отправьте её человеку"); } catch { toast("Ссылка создана — скопируйте её ниже"); }
      f.reset();
      loadGuests();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  loadGuests();
}

async function loadGuests() {
  const box = $(".guest-list", view);
  if (!box) return;
  let list;
  try { list = await api.get("/api/admin/guests"); } catch (ex) { box.innerHTML = `<p class="error-text">${esc(ex.message)}</p>`; return; }
  if (!list.length) { box.innerHTML = '<p class="muted">Ссылок пока нет.</p>'; return; }
  const day = (iso) => (iso ? new Date(iso).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
  box.innerHTML = list.map((g) => `<div class="bc-item" data-id="${g.id}"><div class="bc-body">
      <b>${esc(g.name)}</b> ${g.active ? '<span class="tag ok">работает</span>' : `<span class="tag">${g.revoked ? "закрыта" : "срок истёк"}</span>`}
      <p class="muted small">${[g.expires_at ? `до ${day(g.expires_at)}` : "бессрочно", `заходил: ${g.visits}`, g.last_seen_at ? `последний раз ${day(g.last_seen_at)}` : "ещё не открывал"].join(" · ")}</p>
      <div class="row" style="gap:8px;flex-wrap:wrap;margin:8px 0">
        <input class="input" readonly value="${esc(g.link)}" style="flex:1;min-width:240px" data-link>
        <button class="btn quiet" data-copy>Скопировать</button>
      </div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button class="btn quiet" data-toggle>${g.revoked ? "Открыть доступ" : "Закрыть доступ"}</button>
        <button class="btn danger" data-del>Удалить</button>
      </div></div></div>`).join("");
  $$(".bc-item", box).forEach((el) => {
    const g = list.find((x) => x.id === Number(el.dataset.id));
    $("[data-copy]", el).onclick = async () => {
      try { await navigator.clipboard.writeText(g.link); toast("Ссылка скопирована"); } catch { $("[data-link]", el).select(); toast("Выделили ссылку — скопируйте её"); }
    };
    $("[data-toggle]", el).onclick = async () => {
      try { await api.post(`/api/admin/guests/${g.id}/active`, { active: g.revoked }); loadGuests(); } catch (ex) { toast(ex.message, { error: true }); }
    };
    $("[data-del]", el).onclick = async () => {
      if (!(await confirmDialog(`Удалить ссылку для «${g.name}»? Она перестанет работать.`, "Удалить"))) return;
      try { await api.del(`/api/admin/guests/${g.id}`); loadGuests(); } catch (ex) { toast(ex.message, { error: true }); }
    };
  });
}

boot();


// ---------- Реклама в ленте: карточка после каждых 10 анкет, только взрослым ----------
async function feedads() {
  view.innerHTML = `<h1>Реклама в ленте</h1>
    <p class="muted">Карточка показывается в ленте знакомств после каждых 10 анкет — только взрослым (18+). В ленту «Дружба» реклама не попадает. Несколько активных кампаний идут по кругу: ни одна не повторяется, пока человек не увидел все. По нажатию карточка раскрывается на весь экран с подробным текстом. Кнопка со ссылкой закреплена внизу экрана — и в ленте, и в раскрытой рекламе. Ссылку на канал можно вставить как https://t.me/имя_канала — откроется прямо в Telegram.</p>
    <form class="stack" style="max-width:560px" data-ad-form>
      <label class="field"><span>Заголовок</span><input class="input" name="title" maxlength="120" required placeholder="Например: кофейня «Зерно» — скидка 20%"></label>
      <label class="field"><span>Короткий текст (на карточке в ленте)</span><textarea class="input" name="text" rows="3" maxlength="600"></textarea></label>
      <label class="field"><span>Подробный текст (открывается по нажатию на рекламу)</span><textarea class="input" name="details" rows="7" maxlength="4000" placeholder="Адрес, условия акции, меню, часы работы…"></textarea></label>
      <label class="field"><span>Картинка</span><input class="input" type="file" name="image" accept="image/*"></label>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <label class="field" style="flex:2;min-width:220px"><span>Ссылка</span><input class="input" name="link" maxlength="500" placeholder="https://…"></label>
        <label class="field" style="flex:1;min-width:140px"><span>Текст кнопки</span><input class="input" name="button" maxlength="40" value="Перейти"></label>
      </div>
      <label class="field"><span>Рекламодатель и erid (необязательно)</span><input class="input" name="advertiser" maxlength="300" placeholder="ООО «Зерно», ИНН …, erid: …"></label>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <label class="field" style="flex:1"><span>Показывать с</span><input class="input" type="date" name="starts"></label>
        <label class="field" style="flex:1"><span>по (не включая)</span><input class="input" type="date" name="ends"></label>
      </div>
      <p class="muted small">Даты необязательны: без них карточка показывается, пока включена.</p>
      <button class="btn">Добавить рекламу</button>
    </form>
    <h2 style="margin-top:36px">Кампании</h2>
    <div class="ad-list"><p class="muted">Загрузка…</p></div>`;
  $("[data-ad-form]", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData();
    for (const k of ["title", "text", "details", "link", "button", "advertiser", "starts", "ends"]) fd.append(k, f[k].value);
    if (f.image.files[0]) fd.append("image", f.image.files[0]);
    try {
      await api.post("/api/admin/feed-ads", fd);
      toast("Реклама добавлена в ленту");
      f.reset();
      loadFeedAds();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  loadFeedAds();
}

async function loadFeedAds() {
  const box = $(".ad-list", view);
  if (!box) return;
  let list;
  try { list = await api.get("/api/admin/feed-ads"); } catch (ex) { box.innerHTML = `<p class="error-text">${esc(ex.message)}</p>`; return; }
  if (!list.length) { box.innerHTML = '<p class="muted">Рекламы пока нет.</p>'; return; }
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString("ru-RU") : "");
  box.innerHTML = list.map((a) => `<div class="bc-item" data-id="${a.id}">
      ${a.image_url ? `<img src="${esc(a.image_url)}" alt="">` : ""}
      <div class="bc-body">
        <b>${esc(a.title)}</b> ${a.active ? '<span class="tag ok">показывается</span>' : '<span class="tag">выключена</span>'}
        <p class="muted small">${[a.advertiser ? esc(a.advertiser) : "", a.starts_at || a.ends_at ? `${day(a.starts_at) || "сейчас"} — ${day(a.ends_at) || "без срока"}` : "без срока",
          a.link ? `<a href="${esc(a.link)}" target="_blank" rel="noopener">${esc(a.link)}</a>` : "без ссылки"].filter(Boolean).join(" · ")}</p>
        <div class="kpis small-kpis">
          <div><b>${a.views}</b><span>Показов</span></div>
          <div><b>${a.opens}</b><span>Раскрытий</span></div>
          <div><b>${a.clicks}</b><span>Переходов</span></div>
          <div><b>${a.views ? ((100 * a.clicks) / a.views).toFixed(1) : "0"}%</b><span>CTR</span></div>
        </div>
        <details class="ad-edit" style="margin:8px 0"><summary class="btn quiet" style="display:inline-flex;cursor:pointer;list-style:none">Изменить текст</summary>
          <form class="stack" style="margin-top:10px" data-text-form>
            <label class="field"><span>Заголовок</span><input class="input" name="title" maxlength="120" required value="${esc(a.title)}"></label>
            <label class="field"><span>Короткий текст (на карточке в ленте)</span><textarea class="input" name="text" rows="3" maxlength="600">${esc(a.text || "")}</textarea></label>
            <label class="field"><span>Подробный текст (по нажатию на рекламу)</span><textarea class="input" name="details" rows="7" maxlength="4000">${esc(a.details || "")}</textarea></label>
            <label class="field"><span>Рекламодатель и erid</span><input class="input" name="advertiser" maxlength="300" value="${esc(a.advertiser || "")}"></label>
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <label class="field" style="flex:1"><span>Показывать с</span><input class="input" type="date" name="starts" value="${esc((a.starts_at || "").slice(0, 10))}"></label>
              <label class="field" style="flex:1"><span>по (не включая)</span><input class="input" type="date" name="ends" value="${esc((a.ends_at || "").slice(0, 10))}"></label>
            </div>
            <div class="row" style="gap:8px"><button class="btn">Сохранить текст</button></div>
            <p class="muted small">Изменения сразу увидят все в ленте. Статистика показов и переходов сохранится.</p>
          </form>
        </details>
        <form class="row" style="gap:8px;flex-wrap:wrap;margin:8px 0" data-link-form>
          <input class="input" name="link" maxlength="500" placeholder="Ссылка: https://t.me/…" value="${esc(a.link || "")}" style="flex:2;min-width:200px">
          <input class="input" name="button" maxlength="40" placeholder="Текст кнопки" value="${esc(a.button === "Подробнее" ? "Перейти" : a.button || "Перейти")}" style="flex:1;min-width:120px">
          <button class="btn quiet">Сохранить ссылку</button>
        </form>
        <div class="row" style="gap:8px;flex-wrap:wrap;margin:0 0 8px;align-items:center">
          <label class="btn quiet" style="cursor:pointer">${a.image_url ? "Заменить картинку" : "Добавить картинку"}<input type="file" accept="image/*" data-ad-img hidden></label>
          ${a.image_url ? '<button class="btn quiet" data-ad-img-del>Убрать картинку</button>' : ""}
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button class="btn quiet" data-toggle>${a.active ? "Выключить" : "Включить"}</button>
          <button class="btn danger" data-del>Удалить</button>
        </div>
      </div></div>`).join("");
  $$(".bc-item", box).forEach((el) => {
    const a = list.find((x) => x.id === Number(el.dataset.id));
    $("[data-ad-img]", el).onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const fd = new FormData();
      fd.append("image", file);
      try { await api.post(`/api/admin/feed-ads/${a.id}/image`, fd); toast("Картинка обновлена"); loadFeedAds(); } catch (ex) { toast(ex.message, { error: true }); }
    };
    $("[data-ad-img-del]", el)?.addEventListener("click", async () => {
      const fd = new FormData();
      fd.append("remove", "true");
      try { await api.post(`/api/admin/feed-ads/${a.id}/image`, fd); toast("Картинка убрана"); loadFeedAds(); } catch (ex) { toast(ex.message, { error: true }); }
    });
    $("[data-text-form]", el).onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      const body = {};
      for (const k of ["title", "text", "details", "advertiser", "starts", "ends"]) body[k] = f[k].value;
      try { await api.post(`/api/admin/feed-ads/${a.id}/text`, body); toast("Текст рекламы обновлён"); loadFeedAds(); } catch (ex) { toast(ex.message, { error: true }); }
    };
    $("[data-link-form]", el).onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        await api.post(`/api/admin/feed-ads/${a.id}/link`, { link: f.link.value, button: f.button.value });
        toast("Ссылка сохранена — кнопка «Перейти» ведёт на неё");
        loadFeedAds();
      } catch (ex) { toast(ex.message, { error: true }); }
    };
    $("[data-toggle]", el).onclick = async () => {
      try { await api.post(`/api/admin/feed-ads/${a.id}/active`, { active: !a.active }); loadFeedAds(); } catch (ex) { toast(ex.message, { error: true }); }
    };
    $("[data-del]", el).onclick = async () => {
      if (!(await confirmDialog(`Удалить рекламу «${a.title}»? Статистика показов тоже удалится.`, "Удалить"))) return;
      try { await api.del(`/api/admin/feed-ads/${a.id}`); loadFeedAds(); } catch (ex) { toast(ex.message, { error: true }); }
    };
  });
}

// Сообщество COFI в Telegram: карточка с одной кнопкой «Открыть COFI» (видна в плашке закрепа)
async function loadCommunity() {
  const form = $("form", view);
  if (!form || $("[data-community]", view)) return;
  const box = h(`<section class="stack" data-community style="max-width:560px;margin:0 0 28px">
    <h2 style="margin:0">Сообщество в Telegram</h2><p class="muted small">Загрузка…</p></section>`);
  form.before(box);
  let c;
  try { c = await api.get("/api/admin/community"); } catch { box.remove(); return; }
  if (!c.chat_id) {
    box.innerHTML = `<h2 style="margin:0">Сообщество в Telegram</h2>
      <p class="muted small">Не настроено. Добавьте бота в группу-сообщество, напишите в нужной теме <code>/chatid</code> (бот ответит администратору),
      впишите в <code>/opt/cofi/.env</code> строки <code>TELEGRAM_COMMUNITY_CHAT_ID=…</code> и <code>TELEGRAM_COMMUNITY_TOPIC_ID=…</code> и перезапустите сервер.</p>`;
    return;
  }
  box.innerHTML = `<h2 style="margin:0">Сообщество в Telegram</h2>
    <p class="muted small">Группа ${esc(c.chat_id)}${c.topic_id ? `, тема ${esc(c.topic_id)}` : ""}. В теме участники могут написать <code>/cofi</code> —
    бот пришлёт карточку с кнопкой «Открыть COFI» (не чаще раза в 5 минут). Кнопка одна — поэтому она видна прямо в плашке закрепа.</p>
    <div class="row" style="gap:8px;flex-wrap:wrap">
      <button class="btn" data-post>Опубликовать карточку</button>
      <button class="btn quiet" data-post-pin>Опубликовать и закрепить</button>
    </div>`;
  const post = async (pin) => {
    try { await api.post("/api/admin/community/post", { pin }); toast(pin ? "Карточка опубликована и закреплена" : "Карточка опубликована"); }
    catch (ex) { toast(ex.message, { error: true }); }
  };
  $("[data-post]", box).onclick = () => post(false);
  $("[data-post-pin]", box).onclick = () => post(true);
}


// ---------- Блокировки ----------
const when = (iso) => (iso ? new Date(iso).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");

async function blocks() {
  view.innerHTML = `<h1>Блокировки</h1>
    <p class="muted">Заблокированный аккаунт выходит со всех устройств и не может войти снова, его анкета пропадает из ленты.
      Заблокированный адрес не получает от сервера ничего — ни сайта, ни мини-приложения.
      Сторож блокирует сам: адрес — на сутки за сканирование и атаки, аккаунт — до вашего решения. Обо всём бот сразу пишет администрации.</p>
    <div class="blocks-forms">
      <form class="bl-form" data-user-form>
        <h3>Заблокировать аккаунт</h3>
        <label class="field"><span>Номер анкеты, почта или @username</span><input class="input" name="query" required maxlength="200" placeholder="#123, mail@example.com или @name"></label>
        <label class="field"><span>Причина (видит только администрация)</span><input class="input" name="reason" maxlength="300" placeholder="Например: спам, оскорбления"></label>
        <button class="btn danger">Заблокировать</button>
      </form>
      <form class="bl-form" data-ip-form>
        <h3>Заблокировать адрес</h3>
        <label class="field"><span>IP-адрес</span><input class="input" name="ip" required maxlength="64" placeholder="1.2.3.4"></label>
        <label class="field"><span>Причина</span><input class="input" name="reason" maxlength="300" placeholder="Например: подбор паролей"></label>
        <label class="field"><span>Срок</span><select class="input" name="hours">
          <option value="24">Сутки</option><option value="168">Неделя</option><option value="720">Месяц</option><option value="">Навсегда</option></select></label>
        <button class="btn danger">Заблокировать</button>
      </form>
    </div>
    <div data-blocks><p class="muted">Загрузка…</p></div>`;
  $("[data-user-form]", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api.post("/api/admin/blocks/user", { query: f.query.value, reason: f.reason.value });
      toast("Аккаунт заблокирован"); f.reset(); loadBlocks();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  $("[data-ip-form]", view).onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api.post("/api/admin/blocks/ip", { ip: f.ip.value, reason: f.reason.value, hours: f.hours.value ? Number(f.hours.value) : null });
      toast("Адрес заблокирован"); f.reset(); loadBlocks();
    } catch (ex) { toast(ex.message, { error: true }); }
  };
  loadBlocks();
}

async function loadBlocks() {
  const box = $("[data-blocks]", view);
  if (!box) return;
  let d;
  try { d = await api.get("/api/admin/blocks"); } catch (ex) { box.innerHTML = `<p class="error-text">${esc(ex.message)}</p>`; return; }
  const userRows = d.users.map((u) => `<tr data-uid="${u.id}">
      <td>${u.photo_url ? `<img src="${esc(u.photo_url)}" alt="">` : ""}</td>
      <td><b>${esc(u.name || "Без имени")}</b> <span class="muted small">#${u.id}</span><br>
        <span class="muted small">${esc([u.email, u.telegram_username ? "@" + u.telegram_username : ""].filter(Boolean).join(" · "))}</span></td>
      <td>${u.auto ? '<span class="tag warn">Сторож</span>' : '<span class="tag">Администратор</span>'} ${esc(u.reason)}</td>
      <td class="muted small">${when(u.banned_at)}</td>
      <td><button class="btn quiet" data-unban-user="${u.id}">Разблокировать</button></td></tr>`).join("");
  const ipRows = d.ips.map((r) => `<tr>
      <td><code>${esc(r.ip)}</code></td>
      <td>${r.auto ? '<span class="tag warn">Сторож</span>' : '<span class="tag">Администратор</span>'} ${esc(r.reason)}</td>
      <td class="muted small">${when(r.created_at)}</td>
      <td class="small">${r.active ? (r.until ? `до ${when(r.until)}` : "навсегда") : '<span class="muted">срок истёк</span>'}</td>
      <td><button class="btn quiet" data-unban-ip="${r.id}">Разблокировать</button></td></tr>`).join("");
  const evRows = d.events.map((e) => `<tr>
      <td class="muted small">${when(e.at)}</td><td>${esc(e.kind)}</td><td><code>${esc(e.ip)}</code></td>
      <td class="small">${e.user_id ? `#${e.user_id} ` : ""}${esc(e.detail)}</td>
      <td>${e.ip ? `<button class="btn quiet" data-ban-ip="${esc(e.ip)}">Заблокировать адрес</button>` : ""}</td></tr>`).join("");
  box.innerHTML = `${d.guard ? "" : '<p class="error-text">Сторож выключен (GUARD=0): автоматических блокировок нет.</p>'}
    <h2 style="margin-top:32px">Аккаунты <span class="muted small">${d.users.length}</span></h2>
    ${d.users.length ? `<table class="grid bl-table"><thead><tr><th></th><th>Кто</th><th>Причина</th><th>Когда</th><th></th></tr></thead><tbody>${userRows}</tbody></table>` : '<p class="muted">Заблокированных аккаунтов нет.</p>'}
    <h2 style="margin-top:32px">Адреса <span class="muted small">${d.ips.length}</span></h2>
    ${d.ips.length ? `<table class="grid bl-table"><thead><tr><th>Адрес</th><th>Причина</th><th>Когда</th><th>Срок</th><th></th></tr></thead><tbody>${ipRows}</tbody></table>` : '<p class="muted">Заблокированных адресов нет.</p>'}
    <h2 style="margin-top:32px">Подозрительные события <span class="muted small">последние ${d.events.length}, с момента перезапуска сервера</span></h2>
    ${d.events.length ? `<table class="grid bl-table"><thead><tr><th>Когда</th><th>Что</th><th>Адрес</th><th>Подробности</th><th></th></tr></thead><tbody>${evRows}</tbody></table>` : '<p class="muted">Пока тихо.</p>'}`;
  $$("[data-unban-user]", box).forEach((b) => (b.onclick = async (e) => {
    e.stopPropagation();
    try { await api.post(`/api/admin/users/${b.dataset.unbanUser}/ban`, { banned: false }); toast("Аккаунт разблокирован"); loadBlocks(); } catch (ex) { toast(ex.message, { error: true }); }
  }));
  $$("tr[data-uid]", box).forEach((r) => (r.onclick = () => openUser(Number(r.dataset.uid))));
  $$("[data-unban-ip]", box).forEach((b) => (b.onclick = async () => {
    try { await api.del(`/api/admin/blocks/ip/${b.dataset.unbanIp}`); toast("Адрес разблокирован"); loadBlocks(); } catch (ex) { toast(ex.message, { error: true }); }
  }));
  $$("[data-ban-ip]", box).forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog(`Заблокировать адрес ${b.dataset.banIp} на сутки?`, "Заблокировать"))) return;
    try { await api.post("/api/admin/blocks/ip", { ip: b.dataset.banIp, reason: "заблокирован администратором по журналу", hours: 24 }); toast("Адрес заблокирован"); loadBlocks(); } catch (ex) { toast(ex.message, { error: true }); }
  }));
}
