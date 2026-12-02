// Стикеры с маскотом Кофиком: картинки static/img/kofik/<набор>-<номер>.webp, в сообщении — «kofik:<набор>-<номер>»
export const KOFIK_PACKS = [
  { id: "base", title: "Кофик", icon: 5 },
  { id: "love", title: "Влюблён", icon: 2 },
  { id: "mood", title: "Настроение", icon: 9 },
  { id: "vietnam", title: "Вьетнам", icon: 1 },
];
export const KOFIK_SIZE = 9;
export const kofikUrl = (code) => `/static/img/kofik/${code.replace(/^kofik:/, "")}.webp`;
export const isKofik = (text) => /^kofik:[a-z]+-\d+$/.test(text || "");

// Реакции на сообщения — маленькие Кофики (static/img/kofik/r-<номер>.webp)
export const REACTIONS = [
  { id: "love", title: "Люблю", img: 1 },
  { id: "lol", title: "Смешно", img: 2 },
  { id: "wow", title: "Ого", img: 3 },
  { id: "sad", title: "Грустно", img: 4 },
  { id: "fire", title: "Огонь", img: 5 },
  { id: "like", title: "Класс", img: 6 },
];
export const reactionUrl = (id) => `/static/img/kofik/r-${(REACTIONS.find((r) => r.id === id) || REACTIONS[0]).img}.webp`;

// Стикерпаки: эмодзи в «вырубке» — белом контуре, как у бумажных наклеек
export const PACKS = {
  "Флирт": ["😍", "🥰", "😘", "💘", "💋", "🔥", "😏", "🌹", "💌", "🫦", "🍷", "✨"],
  "Эмоции": ["😂", "🤪", "🙈", "🥳", "😎", "🤯", "😭", "🥺", "😴", "🤔", "🫠", "👀"],
  "Звери": ["🐱", "🐶", "🦊", "🐼", "🐸", "🦄", "🐙", "🐨", "🐧", "🦥", "🐝", "🦋"],
  "Компания": ["🍻", "🎉", "⚽", "🎮", "🎸", "🏕️", "🍕", "🎬", "🛹", "🎲", "☕", "🚲"],
};
