"use strict";

const app = document.getElementById("app");
const dashboardTab = document.getElementById("dashboard-tab");
const caseFilesTab = document.getElementById("case-files");
const targetsTab = document.getElementById("test-targets");
const settingsToggle = document.getElementById("settings-toggle");
const settings = document.getElementById("settings");
const languageButtons = settings.querySelectorAll("[data-lang]");
const themeButtons = [...settings.querySelectorAll("[data-theme]")];
const settingsDesktop = document.getElementById("settings-desktop");
const settingsDesktopHeading = document.getElementById("settings-desktop-heading");
const settingsAutostart = document.getElementById("settings-autostart");
const settingsAutostartLabel = document.getElementById("settings-autostart-label");
const settingsAutostartError = document.getElementById("settings-autostart-error");
const copyStatus = el("p", "copy-status");
copyStatus.setAttribute("role", "status");
document.body.append(copyStatus);
let copying = false;
let copyTimeout;
const storedTheme = readPreference("alibai-theme");
let theme = themeButtons.some((button) => button.dataset.theme === storedTheme) ? storedTheme : "System";
const url = new URL(location.href);
const demoRunsUrl = document.documentElement.dataset.runsUrl;
const desktopInvoke = !demoRunsUrl && typeof window.__TAURI__?.core?.invoke === "function"
  ? window.__TAURI__.core.invoke.bind(window.__TAURI__.core)
  : null;
const desktopListen = !demoRunsUrl && typeof window.__TAURI__?.event?.listen === "function"
  ? window.__TAURI__.event.listen.bind(window.__TAURI__.event)
  : null;
let autostartEnabled = false;
let autostartPending = false;
let autostartRequest = 0;
let autostartFailed = false;
const DOWNLOAD_TOAST_TIMEOUT_MS = 7000;
const GENERAL_TOAST_TIMEOUT_MS = 3500;
const EXPORT_BAR_SUCCESS_TIMEOUT_MS = 6000;
const reducedMotionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
let activeToast = null;
let activeToastTimer = null;
let activeToastRemaining = 0;
let activeToastStartedAt = 0;
let activeToastPausedByPointer = false;
let activeToastPausedByFocus = false;
let activeToastState = null;
let toastDock = null;
let activeExportBarHandler = null;
let cleanupCurrentView = null;
const storageUsage = demoRunsUrl ? null : el("p", "settings-section settings-usage");
let usage;
let usageRequest = 0;
if (storageUsage) {
  storageUsage.setAttribute("role", "status");
  settings.append(storageUsage);
}
let locale = resolveLocale(url.searchParams.get("lang"), readPreference("alibai-lang"), navigator.languages);
let formats;
let files;
let demoFiles;
let timeline;
let groupEvidence;
let groupColumn;
let viewportWidth;
let loadFailed = false;
let query = "";
let filter = "all";
let selectedProject = null;
let projectInitialized = false;
let refreshView;
let activeComments;
let currentCaseId = null;
let lastOpenedListRunId = null;
let captureListState = null;
const selections = new Map();
const preservedExportBarStates = new Map();
const exhibitGroups = { width: "screenWidth", device: "deviceLabel", os: "osLabel" };

const verdicts = { pass: "holdsVerdict", fail: "brokenVerdict", info: "informational", skip: "skip" };
const t = (key, values) => translate(locale, key, values);
const sameData = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const RUNS_TABLE_NARROW_MAX_WIDTH = 820;
const RUNS_COL_STORAGE_KEY = "alibai-runs-columns";
const RUNS_COL_MIN_TITLE = 170;
const RUNS_COL_MIN_BRANCH = 188;
const RUNS_COL_SELECT_W = 48;
const RUNS_COL_EXHIBITS_W = 112;
const RUNS_COL_STARTED_W = 134;
const RUNS_COL_VERDICT_W = 112;
const RUNS_COL_DEFAULT_TITLE_RATIO = 0.54;
const GIT_BRANCH_ICON_PATH = "M230,64a30,30,0,1,0-36,29.4V112a10,10,0,0,1-10,10H96a21.84,21.84,0,0,0-10,2.42v-31a30,30,0,1,0-12,0v69.2a30,30,0,1,0,12,0V144a10,10,0,0,1,10-10h88a22,22,0,0,0,22-22V93.4A30.05,30.05,0,0,0,230,64ZM62,64A18,18,0,1,1,80,82,18,18,0,0,1,62,64ZM98,192a18,18,0,1,1-18-18A18,18,0,0,1,98,192ZM200,82a18,18,0,1,1,18-18A18,18,0,0,1,200,82Z";

let savedRunsColumns = parseRunsColumns(readPreference(RUNS_COL_STORAGE_KEY));
let applyRunsColumnsNow = null;

function readPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch { /* The current page still works. */ }
}

function removePreference(key) {
  try { localStorage.removeItem(key); } catch { /* The current page still works. */ }
}

function parseRunsColumns(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== "object") return null;
  const title = Number(obj.title);
  const branch = Number(obj.branch);
  if (!Number.isFinite(title) || !Number.isFinite(branch)) return null;
  const roundedTitle = Math.round(title);
  const roundedBranch = Math.round(branch);
  if (roundedTitle < 100 || roundedTitle > 2400 || roundedBranch < 100 || roundedBranch > 2400) return null;
  return { title: roundedTitle, branch: roundedBranch };
}

function persistRunsColumns(nextCols, { syncDesktop = true } = {}) {
  savedRunsColumns = nextCols ? parseRunsColumns(nextCols) : null;
  if (savedRunsColumns) savePreference(RUNS_COL_STORAGE_KEY, JSON.stringify(savedRunsColumns));
  else removePreference(RUNS_COL_STORAGE_KEY);
  if (syncDesktop && desktopInvoke) {
    desktopInvoke("set_runs_table_columns", { columns: savedRunsColumns }).catch(() => {});
  }
}

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function heading(text) {
  const node = el("h1", "", text);
  node.tabIndex = -1;
  return node;
}

const badgeIconPaths = {
  pass: "M3.5 6.2 5.2 7.9 8.6 4.2",
  fail: "M4.1 4.1 7.9 7.9M7.9 4.1 4.1 7.9",
  skip: "M3.8 6h4.4",
};

function badgeIcon(result) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const circle = document.createElementNS(namespace, "circle");
  circle.setAttribute("cx", "6");
  circle.setAttribute("cy", "6");
  circle.setAttribute("r", "5");
  circle.setAttribute("fill", "currentColor");
  circle.setAttribute("fill-opacity", "0.16");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", badgeIconPaths[result] ?? badgeIconPaths.skip);
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(circle, path);
  return svg;
}

function badge(result, key) {
  const tone = result === "pass" || result === "fail" || result === "skip" ? result : `${result} skip`;
  return el("span", `badge ${tone}`, badgeIcon(result), t(key));
}

function link(text, href, className) {
  const node = el("a", className, text);
  node.href = href;
  return node;
}

function icon(path) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const stroke = document.createElementNS(namespace, "path");
  stroke.setAttribute("d", path);
  svg.append(stroke);
  return svg;
}

function emptyCheckboxIcon() {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const box = document.createElementNS(namespace, "rect");
  box.setAttribute("x", "2.25");
  box.setAttribute("y", "2.25");
  box.setAttribute("width", "11.5");
  box.setAttribute("height", "11.5");
  box.setAttribute("rx", "2.75");
  svg.append(box);
  return svg;
}

const deviceIconPaths = {
  desktop: "M3 4h18v13H3zM8 21h8m-4-4v4",
  phone: "M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm4 17h2",
  tablet: "M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm7 15h2",
};

function platformIcon(web) {
  return icon(web ? deviceIconPaths.desktop : deviceIconPaths.phone);
}

function targetIconKind(web, hint) {
  const formFactor = typeof hint === "object" && hint ? hint.formFactor : undefined;
  if (!web) return formFactor === "tablet" ? "tablet" : "phone";
  if (formFactor === "small-phone" || formFactor === "large-phone") return "phone";
  if (formFactor === "tablet" || formFactor === "foldable") return "tablet";
  const rawWidth = typeof hint === "object" && hint
    ? (hint.target?.[0] === "width" ? hint.target[1] : viewportWidth(hint.viewport))
    : typeof hint === "string" ? viewportWidth(hint) : undefined;
  const width = rawWidth ? Number(rawWidth) : undefined;
  if (width !== undefined && width < 600) return "phone";
  if (width !== undefined && width < 1024) return "tablet";
  if (formFactor === "desktop") return "desktop";
  return "desktop";
}

function targetIcon(web, hint) {
  const kind = targetIconKind(web, hint);
  const svg = icon(deviceIconPaths[kind]);
  svg.dataset.icon = kind;
  return svg;
}

function platformLabel(platform) {
  const web = platform === "web";
  const label = web ? t("webPlatform") : t("appPlatform");
  const os = { ios: "iOS", android: "Android", flutter: "Flutter" }[platform];
  return os ? `${label} · ${os}` : label;
}

function platformOutlineGlyph(web) {
  const glyph = el("i", `platform-glyph ${web ? "browser" : "phone"}`);
  glyph.setAttribute("aria-hidden", "true");
  return glyph;
}

function runsPlatformIcon(platform) {
  const web = platform === "web";
  const label = platformLabel(platform);
  const node = el("span", `run-platform ${web ? "web" : "app"}`, platformOutlineGlyph(web));
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", label);
  node.title = label;
  node.dataset.platform = platform ?? "app";
  node.dataset.platformKind = web ? "web" : "app";
  return node;
}

function emptyStateMascot() {
  const ns = "http://www.w3.org/2000/svg";
  const node = (tag, attrs) => {
    const elNode = document.createElementNS(ns, tag);
    for (const [key, val] of Object.entries(attrs)) elNode.setAttribute(key, String(val));
    return elNode;
  };
  const svg = node("svg", {
    viewBox: "0 0 160 160",
    width: "160",
    height: "160",
    "aria-hidden": "true",
    focusable: "false",
  });
  const eyes = node("g", { class: "al-mascot-eyes" });
  eyes.append(
    node("ellipse", { cx: 68, cy: 80, rx: 4.2, ry: 5.6, class: "al-mascot-ink" }),
    node("ellipse", { cx: 92, cy: 80, rx: 4.2, ry: 5.6, class: "al-mascot-ink" }),
    node("circle", { cx: 69.6, cy: 78, r: 1.5, fill: "#fff" }),
    node("circle", { cx: 93.6, cy: 78, r: 1.5, fill: "#fff" }),
  );
  svg.append(
    node("ellipse", { cx: 80, cy: 148, rx: 40, ry: 5, class: "al-mascot-shadow" }),
    node("ellipse", { cx: 66, cy: 141, rx: 10, ry: 6.5, class: "al-mascot-body" }),
    node("ellipse", { cx: 94, cy: 141, rx: 10, ry: 6.5, class: "al-mascot-body" }),
    node("ellipse", { cx: 80, cy: 88, rx: 46, ry: 49, class: "al-mascot-body" }),
    node("ellipse", { cx: 60, cy: 62, rx: 13, ry: 7, transform: "rotate(-28 60 62)", fill: "#fff", opacity: ".24" }),
    node("polyline", { points: "69,30 77,38 92,22", fill: "none", class: "al-mascot-body-stroke", "stroke-width": 6, "stroke-linecap": "round", "stroke-linejoin": "round" }),
    eyes,
    node("ellipse", { cx: 57, cy: 92, rx: 6.5, ry: 3.8, class: "al-mascot-cheek", opacity: ".55" }),
    node("ellipse", { cx: 103, cy: 92, rx: 6.5, ry: 3.8, class: "al-mascot-cheek", opacity: ".55" }),
    node("path", { d: "M75.5 90.5q4.5 4.5 9 0", fill: "none", class: "al-mascot-ink-stroke", "stroke-width": 2.4, "stroke-linecap": "round" }),
    node("path", { d: "M50 104a5 5 0 0 1 5-5h14l4 4h32a5 5 0 0 1 5 5v30H50z", class: "al-mascot-paper-back" }),
    node("rect", { x: 46, y: 108, width: 68, height: 34, rx: 5, class: "al-mascot-paper" }),
    node("rect", { x: 56, y: 118, width: 22, height: 3.4, rx: 1.7, class: "al-mascot-paper-line" }),
    node("circle", { cx: 47, cy: 123, r: 6.5, class: "al-mascot-body" }),
    node("circle", { cx: 113, cy: 123, r: 6.5, class: "al-mascot-body" }),
  );
  return el("div", "empty-mascot", svg);
}

function gitBranchIcon() {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("class", "branch-glyph");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", GIT_BRANCH_ICON_PATH);
  svg.append(path);
  return svg;
}

function splitMiddleEllipsis(text) {
  if (!text || text.length < 16) return [text ?? "", ""];
  const maxTail = Math.min(10, Math.floor(text.length * 0.4));
  const minTail = 4;
  let splitAt = -1;
  for (let index = text.length - minTail; index >= text.length - maxTail; index--) {
    const ch = text[index];
    if (ch === "-" || ch === "_" || ch === "/" || ch === ".") {
      splitAt = index;
      break;
    }
  }
  if (splitAt === -1 || splitAt < 6) {
    splitAt = text.length - Math.min(7, maxTail);
  }
  return [text.slice(0, splitAt), text.slice(splitAt)];
}

function setMiddleEllipsis(element, text) {
  const [start, end] = splitMiddleEllipsis(text);
  const head = el("span", "name-start", start);
  element.replaceChildren(head);
  if (end) element.append(el("span", "name-end", end));
  return element;
}

function platformBadge(platform) {
  const web = platform === "web";
  return el("span", `platform-badge ${web ? "web" : "app"}`, platformIcon(web), platformLabel(platform));
}

function evidenceTargetLabel(platform, item) {
  if (platform !== "web") return [item.device, item.os].filter(Boolean).join(" · ");
  const width = viewportWidth(item.viewport);
  return width ? t("widthPx", { width }) : item.viewport ?? "";
}

function caseTargetLabels(platform, items) {
  return [...new Set(items.map((item) => evidenceTargetLabel(platform, item)).filter(Boolean))];
}

function targetChip(web, label, hint) {
  const iconHint = hint ?? (typeof label === "string" ? label : label?.textContent);
  return el("span", "exhibit-target", targetIcon(web, iconHint), label);
}

function iconControl(control, label, path) {
  control.append(icon(path));
  control.setAttribute("aria-label", label);
  control.title = label;
  return control;
}

function timestamp(value, compact = false) {
  if (!value) return el("span", "muted", t("notRecorded"));
  const node = el("time", "mono", (compact ? formats.compact : formats.timestamp).format(new Date(value)));
  node.title = value;
  node.dateTime = value;
  return node;
}

function pad2(number) {
  return String(number).padStart(2, "0");
}

function formatRunsStarted(value, now = new Date()) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const sec = pad2(date.getSeconds());
  const text = year === now.getFullYear()
    ? `${mm}/${dd} ${hh}:${min}`
    : `${pad2(year % 100)}/${mm}/${dd} ${hh}:${min}`;
  const precise = `${year}-${mm}-${dd} ${hh}:${min}:${sec}`;
  return { text, precise };
}

function runsStartedTimestamp(value) {
  const formatted = formatRunsStarted(value);
  if (!formatted) return el("span", "muted", t("notRecorded"));
  const node = el("time", "mono run-started-time", formatted.text);
  node.dateTime = value;
  node.title = formatted.precise;
  node.setAttribute("aria-label", formatted.precise);
  return node;
}

function branchChip(value) {
  const chip = el("span", "branch", value ?? "—");
  if (value) chip.title = value;
  return chip;
}

function applyTheme() {
  document.documentElement.dataset.theme = theme.toLowerCase();
  for (const button of themeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.theme === theme));
  }
  window.AlibaiDesktopUI?.syncExternal?.();
  window.AlibaiDashboard?.syncTheme?.();
}

settings.addEventListener("beforetoggle", ({ newState }) => {
  settingsToggle.setAttribute("aria-expanded", String(newState === "open"));
  if (newState === "open" && storageUsage) refreshStorageUsage();
  if (newState === "open" && desktopInvoke) refreshAutostart();
});

function renderDesktopSettings() {
  if (!settingsDesktop || !settingsAutostart) return;
  settingsDesktop.hidden = !desktopInvoke;
  if (!desktopInvoke) return;
  settingsAutostart.setAttribute("aria-checked", String(autostartEnabled));
  settingsAutostart.disabled = autostartPending;
  if (settingsAutostartError) {
    settingsAutostartError.hidden = !autostartFailed;
    settingsAutostartError.textContent = autostartFailed ? t("autostartError") : "";
  }
  window.AlibaiDesktopUI?.syncExternal?.();
}

async function refreshAutostart() {
  if (!desktopInvoke) return;
  const request = ++autostartRequest;
  try {
    const enabled = await desktopInvoke("get_autostart_enabled");
    if (request !== autostartRequest) return;
    autostartEnabled = Boolean(enabled);
    autostartFailed = false;
  } catch {
    if (request !== autostartRequest) return;
    autostartFailed = true;
  }
  renderDesktopSettings();
}

if (desktopInvoke && settingsAutostart) {
  renderDesktopSettings();
  refreshAutostart();
  settingsAutostart.addEventListener("click", async () => {
    if (autostartPending) return;
    const request = ++autostartRequest;
    autostartPending = true;
    autostartFailed = false;
    renderDesktopSettings();
    try {
      const actual = await desktopInvoke("set_autostart_enabled", { enabled: !autostartEnabled });
      if (request === autostartRequest) {
        autostartEnabled = Boolean(actual);
        autostartFailed = false;
      }
    } catch {
      if (request === autostartRequest) autostartFailed = true;
    } finally {
      if (request === autostartRequest) {
        autostartPending = false;
        renderDesktopSettings();
      }
    }
  });
  if (desktopListen) {
    desktopListen("alibai://autostart-changed", ({ payload }) => {
      autostartEnabled = Boolean(payload);
      autostartFailed = false;
      renderDesktopSettings();
    }).catch(() => {});
  }
}

function showStorageUsage() {
  if (!storageUsage) return;
  if (!usage) {
    storageUsage.textContent = t(usage === null ? "usageUnavailable" : "usageLoading");
    return;
  }
  let size = usage.bytes;
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  storageUsage.textContent = t(usage.records === 1 ? "usageOne" : "usageMany", {
    count: formats.count.format(usage.records),
    size: `${formats.size.format(size)} ${units[unit]}`,
  });
}

async function refreshStorageUsage() {
  const request = ++usageRequest;
  const snapshot = await readSnapshot("./api/usage").catch(() => null);
  if (request !== usageRequest) return;
  usage = snapshot?.data ?? null;
  showStorageUsage();
}

for (const button of themeButtons) {
  button.addEventListener("click", () => {
    theme = button.dataset.theme;
    savePreference("alibai-theme", theme);
    applyTheme();
  });
}

function applyLocale() {
  const date = {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: "UTC",
  };
  formats = {
    compact: new Intl.DateTimeFormat(locale, date),
    time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: "UTC" }),
    timestamp: new Intl.DateTimeFormat(locale, { ...date, timeZoneName: "short" }),
    count: new Intl.NumberFormat(locale),
    size: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }),
    percent: new Intl.NumberFormat(locale, { style: "percent" }),
  };
  document.documentElement.lang = locale;
  document.querySelector(".logo").setAttribute("aria-label", t("homeLabel"));
  document.querySelector(".appbar nav").setAttribute("aria-label", t("viewerNavigation"));
  if (dashboardTab) {
    dashboardTab.textContent = t("dashboardTab");
    dashboardTab.hidden = !desktopInvoke;
  }
  caseFilesTab.textContent = t("caseFiles");
  caseFilesTab.setAttribute("href", desktopInvoke ? "#cases" : "#");
  document.getElementById("target-tab-label").textContent = t("testTargets");
  updateTargetTab();
  settingsToggle.setAttribute("aria-label", t("settings"));
  settingsToggle.title = t("settings");
  document.getElementById("settings-language").textContent = t("languageLabel");
  document.getElementById("settings-theme").textContent = t("theme");
  if (settingsDesktopHeading) settingsDesktopHeading.textContent = t("desktopSection");
  if (settingsAutostartLabel) settingsAutostartLabel.textContent = t("launchAtLogin");
  renderDesktopSettings();
  refreshDownloadToastLocale();
  showStorageUsage();
  const locked = isLanguageControlsLocked();
  for (const button of languageButtons) {
    button.setAttribute("aria-label", translate(button.dataset.lang, "languageName"));
    button.setAttribute("aria-pressed", String(button.dataset.lang === locale));
    button.disabled = locked;
    if (locked) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }
  for (const button of themeButtons) button.textContent = t(button.dataset.theme.toLowerCase());
  if (demoFiles) files = localizeDemoFiles(demoFiles);
  window.AlibaiDesktopUI?.syncExternal?.();
  render();
}

function localizeDemoFiles(data) {
  const runs = data.runs.map((run) => {
    const translations = data.runTranslations?.[run.id];
    const text = (value) => translations?.[value]?.[locale] ?? value;
    return {
      ...run,
      title: text(run.title),
      summary: text(run.summary),
      steps: run.steps.map((step) => ({ ...step, action: text(step.action), note: text(step.note) })),
    };
  });
  return { ...data, runs };
}

let languageSaveInFlight = false;
let desktopInitState = desktopInvoke && window.AlibaiDesktopUI ? "pending" : "none";
let desktopPersistedLocale = null;

function isLanguageControlsLocked() {
  return languageSaveInFlight || desktopInitState === "pending";
}

