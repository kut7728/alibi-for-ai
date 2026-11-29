"use strict";

const app = document.getElementById("app");
const caseFilesTab = document.getElementById("case-files");
const targetsTab = document.getElementById("test-targets");
const settingsToggle = document.getElementById("settings-toggle");
const settings = document.getElementById("settings");
const languageButtons = settings.querySelectorAll("[data-lang]");
const themeButtons = [...settings.querySelectorAll("[data-theme]")];
const copyStatus = el("p", "copy-status");
copyStatus.setAttribute("role", "status");
document.body.append(copyStatus);
let copying = false;
let copyTimeout;
const storedTheme = readPreference("alibai-theme");
let theme = themeButtons.some((button) => button.dataset.theme === storedTheme) ? storedTheme : "System";
const url = new URL(location.href);
let locale = resolveLocale(url.searchParams.get("lang"), readPreference("alibai-lang"), navigator.languages);
let formats;
let files;
let timeline;
let groupEvidence;
let groupColumn;
let viewportWidth;
let evidenceScreen;
let loadFailed = false;
let query = "";
let filter = "all";
const selections = new Map();
const exhibitGroups = { width: "screenWidth", device: "deviceLabel", os: "osLabel" };

const verdicts = { pass: "holdsVerdict", fail: "brokenVerdict", info: "informational", open: "inProgress" };
const t = (key, values) => translate(locale, key, values);

function readPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch { /* The current page still works. */ }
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

function badge(result, key) {
  const node = el("span", `badge ${result}`, t(key));
  if (key === "holdsVerdict" || key === "brokenVerdict") node.lang = "en";
  return node;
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

function platformIcon(web) {
  return icon(web ? "M3 4h18v13H3zM8 21h8m-4-4v4" : "M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm4 17h2");
}

function platformBadge(platform) {
  const web = platform === "web";
  const label = web ? t("webPlatform") : t("appPlatform");
  const os = { ios: "iOS", android: "Android", flutter: "Flutter" }[platform];
  return el("span", `platform-badge ${web ? "web" : "app"}`, platformIcon(web), os ? `${label} · ${os}` : label);
}

function evidenceTargetLabel(platform, item) {
  if (evidenceScreen(platform, item) === "app") return [item.device, item.os].filter(Boolean).join(" · ");
  const width = viewportWidth(item.viewport);
  return width ? t("widthPx", { width }) : item.viewport ?? "";
}

function caseTargetLabels(platform, items) {
  const labels = { web: new Set(), app: new Set() };
  for (const item of items) {
    const label = evidenceTargetLabel(platform, item);
    if (label) labels[evidenceScreen(platform, item)].add(label);
  }
  return labels;
}

function timelineSections(run, entries) {
  const sections = new Map();
  for (const { exhibit, card } of entries) {
    const screen = evidenceScreen(run.platform, exhibit.item);
    if (!sections.has(screen)) sections.set(screen, []);
    sections.get(screen).push(card);
  }
  return Array.from(sections, ([screen, cards]) => {
    const list = el("ol", "timeline", ...cards);
    if (sections.size === 1) return list;
    return el("section", "platform-evidence", el("h3", "", platformBadge(screen)), list);
  });
}

function targetChip(web, label) {
  return el("span", "exhibit-target", platformIcon(web), label);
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
}

settings.addEventListener("beforetoggle", ({ newState }) => {
  settingsToggle.setAttribute("aria-expanded", String(newState === "open"));
});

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
    percent: new Intl.NumberFormat(locale, { style: "percent" }),
  };
  document.documentElement.lang = locale;
  document.querySelector(".logo").setAttribute("aria-label", t("homeLabel"));
  document.querySelector(".appbar nav").setAttribute("aria-label", t("viewerNavigation"));
  caseFilesTab.textContent = t("caseFiles");
  document.getElementById("target-tab-label").textContent = t("testTargets");
  updateTargetTab();
  settingsToggle.setAttribute("aria-label", t("settings"));
  settingsToggle.title = t("settings");
  document.getElementById("settings-language").textContent = t("languageLabel");
  document.getElementById("settings-theme").textContent = t("theme");
  for (const button of languageButtons) {
    button.setAttribute("aria-label", translate(button.dataset.lang, "languageName"));
    button.setAttribute("aria-pressed", String(button.dataset.lang === locale));
  }
  for (const button of themeButtons) button.textContent = t(button.dataset.theme.toLowerCase());
  render();
}