function parseSupportedUrlLang(searchParams) {
  const raw = searchParams.get("lang");
  if (!raw) return null;
  try {
    const parsed = new Intl.Locale(raw).language;
    return Object.hasOwn(messages, parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function syncUrlLang(nextLocale, { forceSet = false } = {}) {
  const current = new URL(location.href);
  if (!forceSet && !current.searchParams.has("lang")) return;
  if (current.searchParams.get("lang") === nextLocale) return;
  current.searchParams.set("lang", nextLocale);
  history.replaceState(history.state, "", current);
}

function isDesktopLocaleSynced(next) {
  if (next !== locale || next !== desktopPersistedLocale) return false;
  const currentUrlLang = parseSupportedUrlLang(new URL(location.href).searchParams);
  return !currentUrlLang || currentUrlLang === next;
}

function syncLanguageControlsBusy() {
  const locked = isLanguageControlsLocked();
  for (const button of languageButtons) {
    button.disabled = locked;
    if (locked) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }
  window.AlibaiDesktopUI?.setLanguageBusy?.(locked);
}

function settleDesktopInit(ready) {
  if (desktopInitState !== "pending") return;
  desktopInitState = ready ? "ready" : "failed";
  syncLanguageControlsBusy();
}

async function setViewerLocale(next, { updateUrl = false, persistDesktop = true } = {}) {
  if (!Object.hasOwn(messages, next)) return { ok: false, error: "Unsupported language." };
  if (languageSaveInFlight) return { ok: false, busy: true };
  if (persistDesktop && desktopInitState === "pending") {
    return { ok: false, busy: true };
  }
  const desktopPrefsActive = Boolean(
    persistDesktop && desktopInvoke && desktopInitState === "ready" && window.AlibaiDesktopUI?.isActive?.(),
  );
  if (desktopPrefsActive) {
    if (isDesktopLocaleSynced(next)) {
      syncUrlLang(locale, { forceSet: updateUrl });
      window.AlibaiDesktopUI?.clearLanguageError?.();
      return { ok: true };
    }
    const prevActive = document.activeElement;
    const prevLangButton = prevActive && [...languageButtons].includes(prevActive) ? prevActive : null;
    languageSaveInFlight = true;
    syncLanguageControlsBusy();
    let saved = false;
    let saveError = null;
    try {
      await desktopInvoke("set_desktop_language", { language: next });
      saved = true;
    } catch (err) {
      saveError = String(err?.message ?? err ?? "Failed to save language.");
    } finally {
      languageSaveInFlight = false;
      const locked = isLanguageControlsLocked();
      for (const button of languageButtons) {
        button.disabled = locked;
        if (locked) button.setAttribute("aria-busy", "true");
        else button.removeAttribute("aria-busy");
      }
    }
    if (!saved) {
      window.AlibaiDesktopUI?.setLanguageBusy?.(isLanguageControlsLocked());
      if (prevLangButton && prevLangButton.isConnected && document.activeElement === document.body) {
        prevLangButton.focus({ preventScroll: true });
      }
      return { ok: false, error: saveError };
    }
    desktopPersistedLocale = next;
    locale = next;
    savePreference("alibai-lang", locale);
    syncUrlLang(locale, { forceSet: updateUrl });
    window.AlibaiDesktopUI?.setLanguageBusy?.(isLanguageControlsLocked(), { skipRender: true, clearError: true });
    applyLocale();
    if (prevLangButton && prevLangButton.isConnected && document.activeElement === document.body) {
      prevLangButton.focus({ preventScroll: true });
    }
    return { ok: true };
  }
  locale = next;
  savePreference("alibai-lang", locale);
  if (updateUrl) {
    syncUrlLang(locale, { forceSet: true });
  }
  applyLocale();
  return { ok: true };
}

for (const button of languageButtons) {
  button.addEventListener("click", async () => {
    const result = await setViewerLocale(button.dataset.lang, { updateUrl: true, persistDesktop: true });
    if (result && !result.ok && !result.busy) {
      window.AlibaiDesktopUI?.reportLanguageError?.(result.error);
    }
  });
}
applyTheme();
applyLocale();
scanTestTargets();

function pathBasename(path) {
  if (!path) return "";
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}

function runWorktreeName(run) {
  return pathBasename(run.project?.worktree);
}

function projectDirectory(commonDir) {
  if (!commonDir) return "";
  const trimmed = commonDir.replace(/[\\/]+$/, "");
  if (pathBasename(trimmed) === ".git") {
    return trimmed.slice(0, -4).replace(/[\\/]+$/, "") || trimmed;
  }
  return trimmed;
}

function disambiguatedProjectPaths(projects) {
  const byName = new Map();
  for (const project of projects) {
    const list = byName.get(project.name) ?? [];
    list.push(project);
    byName.set(project.name, list);
  }
  const labels = new Map();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const dirs = group.map((project) => {
      const dir = projectDirectory(project.commonDir);
      return { key: project.key, dir, parts: dir.split(/[\\/]/).filter(Boolean) };
    });
    const maxDepth = Math.max(...dirs.map(({ parts }) => parts.length));
    let depth = 2;
    while (depth < maxDepth) {
      const suffixes = new Set(dirs.map(({ parts }) => parts.slice(-depth).join("/")));
      if (suffixes.size === dirs.length) break;
      depth++;
    }
    for (const { key, dir, parts } of dirs) {
      labels.set(key, parts.length <= depth ? dir : `…/${parts.slice(-depth).join("/")}`);
    }
  }
  return labels;
}

function hasProjectSelector() {
  if (demoRunsUrl || !files) return false;
  const projects = files.projects ?? [];
  const unassigned = files.unassignedCount ?? 0;
  return projects.length > 1 || (projects.length === 1 && unassigned > 0);
}

function syncProjectSelection() {
  if (demoRunsUrl || !files) {
    selectedProject = null;
    projectInitialized = true;
    return;
  }
  const projects = files.projects ?? [];
  const unassigned = files.unassignedCount ?? 0;
  if (!projectInitialized) {
    projectInitialized = true;
    selectedProject = files.defaultProject ?? null;
  }
  if (selectedProject === "__unassigned__") {
    if (unassigned === 0) selectedProject = null;
  } else if (selectedProject !== null) {
    const exists = projects.some(({ key }) => key === selectedProject);
    if (!exists && selectedProject !== files.defaultProject) selectedProject = null;
  }
  if (!hasProjectSelector()) {
    selectedProject = projects.length === 1 && unassigned === 0 ? projects[0].key : null;
  }
}

function projectRuns() {
  if (!files) return [];
  if (selectedProject === null) return files.runs;
  if (selectedProject === "__unassigned__") return files.runs.filter((run) => !run.project);
  return files.runs.filter((run) => run.project?.commonDir === selectedProject);
}

function visibleRuns() {
  const term = query.trim().toLowerCase();
  return projectRuns().filter((run) =>
    (filter === "all" || run.verdict === filter) &&
    [run.title, run.git.branch ?? "", runWorktreeName(run), run.project?.name ?? ""]
      .some((value) => value.toLowerCase().includes(term)));
}

async function requestRunDeletion(action, runs) {
  const results = [];
  // Keep each request within the server's JSON body limit.
  for (let offset = 0; offset < runs.length; offset += 250) {
    const batch = runs.slice(offset, offset + 250);
    try {
      const response = await fetch("./api/runs/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, runs: batch }),
      });
      let data = null;
      try { data = await response.json(); } catch { /* Non-JSON response */ }
      if (Array.isArray(data?.results)) {
        results.push(...data.results);
      } else {
        throw new Error(String(response.status));
      }
    } catch {
      results.push(...batch.map((run) => ({ id: typeof run === "string" ? run : run.id, error: "", code: "failed" })));
    }
  }
  return results;
}

async function requestPendingCleanup() {
  const response = await fetch("./api/runs/cleanup-pending", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

async function runPendingCleanupRetry(button) {
  if (button) {
    button.disabled = true;
    button.textContent = t("pendingLeftoverRetrying");
  }
  try {
    const cleanupResult = await requestPendingCleanup();
    await refreshRunsNow();
    if (cleanupResult.failed?.length || cleanupResult.pendingLeftovers?.length) {
      showToast({ message: t("pendingLeftoverFailed"), tone: "error", key: "pendingLeftoverFailed" });
    } else if (cleanupResult.restored?.length) {
      showToast({ message: t("pendingLeftoverRestored"), tone: "success", key: "pendingLeftoverRestored" });
    } else if (!cleanupResult.removed?.length && cleanupResult.skipped?.some((entry) => entry.reason === "still_referenced")) {
      showToast({ message: t("pendingLeftoverPreserved"), tone: "success", key: "pendingLeftoverPreserved" });
    } else {
      showToast({ message: t("pendingLeftoverCleaned"), tone: "success", key: "pendingLeftoverCleaned" });
    }
    return cleanupResult;
  } catch {
    showToast({ message: t("pendingLeftoverFailed"), tone: "error", key: "pendingLeftoverFailed" });
    return null;
  } finally {
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = t("pendingLeftoverRetry");
    }
  }
}

async function requestRunItemsDeletion(payload) {
  const response = await fetch("./api/runs/items/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await response.json(); } catch { /* Non-JSON error response */ }
  if (!response.ok) {
    const error = new Error(data?.error || String(response.status));
    error.status = response.status;
    error.code = data?.code || "failed";
    throw error;
  }
  return data;
}

function commitUpdatedRun(updatedRun) {
  if (!updatedRun || !files) return;
  runsRevision++;
  files = {
    ...files,
    runs: files.runs.map((item) => item.id === updatedRun.id ? updatedRun : item),
  };
  if (isPopoverOpen(settings)) refreshStorageUsage();
}

function commitDeletedRuns(ids) {
  if (!ids.length) return;
  const deleted = new Set(ids);
  runsRevision++;
  const remaining = files.runs.filter(({ id }) => !deleted.has(id));
  const counts = new Map();
  let unassignedCount = 0;
  for (const run of remaining) {
    if (!run.project) unassignedCount++;
    else counts.set(run.project.commonDir, (counts.get(run.project.commonDir) ?? 0) + 1);
  }
  const projects = files.projects
    ? files.projects
      .map((project) => ({ ...project, count: counts.get(project.commonDir) ?? 0 }))
      .filter((project) => project.count > 0 || project.commonDir === files.defaultProject)
    : undefined;
  files = {
    ...files,
    runs: remaining,
    ...(projects !== undefined ? { projects, unassignedCount, totalCount: remaining.length } : {}),
  };
  if (isPopoverOpen(settings)) refreshStorageUsage();
}

function runDeletionDialog(trigger, runs, finish) {
  const count = (value) => formats.count.format(value);
  const title = el("h2", "", t(runs.length === 1 ? "confirmOneRunCleanup" : "confirmManyRunsCleanup", { count: count(runs.length) }));
  const warning = el("p", "", t("countingRunComments"));
  warning.setAttribute("role", "status");
  const irreversible = el("strong", "run-delete-irreversible", t("runDeleteIrreversible"));
  const cancel = targetButton(t("cancel"), "comment-cancel", () => dialog.close());
  const remove = targetButton(t("deleteRunConfirm", { count: count(runs.length) }), "comment-submit danger run-delete-submit", deleteRecords);
  cancel.autofocus = true;
  remove.disabled = true;
  const names = runs.map(({ title }) => el("li", "", title));
  const errors = el("ul", "run-delete-errors");
  const dialog = el("dialog", "run-delete-confirm", title,
    el("div", "run-delete-body", el("ul", "run-delete-names", ...names), warning, irreversible, errors),
    el("footer", "comment-buttons", cancel, remove));
  title.id = "run-delete-title";
  warning.id = "run-delete-warning";
  dialog.setAttribute("aria-labelledby", title.id);
  dialog.setAttribute("aria-describedby", warning.id);
  dialog.addEventListener("cancel", (event) => {
    if (cancel.disabled) event.preventDefault();
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  trigger.focus({ preventScroll: true });
  showScreenshotDialog(trigger.closest(".run-cleanup"), dialog, trigger);

  let ready;
  let skipped;
  function showFailures(failures) {
    errors.replaceChildren(...failures.map(({ id, error }) => {
      const item = el("li", "", t("runDeleteFailed", { title: runs.find((run) => run.id === id).title }));
      if (error) item.title = error;
      return item;
    }));
  }
  requestRunDeletion("preview", runs.map(({ id }) => id)).then((previews) => {
    if (!dialog.open) return;
    ready = previews.filter((result) => !("error" in result));
    skipped = previews.filter((result) => "error" in result);
    showFailures(skipped);
    const comments = ready.reduce((sum, run) => sum + run.comments, 0);
    warning.textContent = ready.length ? t(ready.length === 1 ? "runDeleteOneContents" : "runDeleteManyContents", {
      count: count(ready.length),
      comments: t(comments === 1 ? "runDeleteOneComment" : "runDeleteManyComments", { count: count(comments) }),
    }) : t("runDeleteUnavailable");
    irreversible.hidden = !ready.length;
    remove.textContent = t("deleteRunConfirm", { count: count(ready.length || runs.length) });
    remove.disabled = !ready.length;
  });

  async function deleteRecords() {
    cancel.disabled = remove.disabled = true;
    const payload = ready.map(({ id, comments, revision }) => ({ id, comments, revision }));
    const results = await requestRunDeletion("delete", payload);
    const deleted = results.filter((result) => result.deleted).map(({ id }) => id);
    const failed = skipped.concat(results.filter((result) => "error" in result));
    finish(deleted, failed, runs);
    if (!failed.length) {
      dialog.close();
      return;
    }
    warning.textContent = [deleted.length ? t(deleted.length === 1 ? "oneRunDeleted" : "manyRunsDeleted", { count: count(deleted.length) }) : "",
      t("runDeleteIncomplete")].filter(Boolean).join(" ");
    showFailures(failed);
    irreversible.hidden = true;
    remove.hidden = true;
    cancel.disabled = false;
    cancel.textContent = t("close");
    cancel.focus();
  }
}

function showList(preservedState = null) {
  const controls = el("div", "filters");
  const search = el("input", "search");
  search.type = "search";
  search.value = query;
  search.placeholder = t("search");
  search.setAttribute("aria-label", search.placeholder);
  const table = el("table", "runs-table");
  table.setAttribute("aria-label", t("caseFiles"));
  table.setAttribute("role", "table");
  const selectCol = el("col", "col-select");
  const titleCol = el("col", "col-title");
  const branchCol = el("col", "col-branch");
  const exhibitsCol = el("col", "col-exhibits");
  const startedCol = el("col", "col-started");
  const verdictCol = el("col", "col-verdict");
  const colgroup = el("colgroup", "", titleCol, branchCol, exhibitsCol, startedCol, verdictCol);
  const header = el("tr", "");
  header.setAttribute("role", "row");
  let titleHeader;
  let branchHeader;
  let branchHeaderLabel;
  for (const key of ["title", "branch", "exhibits", "started", "verdict"]) {
    const cell = el("th", `col-header-${key}`);
    cell.scope = "col";
    cell.setAttribute("role", "columnheader");
    if (key === "title") {
      titleHeader = cell;
      cell.append(el("span", "col-header-label", t(key)));
    } else if (key === "branch") {
      branchHeader = cell;
      branchHeaderLabel = el("span", "col-header-label", t(key));
      cell.append(branchHeaderLabel);
    } else {
      cell.textContent = t(key);
    }
    header.append(cell);
  }
  const colResizer = el("div", "col-resizer");
  colResizer.setAttribute("role", "separator");
  colResizer.tabIndex = 0;
  colResizer.setAttribute("aria-orientation", "vertical");
  colResizer.setAttribute("aria-label", t("resizeTitleBranchColumns"));
  colResizer.title = t("resizeColumnsHint");
  colResizer.dataset.colResize = "title-branch";
  titleHeader.append(colResizer);

  const resetColsBtn = el("button", "col-reset-btn", icon("M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5"));
  resetColsBtn.type = "button";
  resetColsBtn.setAttribute("aria-label", t("resetColumnWidths"));
  resetColsBtn.title = t("resetColumnWidths");
  resetColsBtn.dataset.colReset = "true";
  resetColsBtn.hidden = !savedRunsColumns;
  branchHeader.append(resetColsBtn);

  const selectVisible = el("input", "run-select");
  selectVisible.type = "checkbox";
  selectVisible.setAttribute("aria-label", t("selectVisibleRuns"));
  const selectionHeader = el("th", "run-select-cell", selectVisible);
  selectionHeader.scope = "col";
  selectionHeader.setAttribute("role", "columnheader");
  const thead = el("thead", "", header);
  thead.setAttribute("role", "rowgroup");
  const rows = el("tbody", "");
  rows.setAttribute("role", "rowgroup");
  table.append(colgroup, thead, rows);
  const tableBox = el("div", "table-box", table);

  function computeColumnMetrics(overrideTitle = null) {
    const narrow = window.innerWidth <= RUNS_TABLE_NARROW_MAX_WIDTH;
    const containerWidth = Math.round(tableBox.getBoundingClientRect().width || tableBox.clientWidth || 0);
    if (narrow || containerWidth <= 0) return { narrow: true };
    const selectW = cleaning ? RUNS_COL_SELECT_W : 0;
    const fixedRightW = RUNS_COL_EXHIBITS_W + RUNS_COL_STARTED_W + RUNS_COL_VERDICT_W;
    const flexWidth = Math.max(200, containerWidth - selectW - fixedRightW);
    const minTitle = Math.min(RUNS_COL_MIN_TITLE, Math.floor(flexWidth * 0.45));
    const minBranch = Math.min(RUNS_COL_MIN_BRANCH, Math.floor(flexWidth * 0.45));
    const maxTitle = Math.max(minTitle, flexWidth - minBranch);
    let titleW;
    if (typeof overrideTitle === "number" && Number.isFinite(overrideTitle)) {
      titleW = Math.round(overrideTitle);
    } else if (savedRunsColumns) {
      const savedTotal = savedRunsColumns.title + savedRunsColumns.branch;
      titleW = savedTotal === flexWidth
        ? savedRunsColumns.title
        : Math.round(flexWidth * (savedRunsColumns.title / savedTotal));
    } else {
      titleW = Math.round(flexWidth * RUNS_COL_DEFAULT_TITLE_RATIO);
    }
    titleW = Math.min(maxTitle, Math.max(minTitle, titleW));
    const branchW = Math.max(minBranch, flexWidth - titleW);
    return { narrow: false, flexWidth, minTitle, maxTitle, titleW, branchW };
  }

  function applyColumnWidths(overrideTitle = null) {
    resetColsBtn.hidden = !savedRunsColumns;
    const metrics = computeColumnMetrics(overrideTitle);
    if (metrics.narrow) {
      selectCol.style.width = "";
      titleCol.style.width = "";
      branchCol.style.width = "";
      exhibitsCol.style.width = "";
      startedCol.style.width = "";
      verdictCol.style.width = "";
      return metrics;
    }
    selectCol.style.width = `${RUNS_COL_SELECT_W}px`;
    titleCol.style.width = `${metrics.titleW}px`;
    branchCol.style.width = `${metrics.branchW}px`;
    exhibitsCol.style.width = `${RUNS_COL_EXHIBITS_W}px`;
    startedCol.style.width = `${RUNS_COL_STARTED_W}px`;
    verdictCol.style.width = `${RUNS_COL_VERDICT_W}px`;
    colResizer.setAttribute("aria-valuemin", String(metrics.minTitle));
    colResizer.setAttribute("aria-valuemax", String(metrics.maxTitle));
    colResizer.setAttribute("aria-valuenow", String(metrics.titleW));
    return metrics;
  }

  function commitColumnWidths(nextTitle) {
    const metrics = applyColumnWidths(nextTitle);
    if (metrics.narrow) return;
    persistRunsColumns({ title: metrics.titleW, branch: metrics.branchW });
    resetColsBtn.hidden = false;
  }

  function resetColumnWidths() {
    persistRunsColumns(null);
    applyColumnWidths();
  }

  let dragState = null;
  colResizer.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    const metrics = computeColumnMetrics();
    if (metrics.narrow) return;
    ev.preventDefault();
    dragState = { pointerId: ev.pointerId, startX: ev.clientX, startTitle: metrics.titleW, lastTitle: metrics.titleW };
    table.classList.add("is-resizing-cols");
    colResizer.classList.add("is-active");
    try { colResizer.setPointerCapture(ev.pointerId); } catch { /* ignore in synthetic events */ }
  });
  colResizer.addEventListener("pointermove", (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const dx = ev.clientX - dragState.startX;
    const metrics = applyColumnWidths(dragState.startTitle + dx);
    if (!metrics.narrow) dragState.lastTitle = metrics.titleW;
  });
  const finishDrag = (ev, commit) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const finalTitle = dragState.lastTitle;
    dragState = null;
    table.classList.remove("is-resizing-cols");
    colResizer.classList.remove("is-active");
    try { colResizer.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    if (commit) commitColumnWidths(finalTitle);
    else applyColumnWidths();
  };
  colResizer.addEventListener("pointerup", (ev) => finishDrag(ev, true));
  colResizer.addEventListener("pointercancel", (ev) => finishDrag(ev, false));
  colResizer.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    resetColumnWidths();
  });
  colResizer.addEventListener("keydown", (ev) => {
    const metrics = computeColumnMetrics();
    if (metrics.narrow) return;
    const step = ev.shiftKey ? 48 : 16;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      commitColumnWidths(metrics.titleW - step);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      commitColumnWidths(metrics.titleW + step);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      resetColumnWidths();
    }
  });
  resetColsBtn.addEventListener("click", () => {
    resetColumnWidths();
    colResizer.focus({ preventScroll: true });
  });

  applyRunsColumnsNow = () => {
    if (table.isConnected) applyColumnWidths();
  };
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(() => {
      if (!table.isConnected) {
        observer.disconnect();
        return;
      }
      if (!dragState) applyColumnWidths();
    });
    observer.observe(tableBox);
  }
  const branchMetaPopover = el("div", "branch-metadata");
  branchMetaPopover.id = "branch-metadata-popover";
  branchMetaPopover.setAttribute("popover", "auto");
  branchMetaPopover.setAttribute("role", "dialog");
  branchMetaPopover.setAttribute("aria-label", t("branchMetadataLabel"));
  const branchMetaTitle = el("strong", "", t("branchWorktree"));
  const branchMetaClose = el("button", "branch-meta-close", "×");
  branchMetaClose.type = "button";
  branchMetaClose.setAttribute("aria-label", t("closeBranchMetadata"));
  const branchMetaHeader = el("div", "branch-meta-header", branchMetaTitle, branchMetaClose);
  const branchMetaStatus = el("span", "sr-only");
  branchMetaStatus.setAttribute("role", "status");

  function createBranchMetaField(name, labelKey, copyAriaKey) {
    const label = el("span", "branch-meta-label", t(labelKey));
    const code = el("code", "branch-meta-code");
    const copyBtn = el("button", "branch-meta-copy", t("copyText"));
    copyBtn.type = "button";
    copyBtn.setAttribute("aria-label", t(copyAriaKey));
    const field = el("div", "branch-meta-field", label, el("div", "branch-meta-value", code, copyBtn));
    field.dataset.field = name;
    let resetTimer = 0;
    copyBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      clearTimeout(resetTimer);
      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(code.textContent);
        copyBtn.textContent = t("copiedText");
        branchMetaStatus.textContent = t("copiedStatus");
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        copyBtn.textContent = t("selectedText");
        branchMetaStatus.textContent = t("selectedStatus");
      }
      resetTimer = setTimeout(() => { copyBtn.textContent = t("copyText"); }, 1300);
    });
    return {
      field,
      code,
      copyBtn,
      reset: () => {
        clearTimeout(resetTimer);
        copyBtn.textContent = t("copyText");
      },
    };
  }

  const branchField = createBranchMetaField("branch", "branch", "copyBranch");
  const worktreeField = createBranchMetaField("worktree", "worktreePath", "copyWorktreePath");
  branchMetaPopover.append(branchMetaHeader, branchField.field, worktreeField.field, branchMetaStatus);

  let activeBranchDisclosure = null;
  let returnFocusOnClose = false;
  let suppressNextBranchClick = null;

  function positionBranchMetadata(button) {
    if (!button?.isConnected) return;
    const anchor = button.getBoundingClientRect();
    const { width, height } = branchMetaPopover.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
    const below = anchor.bottom + 6;
    const top = below + height + 8 <= window.innerHeight ? below : Math.max(8, anchor.top - height - 6);
    branchMetaPopover.style.left = `${Math.round(left)}px`;
    branchMetaPopover.style.top = `${Math.round(top)}px`;
  }

  function openBranchMetadata(run, button) {
    if (isPopoverOpen(branchMetaPopover)) {
      const sameButton = activeBranchDisclosure === button;
      returnFocusOnClose = sameButton;
      hidePopoverSafely(branchMetaPopover);
      if (sameButton) return;
    }
    activeBranchDisclosure = button;
    const branchText = run.git?.branch ?? "";
    const worktreeText = run.project?.worktree ?? "";
    branchMetaTitle.textContent = worktreeText ? t("branchWorktree") : t("branch");
    branchField.field.hidden = !branchText;
    branchField.code.textContent = branchText;
    branchField.reset();
    worktreeField.field.hidden = !worktreeText;
    worktreeField.code.textContent = worktreeText;
    worktreeField.reset();
    branchMetaStatus.textContent = "";
    if (typeof branchMetaPopover.showPopover === "function") {
      try { branchMetaPopover.showPopover({ source: button }); } catch { branchMetaPopover.showPopover(); }
    }
    button.setAttribute("aria-expanded", "true");
    positionBranchMetadata(button);
    const firstAction = [branchField, worktreeField].find((item) => !item.field.hidden)?.copyBtn ?? branchMetaClose;
    firstAction.focus({ preventScroll: true });
  }

  branchMetaPopover.addEventListener("click", (ev) => ev.stopPropagation());
  branchMetaPopover.addEventListener("beforetoggle", (ev) => {
    if (ev.newState === "closed") {
      const prev = activeBranchDisclosure;
      if (prev) prev.setAttribute("aria-expanded", "false");
      const shouldReturn = returnFocusOnClose || branchMetaPopover.contains(document.activeElement);
      returnFocusOnClose = false;
      activeBranchDisclosure = null;
      if (shouldReturn && prev?.isConnected) {
        queueMicrotask(() => prev.focus({ preventScroll: true }));
      }
    }
  });
  branchMetaClose.addEventListener("click", (ev) => {
    ev.stopPropagation();
    returnFocusOnClose = true;
    hidePopoverSafely(branchMetaPopover);
  });
  branchMetaPopover.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && isPopoverOpen(branchMetaPopover)) {
      ev.preventDefault();
      ev.stopPropagation();
      returnFocusOnClose = true;
      hidePopoverSafely(branchMetaPopover);
    }
  });

  const onWindowResize = () => {
    if (!table.isConnected) {
      window.removeEventListener("resize", onWindowResize);
      return;
    }
    if (!dragState) applyColumnWidths();
    if (isPopoverOpen(branchMetaPopover)) {
      if (activeBranchDisclosure?.isConnected) positionBranchMetadata(activeBranchDisclosure);
      else hidePopoverSafely(branchMetaPopover);
    }
  };
  window.addEventListener("resize", onWindowResize);
  const selection = new Map();
  const cachedRows = new Map();
  let cleaning = false;
  const title = heading(t("caseFiles"));
  const projectOutlet = el("div", "target-popover-outlet");
  let projectPopover;
  function selectProject(nextProject) {
    if (selectedProject !== nextProject) {
      selectedProject = nextProject;
      cachedRows.clear();
    }
    hidePopoverSafely(projectPopover);
    refreshView();
    projectTrigger.focus({ preventScroll: true });
  }
  function openProjectMenu() {
    const projects = files.projects ?? [];
    const unassigned = files.unassignedCount ?? 0;
    const disambiguated = disambiguatedProjectPaths(projects);
    const menu = el("div", "preset-menu project-menu");
    const addOption = (key, label, count, { subline, titleText } = {}) => {
      const current = selectedProject === key;
      const option = targetButton("", "preset-option", () => selectProject(key));
      if (current) option.setAttribute("aria-current", "true");
      if (titleText) option.title = titleText;
      const textWrap = subline
        ? el("span", "project-option-label", el("span", "", label), el("span", "project-option-path mono muted", subline))
        : el("span", "project-option-name", label);
      option.append(
        el("span", "preset-check", current ? "✓" : ""),
        textWrap,
        el("span", "preset-count mono", formats.count.format(count)),
      );
      menu.append(option);
    };
    addOption(null, t("allProjects"), files.runs.length);
    menu.append(el("hr", ""));
    for (const project of projects) {
      const subline = disambiguated.get(project.key);
      addOption(project.key, project.name, project.count, {
        subline,
        titleText: subline ? projectDirectory(project.commonDir) : undefined,
      });
    }
    if (unassigned > 0) {
      addOption("__unassigned__", t("unassignedProject"), unassigned);
    }
    projectPopover = targetPopover(projectTrigger, projectOutlet, menu, { label: t("project"), align: "start" });
  }
  const projectTrigger = targetButton("", "target-preset project-selector", openProjectMenu);
  projectTrigger.setAttribute("aria-haspopup", "dialog");
  projectTrigger.setAttribute("aria-expanded", "false");
  projectTrigger.hidden = true;
  const manage = targetButton("", "run-cleanup-toggle", () => setCleanup(true));
  manage.append(emptyCheckboxIcon(), el("span", "", t("selectRecords")));
  const platformLegend = el("div", "platform-legend",
    el("span", "platform-legend-item", platformOutlineGlyph(false), t("appPlatform")),
    el("span", "platform-legend-item", platformOutlineGlyph(true), t("webPlatform")),
  );
  platformLegend.setAttribute("aria-label", t("platformLegend"));
  const runsListRegion = el("div", "runs-list-region", tableBox, platformLegend);
  const listHeading = el("header", "case-list-heading", title, projectTrigger, projectOutlet);
  const selectedCount = el("strong", "run-cleanup-count");
  const selectedSep = el("span", "run-cleanup-sep");
  selectedSep.setAttribute("aria-hidden", "true");
  selectedSep.hidden = true;
  const selectedHidden = el("span", "run-cleanup-hidden muted");
  selectedHidden.hidden = true;
  const selectedStatus = el("div", "run-cleanup-status", selectedCount, selectedSep, selectedHidden);
  selectedStatus.setAttribute("role", "status");
  const cancelCleanup = targetButton(t("cancel"), "run-cleanup-cancel", () => setCleanup(false));
  const bulkDelete = targetButton("", "comment-submit danger run-delete-bulk", () => {
    const runs = [...selection.values()];
    if (runs.length) runDeletionDialog(bulkDelete, runs, finishDeletion);
  });
  bulkDelete.setAttribute("aria-haspopup", "dialog");
  bulkDelete.hidden = true;
  bulkDelete.disabled = true;
  const cleanupActions = el("div", "run-cleanup-actions", cancelCleanup, bulkDelete);
  const failures = el("ul", "run-delete-errors");
  failures.setAttribute("role", "status");
  const cleanupHint = el("p", "run-cleanup-hint muted", t("cleanupHint"));
  const cleanup = el("section", "run-cleanup",
    el("div", "run-cleanup-bar", selectedStatus, cleanupActions, cleanupHint), failures);
  cleanup.setAttribute("aria-label", t("selectRecords"));
  cleanup.hidden = true;
  const receipt = el("p", "run-delete-receipt");
  receipt.setAttribute("role", "status");
  let failedSelection = new Set();

  function finishDeletion(deleted, failed, runs) {
    commitDeletedRuns(deleted);
    if (!listHeading.isConnected) {
      if (refreshView) preservePageScroll(refreshView);
      return;
    }
    for (const id of deleted) selection.delete(id);
    failedSelection = new Set(failed.map(({ id }) => id));
    failures.replaceChildren(...runs.filter(({ id }) => failedSelection.has(id)).map(({ title }) =>
      el("li", "", t("runDeleteFailed", { title }))));
    if (deleted.length) receipt.textContent = t(deleted.length === 1 ? "oneRunDeleted" : "manyRunsDeleted", { count: formats.count.format(deleted.length) });
    if (failed.length) preservePageScroll(refreshView);
    else setCleanup(false, false);
    const dialog = cleanup.querySelector("dialog");
    if (!failed.length) dialog.addEventListener("close", () => {
      (manage.disabled ? title : manage).focus({ preventScroll: true });
    }, { once: true });
  }

  function setCleanup(active, focus = true) {
    hidePopoverSafely(branchMetaPopover);
    cleaning = active;
    cleanup.hidden = !active;
    manage.hidden = active;
    if (active) {
      colgroup.prepend(selectCol);
      header.prepend(selectionHeader);
      receipt.textContent = "";
    } else {
      selectCol.remove();
      selectionHeader.remove();
      selection.clear();
      failedSelection.clear();
      failures.replaceChildren();
    }
    cachedRows.clear();
    refreshView();
    if (focus) (active ? cancelCleanup : (manage.disabled ? title : manage)).focus({ preventScroll: true });
  }
  const status = el("p", "empty");
  status.setAttribute("role", "status");
  const verdictSegment = el("div", "seg glass");
  verdictSegment.setAttribute("role", "group");
  verdictSegment.setAttribute("aria-label", t("verdict"));
  const buttons = Object.entries({ all: "all", fail: "broken", pass: "holds" }).map(([key, label]) => {
    const button = el("button", "chip");
    button.type = "button";
    button.dataset.filterKey = key;
    button.addEventListener("click", () => {
      filter = key;
      updateRows();
    });
    verdictSegment.append(button);
    return { key, label, button };
  });
  const searchGroup = el("div", "filter-search-group", search, ...(!demoRunsUrl ? [manage] : []));
  controls.append(verdictSegment, searchGroup);

  function updateSelection() {
    const eligible = visibleRuns().filter(({ verdict }) => verdict);
    const visible = eligible.filter(({ id }) => selection.has(id)).length;
    const hidden = selection.size - visible;
    const count = formats.count.format(selection.size);
    const countText = t("cleanupSelected", { count });
    if (selectedCount.textContent !== countText) selectedCount.textContent = countText;
    const hiddenText = hidden ? t("cleanupHiddenCount", { hidden: formats.count.format(hidden) }) : "";
    selectedSep.hidden = !hidden;
    selectedSep.textContent = hidden ? " · " : "";
    selectedHidden.hidden = !hidden;
    if (selectedHidden.textContent !== hiddenText) selectedHidden.textContent = hiddenText;
    const hasSelection = selection.size > 0;
    const deleteLabel = hasSelection ? t("deleteSelectedRuns", { count }) : "";
    bulkDelete.hidden = !hasSelection;
    bulkDelete.disabled = !hasSelection;
    bulkDelete.textContent = deleteLabel;
    if (deleteLabel) bulkDelete.setAttribute("aria-label", deleteLabel);
    else bulkDelete.removeAttribute("aria-label");
    selectVisible.disabled = eligible.length === 0;
    selectVisible.checked = visible > 0 && visible === eligible.length;
    selectVisible.indeterminate = visible > 0 && visible < eligible.length;
    for (const { run, row } of cachedRows.values()) {
      const checkbox = row.querySelector(".run-select");
      if (checkbox) checkbox.checked = selection.has(run.id);
    }
  }
  selectVisible.addEventListener("change", () => {
    for (const run of visibleRuns()) {
      if (!run.verdict) continue;
      if (selectVisible.checked) selection.set(run.id, run);
      else selection.delete(run.id);
    }
    updateSelection();
  });

  function updateRows() {
    for (const { key, button } of buttons) button.setAttribute("aria-pressed", String(key === filter));
    const activeProjectCount = (files?.projects ?? []).filter((project) => (project.count ?? 0) > 0).length;
    const showMultiProjectPrefix = selectedProject === null && activeProjectCount > 1;
    const matching = visibleRuns();
    const nextRows = matching.map((run) => {
      const cached = cachedRows.get(run.id);
      if (cached && cached.showMultiProjectPrefix === showMultiProjectPrefix && sameData(cached.run, run)) return cached.row;
      const result = run.verdict;
      const exhibits = [...run.steps, ...run.checks];
      const caseLink = link(run.title, `#case/${run.id}`);
      caseLink.addEventListener("click", () => {
        lastOpenedListRunId = run.id;
      });
      const titleId = `run-title-${run.id}`;
      const caseName = cleaning ? el(result ? "label" : "strong", "", run.title) : caseLink;
      caseName.title = run.title;
      if (result && cleaning) caseName.htmlFor = titleId;
      const web = run.platform === "web";
      const targetLabels = caseTargetLabels(run.platform, exhibits);
      const targetCount = web ? targetLabels.length : new Set(exhibits.map(({ device }) => device).filter(Boolean)).size;
      const targetMetric = targetCount
        ? t(web ? (targetCount === 1 ? "widthCountOne" : "widthCount") : (targetCount === 1 ? "deviceCountOne" : "deviceCount"), {
          count: formats.count.format(targetCount),
        })
        : "";
      const exhibitTotal = el("strong", "exhibit-total mono",
        t(exhibits.length === 1 ? "evidenceCountOne" : "evidenceCountMany", { count: formats.count.format(exhibits.length) }));
      const exhibitCell = el("td", "exhibit-cell", exhibitTotal,
        ...(targetMetric ? [el("span", "case-target-count", targetMetric)] : []));
      if (targetLabels.length) exhibitCell.title = targetLabels.join(" · ");

      const branchText = run.git.branch ?? "";
      const branchLabel = el("span", "branch branch-label");
      setMiddleEllipsis(branchLabel, branchText || "—");
      if (branchText) branchLabel.title = branchText;
      const branchLine = el("div", "branch-line", gitBranchIcon(), branchLabel);
      const branchValues = el("div", "branch-values", branchLine);
      const worktreeName = runWorktreeName(run);
      if (worktreeName) {
        const meta = el("span", "worktree-meta worktree-label");
        const projectName = run.project?.name;
        const showProjectPrefix = showMultiProjectPrefix && projectName && projectName !== worktreeName;
        const displayWorktree = showProjectPrefix ? `${projectName} · ${worktreeName}` : worktreeName;
        setMiddleEllipsis(meta, displayWorktree);
        meta.title = showProjectPrefix ? `${projectName} · ${run.project.worktree}` : run.project.worktree;
        branchValues.append(meta);
      }
      const branchWrap = el("div", "branch-wrap", branchValues);
      if (branchText || run.project?.worktree) {
        const openMetaBtn = el("button", "branch-open", el("span", "branch-open-dots", "···"));
        openMetaBtn.type = "button";
        openMetaBtn.firstChild.setAttribute("aria-hidden", "true");
        openMetaBtn.setAttribute("aria-label", t("branchMetadataOpen"));
        openMetaBtn.title = t("branchMetadataOpen");
        openMetaBtn.setAttribute("aria-haspopup", "dialog");
        openMetaBtn.setAttribute("aria-expanded", "false");
        openMetaBtn.setAttribute("aria-controls", branchMetaPopover.id);
        openMetaBtn.addEventListener("pointerdown", () => {
          if (isPopoverOpen(branchMetaPopover) && activeBranchDisclosure === openMetaBtn) {
            suppressNextBranchClick = openMetaBtn;
          }
        });
        openMetaBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (suppressNextBranchClick === openMetaBtn) {
            suppressNextBranchClick = null;
            return;
          }
          suppressNextBranchClick = null;
          openBranchMetadata(run, openMetaBtn);
        });
        branchWrap.append(openMetaBtn);
      }
      const titleLine = el("div", "case-title-line", runsPlatformIcon(run.platform), caseName);
      const row = el("tr", "",
        el("td", "case-title", titleLine),
        el("td", "branch-cell", branchWrap),
        exhibitCell,
        el("td", "time-cell", runsStartedTimestamp(run.createdAt)),
        el("td", "result-cell", result ? badge(result, verdicts[result]) : el("span", "run-progress", t("inProgress"))));
      row.dataset.runId = run.id;
      if (cleaning) {
        const checkbox = el("input", "run-select");
        checkbox.type = "checkbox";
        checkbox.id = titleId;
        checkbox.disabled = !result;
        checkbox.setAttribute("aria-label", t("selectRun", { title: run.title }));
        if (!result) {
          const reason = el("p", "run-protected muted", t("runningRunProtected"));
          reason.id = `${titleId}-protected`;
          checkbox.setAttribute("aria-describedby", reason.id);
          row.cells[0].append(reason);
        }
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) selection.set(run.id, run);
          else selection.delete(run.id);
          updateSelection();
        });
        row.prepend(el("td", "run-select-cell", checkbox));
      } else row.addEventListener("click", (event) => {
        if (!event.target.closest("a, button, input") && !window.getSelection()?.toString()) caseLink.click();
      });
      row.setAttribute("role", "row");
      for (const cell of row.cells) cell.setAttribute("role", "cell");
      cachedRows.set(run.id, { run, row, showMultiProjectPrefix });
      return row;
    });
    if (nextRows.length !== rows.children.length || nextRows.some((row, index) => row !== rows.children[index])) {
      const focused = document.activeElement;
      rows.replaceChildren(...nextRows);
      if (rows.contains(focused)) focused.focus({ preventScroll: true });
      if (isPopoverOpen(branchMetaPopover) && !activeBranchDisclosure?.isConnected) {
        hidePopoverSafely(branchMetaPopover);
      }
    }
    table.hidden = matching.length === 0;
    runsListRegion.hidden = table.hidden;
    platformLegend.hidden = table.hidden;
    status.hidden = matching.length > 0;
    status.textContent = t("noMatchingCases");
    if (cleaning) updateSelection();
  }

  search.addEventListener("input", () => {
    query = search.value;
    updateRows();
  });
  app.append(listHeading);
  const warningTitle = el("summary", "");
  const warningList = el("ul", "");
  const warning = el("details", "warning", warningTitle, warningList);
  const pendingTitle = el("strong", "");
  const pendingList = el("ul", "");
  const pendingRetryBtn = el("button", "evidence-button", t("pendingLeftoverRetry"));
  pendingRetryBtn.type = "button";
  pendingRetryBtn.addEventListener("click", () => {
    void runPendingCleanupRetry(pendingRetryBtn);
  });
  const pendingBanner = el("section", "pending-cleanup-banner",
    el("div", "pending-cleanup-banner-copy", pendingTitle, pendingList),
    pendingRetryBtn);
  pendingBanner.setAttribute("role", "status");
  pendingBanner.hidden = true;
  const empty = el("section", "empty-state",
    emptyStateMascot(),
    el("h2", "", t("noCases")),
    el("p", "", t("startCase")));
  app.append(warning, ...(!demoRunsUrl ? [pendingBanner] : []), controls);
  if (!demoRunsUrl) app.append(receipt, cleanup);
  app.append(runsListRegion, branchMetaPopover, status, empty);
  refreshView = () => {
    const previousProject = selectedProject;
    syncProjectSelection();
    if (previousProject !== selectedProject) cachedRows.clear();
    const scopedRuns = projectRuns();
    const showProjectPicker = hasProjectSelector();
    projectTrigger.hidden = !showProjectPicker;
    if (showProjectPicker) {
      const projects = files.projects ?? [];
      const activeLabel = selectedProject === null
        ? t("allProjects")
        : selectedProject === "__unassigned__"
          ? t("unassignedProject")
          : projects.find(({ key }) => key === selectedProject)?.name ?? t("allProjects");
      const activeCount = formats.count.format(scopedRuns.length);
      const chevron = el("span", "project-selector-chevron", "▾");
      chevron.setAttribute("aria-hidden", "true");
      projectTrigger.setAttribute("aria-label", `${t("project")}: ${activeLabel} (${activeCount})`);
      projectTrigger.replaceChildren(
        el("b", "project-selector-name", activeLabel),
        el("span", "project-selector-count mono muted", activeCount),
        chevron,
      );
    }
    branchHeaderLabel.textContent = scopedRuns.some((run) => run.project?.worktree) ? t("branchWorktree") : t("branch");
    const byId = new Map(files.runs.map((run) => [run.id, run]));
    for (const id of cachedRows.keys()) if (!byId.has(id)) cachedRows.delete(id);
    for (const id of selection.keys()) {
      const run = byId.get(id);
      if (run?.verdict) selection.set(id, run);
      else if (run || !failedSelection.has(id)) selection.delete(id);
    }
    manage.disabled = !cleaning && !scopedRuns.some(({ verdict }) => verdict);
    table.classList.toggle("run-cleanup-table", cleaning);
    const count = files.invalidRuns.length;
    warning.hidden = count === 0;
    warningTitle.textContent = t(count === 1 ? "invalidRun" : "invalidRuns", { count: formats.count.format(count) });
    warningList.replaceChildren(...files.invalidRuns.map(({ path, error }) =>
      el("li", "", el("code", "", path), el("p", "", error))));
    const leftovers = demoRunsUrl ? [] : (files.pendingLeftovers ?? []);
    pendingBanner.hidden = leftovers.length === 0;
    if (leftovers.length > 0) {
      pendingTitle.textContent = t(leftovers.length === 1 ? "pendingLeftoverOne" : "pendingLeftoverMany", {
        count: formats.count.format(leftovers.length),
      });
      pendingList.replaceChildren(...leftovers.map((item) => el("li", "", item.title || item.id)));
      if (!pendingRetryBtn.disabled) pendingRetryBtn.textContent = t("pendingLeftoverRetry");
    }
    for (const { key, label, button } of buttons) {
      const count = scopedRuns.filter((run) => key === "all" || run.verdict === key).length;
      button.textContent = t("filterCount", { label: t(label), count: formats.count.format(count) });
    }
    const hasNoRuns = files.runs.length === 0;
    controls.hidden = scopedRuns.length === 0;
    empty.hidden = !hasNoRuns;
    app.classList.toggle("is-empty-list", hasNoRuns);
    updateRows();
    if (hasNoRuns) status.hidden = true;
    applyColumnWidths();
  };
  captureListState = () => ({
    cleaning,
    selectedIds: [...selection.keys()],
    warningOpen: warning.open,
  });
  if (preservedState) {
    if (preservedState.warningOpen) warning.open = true;
    if (preservedState.cleaning) {
      setCleanup(true, false);
      const byId = new Map(files.runs.map((run) => [run.id, run]));
      for (const id of preservedState.selectedIds ?? []) {
        const run = byId.get(id);
        if (run?.verdict) selection.set(id, run);
      }
      updateSelection();
    } else {
      refreshView();
    }
  } else {
    refreshView();
  }
  requestAnimationFrame(() => applyRunsColumnsNow?.());
  return title;
}

function appendGitChanges(meta, git) {
  for (const [label, changes] of [["started", git.startChanges], ["ended", git.endChanges]]) {
    if (changes === undefined) continue;
    const value = el("dd", "");
    if (changes === null) {
      value.append(t("gitChangesUnavailable"));
    } else {
      const { paths, diffSha256 } = changes;
      const files = t(paths.length === 1 ? "changedFile" : "changedFiles", { count: formats.count.format(paths.length) });
      const summary = el("summary", "", t("gitChanges", {
        files, hash: diffSha256?.slice(0, 12) ?? t("hashUnavailable"),
      }));
      if (diffSha256) summary.title = diffSha256;
      const list = el("ul", "");
      for (const path of paths) list.append(el("li", "", el("code", "", path)));
      value.append(el("details", "", summary, list));
    }
    meta.append(el("div", "git-changes", el("dt", "", t(label)), value));
  }
}

function liveTestingChip() {
  const dot = el("span", "live-dot");
  dot.setAttribute("aria-hidden", "true");
  return el("span", "status-chip status-chip--live", dot, el("span", "", t("testingChip")));
}

function caseEmptyStateCopy(run, { isStatic = false } = {}) {
  if (!run.verdict) {
    return {
      title: t("emptyEvidenceInProgressTitle"),
      body: t(isStatic ? "emptyEvidenceStaticExportBody" : "emptyEvidenceInProgressBody"),
    };
  }
  return {
    title: t("emptyEvidenceFinishedTitle"),
    body: t("emptyEvidenceFinishedBody"),
  };
}

function renderCaseEmptyState(run, options = {}) {
  const copy = caseEmptyStateCopy(run, options);
  return el("section", "empty-state case-empty-state",
    emptyStateMascot(),
    el("h2", "", copy.title),
    el("p", "", copy.body));
}

function renderCaseSummary(run, exhibits, back) {
  const title = heading(run.title);
  const result = run.verdict;
  const count = (result) => exhibits.filter(({ item }) => item.result === result).length;
  const counts = [
    ["passed", count("pass"), "pass"], ["failed", count("fail"), "fail"], ["exhibits", exhibits.length, ""],
  ].map(([label, number, tone]) => el("div", tone && number ? `count ${tone}` : "count",
    el("b", "", formats.count.format(number)), el("span", "", t(label))));
  const meta = el("dl", "meta");
  const sha = (value) => {
    const code = el("code", "", (back ? value?.slice(0, 12) : value) ?? "—");
    if (value) code.title = value;
    return code;
  };
  const worktreeValue = run.project?.worktree ? (() => {
    const node = el("code", "", runWorktreeName(run));
    node.title = run.project.worktree;
    return node;
  })() : null;
  for (const [label, value] of [
    ...(back && run.project ? [["project", run.project.name], ["worktreeName", worktreeValue]] : []),
    ["branch", branchChip(run.git.branch)],
    ["commit", sha(run.git.headSha)],
    ["base", sha(run.git.baseSha)],
    ...(back ? [["worktree", t(run.git.dirty === undefined ? "notRecorded" : run.git.dirty ? "dirty" : "clean")]] : []),
    ...(run.agent || !back ? [["agent", run.agent ?? t("notRecorded")]] : []),
    ["started", timestamp(run.createdAt)],
    ...(run.verdict ? [["ended", timestamp(run.endedAt)]] : []),
  ]) {
    meta.append(el("div", "", el("dt", "", t(label)), el("dd", "", value)));
  }
  if (back) appendGitChanges(meta, run.git);
  const caseIdentity = el("div", "case-identity", el("p", "label", t("caseNumber", { id: run.id.slice(0, 8) })), platformBadge(run.platform));
  const statusNode = result ? badge(result, verdicts[result]) : liveTestingChip();
  const caseHeader = el("header", "case-header", el("div", "case-heading", ...(back ? [back] : []), caseIdentity),
    el("div", "counts", statusNode, ...counts));
  const summary = el("section", "summary", caseHeader, title);
  if (!result && exhibits.length > 0) {
    summary.append(el("p", "case-progress",
      el("strong", "run-progress", t("inProgress")), " ", t(back && !demoRunsUrl ? "testingNow" : "testingAtExport")));
  }
  const targets = caseTargetLabels(run.platform, exhibits.map(({ item }) => item));
  if (targets.length || run.preset) {
    const used = el("p", "case-targets");
    if (targets.length) {
      const label = run.platform === "web" ? t("screenWidth") : t("deviceLabel");
      used.append(el("span", "muted", label), " ", el("b", "", targets.join(" · ")));
    }
    if (run.preset) used.append(targets.length ? " · " : "", t("casePreset", { name: run.preset }));
    summary.append(used);
  }
  if (run.summary) summary.append(el("p", "note", run.summary));
  const details = el("details", "case-metadata", el("summary", "", t("details")), meta);
  summary.append(details);
  return { summary, title };
}

function makeSvgIcon(viewBox, draw) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  draw(svg, (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  });
  return svg;
}

function chevronLeftIcon() {
  return makeSvgIcon("0 0 16 16", (svg, n) => {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.9");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.append(n("path", { d: "M10 3L5 8l5 5" }));
  });
}

function chevronRightIcon() {
  return makeSvgIcon("0 0 16 16", (svg, n) => {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.9");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.append(n("path", { d: "M6 3l5 5-5 5" }));
  });
}

function moreVerticalIcon() {
  return makeSvgIcon("0 0 16 16", (svg, n) => {
    svg.setAttribute("fill", "currentColor");
    svg.append(
      n("circle", { cx: 8, cy: 3.2, r: 1.4 }),
      n("circle", { cx: 8, cy: 8, r: 1.4 }),
      n("circle", { cx: 8, cy: 12.8, r: 1.4 }),
    );
  });
}

function closeXIcon() {
  return makeSvgIcon("0 0 12 12", (svg, n) => {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.6");
    svg.setAttribute("stroke-linecap", "round");
    svg.append(n("path", { d: "M3 3l6 6M9 3l-6 6" }));
  });
}