for (const button of languageButtons) {
  button.addEventListener("click", () => {
    locale = button.dataset.lang;
    savePreference("alibai-lang", locale);
    const current = new URL(location.href);
    current.searchParams.set("lang", locale);
    history.replaceState(history.state, "", current);
    applyLocale();
  });
}
applyTheme();
applyLocale();
scanTestTargets();

function visibleRuns() {
  const term = query.trim().toLowerCase();
  return files.runs.filter((run) =>
    (filter === "all" || run.verdict === filter) &&
    [run.title, run.git.branch ?? ""].some((value) => value.toLowerCase().includes(term)));
}

function showList() {
  const controls = el("div", "filters");
  const search = el("input", "search");
  search.type = "search";
  search.value = query;
  search.placeholder = t("search");
  search.setAttribute("aria-label", search.placeholder);
  const table = el("table", "");
  table.setAttribute("aria-label", t("caseFiles"));
  table.setAttribute("role", "table");
  const header = el("tr", "");
  header.setAttribute("role", "row");
  for (const key of ["title", "branch", "exhibits", "started", "verdict"]) {
    const cell = el("th", "", t(key));
    cell.scope = "col";
    cell.setAttribute("role", "columnheader");
    header.append(cell);
  }
  const thead = el("thead", "", header);
  thead.setAttribute("role", "rowgroup");
  const rows = el("tbody", "");
  rows.setAttribute("role", "rowgroup");
  table.append(thead, rows);
  const tableBox = el("div", "table-box", table);
  const status = el("p", "empty");
  status.setAttribute("role", "status");
  const buttons = Object.entries({ all: "all", fail: "broken", pass: "holds" }).map(([key, label]) => {
    const count = files.runs.filter((run) => key === "all" || run.verdict === key).length;
    const button = el("button", "chip", t("filterCount", { label: t(label), count: formats.count.format(count) }));
    button.type = "button";
    button.addEventListener("click", () => {
      filter = key;
      updateRows();
    });
    controls.append(button);
    return { key, button };
  });
  controls.append(search);

  function updateRows() {
    for (const { key, button } of buttons) button.setAttribute("aria-pressed", String(key === filter));
    const matching = visibleRuns();
    rows.replaceChildren(...matching.map((run) => {
      const result = run.verdict ?? "open";
      const exhibits = [...run.steps, ...run.checks];
      const marks = el("span", "ex-bar", ...exhibits.slice(0, 8).map(({ result }) => el("i", result)));
      marks.setAttribute("aria-hidden", "true");
      const caseLink = link(run.title, `#case/${run.id}`);
      const widths = caseTargetLabels(run.platform, exhibits).web.size;
      const devices = new Set(exhibits.map(({ device }) => device).filter(Boolean)).size;
      const targetMetrics = [["widthCount", widths], ["deviceCount", devices]].flatMap(([key, count]) =>
        count ? [el("span", "case-target-count muted", t(key, { count: formats.count.format(count) }))] : []);
      const row = el("tr", "",
        el("td", "case-title", platformBadge(run.platform), caseLink),
        el("td", "branch-cell", branchChip(run.git.branch)),
        el("td", "exhibit-cell", marks, el("span", "mono", formats.count.format(exhibits.length)),
          ...targetMetrics),
        el("td", "time-cell", timestamp(run.createdAt, true)),
        el("td", "result-cell", badge(result, verdicts[result])));
      row.setAttribute("role", "row");
      for (const cell of row.cells) cell.setAttribute("role", "cell");
      row.addEventListener("click", (event) => {
        if (!event.target.closest("a") && !window.getSelection()?.toString()) caseLink.click();
      });
      return row;
    }));
    tableBox.hidden = matching.length === 0;
    status.hidden = matching.length > 0;
    status.textContent = t("noMatchingCases");
  }

  search.addEventListener("input", () => {
    query = search.value;
    updateRows();
  });
  const title = heading(t("caseFiles"));
  app.append(title);
  if (files.invalidRuns.length) {
    const count = files.invalidRuns.length;
    const warning = el("details", "warning",
      el("summary", "", t(count === 1 ? "invalidRun" : "invalidRuns", { count: formats.count.format(count) })),
      el("ul", "", ...files.invalidRuns.map(({ path, error }) =>
        el("li", "", el("code", "", path), el("p", "", error)))));
    app.append(warning);
  }
  if (files.runs.length) {
    app.append(controls, tableBox, status);
    updateRows();
  } else {
    app.append(el("section", "empty-state",
      el("h2", "", t("noCases")),
      el("p", "", t("startCase")),
      el("pre", "", el("code", "", 'alibai run start --title "..."')),
      link(t("readme"), "https://github.com/kut7728/alibi-for-ai#readme")));
  }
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

function renderCaseSummary(run, exhibits, back) {
  const title = heading(run.title);
  const result = run.verdict ?? "open";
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
  for (const [label, value] of [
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
  const caseHeader = el("header", "case-header", el("div", "case-heading", ...(back ? [back] : []), caseIdentity),
    el("div", "counts", badge(result, verdicts[result]), ...counts));
  const summary = el("section", "summary", caseHeader, title);
  const targets = caseTargetLabels(run.platform, exhibits.map(({ item }) => item));
  const used = el("p", "case-targets");
  for (const [screen, label] of [["web", "screenWidth"], ["app", "deviceLabel"]]) {
    if (!targets[screen].size) continue;
    if (used.hasChildNodes()) used.append(" · ");
    used.append(el("span", "muted", t(label)), " ", el("b", "", [...targets[screen]].join(" · ")));
  }
  if (run.preset) used.append(used.hasChildNodes() ? " · " : "", t("casePreset", { name: run.preset }));
  if (used.hasChildNodes()) summary.append(used);
  if (run.summary) summary.append(el("p", "note", run.summary));
  const details = el("details", "case-metadata", el("summary", "", t("details")), meta);
  details.open = !back;
  summary.append(details);
  return { summary, title };
}

function showCase(run, params = new URLSearchParams()) {
  const exhibits = timeline(run);
  const cases = visibleRuns();
  const position = cases.indexOf(run);
  const arrow = (offset, label, path) => {
    const neighbor = position < 0 ? undefined : cases[position + offset];
    const control = neighbor ? link("", `#case/${neighbor.id}`, "icon-control") : el("button", "icon-control");
    if (!neighbor) {
      control.type = "button";
      control.disabled = true;
    }
    return iconControl(control, t(label), path);
  };
  const navigation = el("nav", "case-navigation",
    arrow(-1, "previousCase", "m15 5-7 7 7 7"),
    el("span", "case-position mono", position < 0 ? "" : t("casePosition", {
      current: formats.count.format(position + 1), total: formats.count.format(cases.length) })),
    arrow(1, "nextCase", "m9 5 7 7-7 7"));
  navigation.setAttribute("aria-label", t("caseNavigation"));
  const back = iconControl(link("", "#", "icon-control case-back"), t("back"), "M19 12H5m7-7-7 7 7 7");
  const { summary, title } = renderCaseSummary(run, exhibits, back);
  const evidence = el("section", "evidence");
  if (exhibits.length) {
    const by = params.get("by");
    const appTargets = exhibits.map(({ item }) => item).filter((item) => evidenceScreen(run.platform, item) === "app");
    const osOnly = !appTargets.some(({ device }) => device) && appTargets.some(({ os }) => os);
    const groupBy = by === "os" || (by === null && osOnly) ? "os" : "device";
    const rawValue = params.get("value");
    const matches = new Set(rawValue === null ? [] : exhibits.flatMap(({ item }) => {
      const column = groupColumn(run.platform, item, groupBy);
      if (!column.target && !column.os) return [];
      const legacyTarget = by === "formFactor" && item.formFactor ? ["factor", item.formFactor] :
        by === "os" ? null : item.device ? ["device", item.device] : run.platform === "web" && item.viewport ? ["viewport", item.viewport] : null;
      const legacyKey = JSON.stringify([legacyTarget, ["os", "deviceOs", "device+os"].includes(by) ? item.os ?? null : null]);
      return rawValue === column.key || rawValue === legacyKey ? [column.key] : [];
    }));
    showEvidence(evidence, run, exhibits, {
      groupBy,
      value: matches.size === 1 ? matches.values().next().value : null,
      view: params.get("view") === "grouped" ? "grouped" : "timeline",
    });
  } else evidence.append(el("h2", "", t("timeline")), el("p", "empty", t("noExhibits")));
  app.append(el("div", "case-detail", summary, navigation, evidence));
  return title;
}

function showEvidence(evidence, run, exhibits, state) {
  const selected = selections.get(run.id) ?? new Set();
  selections.set(run.id, selected);
  const all = el("input", "");
  all.type = "checkbox";
  const headCount = el("span", "head-count");
  const title = el("h2", "");
  const tools = el("div", "evidence-tools", headCount, el("label", "select-all", all, t("selectAll")));
  const toolbar = el("div", "evidence-head", title, tools);
  const contents = el("div", "evidence-content");
  let timelineLists;
  const cards = [];
  let visible = [];
  const rowSelections = new Map();
  function renderTimeline() {
    const comments = loadComments(run.id).catch(() => null);
    return timelineSections(run, exhibits.map((exhibit, index) => {
      const { id } = exhibit.item;
      const card = renderExhibit(run, exhibit, index);
      const tag = card.querySelector(".tag").textContent;
      const label = selectionInput([id], t("selectExhibit", { exhibit: tag }));
      cards.push({ id, card, box: label.firstChild });
      card.querySelector(".exhibit-head").prepend(label);
      card.append(renderCommentThread(run.id, id, comments));
      return { exhibit, card };
    }));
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
      updateSelection();
    });
    return el("label", "exhibit-select", box);
  }
  const count = el("span", "selection-count");
  count.setAttribute("aria-live", "polite");
  const clear = el("button", "clear-selection", t("clearSelection"));
  clear.type = "button";
  const html = el("button", "evidence-button primary report-html", t("htmlReport"));
  const pdf = el("button", "evidence-button report-pdf", "PDF");
  const exportStatus = el("p", "export-status");
  exportStatus.setAttribute("role", "status");
  const remote = el("div", "export-remote",
    el("div", "remote-selection", count, clear), el("div", "report-actions", pdf, html), exportStatus);
  remote.setAttribute("role", "group");
  remote.setAttribute("aria-label", t("reportActions"));
  let exporting = false;
  function updateSelection() {
    for (const { id, box } of cards) box.checked = selected.has(id);
    for (const rows of rowSelections.values()) {
      for (const { ids, box } of rows) {
        box.checked = ids.every((id) => selected.has(id));
        box.indeterminate = !box.checked && ids.some((id) => selected.has(id));
      }
    }
    all.disabled = visible.length === 0;
    all.checked = !all.disabled && visible.every((id) => selected.has(id));
    all.indeterminate = !all.checked && visible.some((id) => selected.has(id));
    count.textContent = t("selectedCount", { count: formats.count.format(selected.size) });
    headCount.textContent = selected.size ? count.textContent : "";
    remote.hidden = selected.size === 0;
    html.disabled = pdf.disabled = exporting;
  }
  all.addEventListener("change", () => {
    for (const id of visible) {
      if (all.checked) selected.add(id);
      else selected.delete(id);
    }
    updateSelection();
  });
  clear.addEventListener("click", () => {
    selected.clear();
    all.focus({ preventScroll: true });
    updateSelection();
  });
  for (const [button, print] of [[html, false], [pdf, true]]) {
    button.addEventListener("click", async () => {
      exporting = true;
      updateSelection();
      exportStatus.textContent = t("preparingReport");
      try {
        const group = state.view === "grouped" ? state.groupBy : undefined;
        await exportReport(run, exhibits, new Set(selected), print, group);
        exportStatus.textContent = "";
      } catch {
        exportStatus.textContent = t("reportError");
      } finally {
        exporting = false;
        updateSelection();
      }
    });
  }
  function showView(model, ids) {
    rowSelections.clear();
    clearGroupedLayout();
    toolbar.classList.toggle("grouped-evidence-head", Boolean(model));
    title.textContent = t(model ? "groupedEvidence" : "timeline");
    if (model) {
      visible = exhibits.map(({ item }) => item.id);
      contents.replaceChildren(renderGroupedView(run, model, {
        startRows: (section) => { rowSelections.set(section, []); },
        selectRow: (section, ids, action) => {
          const label = selectionInput(ids, t("selectAction", { action }));
          rowSelections.get(section).push({ ids, box: label.firstChild });
          return label;
        },
        updateSelection,
      }));
    } else {
      timelineLists ??= renderTimeline();
      visible = ids ?? exhibits.map(({ item }) => item.id);
      const visibleIds = new Set(visible);
      for (const { id, card } of cards) card.hidden = !visibleIds.has(id);
      for (const section of timelineLists) {
        if (section.matches(".platform-evidence")) section.hidden = !section.querySelector(".exhibit:not([hidden])");
      }
      if (contents.firstChild !== timelineLists[0]) contents.replaceChildren(...timelineLists);
    }
    updateSelection();
  }
  const targets = caseTargetLabels(run.platform, exhibits.map(({ item }) => item));
  const webColumns = new Set(exhibits.flatMap(({ item }) => {
    if (evidenceScreen(run.platform, item) !== "web") return [];
    const { target, key } = groupColumn(run.platform, item, "width");
    return target ? [key] : [];
  }));
  if (state.view === "grouped" || webColumns.size + targets.app.size > 1) {
    const controls = renderExhibitTargetFilters(run, exhibits, state, targets.app.size > 0, showView);
    toolbar.insertBefore(controls, tools);
  } else showView();
  evidence.append(toolbar, contents, remote);
}

function columnLabel({ target, os }) {
  return target?.[0] === "width" ? t("widthPx", { width: target[1] }) : target?.[1] ?? os;
}

function renderExhibitTargetFilters(run, exhibits, state, hasAppTargets, showView) {
  const groups = ["device", "os"].map((value) => [value, t(exhibitGroups[value])]);
  const modes = [["timeline", t("timelineMode")], ["grouped", t("groupedMode")]];
  const values = el("div", "target-filter-values");
  values.setAttribute("role", "group");
  values.setAttribute("aria-label", t("targetFilters"));

  function save() {
    const params = new URLSearchParams({ view: state.view });
    if (hasAppTargets) params.set("by", state.groupBy);
    if (state.value !== null) params.set("value", state.value);
    history.replaceState(history.state, "", `#case/${run.id}?${params}`);
  }

  const groupBy = !hasAppTargets ? null : targetSegment(t("groupTargetsBy"), groups, state.groupBy, (value) => {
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
    values.hidden = state.view === "grouped" || !model.sections.length;
    if (state.view === "grouped") {
      values.replaceChildren();
      showView(model);
      return;
    }
    const entries = new Map([[null, { label: t("all"), items: exhibits.map(({ item }) => item) }],
      ...model.sections.flatMap(({ screen, columns, rows }) => columns.map((column, i) => [
        column.key, { label: columnLabel(column), screen, items: rows.flatMap(({ cells }) => cells[i]?.exhibits.map(({ item }) => item) ?? []) },
      ]))]);
    if (!entries.has(state.value)) state.value = null;
    const chips = [...entries].map(([key, { label, screen, items }]) => {
      const fails = items.filter(({ result }) => result === "fail").length;
      const chip = targetButton(label, "chip", () => {
        state.value = key;
        save();
        apply();
      });
      if (key !== null) chip.prepend(platformIcon(screen === "web"));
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

function renderExhibit(run, { kind, item }, index, reportImages) {
  const isStep = kind === "ui";
  const name = isStep ? item.action : item.target.split("(")[0].trim();
  const title = isStep ? name : name.split(/[./\\:#›\s]+/).filter(Boolean).at(-1) ?? t("logicCheck");
  const titleNode = el("h3", isStep ? "" : "logic-title", title);
  const number = index < 26 ? String.fromCharCode(65 + index) : formats.count.format(index + 1);
  const header = el("header", "exhibit-head", el("span", "tag", t("exhibitNumber", { number })),
    el("span", "kind mono", t(isStep ? "uiStep" : "logicCheck")), titleNode);
  const target = evidenceTargetLabel(run.platform, item);
  if (target) header.append(targetChip(evidenceScreen(run.platform, item) === "web", target));
  if (item.createdAt) {
    const time = el("time", "exhibit-time mono", formats.time.format(new Date(item.createdAt)));
    time.dateTime = item.createdAt;
    time.title = formats.timestamp.format(new Date(item.createdAt));
    header.append(time);
  }
  header.append(badge(item.result, item.result));
  const content = isStep ? renderScreenshots(run.id, item, reportImages) : renderCheck(item);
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

function renderScreenshots(runId, step, reportImages) {
  const screenshots = el("div", "screenshots");
  const pair = el("div", "screenshot-pair");
  let toggle;
  let comparison;
  const pictures = ["before", "after"].map((side) => {
    const label = t(side);
    const thumb = el("div", "thumb");
    pair.append(el("figure", "", el("figcaption", "label", label), thumb));
    if (!step[side]) {
      thumb.append(el("div", "missing", t("noScreenshot")));
      return null;
    }

    if (reportImages) {
      const source = reportImages.get(step[side]);
      if (source) {
        const image = el("img", "shot");
        image.alt = t("screenshotAlt", { label, action: step.action });
        image.src = source;
        thumb.append(image);
      } else thumb.append(el("div", "missing", t("screenshotError")));
      return null;
    }

    let preview;
    const unavailable = () => {
      if (!enlarge.isConnected) return;
      const focus = document.activeElement;
      const restoreFocus = thumb.contains(focus) || focus === toggle || preview?.open || comparison?.open;
      preview?.close();
      comparison?.close();
      comparison?.remove();
      toggle?.remove();
      thumb.replaceChildren(el("div", "missing", t("screenshotError")));
      if (restoreFocus) screenshots.focus({ preventScroll: true });
    };
    const picture = () => {
      const img = el("img", "shot");
      img.alt = t("screenshotAlt", { label, action: step.action });
      img.addEventListener("error", unavailable, { once: true });
      img.src = screenshotUrl(runId, step[side]);
      return img;
    };
    const image = picture();
    const enlarge = el("button", "shot-open", image);
    enlarge.type = "button";
    enlarge.setAttribute("aria-label", t("enlargeScreenshot", { label, action: step.action }));
    enlarge.setAttribute("aria-haspopup", "dialog");
    enlarge.addEventListener("click", () => {
      const dialog = screenshotDialog(image.alt, image.alt, "closeScreenshot",
        el("div", "image-viewport", picture()));
      preview = dialog;
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
      showScreenshotDialog(screenshots, dialog, enlarge);
    });
    const copy = iconControl(el("button", "icon-control shot-copy"), t("copyScreenshot", { label, action: step.action }),
      "M8 8h12v12H8z M16 8V4H4v12h4");
    copy.type = "button";
    copy.addEventListener("click", () => copyScreenshot(image, copy, label));
    thumb.append(enlarge, copy);
    return picture;
  });

  screenshots.tabIndex = -1;
  screenshots.setAttribute("role", "group");
  screenshots.setAttribute("aria-label", t("screenshots"));
  screenshots.append(pair);
  if (step.note) screenshots.append(el("p", "note", step.note));
  if (pictures.every(Boolean)) {
    toggle = iconControl(el("button", "icon-control compare-toggle"), t("showSlider"),
      "M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5m8-11v16");
    toggle.type = "button";
    toggle.setAttribute("aria-haspopup", "dialog");
    toggle.addEventListener("click", () => showScreenshotDialog(screenshots,
      comparison ??= renderComparison(step.action, pictures.map((picture) => picture())), toggle));
    // Without a note, the toggle joins the After caption instead of taking a row of its own.
    if (step.note) screenshots.append(toggle);
    else pair.querySelectorAll("figcaption")[1].append(toggle);
  } else if (!reportImages) pair.classList.add("single");
  return el("div", "exhibit-body", screenshots);
}

function showScreenshotDialog(container, dialog, trigger) {
  if (!dialog.isConnected) {
    dialog.addEventListener("close", () => {
      // A close event can arrive after the comparison has reopened.
      if (!dialog.open && trigger.isConnected) trigger.focus({ preventScroll: true });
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

function renderComparison(action, images) {
  const dialog = screenshotDialog(t("comparison", { action }), action, "closeComparison", ...comparisonContent(action, images));
  dialog.classList.add("compare-dialog");
  return dialog;
}

function comparisonContent(action, images) {
  const label = t("comparison", { action });
  const handle = el("span", "handle");
  handle.setAttribute("aria-hidden", "true");
  const slider = el("input", "");
  slider.type = "range";
  slider.min = "0";
  slider.max = "100";
  slider.value = "50";
  slider.setAttribute("aria-label", label);
  const [before, after] = images;
  after.classList.add("after");
  const comparison = el("div", "comparison", ...images, handle, slider);
  const update = () => {
    comparison.style.setProperty("--position", `${slider.value}%`);
    const position = Number(slider.value) / 100;
    slider.setAttribute("aria-valuetext", t("position", {
      before: formats.percent.format(position), after: formats.percent.format(1 - position),
    }));
  };
  const sizeFrame = () => {
    const width = Math.max(before.naturalWidth, after.naturalWidth);
    const height = Math.max(before.naturalHeight, after.naturalHeight);
    if (width && height) comparison.style.setProperty("--capture-ratio", width / height);
  };
  for (const image of images) image.addEventListener("load", sizeFrame);
  sizeFrame();
  slider.addEventListener("input", update);
  update();
  return [
    el("div", "compare-captions label", el("span", "", t("before")), el("span", "", t("after"))),
    el("div", "compare-viewport", comparison),
  ];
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

function render(moveFocus = false) {
  copyStatus.textContent = "";
  clearGroupedLayout();
  const targets = onTargets();
  caseFilesTab.toggleAttribute("aria-current", !targets);
  targetsTab.toggleAttribute("aria-current", targets);
  (targets ? targetsTab : caseFilesTab).setAttribute("aria-current", "page");
  document.title = `${t(targets ? "testTargets" : "caseFiles")} · alibai`;
  if (targets) {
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
    title = showCase(run, caseParams);
  }
  else if (id) {
    title = heading(t("unavailable"));
    app.append(title, link(t("back"), "#"));
  } else title = showList();
  if (moveFocus) {
    title.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

window.addEventListener("hashchange", () => render(true));
Promise.all([
  fetch(document.documentElement.dataset.runsUrl ?? "./api/runs").then((response) => {
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }),
  import("./grouped-evidence.js"),
])
  .then(([data, model]) => {
    ({ timeline, groupEvidence, groupColumn, viewportWidth, evidenceScreen } = model);
    files = data;
    if (!onTargets()) render();
  })
  .catch(() => {
    loadFailed = true;
    if (!onTargets()) render();
  })
  .finally(() => app.removeAttribute("aria-busy"));