function editPencilIcon() {
  return makeSvgIcon("0 0 16 16", (svg, n) => {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.5");
    svg.setAttribute("stroke-linejoin", "round");
    svg.append(n("path", { d: "M10.5 2.5l3 3L6 13H3v-3z" }));
  });
}

function trashIcon() {
  return makeSvgIcon("0 0 16 16", (svg, n) => {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.5");
    svg.setAttribute("stroke-linecap", "round");
    svg.append(n("path", { d: "M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9" }));
  });
}

function openConfirmSheet({ container, trigger, titleText, confirmLabel, onLoad, onConfirm }) {
  const titleId = `confirm-sheet-title-${crypto.randomUUID()}`;
  const bodyId = `confirm-sheet-body-${crypto.randomUUID()}`;
  const headingNode = el("h3", "confirm-sheet-title", titleText);
  headingNode.id = titleId;
  const body = el("div", "confirm-sheet-body");
  body.id = bodyId;
  const errorBox = el("p", "confirm-sheet-error");
  errorBox.setAttribute("role", "alert");
  errorBox.hidden = true;
  const cancel = el("button", "confirm-sheet-btn confirm-sheet-cancel", t("cancel"));
  cancel.type = "button";
  cancel.autofocus = true;
  const confirmBtn = el("button", "confirm-sheet-btn confirm-sheet-danger", confirmLabel);
  confirmBtn.type = "button";
  confirmBtn.disabled = Boolean(onLoad);
  const actions = el("div", "confirm-sheet-actions", cancel, confirmBtn);
  const sheet = el("div", "confirm-sheet-panel", headingNode, body, errorBox, actions);
  const dialog = el("dialog", "confirm-sheet", sheet);
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", titleId);
  dialog.setAttribute("aria-describedby", bodyId);

  let busy = false;
  let loadedData = null;

  const setError = (message) => {
    errorBox.textContent = message || "";
    errorBox.hidden = !message;
  };

  const runLoad = async () => {
    if (!onLoad) return true;
    confirmBtn.disabled = true;
    try {
      const result = await onLoad({ body, setError, confirmBtn });
      if (!dialog.open) return false;
      if (result && result.ready) {
        loadedData = result.data;
        confirmBtn.hidden = false;
        confirmBtn.disabled = false;
        return true;
      }
      loadedData = null;
      confirmBtn.disabled = true;
      if (result?.error) setError(result.error);
      return false;
    } catch (error) {
      if (!dialog.open) return false;
      loadedData = null;
      confirmBtn.disabled = true;
      setError(error?.message || t("runDeleteUnavailable"));
      return false;
    }
  };

  cancel.addEventListener("click", () => {
    if (!busy) dialog.close("cancel");
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && !busy) dialog.close("cancel");
  });
  dialog.addEventListener("cancel", (event) => {
    if (busy) event.preventDefault();
  });

  confirmBtn.addEventListener("click", async () => {
    if (busy || confirmBtn.disabled) return;
    busy = true;
    cancel.disabled = true;
    confirmBtn.disabled = true;
    setError("");
    let outcome = false;
    try {
      outcome = await onConfirm({
        data: loadedData,
        setError,
        close: () => dialog.close("confirm"),
        reload: runLoad,
      });
      if (outcome === true && dialog.open) dialog.close("confirm");
    } catch (error) {
      setError(error?.message || t("caseRecordDeleteFailed"));
    } finally {
      busy = false;
      if (dialog.open) {
        cancel.disabled = false;
        if (outcome === "retry") {
          confirmBtn.hidden = false;
          confirmBtn.disabled = loadedData === null;
          cancel.textContent = t("cancel");
        } else {
          confirmBtn.hidden = true;
          cancel.textContent = t("closeAction");
        }
        cancel.focus({ preventScroll: true });
      }
    }
  });

  dialog.addEventListener("close", () => {
    dialog.remove();
    const resolveTarget = typeof trigger === "function" ? trigger : () => trigger;
    const focusTarget = resolveTarget();
    if (focusTarget?.isConnected && !focusTarget.disabled) {
      focusTarget.focus({ preventScroll: true });
    }
  }, { once: true });

  for (const stale of document.querySelectorAll("dialog.confirm-sheet:not([open])")) stale.remove();
  (container ?? document.body).append(dialog);
  dialog.showModal();
  cancel.focus({ preventScroll: true });

  if (onLoad) {
    void runLoad();
  }
  return { dialog, body, cancel, confirmBtn, setError };
}

function showCase(run, params = new URLSearchParams(), preservedDetailsOpen = null) {
  let exhibits = timeline(run);
  const cleanup = new AbortController();
  const { signal } = cleanup;

  const navigation = el("nav", "case-navigation");
  navigation.setAttribute("aria-label", t("caseNavigation"));
  let neighbors;
  function updateNavigation() {
    const cases = visibleRuns();
    const position = cases.findIndex(({ id }) => id === run.id);
    const previous = cases[position - 1]?.id;
    const next = position < 0 ? undefined : cases[position + 1]?.id;
    const state = [position, cases.length, previous, next];
    if (sameData(neighbors, state)) return;
    neighbors = state;
    const arrow = (neighbor, label, path) => {
      const control = neighbor ? link("", `#case/${neighbor}`, "icon-control") : el("button", "icon-control");
      if (!neighbor) {
        control.type = "button";
        control.disabled = true;
      }
      return iconControl(control, t(label), path);
    };
    navigation.replaceChildren(arrow(previous, "previousCase", "m15 5-7 7 7 7"),
      el("span", "case-position mono", position < 0 ? "" : t("casePosition", {
        current: formats.count.format(position + 1), total: formats.count.format(cases.length) })),
      arrow(next, "nextCase", "m9 5 7 7-7 7"));
  }

  // Unified collapsible case header card (SAME DOM nodes stay mounted across scroll & refresh).
  const backLink = el("a", "case-back", chevronLeftIcon(), el("span", "case-back-label", t("caseFiles")));
  backLink.href = "#";
  backLink.setAttribute("aria-label", t("back"));
  backLink.title = t("back");

  const editCancelBtn = el("button", "case-hdr-btn case-edit-cancel", t("cancel"));
  editCancelBtn.type = "button";
  const editLeft = el("div", "case-edit-left", editCancelBtn);

  const collapsedTitle = el("span", "case-collapsed-title", run.title);
  collapsedTitle.setAttribute("aria-hidden", "true");
  const collapsedStatus = el("span", "case-collapsed-status");
  collapsedStatus.setAttribute("aria-hidden", "true");
  const collapsedMeta = el("div", "case-collapsed-meta", collapsedTitle, collapsedStatus);

  const miniPass = el("span", "mini-pass");
  const miniFail = el("span", "mini-fail");
  const collapsedSummary = el("span", "case-collapsed-summary", miniPass, miniFail);

  const totalCountBadge = el("span", "case-total-count mono");
  const headerCounts = el("div", "case-header-counts", totalCountBadge, collapsedSummary);

  const menuTrigger = demoRunsUrl ? null : el("button", "case-menu-trigger", moreVerticalIcon());
  if (menuTrigger) {
    menuTrigger.type = "button";
    menuTrigger.setAttribute("aria-haspopup", "menu");
    menuTrigger.setAttribute("aria-expanded", "false");
    menuTrigger.setAttribute("aria-label", t("caseActions"));
    menuTrigger.title = t("caseActions");
  }

  const editPendingLabel = el("span", "case-edit-pending", t("markedForDeleteCount", { count: formats.count.format(0) }));
  const editDoneBtn = el("button", "case-hdr-btn primary case-edit-done", t("doneAction"));
  editDoneBtn.type = "button";
  const editRight = el("div", "case-edit-right", editPendingLabel, editDoneBtn);

  const headerRight = el("div", "case-header-right",
    headerCounts,
    ...(menuTrigger ? [menuTrigger] : []),
    editRight);

  const headerTopRow = el("div", "case-header-top", backLink, editLeft, collapsedMeta, headerRight);

  const title = heading(run.title);
  title.classList.add("case-title-heading");
  const identityRow = el("div", "case-header case-header-meta-top");
  const noteNode = el("p", "note");
  const detailsSummary = el("summary", "case-meta-row");
  const detailsEl = el("details", "case-metadata", detailsSummary);
  const metaList = el("dl", "meta");
  detailsEl.append(metaList);

  const headerBody = el("div", "case-header-body",
    identityRow, title, detailsEl);
  const headerClip = el("div", "case-header-clip", headerBody);
  const summary = el("section", "summary case-sticky-header", headerTopRow, headerClip);
  const headerSpacer = el("div", "case-header-spacer");
  headerSpacer.setAttribute("aria-hidden", "true");

  function syncSummaryContent() {
    const result = run.verdict;
    const countOf = (kind) => exhibits.filter(({ item }) => item.result === kind).length;
    const passCount = countOf("pass");
    const failCount = countOf("fail");
    const totalCount = exhibits.length;

    title.textContent = run.title;
    collapsedTitle.textContent = run.title;
    totalCountBadge.textContent = t(totalCount === 1 ? "caseTotalEvidenceOne" : "caseTotalEvidence", {
      count: formats.count.format(totalCount),
    });

    miniPass.textContent = t("collapsedPassed", { count: formats.count.format(passCount) });
    miniPass.classList.toggle("is-zero", passCount === 0);
    miniFail.textContent = t("collapsedFailed", { count: formats.count.format(failCount) });
    miniFail.classList.toggle("is-zero", failCount === 0);
    collapsedSummary.hidden = totalCount === 0;

    const caseIdentity = el("div", "case-identity",
      el("p", "label", t("caseNumber", { id: run.id.slice(0, 8) })),
      platformBadge(run.platform));
    const statusChip = result ? badge(result, verdicts[result]) : liveTestingChip();
    identityRow.replaceChildren(caseIdentity, statusChip);
    collapsedStatus.replaceChildren(result ? badge(result, verdicts[result]) : liveTestingChip());

    if (run.summary) {
      noteNode.textContent = run.summary;
      if (!noteNode.isConnected) {
        title.after(noteNode);
      }
    } else {
      noteNode.remove();
    }

    const compactItems = [];
    if (run.git?.branch) compactItems.push(el("span", "case-meta-item", `${t("branch")} `, el("code", "", run.git.branch)));
    if (run.createdAt) compactItems.push(el("span", "case-meta-item", runsStartedTimestamp(run.createdAt)));
    if (run.agent) compactItems.push(el("span", "case-meta-item", run.agent));

    const targets = caseTargetLabels(run.platform, exhibits.map(({ item }) => item));
    let deviceItem = null;
    if (targets.length || run.preset) {
      deviceItem = el("span", "case-meta-item case-meta-device");
      if (targets.length) {
        const targetLabel = run.platform === "web" ? t("screenWidth") : t("deviceLabel");
        deviceItem.append(el("span", "muted", targetLabel), " ", el("strong", "", targets.join(" · ")));
      }
      if (run.preset) deviceItem.append(targets.length ? " · " : "", t("casePreset", { name: run.preset }));
    }

    const chevron = el("span", "case-meta-chevron", chevronRightIcon());
    chevron.setAttribute("aria-hidden", "true");
    const detailsLabel = compactItems.length || deviceItem
      ? el("span", "sr-only", t("details"))
      : el("span", "case-meta-item", t("details"));
    detailsSummary.replaceChildren(
      chevron,
      detailsLabel,
      ...compactItems,
      ...(deviceItem ? [deviceItem] : []),
    );

    const sha = (value) => {
      const code = el("code", "", value?.slice(0, 12) ?? "—");
      if (value) code.title = value;
      return code;
    };
    const worktreeValue = run.project?.worktree ? (() => {
      const node = el("code", "", runWorktreeName(run));
      node.title = run.project.worktree;
      return node;
    })() : null;
    metaList.replaceChildren();
    for (const [label, value] of [
      ...(run.project ? [["project", run.project.name], ["worktreeName", worktreeValue]] : []),
      ["branch", branchChip(run.git.branch)],
      ["commit", sha(run.git.headSha)],
      ["base", sha(run.git.baseSha)],
      ["worktree", t(run.git.dirty === undefined ? "notRecorded" : run.git.dirty ? "dirty" : "clean")],
      ...(run.agent ? [["agent", run.agent]] : []),
      ["started", timestamp(run.createdAt)],
      ...(run.verdict ? [["ended", timestamp(run.endedAt)]] : []),
    ]) {
      metaList.append(el("div", "", el("dt", "", t(label)), el("dd", "", value)));
    }
    appendGitChanges(metaList, run.git);
  }

  syncSummaryContent();
  if (Array.isArray(preservedDetailsOpen)) {
    summary.querySelectorAll("details").forEach((details, index) => {
      details.open = Boolean(preservedDetailsOpen[index]);
    });
  }

  let editMode = false;
  const markedForDelete = new Set();
  let menuOpen = false;
  let menuEl = null;

  const caseDetail = el("div", "case-detail");
  const evidence = el("section", "evidence");
  let evidenceCtrl = null;

  function updateEditPending() {
    editPendingLabel.textContent = t("markedForDeleteCount", { count: formats.count.format(markedForDelete.size) });
  }

  function setEditMode(next, { restoreMenuFocus = false } = {}) {
    if (editMode === next) return;
    editMode = next;
    markedForDelete.clear();
    caseDetail.classList.toggle("is-editing", editMode);
    summary.classList.toggle("is-editing", editMode);
    updateEditPending();
    evidenceCtrl?.setEditMode(editMode, markedForDelete);
    scheduleHeaderLayout(true);
    if (editMode) {
      editCancelBtn.focus({ preventScroll: true });
    } else if (restoreMenuFocus && menuTrigger?.isConnected) {
      menuTrigger.focus({ preventScroll: true });
    }
  }

  function positionMenu() {
    if (!menuEl || !menuTrigger?.isConnected) return;
    const rect = menuTrigger.getBoundingClientRect();
    const menuW = menuEl.offsetWidth || 224;
    const menuH = menuEl.offsetHeight || 96;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const left = Math.max(8, Math.min(rect.right - menuW, vw - menuW - 8));
    const below = rect.bottom + 6;
    const top = below + menuH + 8 <= vh ? below : Math.max(8, rect.top - menuH - 6);
    menuEl.style.setProperty("--menu-left", `${Math.round(left)}px`);
    menuEl.style.setProperty("--menu-top", `${Math.round(top)}px`);
  }

  function closeMenu({ restoreFocus = false } = {}) {
    if (!menuOpen) return;
    menuOpen = false;
    document.documentElement.classList.remove("is-case-menu-open");
    menuTrigger?.setAttribute("aria-expanded", "false");
    menuTrigger?.classList.remove("is-open");
    menuEl?.remove();
    menuEl = null;
    if (restoreFocus && menuTrigger?.isConnected) {
      menuTrigger.focus({ preventScroll: true });
    }
  }

  function openCaseDeleteSheet() {
    closeMenu();
    if (!run.verdict) return;
    openConfirmSheet({
      container: caseDetail,
      trigger: () => menuTrigger,
      titleText: t("confirmDeleteCaseTitle"),
      confirmLabel: t("deleteAction"),
      onLoad: async ({ body }) => {
        body.replaceChildren(
          el("p", "confirm-sheet-quote", `“${run.title}”`),
          el("p", "confirm-sheet-status", t("countingRunComments")),
        );
        const previews = await requestRunDeletion("preview", [run.id]);
        const preview = previews[0];
        if (!preview || "error" in preview || typeof preview.revision !== "string") {
          return { ready: false, error: preview?.error || t("runDeleteUnavailable") };
        }
        const displayTitle = preview.title || run.title;
        const exhibitCount = preview.exhibits ?? (run.steps.length + run.checks.length);
        const screenshotCount = preview.screenshots ?? (() => {
          const screenshotPaths = new Set();
          for (const step of run.steps) {
            for (const [, path] of Object.values(screenshotSides(step))) {
              if (path) screenshotPaths.add(path);
            }
          }
          return screenshotPaths.size;
        })();
        const commentCount = preview.comments ?? 0;
        const list = el("ul", "confirm-sheet-list",
          el("li", "", t("confirmDeleteCaseCounts", {
            exhibits: formats.count.format(exhibitCount),
            screenshots: formats.count.format(screenshotCount),
            comments: formats.count.format(commentCount),
          })),
          el("li", "", run.git?.branch
            ? t("confirmDeleteCaseBranchNote", { branch: run.git.branch })
            : t("confirmDeleteCaseNoBranchNote")));
        body.replaceChildren(
          el("p", "confirm-sheet-quote", `“${displayTitle}”`),
          list,
          el("p", "confirm-sheet-irreversible", t("runDeleteIrreversible")),
        );
        return { ready: true, data: { comments: commentCount, revision: preview.revision } };
      },
      onConfirm: async ({ data, setError, close, reload }) => {
        const results = await requestRunDeletion("delete", [{
          id: run.id,
          comments: data.comments,
          revision: data.revision,
        }]);
        const result = results[0];
        if (!result || !result.deleted) {
          if (result?.code === "conflict") {
            void refreshRunsNow();
            const reloaded = await reload();
            setError(t("caseRecordDeleteConflict"));
            return reloaded ? "retry" : false;
          }
          if (result?.code === "pending_leftover") {
            void refreshRunsNow();
          }
          setError(result?.error || t("caseRecordDeleteFailed"));
          return false;
        }
        commitDeletedRuns([run.id]);
        close();
        location.hash = "#";
        showToast({ message: t("caseRecordDeleted"), tone: "success", key: "caseRecordDeleted" });
        return true;
      },
    });
  }

  function openTimelineDeleteSheet() {
    if (!markedForDelete.size) {
      setEditMode(false, { restoreMenuFocus: true });
      return;
    }
    const itemIds = [...markedForDelete];
    const countText = formats.count.format(itemIds.length);
    openConfirmSheet({
      container: caseDetail,
      trigger: () => (editMode ? editDoneBtn : menuTrigger),
      titleText: t(itemIds.length === 1 ? "confirmDeleteItemsTitleOne" : "confirmDeleteItemsTitle", { count: countText }),
      confirmLabel: t("deleteAction"),
      onLoad: async ({ body }) => {
        body.replaceChildren(el("p", "confirm-sheet-status", t("confirmDeleteItemsPreview")));
        try {
          const preview = await requestRunItemsDeletion({ action: "preview", runId: run.id, items: itemIds });
          const impact = el("p", "", t("confirmDeleteItemsImpact", {
            screenshots: formats.count.format(preview.screenshots),
            comments: formats.count.format(preview.comments),
          }));
          const nodes = [impact];
          if (preview.sharedScreenshots > 0) {
            nodes.push(el("p", "confirm-sheet-shared", t("confirmDeleteItemsSharedNote", {
              count: formats.count.format(preview.sharedScreenshots),
            })));
          }
          nodes.push(el("p", "confirm-sheet-irreversible", t("runDeleteIrreversible")));
          body.replaceChildren(...nodes);
          return { ready: true, data: preview };
        } catch (error) {
          if (error?.code === "conflict") void refreshRunsNow();
          const msg = error?.code === "in_progress"
            ? t("timelineItemsDeleteInProgress")
            : error?.code === "conflict"
              ? t("timelineItemsDeleteConflict")
              : t("timelineItemsDeleteError");
          body.replaceChildren();
          return { ready: false, error: msg };
        }
      },
      onConfirm: async ({ data, setError, close }) => {
        try {
          const result = await requestRunItemsDeletion({
            action: "delete",
            runId: run.id,
            items: itemIds,
            revision: data.revision,
          });
          commitUpdatedRun(result.run);
          const selected = selections.get(run.id);
          if (selected) {
            for (const deletedId of result.deletedIds) selected.delete(deletedId);
          }
          run = result.run;
          exhibits = timeline(run);
          setEditMode(false, { restoreMenuFocus: false });
          syncSummaryContent();
          if (evidenceCtrl && exhibits.length) {
            evidenceCtrl.update(run, exhibits, true);
          } else {
            activeComments?.stop();
            activeComments = undefined;
            evidenceCtrl?.destroy?.();
            evidenceCtrl = null;
            mountEvidence();
          }
          scheduleHeaderLayout(true);
          close();
          const deletedCount = result.deletedIds.length;
          const failedScreenshots = Array.isArray(result.failedScreenshots) ? result.failedScreenshots : [];
          if (result.partialCleanupFailure || failedScreenshots.length > 0) {
            void refreshRunsNow();
            const fileNames = failedScreenshots.map(pathBasename).filter(Boolean).join(", ");
            const key = deletedCount === 1 && failedScreenshots.length === 1
              ? "timelineItemsDeletedPartialWarningOne"
              : "timelineItemsDeletedPartialWarning";
            const values = {
              count: formats.count.format(deletedCount),
              failed: formats.count.format(failedScreenshots.length),
              files: fileNames || formats.count.format(failedScreenshots.length),
            };
            const detailTitle = Array.isArray(result.failedScreenshotDetails) && result.failedScreenshotDetails.length
              ? result.failedScreenshotDetails.map(({ path, error }) => `${path}: ${error}`).join("\n")
              : result.warning || "";
            showToast({
              message: t(key, values),
              tone: "warning",
              key,
              values,
              title: detailTitle,
              timeoutMs: DOWNLOAD_TOAST_TIMEOUT_MS,
              action: {
                label: t("pendingLeftoverRetry"),
                key: "pendingLeftoverRetry",
                onClick: (btn) => { void runPendingCleanupRetry(btn); },
              },
            });
          } else {
            showToast({
              message: t(deletedCount === 1 ? "timelineItemsDeletedOne" : "timelineItemsDeleted", {
                count: formats.count.format(deletedCount),
              }),
              tone: "success",
              key: deletedCount === 1 ? "timelineItemsDeletedOne" : "timelineItemsDeleted",
              values: { count: formats.count.format(deletedCount) },
            });
          }
          return true;
        } catch (error) {
          if (error?.code === "conflict") void refreshRunsNow();
          const msg = error?.code === "in_progress"
            ? t("timelineItemsDeleteInProgress")
            : error?.code === "conflict"
              ? t("timelineItemsDeleteConflict")
              : t("timelineItemsDeleteError");
          setError(msg);
          return false;
        }
      },
    });
  }

  function openMenu() {
    if (!menuTrigger || menuOpen) return;
    menuOpen = true;
    document.documentElement.classList.add("is-case-menu-open");
    menuTrigger.setAttribute("aria-expanded", "true");
    menuTrigger.classList.add("is-open");

    const inProgress = !run.verdict;
    const noItems = exhibits.length === 0;
    const editBtn = el("button", "case-menu-item", editPencilIcon(), el("span", "", t("editTimeline")));
    editBtn.type = "button";
    editBtn.setAttribute("role", "menuitem");
    editBtn.dataset.caseMenuAction = "edit-timeline";
    if (inProgress || noItems) {
      editBtn.disabled = true;
      editBtn.title = inProgress ? t("editInProgressDisabled") : t("editEmptyTimelineDisabled");
    }
    editBtn.addEventListener("click", () => {
      if (editBtn.disabled) return;
      closeMenu();
      setEditMode(true);
    });

    const deleteBtn = el("button", "case-menu-item is-danger", trashIcon(), el("span", "", t("deleteCaseRecord")));
    deleteBtn.type = "button";
    deleteBtn.setAttribute("role", "menuitem");
    deleteBtn.dataset.caseMenuAction = "delete-case";
    if (inProgress) {
      deleteBtn.disabled = true;
      deleteBtn.title = t("runningRunProtected");
    }
    deleteBtn.addEventListener("click", () => {
      if (deleteBtn.disabled) return;
      openCaseDeleteSheet();
    });

    const items = [editBtn, deleteBtn];
    menuEl = el("div", "case-menu", editBtn, el("hr", ""), deleteBtn);
    menuEl.setAttribute("role", "menu");
    menuEl.setAttribute("aria-label", t("caseActions"));
    menuEl.tabIndex = -1;
    menuEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu({ restoreFocus: true });
        return;
      }
      if (event.key === "Tab") {
        // Close menu and release scroll-lock cleanly before Tab advances from the trigger.
        closeMenu({ restoreFocus: true });
        return;
      }
      const enabled = items.filter((item) => !item.disabled);
      if (!enabled.length) return;
      const idx = enabled.indexOf(document.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        enabled[(idx + 1) % enabled.length].focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        enabled[(idx - 1 + enabled.length) % enabled.length].focus({ preventScroll: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        enabled[0].focus({ preventScroll: true });
      } else if (event.key === "End") {
        event.preventDefault();
        enabled[enabled.length - 1].focus({ preventScroll: true });
      }
    });
    caseDetail.append(menuEl);
    positionMenu();
    const firstEnabled = items.find((item) => !item.disabled);
    (firstEnabled ?? menuEl).focus({ preventScroll: true });
  }

  menuTrigger?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (menuOpen) closeMenu({ restoreFocus: true });
    else openMenu();
  });

  editCancelBtn.addEventListener("click", () => {
    setEditMode(false, { restoreMenuFocus: true });
  });

  editDoneBtn.addEventListener("click", () => {
    openTimelineDeleteSheet();
  });

  document.addEventListener("pointerdown", (event) => {
    if (!menuOpen || !menuEl) return;
    if (!menuEl.contains(event.target) && !menuTrigger?.contains(event.target)) {
      const interactive = event.target?.closest?.("a, button, input, textarea, select, summary, [tabindex]");
      if (!interactive) event.preventDefault();
      closeMenu({ restoreFocus: !interactive });
    }
  }, { capture: true, signal });

  document.addEventListener("focusin", (event) => {
    if (!menuOpen || !menuEl) return;
    if (!menuEl.contains(event.target) && event.target !== menuTrigger) {
      closeMenu({ restoreFocus: false });
    }
  }, { signal });

  window.addEventListener("keydown", (event) => {
    if (!caseDetail.isConnected || event.defaultPrevented) return;
    if (document.documentElement.classList.contains("al-overlay-open") || document.querySelector(".al-desktop-overlay")) return;
    if (document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      if (menuOpen) {
        event.preventDefault();
        closeMenu({ restoreFocus: true });
        return;
      }
      if (editMode) {
        event.preventDefault();
        setEditMode(false, { restoreMenuFocus: true });
        return;
      }
      if (activeToast) {
        event.preventDefault();
        dismissToast();
        return;
      }
      if (activeExportBarHandler?.dismissFeedback?.()) {
        event.preventDefault();
        return;
      }
      if (event.target?.matches?.("input, textarea, select, [contenteditable]")) return;
      if (document.querySelector(":popover-open")) return;
      event.preventDefault();
      location.hash = "#";
      return;
    }
    if (event.metaKey && !event.ctrlKey && !event.altKey && event.key === "[") {
      if (event.target?.matches?.("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      location.hash = "#";
    }
  }, { signal });

  // Scroll-linked smooth header collapse (respecting prefers-reduced-motion, preserving DOM & focus).
  let measuredFullH = 196;

  function measureExpandedHeight() {
    if (document.querySelector("dialog[open]")) return;
    const spacerW = headerSpacer.getBoundingClientRect().width;
    if (spacerW > 0) {
      summary.style.setProperty("--hdr-col-w", `${spacerW.toFixed(2)}px`);
    }
    const topH = headerTopRow.offsetHeight || 28;
    const bodyH = headerBody.scrollHeight || 140;
    const nextH = Math.max(120, Math.ceil(topH + bodyH + 24));
    if (nextH !== measuredFullH) {
      measuredFullH = nextH;
      headerSpacer.style.setProperty("--hdr-spacer-h", `${measuredFullH}px`);
    }
  }

  function applyHeaderCollapse(remeasure = false) {
    if (!summary.isConnected || !headerSpacer.isConnected) return;
    if (document.querySelector("dialog[open]")) return;
    if (remeasure) measureExpandedHeight();
    const minH = 52;
    const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    const vw = document.documentElement.clientWidth || window.innerWidth || 960;
    const vh = document.documentElement.clientHeight || window.innerHeight || 0;
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - vh);
    const spacerRect = headerSpacer.getBoundingClientRect();
    const top0 = Math.max(12, Math.round(spacerRect.top + scrollTop));
    const range = Math.max(72, top0 + measuredFullH - minH);
    const shortScroll = maxScroll > 0 && maxScroll < range;
    const effectiveRange = shortScroll ? Math.max(48, maxScroll - 1) : range;
    let p = Math.max(0, Math.min(1, scrollTop / effectiveRange));
    if (reducedMotionQuery.matches) {
      const reducedThreshold = shortScroll ? Math.min(range, top0 + 1) : range;
      p = scrollTop >= reducedThreshold ? 1 : 0;
    }

    const colLeft = Math.max(12, spacerRect.left);
    const colW = spacerRect.width > 0 ? spacerRect.width : Math.min(vw - 32, 920);
    const lerp = (a, b, tVal) => a + (b - a) * tVal;
    const clamp01 = (v) => Math.max(0, Math.min(1, v));

    const x = lerp(colLeft, 0, p);
    const y = reducedMotionQuery.matches
      ? (p >= 1 ? 0 : Math.max(0, spacerRect.top))
      : lerp(top0, 0, p);
    const w = lerp(colW, vw, p);
    const h = lerp(measuredFullH, minH, p);
    const r = lerp(16, 0, p);
    const rowTop = lerp(16, 12, p);
    const padX = lerp(20, 16, p);
    const bodyShift = p * Math.max(0, measuredFullH - minH);
    const bodyOp = 1 - clamp01((p - 0.08) / 0.37);
    const titleOp = clamp01((p - 0.25) / 0.35);
    const miniOp = vw >= 720 ? 1 : 1 - clamp01((p - 0.15) / 0.3);
    const bodyHidden = p >= 0.45 || bodyOp <= 0.01;
    const statusDocked = p >= 1 || bodyHidden || bodyShift > 2 || bodyOp < 1;

    summary.style.setProperty("--hdr-x", `${x.toFixed(2)}px`);
    summary.style.setProperty("--hdr-y", `${y.toFixed(2)}px`);
    summary.style.setProperty("--hdr-w", `${w.toFixed(2)}px`);
    summary.style.setProperty("--hdr-h", `${h.toFixed(2)}px`);
    summary.style.setProperty("--hdr-r", `${r.toFixed(2)}px`);
    summary.style.setProperty("--hdr-row-top", `${rowTop.toFixed(2)}px`);
    summary.style.setProperty("--hdr-pad-x", `${padX.toFixed(2)}px`);
    summary.style.setProperty("--hdr-body-y", `${(-bodyShift).toFixed(2)}px`);
    summary.style.setProperty("--hdr-body-op", `${bodyOp.toFixed(3)}`);
    summary.style.setProperty("--hdr-title-op", `${titleOp.toFixed(3)}`);
    summary.style.setProperty("--hdr-status-op", statusDocked ? "1" : "0");
    summary.style.setProperty("--hdr-mini-op", `${miniOp.toFixed(3)}`);
    summary.style.setProperty("--hdr-bg-pct", `${(100 - 14 * p).toFixed(1)}%`);
    summary.dataset.collapseProgress = p.toFixed(3);
    summary.classList.toggle("is-collapsing", p > 0);
    summary.classList.toggle("is-collapsed", p >= 1);
    summary.classList.toggle("is-status-docked", statusDocked);
    summary.classList.toggle("is-narrow-hdr", vw < 720);
    summary.classList.toggle("is-narrow-collapsed", vw < 720 && p >= 0.35);

    if (bodyHidden && headerClip.contains(document.activeElement)) {
      const fallbackControl = editMode
        ? (editCancelBtn.isConnected ? editCancelBtn : editDoneBtn)
        : (backLink.isConnected ? backLink : menuTrigger);
      fallbackControl?.focus({ preventScroll: true });
    }
    headerClip.classList.toggle("is-body-hidden", bodyHidden);
    if ("inert" in headerClip) headerClip.inert = bodyHidden;
    const expandedStatus = identityRow.querySelector(":scope > .status-chip, :scope > .badge");
    if (bodyHidden) {
      headerClip.setAttribute("aria-hidden", "true");
    } else {
      headerClip.removeAttribute("aria-hidden");
    }
    if (statusDocked) {
      collapsedStatus.removeAttribute("aria-hidden");
      expandedStatus?.setAttribute("aria-hidden", "true");
    } else {
      collapsedStatus.setAttribute("aria-hidden", "true");
      expandedStatus?.removeAttribute("aria-hidden");
    }

    if (menuOpen) positionMenu();
  }

  function scheduleHeaderLayout(remeasure = false) {
    applyHeaderCollapse(remeasure);
  }

  window.addEventListener("scroll", () => scheduleHeaderLayout(false), { passive: true, signal });
  window.addEventListener("resize", () => scheduleHeaderLayout(true), { passive: true, signal });
  detailsEl.addEventListener("toggle", () => scheduleHeaderLayout(true), { signal });
  if (typeof reducedMotionQuery.addEventListener === "function") {
    reducedMotionQuery.addEventListener("change", () => applyHeaderCollapse(false), { signal });
  }
  const resizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => scheduleHeaderLayout(true))
    : null;

  let emptyEvidenceCard = null;
  let enterTimer = null;

  function syncEmptyEvidenceCard() {
    if (!emptyEvidenceCard) return;
    const copy = caseEmptyStateCopy(run, { isStatic: Boolean(demoRunsUrl) });
    const h2 = emptyEvidenceCard.querySelector("h2");
    const p = emptyEvidenceCard.querySelector("p");
    if (h2) h2.textContent = copy.title;
    if (p) p.textContent = copy.body;
  }

  function clearEvidenceEnter() {
    if (enterTimer) {
      clearTimeout(enterTimer);
      enterTimer = null;
    }
    evidence.classList.remove("is-entering");
  }

  function mountEvidence({ animate = false } = {}) {
    clearEvidenceEnter();
    if (!exhibits.length) {
      caseDetail.classList.add("is-empty-evidence");
      evidence.classList.add("is-empty-evidence");
      if (!emptyEvidenceCard || !emptyEvidenceCard.isConnected) {
        emptyEvidenceCard = renderCaseEmptyState(run, { isStatic: Boolean(demoRunsUrl) });
        evidence.replaceChildren(emptyEvidenceCard);
      } else {
        syncEmptyEvidenceCard();
      }
      return;
    }
    caseDetail.classList.remove("is-empty-evidence");
    evidence.classList.remove("is-empty-evidence");
    emptyEvidenceCard = null;
    const by = params.get("by");
    const groupBy = run.platform === "web" ? "width" : by === "os" ? "os" : "device";
    const rawValue = params.get("value");
    const matches = new Set(rawValue === null ? [] : exhibits.flatMap(({ item }) => {
      const column = groupColumn(run.platform, item, groupBy);
      if (!column.target && !column.os) return [];
      const legacyTarget = by === "formFactor" && item.formFactor ? ["factor", item.formFactor] :
        by === "os" ? null : item.device ? ["device", item.device] : run.platform === "web" && item.viewport ? ["viewport", item.viewport] : null;
      const legacyKey = JSON.stringify([legacyTarget, ["os", "deviceOs", "device+os"].includes(by) ? item.os ?? null : null]);
      return rawValue === column.key || rawValue === legacyKey ? [column.key] : [];
    }));
    evidenceCtrl = showEvidence(evidence, run, exhibits, {
      groupBy,
      value: matches.size === 1 ? matches.values().next().value : null,
      view: params.get("view") === "grouped" ? "grouped" : "timeline",
    }, {
      onToggleMark: (id) => {
        if (markedForDelete.has(id)) markedForDelete.delete(id);
        else markedForDelete.add(id);
        updateEditPending();
      },
    });
    if (animate && !reducedMotionQuery.matches) {
      evidence.classList.add("is-entering");
      const finish = () => clearEvidenceEnter();
      evidence.addEventListener("animationend", finish, { once: true, signal });
      enterTimer = setTimeout(finish, 260);
    }
  }

  updateNavigation();
  mountEvidence();
  const casePendingTitle = el("strong", "");
  const casePendingList = el("ul", "");
  const casePendingRetryBtn = el("button", "evidence-button", t("pendingLeftoverRetry"));
  casePendingRetryBtn.type = "button";
  casePendingRetryBtn.addEventListener("click", () => {
    void runPendingCleanupRetry(casePendingRetryBtn);
  });
  const casePendingBanner = el("section", "pending-cleanup-banner",
    el("div", "pending-cleanup-banner-copy", casePendingTitle, casePendingList),
    casePendingRetryBtn);
  casePendingBanner.setAttribute("role", "status");
  casePendingBanner.hidden = true;
  function syncCasePendingBanner() {
    if (demoRunsUrl) {
      casePendingBanner.hidden = true;
      casePendingBanner.remove();
      return;
    }
    const matchingLeftovers = (files?.pendingLeftovers ?? []).filter(
      (item) => item.runId === run.id || item.id === run.id || (typeof item.id === "string" && item.id.startsWith(`${run.id}/`)),
    );
    if (matchingLeftovers.length === 0) {
      casePendingBanner.hidden = true;
      casePendingBanner.remove();
      return;
    }
    casePendingBanner.hidden = false;
    casePendingTitle.textContent = t(matchingLeftovers.length === 1 ? "pendingLeftoverOne" : "pendingLeftoverMany", {
      count: formats.count.format(matchingLeftovers.length),
    });
    casePendingList.replaceChildren(...matchingLeftovers.map((item) => el("li", "", item.title || item.id)));
    if (!casePendingRetryBtn.disabled) casePendingRetryBtn.textContent = t("pendingLeftoverRetry");
    if (!casePendingBanner.isConnected && navigation.isConnected) {
      navigation.after(casePendingBanner);
    }
  }
  const announcement = el("span", "sr-only");
  announcement.setAttribute("role", "status");
  announcement.setAttribute("aria-live", "polite");
  caseDetail.append(headerSpacer, summary, navigation, evidence, announcement);
  syncCasePendingBanner();
  app.append(caseDetail);

  resizeObserver?.observe(headerSpacer);
  applyHeaderCollapse(true);

  cleanupCurrentView = () => {
    clearEvidenceEnter();
    cleanup.abort();
    resizeObserver?.disconnect();
    closeMenu();
    evidenceCtrl?.destroy?.();
    activeExportBarHandler = null;
    document.documentElement.classList.remove("is-case-menu-open");
  };

  refreshView = () => {
    const latest = files.runs.find(({ id }) => id === run.id);
    if (!latest) return render();
    updateNavigation();
    syncCasePendingBanner();
    if (sameData(run, latest)) return;
    const prevVerdict = run.verdict;
    const hadExhibits = exhibits.length > 0;
    const exhibitsChanged = run.platform !== latest.platform ||
      !sameData(run.steps, latest.steps) || !sameData(run.checks, latest.checks);
    run = latest;
    if (exhibitsChanged) {
      exhibits = timeline(run);
      const validIds = new Set(exhibits.map(({ item }) => item.id));
      for (const id of [...markedForDelete]) {
        if (!validIds.has(id)) markedForDelete.delete(id);
      }
      updateEditPending();
    }
    syncSummaryContent();
    document.title = `${run.title} · alibai`;
    if (prevVerdict !== run.verdict) {
      announcement.textContent = t(verdicts[run.verdict] ?? "testingChip");
      announcement.lang = locale;
    } else if (!hadExhibits && exhibits.length > 0) {
      announcement.textContent = totalCountBadge.textContent;
      announcement.lang = locale;
    }
    if (!exhibits.length) {
      if (evidenceCtrl) {
        activeComments?.stop();
        activeComments = undefined;
        evidenceCtrl.destroy?.();
        evidenceCtrl = null;
        mountEvidence();
      } else if (emptyEvidenceCard) {
        syncEmptyEvidenceCard();
      } else {
        mountEvidence();
      }
    } else if (evidenceCtrl) {
      evidenceCtrl.update(run, exhibits, exhibitsChanged);
    } else {
      activeComments?.stop();
      activeComments = undefined;
      mountEvidence({ animate: !hadExhibits });
    }
    scheduleHeaderLayout(true);
  };
  return title;
}

function showEvidence(evidence, run, exhibits, state, hooks = {}) {
  const selected = selections.get(run.id) ?? new Set();
  selections.set(run.id, selected);
  const all = el("input", "");
  all.type = "checkbox";
  const headCount = el("span", "head-count");
  const title = el("h2", "");
  const selectAllLabel = el("label", "select-all", all, t("selectAll"));
  const tools = el("div", "evidence-tools", headCount, selectAllLabel);
  const toolbar = el("div", "evidence-head", title, tools);
  const contents = el("div", "evidence-content");
  let timelineList;
  let comments;
  const cards = new Map();
  let controls;
  let visible = [];
  let rowSelections = [];
  let editMode = false;
  let markedIds = new Set();

  function applyCardEditState(id, entry) {
    const marked = editMode && markedIds.has(id);
    entry.card.classList.toggle("is-marked-delete", marked);
    entry.selectLabel.hidden = editMode;
    entry.removeBtn.hidden = !editMode;
    entry.removeBtn.setAttribute("aria-pressed", String(marked));
    const tag = entry.card.querySelector(".tag")?.textContent ?? "";
    entry.removeBtn.setAttribute("aria-label", t(marked ? "unmarkItemForDelete" : "markItemForDelete", { exhibit: tag }));
    entry.undoBtn.hidden = !marked;
    entry.badgeEl.hidden = marked;
  }

  function updateTimeline() {
    const initial = !timelineList;
    if (initial) {
      timelineList = el("ol", "timeline");
      comments = activeComments = caseComments(run.id);
    }
    const currentIds = new Set(exhibits.map(({ item }) => item.id));
    for (const [id, { card }] of cards) {
      if (currentIds.has(id)) continue;
      card.remove();
      comments.threads.delete(id);
      cards.delete(id);
    }
    let next = null;
    for (let index = exhibits.length - 1; index >= 0; index--) {
      const exhibit = exhibits[index];
      const { id } = exhibit.item;
      let entry = cards.get(id);
      const tag = exhibitTag(index);
      const selectionLabel = t("selectExhibit", { exhibit: tag });
      if (!entry) {
        const card = renderExhibit(run, exhibit, index);
        const selectLabel = selectionInput([id], selectionLabel);
        const removeBtn = el("button", "timeline-remove-btn");
        removeBtn.type = "button";
        removeBtn.hidden = true;
        removeBtn.addEventListener("click", () => {
          hooks.onToggleMark?.(id);
          applyCardEditState(id, entry);
        });
        const undoBtn = el("button", "timeline-undo-btn", t("undoAction"));
        undoBtn.type = "button";
        undoBtn.hidden = true;
        undoBtn.addEventListener("click", () => {
          hooks.onToggleMark?.(id);
          applyCardEditState(id, entry);
        });
        const head = card.querySelector(".exhibit-head");
        const badgeEl = head.querySelector(".badge");
        head.prepend(selectLabel, removeBtn);
        head.append(undoBtn);
        const thread = renderCommentThread(run.id, id);
        card.append(thread.section);
        comments.threads.set(id, thread.show);
        if (comments.data !== undefined) thread.show(comments.data);
        entry = { exhibit, card, box: selectLabel.firstChild, selectLabel, removeBtn, undoBtn, badgeEl };
        cards.set(id, entry);
      } else if (!sameData(entry.exhibit, exhibit)) {
        const fresh = renderExhibit(run, exhibit, index);
        const [header, body] = entry.card.children;
        const dialog = body.querySelector("dialog[open]");
        const freshHead = fresh.firstChild;
        const freshBadge = freshHead.querySelector(".badge");
        freshHead.prepend(entry.selectLabel, entry.removeBtn);
        freshHead.append(entry.undoBtn);
        header.replaceWith(freshHead);
        entry.badgeEl = freshBadge;
        if (dialog) {
          if (!entry.nextBody) dialog.addEventListener("close", () => {
            body.replaceWith(entry.nextBody);
            entry.nextBody = undefined;
          }, { once: true });
          entry.nextBody = fresh.firstChild;
        } else body.replaceWith(fresh.firstChild);
        entry.card.className = fresh.className;
        entry.exhibit = exhibit;
      }
      const label = entry.card.querySelector(".tag");
      if (label.textContent !== tag) label.textContent = tag;
      entry.box.setAttribute("aria-label", selectionLabel);
      applyCardEditState(id, entry);
      if (entry.card.parentNode !== timelineList || entry.card.nextSibling !== next) {
        timelineList.insertBefore(entry.card, next);
      }
      next = entry.card;
    }
    if (initial) comments.refresh();
  }

  function selectionInput(ids, label) {
    const box = el("input", "");
    box.type = "checkbox";
    box.setAttribute("aria-label", label);
    box.addEventListener("change", () => {
      for (const id of ids) {
        if (box.checked) selected.add(id);
        else selected.delete(id);
      }
      if (barMode === "success" || barMode === "failure") clearBarFeedback();
      updateSelection();
    });
    return el("label", "exhibit-select", box);
  }

  // Stable bottom selection/export bar (constant 48px height & 24px radius across all states).
  const count = el("span", "selection-count");
  count.setAttribute("aria-live", "polite");
  const clear = el("button", "clear-selection", t("clearSelection"));
  clear.type = "button";
  const remoteSelection = el("div", "remote-selection", count, clear);
  const barSep = el("span", "bar-sep");
  barSep.setAttribute("aria-hidden", "true");
  const pdf = el("button", "evidence-button report-pdf", "PDF");
  pdf.type = "button";
  const html = el("button", "evidence-button primary report-html", t("htmlReport"));
  html.type = "button";
  const reportActions = el("div", "report-actions", pdf, html);

  const feedbackBox = el("div", "remote-feedback");
  feedbackBox.hidden = true;

  const exportStatus = el("p", "export-status sr-only");
  exportStatus.setAttribute("role", "status");
  exportStatus.setAttribute("aria-live", "polite");

  const remote = el("div", "export-remote glass",
    remoteSelection, barSep, reportActions, feedbackBox, exportStatus);
  remote.setAttribute("role", "group");
  remote.setAttribute("aria-label", t("reportActions"));

  let exporting = false;
  let preparingKind = null; // "pdf" | "html" | null
  let barMode = "selection"; // "selection" | "preparing" | "success" | "failure"
  let barData = null;
  let barSuccessTimer = null;
  let barSuccessRemaining = 0;
  let barSuccessStartedAt = 0;
  let barPausedByPointer = false;
  let barPausedByFocus = false;
  let pendingDownloadResolve = null;
  let pendingDownloadTimer = null;
  let activeHtmlExportRequestId = null;

  const restoredBar = preservedExportBarStates.get(run.id);
  if (restoredBar) {
    preservedExportBarStates.delete(run.id);
    if (restoredBar.barMode === "success" || restoredBar.barMode === "failure") {
      barMode = restoredBar.barMode;
      barData = restoredBar.barData;
      barSuccessRemaining = restoredBar.barSuccessRemaining ?? 0;
      barPausedByPointer = Boolean(restoredBar.barPausedByPointer);
    }
  }

  function stopSuccessTimer() {
    if (barSuccessTimer) {
      clearTimeout(barSuccessTimer);
      barSuccessTimer = null;
    }
  }

  function pauseSuccessTimer() {
    if (!barSuccessTimer) return;
    stopSuccessTimer();
    barSuccessRemaining = Math.max(0, barSuccessRemaining - (Date.now() - barSuccessStartedAt));
  }

  function scheduleSuccessAutoReturn() {
    if (barMode !== "success" || barPausedByPointer || barPausedByFocus) return;
    stopSuccessTimer();
    barSuccessStartedAt = Date.now();
    barSuccessTimer = setTimeout(() => {
      if (barMode === "success") {
        clearBarFeedback();
        updateSelection();
      }
    }, Math.max(0, barSuccessRemaining));
  }

  function clearBarFeedback() {
    stopSuccessTimer();
    barMode = exporting ? "preparing" : "selection";
    barData = null;
    barSuccessRemaining = 0;
    barPausedByPointer = false;
    barPausedByFocus = false;
    feedbackBox.replaceChildren();
    feedbackBox.hidden = true;
    remote.removeAttribute("data-bar-state");
    remote.removeAttribute("data-failure-reason");
    remote.classList.remove("is-success", "is-failure", "is-preparing");
  }

  function renderExportButtonContent(button, kind, defaultLabel) {
    const busy = exporting && preparingKind === kind;
    button.classList.toggle("is-busy", busy);
    if (busy) {
      button.setAttribute("aria-busy", "true");
      const spinner = el("span", "bar-spinner");
      spinner.setAttribute("aria-hidden", "true");
      button.replaceChildren(spinner, el("span", "", t("preparingShort")));
    } else {
      button.removeAttribute("aria-busy");
      button.textContent = defaultLabel;
    }
  }

  function renderBarFeedback() {
    if (barMode !== "success" && barMode !== "failure") {
      feedbackBox.hidden = true;
      feedbackBox.replaceChildren();
      remoteSelection.hidden = false;
      barSep.hidden = false;
      reportActions.hidden = false;
      remote.dataset.barState = barMode;
      remote.classList.toggle("is-preparing", barMode === "preparing");
      remote.classList.remove("is-success", "is-failure");
      return;
    }

    remoteSelection.hidden = true;
    barSep.hidden = true;
    reportActions.hidden = true;
    feedbackBox.hidden = false;
    remote.dataset.barState = barMode;
    remote.classList.toggle("is-success", barMode === "success");
    remote.classList.toggle("is-failure", barMode === "failure");
    remote.classList.remove("is-preparing");

    if (barMode === "success") {
      remote.removeAttribute("data-failure-reason");
      const iconEl = el("span", "bar-icon ok");
      iconEl.setAttribute("aria-hidden", "true");
      const titleKey = barData?.kind === "pdf" ? "pdfExportReady" : "downloadSavedTitle";
      const titleText = t(titleKey);
      const labelWrap = el("div", "remote-feedback-label", iconEl, el("b", "remote-feedback-title", titleText));
      const shortPath = barData?.displayPath ? pathBasename(barData.displayPath) : barData?.filename || "";
      if (shortPath) {
        const pathEl = el("span", "remote-feedback-path", shortPath);
        pathEl.title = barData?.path || barData?.displayPath || shortPath;
        labelWrap.append(pathEl);
      }
      const actions = [];
      if (barData?.path && desktopInvoke) {
        const revealBtn = el("button", "evidence-button remote-reveal", t("revealInFinder"));
        revealBtn.type = "button";
        revealBtn.addEventListener("click", async () => {
          revealBtn.disabled = true;
          try {
            await desktopInvoke("reveal_in_finder", { path: barData.path });
          } catch {
            showToast({ message: t("revealInFinderError"), tone: "error", key: "revealInFinderError" });
          } finally {
            revealBtn.disabled = false;
          }
        });
        actions.push(revealBtn);
      }
      const dismissBtn = el("button", "remote-dismiss", closeXIcon());
      dismissBtn.type = "button";
      dismissBtn.setAttribute("aria-label", t("closeAction"));
      dismissBtn.title = t("closeAction");
      dismissBtn.addEventListener("click", () => {
        clearBarFeedback();
        updateSelection();
      });
      actions.push(dismissBtn);
      feedbackBox.replaceChildren(labelWrap, el("div", "remote-feedback-actions", ...actions));
      exportStatus.textContent = titleText;
      return;
    }

    // Failure state inside bar: Retry + Close, preserving selection.
    const iconEl = el("span", "bar-icon bad");
    iconEl.setAttribute("aria-hidden", "true");
    const failKey = barData?.kind === "pdf"
      ? "pdfExportFailed"
      : barData?.timedOut
        ? "downloadTimeoutTitle"
        : "downloadFailedTitle";
    const failText = t(failKey);
    if (barData?.timedOut) remote.dataset.failureReason = "timeout";
    else remote.removeAttribute("data-failure-reason");
    const labelWrap = el("div", "remote-feedback-label", iconEl, el("b", "remote-feedback-title", failText));
    const retryBtn = el("button", "evidence-button remote-retry", t("retryAction"));
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      const retryKind = barData?.kind === "pdf" ? "pdf" : "html";
      void runExport(retryKind === "pdf");
    });
    const closeBtn = el("button", "evidence-button remote-close-fail", t("closeAction"));
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => {
      clearBarFeedback();
      updateSelection();
    });
    feedbackBox.replaceChildren(labelWrap, el("div", "remote-feedback-actions", retryBtn, closeBtn));
    exportStatus.textContent = failText;
  }

  function showBarSuccess(data) {
    stopSuccessTimer();
    barMode = "success";
    barData = data;
    const timeoutMs = Number.isFinite(showDownloadToast.autoDismissMs) && showDownloadToast.autoDismissMs > 0
      ? showDownloadToast.autoDismissMs
      : EXPORT_BAR_SUCCESS_TIMEOUT_MS;
    barSuccessRemaining = timeoutMs;
    renderBarFeedback();
    updateSelection();
    scheduleSuccessAutoReturn();
  }

  function showBarFailure(data) {
    stopSuccessTimer();
    barMode = "failure";
    barData = data;
    renderBarFeedback();
    updateSelection();
  }

  remote.addEventListener("pointerenter", () => {
    if (barMode === "success") {
      barPausedByPointer = true;
      pauseSuccessTimer();
    }
  });
  remote.addEventListener("pointerleave", () => {
    if (barMode === "success") {
      barPausedByPointer = false;
      scheduleSuccessAutoReturn();
    }
  });
  remote.addEventListener("focusin", () => {
    if (barMode === "success") {
      barPausedByFocus = true;
      pauseSuccessTimer();
    }
  });
  remote.addEventListener("focusout", (event) => {
    if (barMode === "success" && !remote.contains(event.relatedTarget)) {
      barPausedByFocus = false;
      scheduleSuccessAutoReturn();
    }
  });

  function updateSelection() {
    for (const [id, { box }] of cards) box.checked = selected.has(id);
    for (const { ids, box } of rowSelections) {
      box.checked = ids.every((id) => selected.has(id));
      box.indeterminate = !box.checked && ids.some((id) => selected.has(id));
    }
    all.disabled = visible.length === 0 || editMode;
    all.checked = !all.disabled && visible.every((id) => selected.has(id));
    all.indeterminate = !all.checked && visible.some((id) => selected.has(id));
    count.textContent = t("selectedCount", { count: formats.count.format(selected.size) });
    headCount.textContent = !editMode && selected.size ? count.textContent : "";
    const showBar = !editMode && (selected.size > 0 || barMode === "success" || barMode === "failure" || exporting);
    remote.hidden = !showBar;
    clear.disabled = exporting;
    html.disabled = pdf.disabled = exporting;
    renderExportButtonContent(pdf, "pdf", "PDF");
    renderExportButtonContent(html, "html", t("htmlReport"));
    renderBarFeedback();
  }

  all.addEventListener("change", () => {
    for (const id of visible) {
      if (all.checked) selected.add(id);
      else selected.delete(id);
    }
    if (barMode === "success" || barMode === "failure") clearBarFeedback();
    updateSelection();
  });

  clear.addEventListener("click", () => {
    if (exporting) return;
    selected.clear();
    clearBarFeedback();
    all.focus({ preventScroll: true });
    updateSelection();
  });

  async function runExport(print) {
    if (exporting || selected.size === 0) return;
    stopSuccessTimer();
    exporting = true;
    preparingKind = print ? "pdf" : "html";
    barMode = "preparing";
    barData = null;
    exportStatus.textContent = t("preparingReport");
    updateSelection();
    const requestId = print ? null : crypto.randomUUID();
    try {
      const group = state.view === "grouped" ? state.groupBy : undefined;
      const snapshotSelected = new Set(selected);
      if (!print && desktopInvoke) {
        activeHtmlExportRequestId = requestId;
        let downloadEventPayload = null;
        let downloadSettled = false;
        let startDownloadTimeout = () => {};
        const waitForDownload = new Promise((resolve) => {
          pendingDownloadResolve = (payload) => {
            if (downloadSettled || activeHtmlExportRequestId !== requestId) return false;
            if (!payload || typeof payload.requestId !== "string" || payload.requestId !== requestId) {
              return false;
            }
            downloadSettled = true;
            clearTimeout(pendingDownloadTimer);
            pendingDownloadTimer = null;
            pendingDownloadResolve = null;
            activeHtmlExportRequestId = null;
            downloadEventPayload = payload;
            resolve(payload);
            return true;
          };
          startDownloadTimeout = () => {
            if (downloadSettled || activeHtmlExportRequestId !== requestId) return;
            const waitMs = Number.isFinite(exportReport.desktopDownloadTimeoutMs) && exportReport.desktopDownloadTimeoutMs > 0
              ? exportReport.desktopDownloadTimeoutMs
              : 8000;
            pendingDownloadTimer = setTimeout(() => {
              if (downloadSettled) return;
              downloadSettled = true;
              pendingDownloadTimer = null;
              if (activeHtmlExportRequestId === requestId) {
                activeHtmlExportRequestId = null;
                pendingDownloadResolve = null;
              }
              resolve(null);
            }, waitMs);
          };
        });
        const result = await exportReport(run, exhibits, snapshotSelected, false, group, { requestId });
        startDownloadTimeout();
        const eventResult = await waitForDownload;
        exporting = false;
        preparingKind = null;
        if (eventResult?.success && eventResult.requestId === requestId) {
          showBarSuccess({
            kind: "html",
            path: eventResult.path || "",
            displayPath: eventResult.displayPath || eventResult.path || "",
            filename: result?.filename || "",
          });
        } else {
          showBarFailure({ kind: "html", timedOut: !eventResult && !downloadEventPayload });
        }
        return;
      }

      const result = await exportReport(run, exhibits, snapshotSelected, print, group, requestId ? { requestId } : undefined);
      exporting = false;
      preparingKind = null;
      if (print || (result?.confirmed === true && result?.requestId === requestId)) {
        showBarSuccess({
          kind: print ? "pdf" : "html",
          path: result?.path || "",
          displayPath: result?.displayPath || result?.path || "",
          filename: result?.filename || "",
        });
      } else {
        // Browser `<a download>` has no verified save-completion signal: preserve selection without fake saved success.
        clearBarFeedback();
        updateSelection();
        exportStatus.textContent = t("downloadStartedStatus");
      }
    } catch {
      if (pendingDownloadTimer) {
        clearTimeout(pendingDownloadTimer);
        pendingDownloadTimer = null;
      }
      if (requestId && activeHtmlExportRequestId === requestId) {
        activeHtmlExportRequestId = null;
        pendingDownloadResolve = null;
      }
      exporting = false;
      preparingKind = null;
      showBarFailure({ kind: print ? "pdf" : "html" });
    }
  }

  html.addEventListener("click", () => { void runExport(false); });
  pdf.addEventListener("click", () => { void runExport(true); });

  activeExportBarHandler = {
    handleDownloadFinished(payload) {
      const eventRequestId = typeof payload?.requestId === "string" ? payload.requestId.trim() : "";
      if (!activeHtmlExportRequestId || !pendingDownloadResolve || !eventRequestId || eventRequestId !== activeHtmlExportRequestId) {
        // Ignore stray or stale completion events when no matching HTML export request is pending.
        return false;
      }
      const success = Boolean(payload?.success);
      const fullPath = typeof payload?.path === "string" && payload.path.trim() ? payload.path.trim() : "";
      const displayPath = typeof payload?.displayPath === "string" && payload.displayPath.trim()
        ? payload.displayPath.trim()
        : fullPath;
      return pendingDownloadResolve({ requestId: eventRequestId, success, path: fullPath, displayPath });
    },
    refreshLocale() {
      if (!remote.isConnected) return;
      clear.textContent = t("clearSelection");
      remote.setAttribute("aria-label", t("reportActions"));
      updateSelection();
    },
    dismissFeedback() {
      if (barMode === "success" || barMode === "failure") {
        clearBarFeedback();
        updateSelection();
        return true;
      }
      return false;
    },
    captureState() {
      if (barMode !== "success" && barMode !== "failure") return null;
      const remaining = barSuccessTimer
        ? Math.max(0, barSuccessRemaining - (Date.now() - barSuccessStartedAt))
        : barSuccessRemaining;
      return { barMode, barData, barSuccessRemaining: remaining, barPausedByPointer };
    },
  };

  function showView(model, ids) {
    rowSelections = [];
    toolbar.classList.toggle("grouped-evidence-head", Boolean(model));
    title.textContent = t(model ? "groupedEvidence" : "timeline");
    if (model && !editMode) {
      visible = exhibits.map(({ item }) => item.id);
      const previous = demoRunsUrl ? null : contents.querySelector(".grouped-view");
      const grouped = renderGroupedView(run, model, {
        startRows: () => { rowSelections = []; },
        selectRow: (ids, action) => {
          const label = selectionInput(ids, t("selectAction", { action }));
          rowSelections.push({ ids, box: label.firstChild });
          return label;
        },
        updateSelection,
      }, previous);
      if (!previous) contents.replaceChildren(grouped);
    } else {
      if (!timelineList) updateTimeline();
      visible = editMode ? exhibits.map(({ item }) => item.id) : (ids ?? exhibits.map(({ item }) => item.id));
      const visibleIds = new Set(visible);
      for (const [id, entry] of cards) {
        entry.card.hidden = !visibleIds.has(id);
        applyCardEditState(id, entry);
      }
      if (contents.firstChild !== timelineList) contents.replaceChildren(timelineList);
      clearGroupedLayout();
    }
    updateSelection();
  }

  function updateView() {
    const targets = caseTargetLabels(run.platform, exhibits.map(({ item }) => item));
    const targetCount = run.platform === "web" ? new Set(exhibits.flatMap(({ item }) => {
      const { key } = groupColumn(run.platform, item, "width");
      return item.viewport ? [key] : [];
    })).size : targets.length;
    controls?.remove();
    selectAllLabel.hidden = editMode;
    if (!editMode && (state.view === "grouped" || targetCount > 1)) {
      controls = renderExhibitTargetFilters(run, exhibits, state, showView);
      toolbar.insertBefore(controls, tools);
    } else showView();
  }

  updateView();
  evidence.replaceChildren(toolbar, contents, remote);
  if (barMode === "success" && barSuccessRemaining > 0) {
    scheduleSuccessAutoReturn();
  }

  return {
    update(latest, nextExhibits, changed) {
      run = latest;
      exhibits = nextExhibits;
      if (!changed) return;
      const ids = new Set(exhibits.map(({ item }) => item.id));
      for (const id of selected) if (!ids.has(id)) selected.delete(id);
      if (timelineList) updateTimeline();
      updateView();
    },
    setEditMode(nextEdit, marked) {
      editMode = nextEdit;
      markedIds = marked;
      if (editMode) {
        if (barMode === "success" || barMode === "failure") clearBarFeedback();
      }
      updateView();
    },
    destroy() {
      stopSuccessTimer();
      if (pendingDownloadTimer) {
        clearTimeout(pendingDownloadTimer);
        pendingDownloadTimer = null;
      }
      pendingDownloadResolve = null;
      activeHtmlExportRequestId = null;
      if (activeExportBarHandler) activeExportBarHandler = null;
    },
  };
}

function columnLabel({ target, os }) {
  return target?.[0] === "width" ? t("widthPx", { width: target[1] }) : target?.[1] ?? os;
}

function renderExhibitTargetFilters(run, exhibits, state, showView) {
  const web = run.platform === "web";
  const groups = ["device", "os"].map((value) => [value, t(exhibitGroups[value])]);
  const modes = [["timeline", t("timelineMode")], ["grouped", t("groupedMode")]];
  const values = el("div", "target-filter-values");
  values.setAttribute("role", "group");
  values.setAttribute("aria-label", t("targetFilters"));

  function save() {
    const params = new URLSearchParams({ view: state.view });
    if (!web) params.set("by", state.groupBy);
    if (state.value !== null) params.set("value", state.value);
    history.replaceState(history.state, "", `#case/${run.id}?${params}`);
  }

  const groupBy = web ? null : targetSegment(t("groupTargetsBy"), groups, state.groupBy, (value) => {
    if (value === state.groupBy) return;
    state.groupBy = value;
    state.value = null;
    save();
    renderValues();
  });
  const view = targetSegment(t("evidenceView"), modes, state.view, (value) => {
    if (value === state.view) return;
    state.view = value;
    save();
    renderValues();
  });

  function renderValues() {
    for (const [segment, options, active] of [[groupBy, groups, state.groupBy], [view, modes, state.view]]) {
      if (segment) [...segment.children].forEach((button, i) => button.setAttribute("aria-pressed", String(options[i][0] === active)));
    }
    const model = groupEvidence(run, state.groupBy);
    values.hidden = state.view === "grouped" || !model.columns.length;
    if (state.view === "grouped") {
      values.replaceChildren();
      showView(model);
      return;
    }
    const entries = new Map([[null, { label: t("all"), items: exhibits.map(({ item }) => item), column: null }],
      ...model.columns.map((column, i) => [column.key, { label: columnLabel(column), column,
        items: model.rows.flatMap(({ cells }) => cells[i]?.exhibits.map(({ item }) => item) ?? []) }])]);
    if (!entries.has(state.value)) state.value = null;
    const chips = [...entries].map(([key, { label, items, column }]) => {
      const fails = items.filter(({ result }) => result === "fail").length;
      const chip = targetButton(label, "chip", () => {
        state.value = key;
        save();
        apply();
      });
      if (key !== null) chip.prepend(targetIcon(web, column));
      chip.setAttribute("aria-label", `${label} · ${t("groupEvidenceCount", { count: items.length })}${fails ? ` · ${t("targetFailures", { count: fails })}` : ""}`);
      chip.append(el("span", "target-filter-count mono", formats.count.format(items.length)));
      if (fails) chip.append(el("span", "target-filter-fails mono", formats.count.format(fails)));
      return chip;
    });
    values.replaceChildren(...chips);
    function apply() {
      [...entries.keys()].forEach((key, i) => chips[i].setAttribute("aria-pressed", String(state.value === key)));
      showView(null, entries.get(state.value).items.map(({ id }) => id));
    }
    apply();
  }
  renderValues();
  return el("div", "evidence-controls", ...(groupBy ? [groupBy] : []), values, view);
}

function exhibitTag(index) {
  const number = index < 26 ? String.fromCharCode(65 + index) : formats.count.format(index + 1);
  return t("exhibitNumber", { number });
}

function renderExhibit(run, { kind, item }, index, reportImages) {
  const isStep = kind === "ui";
  const name = isStep ? item.action : item.target.split("(")[0].trim();
  const title = isStep ? name : name.split(/[./\\:#›\s]+/).filter(Boolean).at(-1) ?? t("logicCheck");
  const titleNode = el("h3", isStep ? "" : "logic-title", title);
  const header = el("header", "exhibit-head", el("span", "tag", exhibitTag(index)),
    el("span", "kind mono", t(isStep ? "uiStep" : "logicCheck")), titleNode);
  const target = evidenceTargetLabel(run.platform, item);
  if (target) header.append(targetChip(run.platform === "web", target, item));
  if (item.createdAt) {
    const time = el("time", "exhibit-time mono", formats.time.format(new Date(item.createdAt)));
    time.dateTime = item.createdAt;
    time.title = formats.timestamp.format(new Date(item.createdAt));
    header.append(time);
  }
  header.append(badge(item.result, item.result));
  const content = isStep ? renderScreenshots(run.id, item, reportImages, run.platform) : renderCheck(item);
  return el("li", `exhibit ${item.result}`, header, content);
}

async function screenshotPng(image) {
  await image.decode();
  if (new URL(image.src).pathname.toLowerCase().endsWith(".png")) {
    const response = await fetch(image.src);
    if (!response.ok) throw new Error("Screenshot unavailable");
    return response.blob();
  }
  const canvas = el("canvas", "");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext("2d").drawImage(image, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png");
  });
}

function showCopyStatus(button, message, label) {
  clearTimeout(copyTimeout);
  (button.closest("dialog") ?? document.body).append(copyStatus);
  copyStatus.textContent = t(message, { label });
  const anchor = button.getBoundingClientRect();
  const { width, height } = copyStatus.getBoundingClientRect();
  const viewport = document.documentElement;
  const gap = 8;
  const below = anchor.bottom + gap;
  const bottom = viewport.clientHeight - gap - height;
  const top = below <= bottom ? below : anchor.top - gap - height;
  copyStatus.style.top = `${Math.max(gap, Math.min(top, bottom))}px`;
  copyStatus.style.left = `${Math.max(gap, Math.min(anchor.right, viewport.clientWidth - gap) - width)}px`;
}

async function copyScreenshot(image, button, label) {
  if (copying) {
    showCopyStatus(button, "screenshotCopyBusy");
    return;
  }
  copying = true;
  showCopyStatus(button, "screenshotCopyPending", label);
  let png;
  let message;
  try {
    // Start the clipboard write within the gesture, even when PNG data is still pending.
    if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error("Image clipboard unavailable");
    png = screenshotPng(image);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    message = "screenshotCopied";
  } catch {
    png?.catch(() => {});
    message = "screenshotCopyFailed";
  } finally {
    copying = false;
  }
  if (button.isConnected) showCopyStatus(button, message, label);
  else copyStatus.textContent = "";
  copyTimeout = setTimeout(() => { copyStatus.textContent = ""; }, 4000);
}

function screenshotUrl(runId, path) {
  return `./screenshots/${runId}/${encodeURIComponent(path.split("/")[1])}`;
}

function screenshotSides(step) {
  if (step.reference) return { reference: ["referenceImage", step.reference] };
  return {
    ...(step.design ? { design: [step.design.frameUrl ? "figmaFrame" : "designImage", step.design.image] } : {}),
    ...(step.capture || !step.design || step.before ? { before: [step.capture ? "baseBuild" : "before", step.before] } : {}),
    after: [step.capture ? "finalBuild" : step.design ? "currentApp" : "after", step.after],
  };
}

function screenshotGroups(sides, available) {
  const { reference, design, before, after } = sides;
  if (reference) return [{ title: "referenceCapture", sides: [reference] }];
  if (!design) return [{ title: before[0] === "baseBuild" ? "codeComparison" : "manualScreenshots", sides: [before, after] }];
  const codeTitle = before?.[0] === "baseBuild" ? "codeComparison" : "manualScreenshots";
  if (before && available(before) && available(after)) {
    const code = { title: codeTitle, sides: [before, after] };
    const fixedDesign = { title: "designComparison", sides: [design] };
    return available(design) ? [fixedDesign, code] : [code, fixedDesign];
  }
  return [
    { title: "designComparison", sides: before && available(before) ? [design] : [design, after] },
    ...(before ? [{ title: codeTitle, sides: available(before) ? [before, after] : [before] }] : []),
  ];
}

function screenshotImage(runId, step, [side, path], lazy = false) {
  const image = el("img", "shot");
  image.alt = t("screenshotAlt", { label: t(side), action: step.action });
  if (lazy) image.loading = "lazy";
  image.src = screenshotUrl(runId, path);
  return image;
}

function renderScreenshots(runId, step, reportImages, platform) {
  const sides = screenshotSides(step);
  if (!reportImages) return renderLiveScreenshots(runId, step, sides, platform);
  const imageEntry = (path) => {
    const entry = reportImages.get(path);
    return typeof entry === "string" ? { src: entry, portrait: false } : entry ?? null;
  };
  const groups = screenshotGroups(sides, ([, path]) => Boolean(imageEntry(path)?.src));
  const ordered = groups.flatMap(({ sides }) => sides);
  const loadedEntries = ordered.map(([, path]) => imageEntry(path)).filter((entry) => Boolean(entry?.src));
  const availableCount = loadedEntries.length;
  const allPortrait = availableCount > 0 && loadedEntries.every((entry) => Boolean(entry.portrait));
  const firstPortrait = ordered.length === 2 && Boolean(imageEntry(ordered[0][1])?.portrait);
  const secondPortrait = ordered.length === 2 && Boolean(imageEntry(ordered[1][1])?.portrait);
  const isMixedPair = ordered.length === 2 && availableCount === 2 && firstPortrait !== secondPortrait;
  const stills = el("div", "screenshot-pair capture-stills");
  stills.classList.toggle("capture-trio", ordered.length === 3);
  stills.classList.toggle("single", availableCount < 2);
  stills.classList.toggle("is-portrait-pair", ordered.length === 2 && allPortrait);
  stills.classList.toggle("is-portrait-single", ordered.length === 1 && allPortrait);
  stills.classList.toggle("is-mixed-portrait-first", isMixedPair && firstPortrait);
  stills.classList.toggle("is-mixed-portrait-last", isMixedPair && secondPortrait);
  for (const [side, path] of ordered) {
    const label = t(side);
    const entry = imageEntry(path);
    const thumb = el("div", "thumb");
    if (entry?.src) {
      thumb.classList.toggle("portrait", Boolean(entry.portrait));
      const image = el("img", "shot");
      image.alt = t("screenshotAlt", { label, action: step.action });
      image.src = entry.src;
      thumb.append(image);
    } else {
      thumb.append(el("div", "missing", t(path ? "screenshotError" : "noScreenshot")));
    }
    stills.append(el("figure", "", el("figcaption", "label", label), thumb));
  }
  const gallery = el("div", "exhibit-body capture-gallery", stills);
  if (step.design?.frameUrl) {
    const frame = link(t("figmaLink"), step.design.frameUrl);
    frame.rel = "noreferrer";
    gallery.append(el("p", "capture-details muted", frame));
  }
  if (step.note) gallery.append(el("p", "note", step.note));
  return gallery;
}

function renderLiveScreenshots(runId, step, sides, platform) {
  const loading = el("p", "muted", t("loadingScreenshots"));
  loading.setAttribute("role", "status");
  const gallery = el("div", "exhibit-body capture-gallery", loading);
  const pictures = new Map();
  Promise.all(Object.values(sides).map(async (side) => {
    if (!side[1]) return;
    const image = screenshotImage(runId, step, side);
    try {
      await image.decode();
      pictures.set(side, image);
    } catch {
      // The corresponding caption still shows which capture failed.
    }
  })).then(() => {
    const groups = screenshotGroups(sides, (side) => pictures.has(side));
    const ordered = groups.flatMap(({ sides }) => sides);
    const pair = groups.find(({ sides }) => sides.length === 2 && sides.every((side) => pictures.has(side)))?.sides;
    const frameUrl = (side) => side === sides.design ? step.design.frameUrl : undefined;
    const targetSubtitle = platform ? evidenceTargetLabel(platform, step) : [step.device, step.os].filter(Boolean).join(" · ");

    // Build exact display-order photo list for THIS timeline item only (including broken-path screenshots).
    const itemPhotos = [];
    const photoBySide = new Map();
    for (const side of ordered) {
      const [labelKey, path] = side;
      if (!path) continue;
      const entry = {
        side: labelKey,
        action: step.action,
        targetSubtitle,
        src: screenshotUrl(runId, path),
        frameUrl: frameUrl(side),
        image: pictures.get(side) ?? null,
        trigger: null,
      };
      photoBySide.set(side, entry);
      itemPhotos.push(entry);
    }

    function still(side) {
      const [label, path] = side;
      const image = pictures.get(side);
      const photoEntry = photoBySide.get(side);
      const thumb = el("div", "thumb");
      if (image) {
        thumb.classList.toggle("portrait", image.naturalWidth < image.naturalHeight);
        const [enlarge, tools] = screenshotActions(gallery, step.action, label, image, frameUrl(side), true, {
          photos: itemPhotos,
          index: itemPhotos.indexOf(photoEntry),
        });
        if (photoEntry) photoEntry.trigger = enlarge;
        thumb.append(enlarge, tools);
      } else if (path && photoEntry) {
        const brokenLabel = t("enlargeScreenshot", { label: t(label), action: step.action });
        const brokenBtn = el("button", "shot-open shot-open-broken", el("div", "missing", t("screenshotError")));
        brokenBtn.type = "button";
        brokenBtn.setAttribute("aria-label", brokenLabel);
        brokenBtn.setAttribute("aria-haspopup", "dialog");
        brokenBtn.addEventListener("click", () => {
          openPhotoZoomDialog({
            container: brokenBtn.closest("dialog") ?? gallery,
            photos: itemPhotos,
            startIndex: itemPhotos.indexOf(photoEntry),
          });
        });
        photoEntry.trigger = brokenBtn;
        thumb.append(brokenBtn);
      } else {
        thumb.append(el("div", "missing", t(path ? "screenshotError" : "noScreenshot")));
      }
      return el("figure", "", el("figcaption", "label", t(label)), thumb);
    }

    function fixedStill(side) {
      const [label, path] = side;
      const image = pictures.get(side);
      const thumb = el("div", "thumb");
      const captionId = `compare-caption-${crypto.randomUUID()}`;
      const caption = el("figcaption", "label", t(label));
      caption.id = captionId;
      const stage = el("div", "compare-stage compare-stage-still", caption, thumb);
      if (image) {
        thumb.classList.toggle("portrait", image.naturalWidth < image.naturalHeight);
        thumb.append(image);
        const actions = el("div", "capture-actions capture-actions-still",
          ...screenshotActions(gallery, step.action, label, image, frameUrl(side), false));
        stage.append(actions);
        stage.style.setProperty("--photo-ratio", image.naturalWidth / image.naturalHeight);
        stage.classList.toggle("portrait", image.naturalWidth < image.naturalHeight);
      } else {
        thumb.append(el("div", "missing", t(path ? "screenshotError" : "noScreenshot")));
      }
      const viewport = el("div", "compare-viewport", stage);
      const figure = el("figure", "", viewport);
      figure.setAttribute("aria-labelledby", captionId);
      return figure;
    }

    const loadedImages = ordered.map((side) => pictures.get(side)).filter(Boolean);
    const allPortrait = loadedImages.length > 0 && loadedImages.every((img) => img.naturalWidth < img.naturalHeight);
    const isPortraitSide = (side) => {
      const img = pictures.get(side);
      return Boolean(img && img.naturalWidth < img.naturalHeight);
    };
    const firstPortrait = ordered.length === 2 && isPortraitSide(ordered[0]);
    const secondPortrait = ordered.length === 2 && isPortraitSide(ordered[1]);
    const isMixedPair = ordered.length === 2 && loadedImages.length === 2 && firstPortrait !== secondPortrait;
    const stills = el("div", "screenshot-pair capture-stills", ...ordered.map(still));
    stills.classList.toggle("capture-trio", ordered.length === 3);
    stills.classList.toggle("single", pictures.size < 2);
    stills.classList.toggle("is-portrait-pair", ordered.length === 2 && allPortrait);
    stills.classList.toggle("is-portrait-single", ordered.length === 1 && allPortrait);
    stills.classList.toggle("is-mixed-portrait-first", isMixedPair && firstPortrait);
    stills.classList.toggle("is-mixed-portrait-last", isMixedPair && secondPortrait);
    loading.replaceWith(stills);
    const note = step.note ? el("p", "note", step.note) : null;
    if (!pair) {
      if (note) gallery.append(note);
      return;
    }

    let position = "50";
    const enlarge = iconControl(el("button", "icon-control compare-toggle"), t("enlargeComparison"),
      "M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5m8-11v16");
    enlarge.type = "button";
    enlarge.setAttribute("aria-haspopup", "dialog");
    enlarge.addEventListener("click", () => {
      stills.style.minHeight = `${stills.offsetHeight}px`;
      const scrollArea = gallery.closest(".grouped-dialog-body");
      const scrollPosition = [window.scrollX, window.scrollY];
      const areaTop = scrollArea?.scrollTop;
      const mounts = [...pictures.values()].map((image) => [image, image.parentNode]);
      const images = pair.map((side) => pictures.get(side));
      const [leftImage, rightImage] = images;
      const leftRatio = leftImage.naturalWidth / leftImage.naturalHeight;
      const rightRatio = rightImage.naturalWidth / rightImage.naturalHeight;
      const mismatched = Math.abs(leftRatio - rightRatio) / Math.max(leftRatio, rightRatio) > 0.02;
      const actionGroups = pair.map(([label], index) => {
        const image = images[index];
        return screenshotActions(gallery, step.action, label, image, frameUrl(pair[index]), false);
      });
      const width = Math.max(...images.map((image) => image.naturalWidth));
      const height = Math.max(...images.map((image) => image.naturalHeight));
      let frame;
      let comparisonControl;
      if (mismatched) {
        const notice = el("p", "compare-mismatch", t("dimensionMismatch", {
          before: `${leftImage.naturalWidth}×${leftImage.naturalHeight}`,
          after: `${rightImage.naturalWidth}×${rightImage.naturalHeight}`,
        }));
        notice.setAttribute("role", "status");
        const sideBySide = el("div", "compare-side-by-side", ...pair.map(([label], index) => {
          const image = images[index];
          image.classList.remove("after");
          const captionId = `compare-caption-${crypto.randomUUID()}`;
          const caption = el("figcaption", "label",
            el("span", "", t(label)),
            el("span", "mono muted", `${image.naturalWidth}×${image.naturalHeight}`));
          caption.id = captionId;
          const thumb = el("div", "thumb", image);
          thumb.classList.toggle("portrait", image.naturalWidth < image.naturalHeight);
          const sideActions = el("div",
            `capture-actions ${index === 0 ? "capture-actions-left" : "capture-actions-right"}`,
            ...actionGroups[index]);
          const stage = el("div",
            `compare-stage compare-stage-mismatch ${index === 0 ? "compare-stage-mismatch-left" : "compare-stage-mismatch-right"}`,
            caption,
            ...(index === 0 ? [sideActions, thumb] : [thumb, sideActions]));
          stage.style.setProperty("--photo-ratio", image.naturalWidth / image.naturalHeight);
          const viewport = el("div", "compare-viewport", stage);
          const figure = el("figure", "", viewport);
          figure.setAttribute("aria-labelledby", captionId);
          return figure;
        }));
        frame = el("div", "capture-frame capture-mismatched", notice, sideBySide);
      } else {
        const sideActions = actionGroups.map((controls, index) =>
          el("div", `capture-actions ${index === 0 ? "capture-actions-left" : "capture-actions-right"}`, ...controls));
        comparisonControl = comparisonContent(step.action, images, pair.map(([label]) => label), position, sideActions, width / height);
        frame = el("div", "capture-frame", ...comparisonControl.nodes);
      }
      const layout = el("div", "capture-layout", ...groups.flatMap(({ sides }) => sides === pair ? [frame] : sides.map(fixedStill)));
      layout.style.setProperty("--capture-ratio", width / height);
      layout.classList.toggle("portrait", !mismatched && width < height);
      const slider = frame.querySelector("input");
      if (pictures.size === 3) {
        layout.classList.add("capture-trio");
        layout.prepend(targetButton(t("jumpToCodeComparison"), "capture-jump", () => (slider ?? frame.querySelector("button"))?.focus({ preventScroll: true })));
      }
      const dialog = screenshotDialog(step.action, step.action, "closeComparison", layout);
      dialog.classList.add("compare-dialog");
      let stopCaptionSync;
      dialog.addEventListener("close", () => {
        stopCaptionSync?.();
        comparisonControl?.cleanup();
        if (slider) position = slider.value;
        for (const [image, mount] of mounts) mount.append(image);
        stills.style.minHeight = "";
        dialog.remove();
        window.scrollTo(...scrollPosition);
        if (scrollArea) scrollArea.scrollTop = areaTop;
      }, { once: true });
      enlarge.focus({ preventScroll: true });
      showScreenshotDialog(gallery, dialog, enlarge);
      stopCaptionSync = syncCompareCaptions(layout);
    });
    gallery.append(el("div", "capture-footer", ...(note ? [note] : []), enlarge));
  });
  return gallery;
}

function openPhotoZoomDialog({ container, photos, startIndex = 0, returnTrigger = null }) {
  if (!photos?.length) return;
  let currentIndex = Math.max(0, Math.min(startIndex, photos.length - 1));
  let renderToken = 0;
  let swapTimer = 0;

  const titleNode = el("h2", "zoom-title");
  const subtitleNode = el("p", "zoom-subtitle");
  const titleGroup = el("div", "zoom-title-group", titleNode, subtitleNode);

  const copyBtn = iconControl(el("button", "icon-control shot-copy"), "", "M8 8h12v12H8z M16 8V4H4v12h4");
  copyBtn.type = "button";
  const figmaLink = iconControl(link("", "#", "icon-control shot-link"), t("figmaLink"), "M13 5h6v6m0-6-9 9m7-1v6H5V7h6");
  figmaLink.target = "_blank";
  figmaLink.rel = "noopener noreferrer";
  figmaLink.hidden = true;
  const closeBtn = el("button", "dialog-close", t("closeScreenshot"));
  closeBtn.type = "button";
  closeBtn.autofocus = true;
  const headActions = el("div", "zoom-head-actions", copyBtn, figmaLink, closeBtn);
  const head = el("header", "compare-head zoom-head", titleGroup, headActions);

  const img = el("img", "shot zoom-image");
  const brokenPanel = el("div", "zoom-broken",
    el("p", "missing", t("screenshotError")));
  brokenPanel.hidden = true;
  const viewport = el("div", "image-viewport zoom-viewport", img, brokenPanel);

  const prevBtn = el("button", "zoom-nav-btn zoom-prev", chevronLeftIcon());
  prevBtn.type = "button";
  prevBtn.setAttribute("aria-label", t("previousPhoto"));
  prevBtn.title = t("previousPhoto");
  const posNode = el("span", "zoom-pos mono");
  const nextBtn = el("button", "zoom-nav-btn zoom-next", chevronRightIcon());
  nextBtn.type = "button";
  nextBtn.setAttribute("aria-label", t("nextPhoto"));
  nextBtn.title = t("nextPhoto");
  const pill = el("div", "zoom-pill glass", prevBtn, posNode, nextBtn);
  pill.setAttribute("role", "group");
  pill.setAttribute("aria-label", t("photoNavigation"));
  const hint = el("span", "zoom-hint",
    el("kbd", "", "←"), el("kbd", "", "→"), " ", t("photoNavHint"));
  hint.setAttribute("aria-hidden", "true");
  const nav = el("div", "zoom-nav", pill, hint);
  const live = el("span", "sr-only zoom-live");
  live.setAttribute("aria-live", "polite");

  const dialog = el("dialog", "screenshot-dialog zoom-dialog", head, viewport, nav, live);
  const single = photos.length < 2;
  dialog.classList.toggle("is-single", single);
  nav.hidden = single;

  let currentBroken = false;
  let currentCopyLabel = "";

  copyBtn.addEventListener("click", () => {
    if (currentBroken || copyBtn.disabled) return;
    copyScreenshot(img, copyBtn, currentCopyLabel);
  });

  function preloadNeighbor(idx) {
    const neighbor = photos[idx];
    if (!neighbor?.src) return;
    const loader = new Image();
    loader.src = neighbor.src;
  }

  function showPhoto(index, immediate = false) {
    currentIndex = index;
    const token = ++renderToken;
    clearTimeout(swapTimer);
    const photo = photos[currentIndex];
    const sideLabel = t(photo.side);
    const altText = t("screenshotAlt", { label: sideLabel, action: photo.action });
    currentCopyLabel = sideLabel;

    titleNode.textContent = altText;
    dialog.setAttribute("aria-label", altText);
    const subParts = [photo.targetSubtitle, sideLabel].filter(Boolean);
    subtitleNode.textContent = subParts.join(" · ");
    subtitleNode.hidden = subParts.length === 0;

    copyBtn.setAttribute("aria-label", t("copyScreenshot", { label: sideLabel, action: photo.action }));
    copyBtn.title = t("copyScreenshot", { label: sideLabel, action: photo.action });
    if (photo.frameUrl) {
      figmaLink.href = photo.frameUrl;
      figmaLink.hidden = false;
    } else {
      figmaLink.hidden = true;
    }

    if (!single) {
      posNode.replaceChildren(
        `${formats.count.format(currentIndex + 1)} `,
        el("small", "", `/ ${formats.count.format(photos.length)}`),
      );
      const focusedPrev = document.activeElement === prevBtn;
      const focusedNext = document.activeElement === nextBtn;
      prevBtn.disabled = currentIndex === 0;
      nextBtn.disabled = currentIndex === photos.length - 1;
      if (focusedPrev && prevBtn.disabled && !nextBtn.disabled) nextBtn.focus({ preventScroll: true });
      if (focusedNext && nextBtn.disabled && !prevBtn.disabled) prevBtn.focus({ preventScroll: true });
      live.textContent = t("photoAnnounce", {
        current: formats.count.format(currentIndex + 1),
        total: formats.count.format(photos.length),
        label: subParts.join(" · ") || sideLabel,
      });
    }

    const applySource = () => {
      if (token !== renderToken) return;
      currentBroken = false;
      brokenPanel.hidden = true;
      img.hidden = false;
      copyBtn.disabled = false;
      img.alt = altText;
      img.onload = () => {
        if (token !== renderToken) return;
        currentBroken = false;
        brokenPanel.hidden = true;
        img.hidden = false;
        copyBtn.disabled = false;
        img.classList.remove("is-swapping");
      };
      img.onerror = () => {
        if (token !== renderToken) return;
        currentBroken = true;
        img.hidden = true;
        img.classList.remove("is-swapping");
        brokenPanel.hidden = false;
        copyBtn.disabled = true;
      };
      // Force reload when switching or retrying broken source.
      img.src = photo.src;
      if (img.complete) {
        if (img.naturalWidth > 0) img.onload();
        else img.onerror();
      }
    };

    if (immediate || reducedMotionQuery.matches) {
      img.classList.remove("is-swapping");
      applySource();
    } else {
      img.classList.add("is-swapping");
      swapTimer = setTimeout(applySource, 120);
    }

    if (!single) {
      preloadNeighbor(currentIndex - 1);
      preloadNeighbor(currentIndex + 1);
    }
  }

  function go(delta) {
    if (single) return;
    const next = currentIndex + delta;
    if (next < 0 || next >= photos.length) return;
    showPhoto(next, false);
  }

  prevBtn.addEventListener("click", () => go(-1));
  nextBtn.addEventListener("click", () => go(1));
  closeBtn.addEventListener("click", () => dialog.close());

  dialog.addEventListener("keydown", (event) => {
    if (!dialog.open) return;
    if (event.metaKey || event.altKey || event.ctrlKey) return;
    if (event.target?.matches?.("input, textarea, select, [contenteditable]")) return;
    if (single) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      go(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      go(1);
    }
  });

  dialog.addEventListener("close", () => {
    clearTimeout(swapTimer);
    const target = returnTrigger ?? photos[currentIndex]?.trigger;
    dialog.remove();
    if (target?.isConnected && !target.disabled) {
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: "nearest" });
    }
  }, { once: true });

  showPhoto(currentIndex, true);
  showScreenshotDialog(container, dialog, () => returnTrigger ?? photos[currentIndex]?.trigger);
}

function screenshotActions(container, action, side, image, frameUrl, standalone = true, zoomContext = null) {
  const label = t(side);
  const enlargeLabel = t("enlargeScreenshot", { label, action });
  const enlarge = standalone ? el("button", "shot-open", image)
    : iconControl(el("button", "icon-control shot-open"), enlargeLabel, "M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5");
  enlarge.type = "button";
  enlarge.setAttribute("aria-label", enlargeLabel);
  enlarge.setAttribute("aria-haspopup", "dialog");
  enlarge.addEventListener("click", () => {
    if (standalone && zoomContext?.photos?.length) {
      openPhotoZoomDialog({
        container: enlarge.closest("dialog") ?? container,
        photos: zoomContext.photos,
        startIndex: zoomContext.index >= 0 ? zoomContext.index : 0,
      });
      return;
    }
    openPhotoZoomDialog({
      container: enlarge.closest("dialog") ?? container,
      photos: [{
        side,
        action,
        targetSubtitle: "",
        src: image.src,
        frameUrl,
        image,
        trigger: enlarge,
      }],
      startIndex: 0,
      returnTrigger: enlarge,
    });
  });
  return [enlarge, screenshotTools(action, side, image, frameUrl)];
}

function screenshotTools(action, side, image, frameUrl) {
  const label = t(side);
  const copy = iconControl(el("button", "icon-control shot-copy"), t("copyScreenshot", { label, action }),
    "M8 8h12v12H8z M16 8V4H4v12h4");
  copy.type = "button";
  copy.addEventListener("click", () => copyScreenshot(image, copy, label));
  const tools = el("div", "shot-tools", copy);
  if (frameUrl) {
    const frame = iconControl(link("", frameUrl, "icon-control shot-link"), t("figmaLink"),
      "M13 5h6v6m0-6-9 9m7-1v6H5V7h6");
    frame.target = "_blank";
    frame.rel = "noopener noreferrer";
    tools.append(frame);
  }
  return tools;
}

function showScreenshotDialog(container, dialog, trigger) {
  if (!dialog.isConnected) {
    dialog.addEventListener("close", () => {
      // A close event can arrive after the comparison has reopened.
      const focused = document.activeElement;
      if (copyStatus.parentNode === dialog) {
        copyStatus.textContent = "";
        document.body.append(copyStatus);
      }
      const target = typeof trigger === "function" ? trigger() : trigger;
      if (!dialog.open && target?.isConnected && (focused === document.body || dialog.contains(focused))) {
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "nearest" });
      }
    });
    container.append(dialog);
  }
  dialog.showModal();
}

function screenshotDialog(label, title, closeLabel, ...content) {
  const close = el("button", "dialog-close", t(closeLabel));
  close.type = "button";
  close.autofocus = true;
  const dialog = el("dialog", "screenshot-dialog",
    el("header", "compare-head", el("h2", "", title), close), ...content);
  dialog.setAttribute("aria-label", label);
  close.addEventListener("click", () => dialog.close());
  return dialog;
}

function isBeforeAfter(labels) {
  return (labels[0] === "before" && labels[1] === "after") ||
    (labels[0] === "baseBuild" && labels[1] === "finalBuild");
}

function syncCompareCaptions(layout) {
  const stages = [...layout.querySelectorAll(".compare-viewport")].map((viewport) => {
    const stage = viewport.querySelector(".compare-stage");
    const caption = stage?.querySelector(":scope > .compare-captions, :scope > figcaption");
    return stage && caption ? { viewport, stage, caption } : null;
  }).filter(Boolean);
  if (!stages.length) return;
  const shareAcrossTrio = layout.classList.contains("capture-trio") &&
    !layout.querySelector(".capture-mismatched");
  const sync = () => {
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      const heights = stages.map(({ viewport, caption }) => {
        const capH = Math.ceil(caption.getBoundingClientRect().height);
        const vpH = viewport.clientHeight;
        const limit = vpH > 0 ? Math.max(20, Math.floor(vpH * 0.45)) : capH;
        return Math.max(20, Math.min(capH, limit));
      });
      const shared = shareAcrossTrio ? Math.max(...heights) : null;
      stages.forEach(({ stage }, index) => {
        const next = `${shared ?? heights[index]}px`;
        if (stage.style.getPropertyValue("--compare-caption-h") !== next) {
          stage.style.setProperty("--compare-caption-h", next);
          changed = true;
        }
      });
      if (!changed) break;
    }
  };
  sync();
  if (typeof ResizeObserver !== "function") return;
  const observer = new ResizeObserver(sync);
  for (const { viewport } of stages) observer.observe(viewport);
  return () => observer.disconnect();
}

function comparisonLabel(action, labels) {
  return isBeforeAfter(labels) ? t("comparison", { action }) : t("namedComparison", { action, left: t(labels[0]), right: t(labels[1]) });
}

function comparisonContent(action, images, labels, position, sideActions = [], ratio) {
  const label = comparisonLabel(action, labels);
  const knobSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  knobSvg.setAttribute("viewBox", "0 0 18 18");
  knobSvg.setAttribute("fill", "none");
  knobSvg.setAttribute("aria-hidden", "true");
  const knobPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  knobPath.setAttribute("d", "M6.5 5 2.5 9l4 4M11.5 5l4 4-4 4");
  knobPath.setAttribute("stroke", "currentColor");
  knobPath.setAttribute("stroke-width", "2");
  knobPath.setAttribute("stroke-linecap", "round");
  knobPath.setAttribute("stroke-linejoin", "round");
  knobSvg.append(knobPath);
  const knob = el("span", "handle-knob", knobSvg);
  const handle = el("span", "handle", knob);
  handle.setAttribute("aria-hidden", "true");
  const slider = el("input", "");
  slider.type = "range";
  slider.min = "0";
  slider.max = "100";
  slider.value = position;
  slider.setAttribute("aria-label", label);
  const [before, after] = images;
  after.classList.add("after");
  const comparison = el("div", "comparison", ...images, slider, handle);
  const update = () => {
    comparison.style.setProperty("--position", `${slider.value}%`);
    const position = Number(slider.value) / 100;
    slider.setAttribute("aria-valuetext", t(isBeforeAfter(labels) ? "position" : "namedPosition", {
      before: formats.percent.format(position), after: formats.percent.format(1 - position),
      left: t(labels[0]), right: t(labels[1]),
    }));
  };
  let activePointerId = null;
  let touchDragging = false;
  const setPositionFromClientX = (clientX) => {
    const rect = comparison.getBoundingClientRect();
    if (!rect.width) return;
    const next = Math.round(Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100)));
    if (String(next) !== slider.value) {
      slider.value = String(next);
      update();
    }
  };
  const onPointerMove = (event) => {
    if (activePointerId !== event.pointerId) return;
    setPositionFromClientX(event.clientX);
  };
  const endPointerDrag = (event) => {
    if (activePointerId === null || (event && activePointerId !== event.pointerId)) return;
    const pointerId = activePointerId;
    activePointerId = null;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", endPointerDrag);
    window.removeEventListener("pointercancel", endPointerDrag);
    try {
      if (knob.hasPointerCapture?.(pointerId)) knob.releasePointerCapture(pointerId);
    } catch {}
  };
  knob.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    activePointerId = event.pointerId;
    try { knob.setPointerCapture?.(event.pointerId); } catch {}
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", endPointerDrag);
    window.addEventListener("pointercancel", endPointerDrag);
    slider.focus({ preventScroll: true });
    setPositionFromClientX(event.clientX);
  });
  const onTouchMove = (event) => {
    if (!touchDragging || !event.touches.length) return;
    event.preventDefault();
    setPositionFromClientX(event.touches[0].clientX);
  };
  const endTouchDrag = () => {
    if (!touchDragging) return;
    touchDragging = false;
    window.removeEventListener("touchmove", onTouchMove);
    window.removeEventListener("touchend", endTouchDrag);
    window.removeEventListener("touchcancel", endTouchDrag);
  };
  knob.addEventListener("touchstart", (event) => {
    if (activePointerId !== null || !event.touches.length) return;
    event.preventDefault();
    touchDragging = true;
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", endTouchDrag);
    window.addEventListener("touchcancel", endTouchDrag);
    slider.focus({ preventScroll: true });
    setPositionFromClientX(event.touches[0].clientX);
  }, { passive: false });
  slider.addEventListener("input", update);
  update();
  const cleanup = () => {
    endPointerDrag();
    endTouchDrag();
  };
  const captions = el("div", "compare-captions label", ...labels.map((side) => el("span", "", t(side))));
  const [leftActions, rightActions] = sideActions;
  const stage = el("div", "compare-stage",
    captions,
    ...(leftActions ? [leftActions] : []),
    comparison,
    ...(rightActions ? [rightActions] : []));
  if (ratio) {
    stage.style.setProperty("--photo-ratio", ratio);
    stage.classList.toggle("portrait", ratio < 1);
  }
  return {
    nodes: [el("div", "compare-viewport", stage)],
    cleanup,
  };
}

function renderCheck(check) {
  const display = (value) => JSON.stringify(value, null, 2);
  const columns = ["before", "after", "expected"];
  const hasAfter = Object.hasOwn(check, "after");
  const changed = hasAfter && display(check.before) !== display(check.after);
  const exception = !hasAfter && check.error;
  const exceptionLabels = { after: "threw", expected: "noExpectation" };
  const tones = { before: changed ? "removed" : "", after: check.result === "fail" ? "mismatch" : changed ? "added" : "" };
  const diff = el("dl", "diff", ...columns.map((key) => {
    const present = Object.hasOwn(check, key);
    const absent = t((exception && exceptionLabels[key]) || "notRecorded");
    return el("div", present ? tones[key] ?? "" : "", el("dt", "label", t(key)),
      el("dd", "", present ? el("pre", "", display(check[key])) : el("span", "muted", absent)));
  }));
  const input = el("dl", "input",
    el("dt", "label", t("target")), el("dd", "", el("code", "target", check.target)),
    el("dt", "label", t("input")), el("dd", "", el("pre", "", JSON.stringify(check.input))));
  const content = el("div", "exhibit-body", input, diff);
  if (check.error) content.append(el("p", check.result === "info" ? "error neutral" : "error",
    el("span", "label", t("error")), el("code", "", check.error)));
  return content;
}

function onTargets() {
  return /^#targets(?:\/(?:app|web))?$/.test(location.hash);
}

function onDashboard() {
  return Boolean(desktopInvoke && window.AlibaiDashboard) &&
    (location.hash === "#dashboard" || location.hash.startsWith("#dashboard/"));
}

function createDashboardHostApi() {
  return {
    t,
    getTheme: () => theme,
    setTheme: (next) => {
      theme = next;
      savePreference("alibai-theme", theme);
      applyTheme();
    },
    openSettings: (tab = "general") => window.AlibaiDesktopUI?.openSettings?.(tab),
    getDesktopSessionToken: () => window.AlibaiDesktopUI?.getDesktopSessionToken?.() || "",
    getDashboardPrefs: () => window.AlibaiDesktopUI?.getDashboardPrefs?.() || null,
    desktopInvoke,
  };
}

function render(moveFocus = false) {
  if (onDashboard()) {
    cleanupCurrentView?.();
    cleanupCurrentView = null;
    currentCaseId = null;
    captureListState = null;
    activeComments?.stop();
    activeComments = undefined;
    refreshView = undefined;
    document.documentElement.classList.remove("is-case-detail", "is-case-menu-open");
    clearGroupedLayout();
    if (dashboardTab) dashboardTab.setAttribute("aria-current", "page");
    caseFilesTab.removeAttribute("aria-current");
    targetsTab.removeAttribute("aria-current");
    document.title = `${t("dashboardTab")} · alibai`;
    window.AlibaiDashboard.mount(app, createDashboardHostApi());
    return;
  }
  window.AlibaiDashboard?.unmount?.();
  if (dashboardTab) dashboardTab.removeAttribute("aria-current");
  const previousCaseId = currentCaseId;
  const previousListState = !moveFocus && captureListState ? captureListState() : null;
  const previousCaseDetailsOpen = !moveFocus && previousCaseId
    ? [...app.querySelectorAll(".case-detail .summary details")].map((details) => details.open)
    : null;
  const previousScroll = !moveFocus ? { x: window.scrollX || 0, y: window.scrollY || 0 } : null;
  if (!moveFocus && previousCaseId) {
    const capturedBar = activeExportBarHandler?.captureState?.();
    if (capturedBar) preservedExportBarStates.set(previousCaseId, capturedBar);
  }
  cleanupCurrentView?.();
  cleanupCurrentView = null;
  currentCaseId = null;
  captureListState = null;
  activeComments?.stop();
  activeComments = undefined;
  refreshView = undefined;
  copyStatus.textContent = "";
  app.classList.remove("is-empty-list");
  document.documentElement.classList.remove("is-case-detail", "is-case-menu-open");
  clearGroupedLayout();
  const targets = onTargets();
  caseFilesTab.toggleAttribute("aria-current", !targets);
  targetsTab.toggleAttribute("aria-current", targets);
  (targets ? targetsTab : caseFilesTab).setAttribute("aria-current", "page");
  document.title = `${t(targets ? "testTargets" : "caseFiles")} · alibai`;
  if (targets) {
    lastOpenedListRunId = null;
    if (location.hash === "#targets") history.replaceState(history.state, "", "#targets/app");
    const { page, title } = renderTargets();
    app.replaceChildren(page);
    if (moveFocus) {
      title.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
    return;
  }
  if (loadFailed) {
    app.replaceChildren(heading(t("caseFiles")), el("p", "error", t("loadError")));
    return;
  }
  if (!files) {
    const status = el("p", "", t("loading"));
    status.setAttribute("role", "status");
    app.replaceChildren(status);
    return;
  }
  const [id, options] = location.hash.startsWith("#case/") ? location.hash.slice(6).split("?", 2) : [""];
  const caseParams = new URLSearchParams(options);
  const run = files.runs.find((item) => item.id === id);
  if (run) document.title = `${run.title} · alibai`;
  app.replaceChildren();
  let title;
  if (run) {
    if (caseParams.has("hiddenColumns")) {
      caseParams.delete("hiddenColumns");
      history.replaceState(history.state, "", `#case/${id}${caseParams.size ? `?${caseParams}` : ""}`);
    }
    currentCaseId = run.id;
    document.documentElement.classList.add("is-case-detail");
    title = showCase(run, caseParams, previousCaseId === run.id ? previousCaseDetailsOpen : null);
  }
  else if (id) {
    title = heading(t("unavailable"));
    app.append(title, link(t("back"), "#"));
    refreshView = () => {
      if (files.runs.some((run) => run.id === id)) render();
    };
  } else title = showList(previousListState);
  if (moveFocus) {
    const returnRunId = !run && !id && previousCaseId && lastOpenedListRunId === previousCaseId
      ? previousCaseId
      : null;
    if (!run && !id) lastOpenedListRunId = null;
    const returnLink = returnRunId
      ? app.querySelector(`tr[data-run-id="${escapeAttrSelector(returnRunId)}"] .case-title a`)
      : null;
    if (returnLink) {
      returnLink.focus({ preventScroll: true });
      returnLink.scrollIntoView?.({ block: "nearest" });
    } else {
      title.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  } else if (previousScroll && ((run && previousCaseId === run.id) || (!run && !id && previousListState))) {
    window.scrollTo(previousScroll.x, previousScroll.y);
  }
}

async function readSnapshot(path, etag, signal) {
  const response = await fetch(path, { headers: etag ? { "If-None-Match": etag } : undefined, signal });
  if (response.status === 304) return null;
  if (!response.ok) throw new Error(String(response.status));
  return { data: await response.json(), etag: response.headers.get("ETag") };
}

function preservePageScroll(update) {
  const { scrollX, scrollY } = window;
  update();
  window.scrollTo(scrollX, scrollY);
}

let runsEtag;
let runsRevision = 0;
let runsRefreshPromise = null;
let runsRefreshQueued = false;
let pollRunsTimer;

function schedulePollRuns() {
  clearTimeout(pollRunsTimer);
  pollRunsTimer = setTimeout(pollRuns, 2000);
}

async function refreshRunsNow() {
  if (demoRunsUrl || !timeline) {
    if (!demoRunsUrl) runsRefreshQueued = true;
    return;
  }
  if (runsRefreshPromise) {
    runsRefreshQueued = true;
    return runsRefreshPromise;
  }
  const task = (async () => {
    try {
      const route = location.hash;
      const view = refreshView;
      const revision = runsRevision;
      const targets = onTargets() || onDashboard();
      try {
        const snapshot = await readSnapshot("./api/runs", runsEtag);
        if (location.hash !== route || (!targets && refreshView !== view) || runsRevision !== revision) return;
        if (snapshot) {
          files = snapshot.data;
          runsEtag = snapshot.etag;
          loadFailed = false;
          if (!targets) preservePageScroll(view ?? render);
          if (isPopoverOpen(settings) && storageUsage) refreshStorageUsage();
        }
      } catch { /* Retain the last successful view and retry on the next refresh. */ }
      if (!targets && location.hash === route) await activeComments?.refresh();
    } finally {
      runsRefreshPromise = null;
      if (runsRefreshQueued) {
        runsRefreshQueued = false;
        void refreshRunsNow();
      }
    }
  })();
  runsRefreshPromise = task;
  return task;
}

async function pollRuns() {
  pollRunsTimer = undefined;
  try {
    if (!onTargets() && !onDashboard()) await refreshRunsNow();
  } finally {
    schedulePollRuns();
  }
}

function ensureToastDock() {
  if (!toastDock || !toastDock.isConnected) {
    toastDock = el("div", "viewer-toast-dock");
    document.body.append(toastDock);
  }
  return toastDock;
}

function onActiveToastKeydown(event) {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (document.documentElement.classList.contains("al-overlay-open") || document.querySelector(".al-desktop-overlay")) return;
  if (document.querySelector("dialog[open]")) return;
  if (document.querySelector(".case-menu")) return;
  if (activeToast) {
    event.preventDefault();
    dismissToast();
  }
}

function pauseActiveToast() {
  if (!activeToastTimer) return;
  clearTimeout(activeToastTimer);
  activeToastTimer = null;
  activeToastRemaining = Math.max(0, activeToastRemaining - (Date.now() - activeToastStartedAt));
}

function scheduleActiveToastDismiss() {
  if (!activeToast || activeToastPausedByPointer || activeToastPausedByFocus || !activeToastRemaining) return;
  clearTimeout(activeToastTimer);
  activeToastStartedAt = Date.now();
  activeToastTimer = setTimeout(dismissToast, Math.max(0, activeToastRemaining));
}

function dismissToast() {
  if (activeToastTimer) {
    clearTimeout(activeToastTimer);
    activeToastTimer = null;
  }
  document.removeEventListener("keydown", onActiveToastKeydown);
  activeToast?.remove();
  activeToast = null;
  activeToastState = null;
  activeToastRemaining = 0;
  activeToastPausedByPointer = false;
  activeToastPausedByFocus = false;
}

const dismissDownloadToast = dismissToast;

function refreshDownloadToastLocale() {
  activeExportBarHandler?.refreshLocale?.();
  if (!activeToastState) return;
  const { key, values, textNode, closeButton, actionButton, actionKey } = activeToastState;
  if (key && textNode) textNode.textContent = t(key, values);
  if (closeButton) closeButton.setAttribute("aria-label", t("dismissToast"));
  if (actionButton && actionKey) actionButton.textContent = t(actionKey);
}

function showToast({ message, tone = "info", key = null, values = null, action = null, title = "", timeoutMs = GENERAL_TOAST_TIMEOUT_MS } = {}) {
  dismissToast();
  const isError = tone === "error";
  const isWarning = tone === "warning";
  const isAlert = isError || isWarning;
  const toneClass = isError ? " is-error" : isWarning ? " is-warning" : tone === "success" ? " is-success" : "";
  const toast = el("div", `viewer-toast glass${toneClass}`);
  toast.setAttribute("role", isAlert ? "alert" : "status");
  toast.setAttribute("aria-live", isAlert ? "assertive" : "polite");
  toast.setAttribute("aria-atomic", "true");

  if (tone === "success" || tone === "error" || tone === "warning") {
    const iconKind = tone === "success" ? "ok" : tone === "warning" ? "warn" : "bad";
    const iconEl = el("span", `bar-icon ${iconKind}`);
    iconEl.setAttribute("aria-hidden", "true");
    toast.append(iconEl);
  }
  const textNode = el("span", "viewer-toast-text", message);
  if (title) textNode.title = title;
  toast.append(textNode);

  let actionButton = null;
  if (action?.label && typeof action.onClick === "function") {
    actionButton = el("button", "viewer-toast-action", action.label);
    actionButton.type = "button";
    actionButton.addEventListener("click", () => action.onClick(actionButton));
    toast.append(actionButton);
  }

  const closeButton = el("button", "viewer-toast-close", closeXIcon());
  closeButton.type = "button";
  closeButton.setAttribute("aria-label", t("dismissToast"));
  closeButton.addEventListener("click", dismissToast);
  toast.append(closeButton);

  toast.addEventListener("pointerenter", () => {
    activeToastPausedByPointer = true;
    pauseActiveToast();
  });
  toast.addEventListener("pointerleave", () => {
    activeToastPausedByPointer = false;
    scheduleActiveToastDismiss();
  });
  toast.addEventListener("focusin", () => {
    activeToastPausedByFocus = true;
    pauseActiveToast();
  });
  toast.addEventListener("focusout", (event) => {
    if (!toast.contains(event.relatedTarget)) {
      activeToastPausedByFocus = false;
      scheduleActiveToastDismiss();
    }
  });

  const resolvedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : GENERAL_TOAST_TIMEOUT_MS;
  activeToast = toast;
  activeToastState = {
    key,
    values,
    textNode,
    closeButton,
    actionButton,
    actionKey: action?.key ?? null,
  };
  activeToastRemaining = resolvedTimeout;
  ensureToastDock().replaceChildren(toast);
  document.addEventListener("keydown", onActiveToastKeydown);
  scheduleActiveToastDismiss();
  return toast;
}

function showDownloadToast(payload) {
  return Boolean(activeExportBarHandler?.handleDownloadFinished?.(payload));
}
showDownloadToast.autoDismissMs = EXPORT_BAR_SUCCESS_TIMEOUT_MS;

if (desktopListen) {
  desktopListen("alibai://runs-changed", () => {
    if (timeline) schedulePollRuns();
    void refreshRunsNow();
  }).catch(() => {});
  desktopListen("alibai://download-finished", (event) => {
    activeExportBarHandler?.handleDownloadFinished?.(event?.payload ?? {});
  }).catch(() => {});
}

function escapeAttrSelector(value) {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(String(value))
    : String(value).replace(/["\\]/g, "\\$&");
}

function captureAppFocus(target) {
  if (!target || target === document.body || typeof target.matches !== "function") return null;
  const row = target.closest?.("tr[data-run-id]");
  if (row && app.contains(row)) {
    const runId = row.dataset.runId;
    if (target.matches("input.run-select")) return { kind: "run-select", runId };
    if (target.matches("button.branch-open")) return { kind: "run-branch-open", runId };
    if (target.closest(".case-title")) return { kind: "run-link", runId };
  }
  if (app.contains(target)) {
    if (target.matches("summary")) {
      const parentDetails = target.closest("details");
      const caseSummary = target.closest(".case-detail .summary");
      if (parentDetails && caseSummary) {
        const allDetails = [...caseSummary.querySelectorAll("details")];
        return {
          kind: "case-summary-details",
          index: allDetails.indexOf(parentDetails),
          isMetadata: parentDetails.classList.contains("case-metadata"),
        };
      }
      if (parentDetails?.classList.contains("warning")) {
        return { kind: "selector", selector: "#app details.warning > summary" };
      }
    }
    if (target.dataset?.targetFocus) {
      return { kind: "selector", selector: `#app [data-target-focus="${escapeAttrSelector(target.dataset.targetFocus)}"]` };
    }
    if (target.dataset?.filterKey) {
      return { kind: "selector", selector: `#app button.chip[data-filter-key="${escapeAttrSelector(target.dataset.filterKey)}"]` };
    }
    if (target.dataset?.colResize) {
      return { kind: "selector", selector: `#app [data-col-resize="${escapeAttrSelector(target.dataset.colResize)}"]` };
    }
    if (target.dataset?.colReset) {
      return { kind: "selector", selector: '#app [data-col-reset="true"]' };
    }
    if (target.matches("input.search")) return { kind: "selector", selector: "#app input.search" };
    if (target.matches("button.project-selector")) return { kind: "selector", selector: "#app button.project-selector" };
    if (target.matches("button.run-cleanup-toggle")) return { kind: "selector", selector: "#app button.run-cleanup-toggle" };
    if (target.matches("button.run-cleanup-cancel")) return { kind: "selector", selector: "#app button.run-cleanup-cancel" };
    if (target.matches("button.run-delete-bulk")) return { kind: "selector", selector: "#app button.run-delete-bulk" };
    if (target.matches("thead input.run-select")) return { kind: "selector", selector: "#app thead input.run-select" };
    if (target.matches("a.case-back")) return { kind: "selector", selector: "#app a.case-back" };
    if (target.matches("button.case-menu-trigger")) return { kind: "selector", selector: "#app button.case-menu-trigger" };
    if (target.matches("button.case-edit-cancel")) return { kind: "selector", selector: "#app button.case-edit-cancel" };
    if (target.matches("button.case-edit-done")) return { kind: "selector", selector: "#app button.case-edit-done" };
    if (target.closest(".case-navigation")) {
      const navControls = [...app.querySelectorAll(".case-navigation > a, .case-navigation > button")];
      const index = navControls.indexOf(target);
      if (index >= 0) return { kind: "indexed", selector: "#app .case-navigation > a, #app .case-navigation > button", index };
    }
    if (target.matches(".select-all input")) return { kind: "selector", selector: "#app .select-all input" };
    if (target.matches("button.clear-selection")) return { kind: "selector", selector: "#app button.clear-selection" };
    if (target.matches("button.report-html")) return { kind: "selector", selector: "#app button.report-html" };
    if (target.matches("button.report-pdf")) return { kind: "selector", selector: "#app button.report-pdf" };
    if (target.matches("h1")) return { kind: "selector", selector: "#app h1" };
  }
  if (target.id) return { kind: "selector", selector: `#${escapeAttrSelector(target.id)}` };
  if (target.matches("header.appbar a.logo")) return { kind: "selector", selector: "header.appbar a.logo" };
  return null;
}

function resolveAppFocus(descriptor) {
  if (!descriptor || typeof descriptor !== "object") return null;
  if (descriptor.kind === "run-select" && descriptor.runId) {
    const id = escapeAttrSelector(descriptor.runId);
    return app.querySelector(`tr[data-run-id="${id}"] input.run-select:not(:disabled)`)
      || app.querySelector(`tr[data-run-id="${id}"] .case-title a`);
  }
  if (descriptor.kind === "run-branch-open" && descriptor.runId) {
    const id = escapeAttrSelector(descriptor.runId);
    return app.querySelector(`tr[data-run-id="${id}"] button.branch-open`)
      || app.querySelector(`tr[data-run-id="${id}"] .case-title a`);
  }
  if (descriptor.kind === "run-link" && descriptor.runId) {
    const id = escapeAttrSelector(descriptor.runId);
    return app.querySelector(`tr[data-run-id="${id}"] .case-title a`)
      || app.querySelector(`tr[data-run-id="${id}"] input.run-select:not(:disabled)`);
  }
  if (descriptor.kind === "case-summary-details") {
    if (descriptor.isMetadata) {
      const metaSummary = app.querySelector(".case-detail details.case-metadata > summary");
      if (metaSummary) return metaSummary;
    }
    const allDetails = [...app.querySelectorAll(".case-detail .summary details")];
    const matched = allDetails[descriptor.index];
    return matched?.querySelector(":scope > summary") ?? null;
  }
  if (descriptor.kind === "indexed" && descriptor.selector) {
    const nodes = [...document.querySelectorAll(descriptor.selector)];
    const candidate = nodes[descriptor.index];
    return candidate && !candidate.disabled ? candidate : null;
  }
  if (descriptor.kind === "selector" && descriptor.selector) {
    const candidate = document.querySelector(descriptor.selector);
    return candidate && !candidate.disabled ? candidate : null;
  }
  return null;
}

if (desktopInvoke && window.AlibaiDesktopUI) {
  window.AlibaiDesktopUI.init({
    t,
    getLocale: () => locale,
    isLocaleSynced: (next) => isDesktopLocaleSynced(next),
    setLocale: (next) => setViewerLocale(next, { updateUrl: false, persistDesktop: true }),
    isLanguageBusy: () => isLanguageControlsLocked(),
    onDesktopInitSettled: (ready) => settleDesktopInit(ready),
    captureAppFocus,
    resolveAppFocus,
    hydrateDesktopPrefs: ({ language, runsTableColumns, defaultStartView } = {}) => {
      const parsedCols = parseRunsColumns(runsTableColumns);
      if (parsedCols) {
        savedRunsColumns = parsedCols;
        savePreference(RUNS_COL_STORAGE_KEY, JSON.stringify(parsedCols));
        applyRunsColumnsNow?.();
      }
      desktopPersistedLocale = language && Object.hasOwn(messages, language) ? language : null;
      const explicitUrlLang = parseSupportedUrlLang(new URL(location.href).searchParams);
      if (!explicitUrlLang && desktopPersistedLocale) {
        if (desktopPersistedLocale !== locale) {
          void setViewerLocale(desktopPersistedLocale, { updateUrl: false, persistDesktop: false });
        } else {
          savePreference("alibai-lang", desktopPersistedLocale);
        }
      }
      if (dashboardTab) dashboardTab.hidden = false;
      window.AlibaiDashboard?.startBackgroundPolling?.(createDashboardHostApi());
      if (defaultStartView === "dashboard" && (!location.hash || location.hash === "#")) {
        history.replaceState(history.state, "", "#dashboard");
        render();
      } else if (onDashboard()) {
        window.AlibaiDashboard?.refresh?.();
      }
    },
    getTheme: () => theme,
    setTheme: (next) => {
      theme = next;
      savePreference("alibai-theme", theme);
      applyTheme();
    },
    getAutostart: () => autostartEnabled,
    toggleAutostart: async () => {
      if (autostartPending) return;
      const request = ++autostartRequest;
      autostartPending = true;
      autostartFailed = false;
      renderDesktopSettings();
      try {
        const actual = await desktopInvoke("set_autostart_enabled", { enabled: !autostartEnabled });
        if (request === autostartRequest) {
          autostartEnabled = Boolean(actual);
          autostartFailed = false;
        }
      } catch {
        if (request === autostartRequest) autostartFailed = true;
      } finally {
        if (request === autostartRequest) {
          autostartPending = false;
          renderDesktopSettings();
        }
      }
    },
    openRun: (runId) => {
      location.hash = `#case/${runId}`;
    },
    navigateView: (view) => {
      if (view === "dashboard") location.hash = "#dashboard";
      else if (view === "cases") location.hash = "#cases";
      else if (view === "targets") location.hash = "#targets/app";
    },
    getRuns: () => files?.runs ?? [],
    refreshRuns: () => refreshRunsNow(),
    refreshTargets: (nextState) => refreshTargetsFromServer(nextState),
    desktopInvoke,
    desktopListen,
    isDemo: Boolean(demoRunsUrl),
  }).catch(() => {
    settleDesktopInit(false);
  });
}

window.addEventListener("hashchange", () => render(true));
Promise.all([
  readSnapshot(demoRunsUrl ?? "./api/runs").catch(() => null),
  import("./grouped-evidence.js"),
])
  .then(([snapshot, model]) => {
    ({ timeline, groupEvidence, groupColumn, viewportWidth } = model);
    if (demoRunsUrl) demoFiles = snapshot?.data;
    files = demoFiles ? localizeDemoFiles(demoFiles) : snapshot?.data;
    syncProjectSelection();
    runsEtag = snapshot?.etag;
    loadFailed = !snapshot;
    if (!onTargets() && !onDashboard()) render();
  })
  .catch(() => {
    loadFailed = true;
    if (!onTargets() && !onDashboard()) render();
  })
  .finally(() => {
    app.removeAttribute("aria-busy");
    if (!demoRunsUrl && timeline) {
      if (runsRefreshQueued) {
        runsRefreshQueued = false;
        void refreshRunsNow();
      }
      schedulePollRuns();
    }
  });
