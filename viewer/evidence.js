"use strict";

const demoCommentChanges = new Map();
let pendingCommentSaves = 0;
let commentRevision = 0;

function commentStorageKey(runId) {
  return `alibai-comments-v2:${location.pathname}:${runId}`;
}

function readDemoCommentChanges(runId) {
  if (demoCommentChanges.has(runId)) return demoCommentChanges.get(runId);
  try {
    const data = JSON.parse(localStorage.getItem(commentStorageKey(runId)));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  }
  catch { return {}; }
}

function demoCommentThread(seeds, changes) {
  const thread = new Map(seeds.map(({ id, createdAt, text, translations }) =>
    [id, { id, createdAt, text: translations[locale] ?? text }]));
  for (const comment of changes) {
    if (comment.deleted) thread.delete(comment.id);
    else thread.set(comment.id, comment);
  }
  return [...thread.values()];
}

async function loadComments(runId) {
  if (document.documentElement.dataset.runsUrl) {
    const seeds = files?.comments?.[runId] ?? {};
    const changes = readDemoCommentChanges(runId);
    const exhibits = new Set([...Object.keys(seeds), ...Object.keys(changes)]);
    return Object.fromEntries([...exhibits].map((id) => [id, demoCommentThread(seeds[id] ?? [], changes[id] ?? [])]));
  }
  return (await readSnapshot(`./api/comments/${runId}`)).data;
}

function caseComments(runId) {
  const threads = new Map();
  const abort = new AbortController();
  let etag;
  let loading = false;
  const view = {
    threads,
    data: undefined,
    stop: () => abort.abort(),
    async refresh() {
      if (loading || (!demoRunsUrl && pendingCommentSaves) || abort.signal.aborted) return;
      // A response read before a save must not overwrite the saved thread.
      const revision = commentRevision;
      const route = location.hash;
      const current = () => !abort.signal.aborted &&
        (demoRunsUrl || (route === location.hash && revision === commentRevision));
      loading = true;
      try {
        const snapshot = demoRunsUrl ? { data: await loadComments(runId) } :
          await readSnapshot(`./api/comments/${runId}`, etag, abort.signal);
        if (!snapshot || !current()) return;
        etag = snapshot.etag;
        view.data = snapshot.data;
        preservePageScroll(() => {
          for (const show of threads.values()) show(view.data);
        });
      } catch {
        if (current() && view.data === undefined) {
          view.data = null;
          for (const show of threads.values()) show(null);
        }
      } finally {
        loading = false;
      }
    },
  };
  return view;
}

async function saveComment(runId, exhibitId, change) {
  if (!document.documentElement.dataset.runsUrl) {
    const response = await fetch(`./api/comments/${runId}/${exhibitId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(change),
    });
    if (response.status === 409) return null;
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }

  const comments = readDemoCommentChanges(runId);
  const changes = [...(comments[exhibitId] ?? [])];
  const seeds = files?.comments?.[runId]?.[exhibitId] ?? [];
  const thread = demoCommentThread(seeds, changes);
  const { id, action, text } = change;
  const comment = thread.find((item) => item.id === id);
  let entry;
  if (action === "delete") {
    if (!comment) return thread;
    if (seeds.some((seed) => seed.id === id)) entry = { id, deleted: true };
  } else if (action === "add") {
    if (comment) return comment.text === text ? thread : null;
    entry = { id, text, createdAt: new Date().toISOString() };
  } else {
    if (!comment) return null;
    if (comment.text === text) return thread;
    entry = { ...comment, text, updatedAt: new Date().toISOString() };
  }
  const index = changes.findIndex((item) => item.id === id);
  if (index >= 0) changes.splice(index, 1, ...(entry ? [entry] : []));
  else if (entry) changes.push(entry);
  if (changes.length) comments[exhibitId] = changes;
  else delete comments[exhibitId];
  try {
    localStorage.setItem(commentStorageKey(runId), JSON.stringify(comments));
    demoCommentChanges.delete(runId);
  } catch {
    demoCommentChanges.set(runId, comments);
  }
  return demoCommentThread(seeds, changes);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

// Renders matches with `match` and the text between them with `rest`.
function replaceOutside(text, pattern, match, rest) {
  let html = "";
  let last = 0;
  for (const found of text.matchAll(pattern)) {
    html += rest(text.slice(last, found.index)) + match(found);
    last = found.index + found[0].length;
  }
  return html + rest(text.slice(last));
}

const boldMarkdown = (html) => html.replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, "<strong>$1</strong>");
const linkPattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s()<>"]+)\)|https?:\/\/[^\s<>"]*[^\s<>".,:;!?')\]]/g;

function inlineMarkdown(text) {
  return replaceOutside(text, /`([^`\n]+)`/g, ([, code]) => `<code>${escapeHtml(code)}</code>`, (plain) =>
    replaceOutside(plain, linkPattern, ([url, label, href]) =>
      `<a href="${escapeHtml(href ?? url)}" target="_blank" rel="noopener noreferrer">${
        label === undefined ? escapeHtml(url) : boldMarkdown(escapeHtml(label))}</a>`,
    (rest) => boldMarkdown(escapeHtml(rest))));
}

// Every piece of comment text passes through escapeHtml before it is emitted;
// only the tags written here (p, br, pre, code, strong, http(s) links) reach the page.
function markdownToHtml(source) {
  return replaceOutside(source.replace(/\r\n?/g, "\n"), /```[^`\n]*\n([\s\S]*?)\n?```/g,
    ([, code]) => `<pre><code>${escapeHtml(code)}</code></pre>`,
    (text) => text.split(/\n{2,}/).map((part) => part.replace(/^\n+|\n+$/g, "")).filter((part) => part.trim())
      .map((part) => `<p>${inlineMarkdown(part).replaceAll("\n", "<br>")}</p>`).join(""));
}

function commentBody(text) {
  const body = el("div", "comment-body");
  body.innerHTML = markdownToHtml(text);
  return body;
}

function relativeTime(value) {
  const seconds = (new Date(value) - Date.now()) / 1000;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size, limit] of [["second", 1, 45], ["minute", 60, 3600], ["hour", 3600, 86400], ["day", 86400, 604800]]) {
    if (Math.abs(seconds) < limit) return unit === "second" ? format.format(0, "second") : format.format(Math.round(seconds / size), unit);
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function commentDate(comment, relative) {
  const full = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "long" });
  const date = (value) => {
    const node = el("time", "", relative ? relativeTime(value) : formats.timestamp.format(new Date(value)));
    node.dateTime = value;
    node.title = full.format(new Date(value));
    return node;
  };
  const meta = el("span", "comment-meta", date(comment.createdAt));
  if (comment.updatedAt) {
    const edited = el("span", "comment-edited", t("commentEdited"));
    edited.title = full.format(new Date(comment.updatedAt));
    meta.append(" · ", edited);
  }
  return meta;
}

function commentsTitle(count) {
  return el("h4", "comments-title", t("comments"), el("span", "comments-count", ` · ${formats.count.format(count)}`));
}

// Report and print copies: timestamp and body only.
function renderReportComments(thread) {
  return el("div", "comments", commentsTitle(thread.length), el("ul", "comment-list", ...thread.map((comment) =>
    el("li", "comment", el("div", "comment-head", commentDate(comment, false)), commentBody(comment.text)))));
}

function commentEditor({ value = "", label, submitLabel, hint, isCompact, onSubmit, onCancel }) {
  const field = el("textarea", "");
  field.rows = 2;
  field.maxLength = 4000;
  field.value = value;
  field.placeholder = t("writeComment");
  field.setAttribute("aria-label", label);
  const submit = el("button", "comment-submit", submitLabel);
  submit.type = "submit";
  const actions = el("div", "comment-buttons");
  if (onCancel) {
    const cancel = el("button", "comment-cancel", t("cancel"));
    cancel.type = "button";
    cancel.addEventListener("click", onCancel);
    actions.append(cancel);
  }
  actions.append(submit);
  const hintNode = el("span", "comment-hint", hint);
  const form = el("form", "comment-form", field, el("div", "comment-footer", hintNode, actions));
  let busy = false;
  const sync = () => {
    submit.disabled = busy || !field.value.trim();
    const compact = Boolean(isCompact?.()) && !field.value && !form.contains(document.activeElement);
    form.classList.toggle("compact", compact);
    field.rows = compact ? 1 : 2;
    if (!CSS.supports("field-sizing", "content")) {
      field.style.height = "";
      field.style.height = `${field.scrollHeight + 2}px`;
    }
  };
  field.addEventListener("input", sync);
  form.addEventListener("focusin", sync);
  form.addEventListener("focusout", () => setTimeout(sync));
  field.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      form.requestSubmit();
    } else if (event.key === "Escape" && onCancel) {
      event.preventDefault();
      onCancel();
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = field.value.trim();
    if (text && !busy) onSubmit(text);
  });
  sync();
  return {
    form, field, sync,
    set busy(value) {
      busy = value;
      field.readOnly = value;
      sync();
    },
  };
}

function commentMenu(items) {
  const button = iconControl(el("button", "icon-control comment-menu-button"), t("commentActions"),
    "M5 12h.01M12 12h.01M19 12h.01");
  button.type = "button";
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  const menu = el("div", "comment-menu");
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  const wrap = el("div", "comment-menu-wrap", button, menu);
  const entries = items.map(({ action, label, run }) => {
    const item = el("button", `comment-menu-item ${action}`, label);
    item.type = "button";
    item.tabIndex = -1;
    item.dataset.action = action;
    item.setAttribute("role", "menuitem");
    item.addEventListener("click", () => {
      close();
      run();
    });
    return item;
  });
  menu.append(...entries);
  const outside = (event) => {
    if (!wrap.contains(event.target)) close();
  };
  function close(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside, true);
    if (restoreFocus) button.focus();
  }
  function open(index = 0) {
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    document.addEventListener("click", outside, true);
    entries.at(index).focus();
  }
  button.addEventListener("click", () => menu.hidden ? open() : close(true));
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowUp" ? -1 : 0);
  });
  menu.addEventListener("keydown", (event) => {
    const index = entries.indexOf(document.activeElement);
    const moves = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: -1 };
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (Object.hasOwn(moves, event.key)) {
      event.preventDefault();
      entries.at(moves[event.key] % entries.length).focus();
    }
  });
  menu.addEventListener("focusout", (event) => {
    if (!wrap.contains(event.relatedTarget)) close();
  });
  return { wrap, button };
}

function renderCommentThread(runId, exhibitId) {
  let title = commentsTitle(0);
  const list = el("ul", "comment-list");
  const message = el("p", "comment-status");
  message.setAttribute("role", "status");
  let thread = [];
  const composer = commentEditor({
    label: t("commentText"), submitLabel: t("submitComment"), hint: t("commentHint"),
    isCompact: () => thread.length === 0,
    onSubmit: (text) => {
      if (previousAdd?.text !== text) previousAdd = { id: crypto.randomUUID(), action: "add", text };
      update(previousAdd, () => {
        composer.field.value = "";
        previousAdd = undefined;
        return composer.field;
      });
    },
  });
  composer.form.classList.add("comment-composer");
  composer.field.disabled = true;
  const section = el("section", "comments", title, list, composer.form, message);
  let previousAdd;
  const items = new Map();
  const editing = (item) => item.querySelector(".comment-edit-form, .comment-confirm");

  function show(data) {
    thread = data;
    const ids = new Set(thread.map(({ id }) => id));
    for (const [id, { item }] of items) {
      if (!ids.has(id) && !editing(item)) {
        item.remove();
        items.delete(id);
      }
    }
    let next = null;
    for (const comment of thread.toReversed()) {
      let entry = items.get(comment.id);
      if (!entry || (!editing(entry.item) && !sameData(entry.comment, comment))) {
        entry?.item.remove();
        entry = renderComment(comment);
        items.set(comment.id, entry);
      }
      if (entry.item.parentNode !== list || entry.item.nextSibling !== next) list.insertBefore(entry.item, next);
      next = entry.item;
    }
    const fresh = commentsTitle(thread.length);
    title.replaceWith(fresh);
    title = fresh;
    list.hidden = !list.childElementCount;
    composer.sync();
  }

  function renderComment(comment) {
    const item = el("li", "comment");
    const body = commentBody(comment.text);
    const { wrap, button } = commentMenu([
      { action: "edit", label: t("editComment"), run: () => edit() },
      { action: "delete", label: t("deleteComment"), run: () => confirmDelete() },
    ]);
    item.append(el("div", "comment-head", commentDate(comment, true), wrap), body);
    const restoreFocus = () => {
      wrap.hidden = false;
      show(thread);
      (items.get(comment.id)?.button ?? composer.field).focus({ preventScroll: true });
    };
    let editor;
    function edit() {
      const restore = () => {
        editor.form.replaceWith(body);
        restoreFocus();
      };
      editor = commentEditor({
        value: comment.text, label: t("editCommentLabel"), submitLabel: t("saveComment"), hint: t("saveHint"),
        onCancel: restore,
        onSubmit: (text) => update({ id: comment.id, action: "edit", text },
          () => () => items.get(comment.id)?.button, editor),
      });
      editor.form.classList.add("comment-edit-form");
      body.replaceWith(editor.form);
      wrap.hidden = true;
      editor.field.focus();
      editor.field.setSelectionRange(editor.field.value.length, editor.field.value.length);
    }
    function confirmDelete() {
      const cancel = el("button", "comment-cancel", t("cancel"));
      cancel.type = "button";
      const remove = el("button", "comment-submit danger", t("deleteComment"));
      remove.type = "button";
      const confirm = el("div", "comment-confirm", el("span", "", t("deleteConfirm")), el("div", "comment-buttons", cancel, remove));
      confirm.setAttribute("role", "group");
      confirm.setAttribute("aria-label", t("deleteConfirm"));
      item.append(confirm);
      wrap.hidden = true;
      cancel.addEventListener("click", () => {
        confirm.remove();
        restoreFocus();
      });
      confirm.addEventListener("keydown", (event) => {
        if (event.key === "Escape") cancel.click();
      });
      remove.addEventListener("click", () => update({ id: comment.id, action: "delete" }, () => composer.field));
      cancel.focus();
    }
    return { item, button, comment };
  }

  async function update(change, done, editor = composer) {
    const buttons = [...section.querySelectorAll("button")].filter((button) => !button.disabled);
    for (const button of buttons) button.disabled = true;
    editor.busy = true;
    message.textContent = "";
    let focus;
    pendingCommentSaves++;
    commentRevision++;
    try {
      const saved = await saveComment(runId, exhibitId, change);
      if (saved === null) {
        message.textContent = t("commentConflict");
        return;
      }
      focus = done();
      if (change.action !== "add") {
        items.get(change.id)?.item.remove();
        items.delete(change.id);
      }
      show(saved);
    } catch {
      message.textContent = t("commentSaveError");
    } finally {
      pendingCommentSaves--;
      for (const button of buttons) button.disabled = false;
      editor.busy = false;
      if (section.isConnected && (document.activeElement === document.body || section.contains(document.activeElement))) {
        (typeof focus === "function" ? focus() : focus)?.focus({ preventScroll: true });
      }
    }
  }

  return {
    section,
    show(data) {
      if (!data) {
        message.textContent = t("commentLoadError");
        return;
      }
      const latest = data[exhibitId] ?? [];
      if (!sameData(thread, latest) || composer.field.disabled) show(latest);
      if (composer.field.disabled) {
        message.textContent = "";
        composer.field.disabled = false;
      }
    },
  };
}

function inlineAsset(url, type) {
  return fetch(url).then(async (response) => {
    if (!response.ok) throw new Error(String(response.status));
    const blob = await response.blob();
    if (type && !type.test(blob.type)) throw new Error("Unexpected asset type.");
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  });
}

let reportStyles;
function inlineReportStyles() {
  return reportStyles ??= Promise.all(["./tokens.css", "./viewer.css"].map(async (path) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(String(response.status));
    return response.text();
  })).then(async (sheets) => {
    const css = sheets.join("\n");
    const fonts = new Map(await Promise.all(
      [...css.matchAll(/url\("(\.\/fonts\/[^"]+)"\)/g)].map(async ([, path]) =>
        [path, await inlineAsset(path)])));
    return css.replace(/url\("(\.\/fonts\/[^"]+)"\)/g, (match, path) => `url("${fonts.get(path)}")`);
  }).catch((error) => {
    reportStyles = undefined;
    throw error;
  });
}

function renderGroupedReport(run, { columns, rows, withoutTarget }, images, comments) {
  const columnHeader = (...labels) => {
    const header = el("th", "", ...labels);
    header.scope = "col";
    return header;
  };
  const renderCell = (cell, column) => {
    if (!cell) return el("td", "empty-cell", el("span", "muted", t("notRecorded")));
    const node = el("td", cell.result);
    for (const { kind, item } of cell.exhibits.toReversed()) {
      const content = el("div", "grouped-report-entry", badge(item.result, item.result));
      const target = run.platform === "web" ? "" : evidenceTargetLabel(run.platform, item);
      if (target && target !== columnLabel(column)) content.append(" ", targetChip(false, target));
      if (item === cell.latest.item && cell.differs) content.append(el("span", "grouped-report-difference", t("differentResult")));
      if (kind === "ui") content.append(renderScreenshots(run.id, item, images));
      else {
        const values = el("dl", "grouped-report-values", ...["expected", "after"].map((key) =>
          el("div", "", el("dt", "label", t(key)), el("dd", "", Object.hasOwn(item, key)
            ? el("code", "", JSON.stringify(item[key])) : el("span", "muted", t("notRecorded"))))));
        content.append(values);
        if (item.error) content.append(el("p", "", el("code", "", item.error)));
      }
      const thread = comments?.[item.id];
      if (thread?.length) content.append(renderReportComments(thread));
      node.append(content);
    }
    return node;
  };
  const tables = [];
  for (let start = 0; start < columns.length; start += 5) {
    const shown = columns.slice(start, start + 5);
    const headers = shown.map((column) =>
      columnHeader(targetChip(run.platform === "web", columnLabel(column), column)));
    const body = rows.flatMap(({ heading: { kind, item }, cells }) => {
      const section = cells.slice(start, start + 5);
      if (!section.some(Boolean)) return [];
      const name = el("th", "", kind === "ui" ? item.action : item.target);
      name.scope = "row";
      if (kind === "logic") name.append(el("code", "grouped-report-input", JSON.stringify(item.input)));
      if (section.some((cell) => cell?.differs)) name.append(el("span", "grouped-report-difference", t("differentResult")));
      return [el("tr", "", name, ...section.map((cell, i) => renderCell(cell, shown[i])))];
    });
    const table = el("table", "", el("thead", "", el("tr", "", columnHeader(t("action")), ...headers)), el("tbody", "", ...body));
    table.setAttribute("aria-label", t("selectedEvidence"));
    const container = el("div", "grouped-report", table);
    container.tabIndex = 0;
    container.setAttribute("role", "region");
    container.setAttribute("aria-label", t("selectedEvidence"));
    tables.push(container);
  }
  if (withoutTarget.length) {
    const cards = withoutTarget.map((exhibit, index) => {
      const card = renderExhibit(run, exhibit, index, images);
      const thread = comments?.[exhibit.item.id];
      if (thread?.length) card.append(renderReportComments(thread));
      return card;
    });
    tables.push(el("section", "grouped-report-common", el("h3", "", t("checksWithoutTarget")), el("ul", "timeline", ...cards)));
  }
  return tables;
}

function isPortraitImage(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  let width = 0;
  let height = 0;
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && ascii(12, 16) === "IHDR") {
    width = view.getUint32(16);
    height = view.getUint32(20);
  } else if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const chunk = ascii(12, 16);
    if (chunk === "VP8X") {
      width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
      height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
    } else if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const packed = view.getUint32(21, true);
      width = (packed & 0x3fff) + 1;
      height = ((packed >>> 14) & 0x3fff) + 1;
    } else if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      width = view.getUint16(26, true) & 0x3fff;
      height = view.getUint16(28, true) & 0x3fff;
    }
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let offset = 2; offset + 3 < bytes.length && bytes[offset] === 0xff;) {
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
        height = view.getUint16(offset + 3);
        width = view.getUint16(offset + 5);
        break;
      }
      offset += length;
    }
  }
  return width > 0 && width < height;
}

async function inlineScreenshot(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(String(response.status));
  const blob = await response.blob();
  if (!/^image\/(?:png|jpeg|webp)$/.test(blob.type)) throw new Error("Unexpected asset type.");
  const [src, header] = await Promise.all([
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    }),
    blob.slice(0, 256 * 1024).arrayBuffer(),
  ]);
  return { src, portrait: isPortraitImage(new Uint8Array(header)) };
}

async function buildReport(run, exhibits, selected, groupBy) {
  const included = exhibits.map((exhibit, index) => ({ exhibit, index }))
    .filter(({ exhibit }) => selected.has(exhibit.item.id));
  const paths = new Set(included.flatMap(({ exhibit: { kind, item } }) =>
    kind === "ui" ? Object.values(screenshotSides(item)).map(([, path]) => path).filter(Boolean) : []));
  const grouped = groupBy && included.length ? groupEvidence(run, groupBy, selected) : null;
  const [css, comments, images] = await Promise.all([
    inlineReportStyles(),
    loadComments(run.id).catch(() => null),
    Promise.all([...paths].map(async (path) => {
      const data = await inlineScreenshot(screenshotUrl(run.id, path)).catch(() => null);
      return [path, data];
    })).then((entries) => new Map(entries)),
  ]);
  const report = document.implementation.createHTMLDocument(`${run.title} · alibai`);
  report.documentElement.lang = locale;
  const activeTheme = document.documentElement.dataset.theme;
  const resolvedTheme = activeTheme === "light" || activeTheme === "dark"
    ? activeTheme
    : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  report.documentElement.dataset.theme = grouped ? "light" : resolvedTheme;
  const charset = el("meta", "");
  charset.setAttribute("charset", "utf-8");
  const viewport = el("meta", "");
  viewport.name = "viewport";
  viewport.content = "width=device-width, initial-scale=1";
  report.head.prepend(charset, viewport);
  report.head.append(el("style", "", grouped ? `${css}\n@page { size: A4 landscape; }` : css));
  const { summary } = renderCaseSummary(run, exhibits);
  const cards = grouped ? [] : included.map(({ exhibit, index }) => {
    const card = renderExhibit(run, exhibit, index, images);
    const thread = comments?.[exhibit.item.id];
    if (thread?.length) card.append(renderReportComments(thread));
    return card;
  });
  const evidence = el("section", "report-evidence", el("h2", "", t("selectedEvidence")));
  if (comments === null) evidence.append(el("p", "warning", t("reportCommentsUnavailable")));
  if (grouped) {
    const groupLabel = exhibitGroups[run.platform === "web" ? "width" : groupBy];
    evidence.append(el("p", "grouped-report-meta", t("reportGrouping", { group: t(groupLabel) }), " · ",
      t("selectedCount", { count: formats.count.format(included.length) })), ...renderGroupedReport(run, grouped, images, comments));
  }
  if (cards.length) evidence.append(el("ol", "timeline", ...cards));
  report.body.append(el("main", "case-report", summary, evidence));
  for (const details of report.querySelectorAll("details")) details.open = false;
  return "<!doctype html>\n" + report.documentElement.outerHTML;
}

const AFTERPRINT_TIMEOUT_MS = 10_000;
let activePrintFrame = null;

async function exportReport(run, exhibits, selected, print, groupBy) {
  const report = await buildReport(run, exhibits, selected, groupBy);
  if (!print) {
    const href = URL.createObjectURL(new Blob([report], { type: "text/html;charset=utf-8" }));
    const download = link("", href);
    download.download = `alibai-${run.id.slice(0, 8)}.html`;
    download.click();
    setTimeout(() => URL.revokeObjectURL(href), 30_000);
    return;
  }

  if (typeof desktopInvoke === "function") {
    await desktopInvoke("print_report_html", { html: report });
    return;
  }

  if (activePrintFrame) {
    activePrintFrame.remove();
    activePrintFrame = null;
  }

  const frame = el("iframe", "report-print-frame");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  document.body.append(frame);
  activePrintFrame = frame;
  const removeFrame = () => {
    if (activePrintFrame === frame) activePrintFrame = null;
    frame.remove();
  };
  let keepFrameForLateAfterprint = false;
  try {
    const page = frame.contentDocument;
    page.open();
    page.write(report);
    page.close();
    await Promise.all([...page.images].map((image) => image.decode().catch(() => {})));
    await page.fonts.ready;
    await new Promise((resolve, reject) => {
      const printWindow = frame.contentWindow;
      let settled = false;
      const timeoutMs = Number.isFinite(exportReport.afterprintTimeoutMs) && exportReport.afterprintTimeoutMs > 0
        ? exportReport.afterprintTimeoutMs
        : AFTERPRINT_TIMEOUT_MS;
      const onAfterprint = () => {
        clearTimeout(timer);
        removeFrame();
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        keepFrameForLateAfterprint = true;
        resolve();
      }, timeoutMs);
      printWindow.addEventListener("afterprint", onAfterprint, { once: true });
      try {
        printWindow.print();
      } catch (error) {
        clearTimeout(timer);
        printWindow?.removeEventListener("afterprint", onAfterprint);
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    });
  } finally {
    if (!keepFrameForLateAfterprint) removeFrame();
  }
}
exportReport.afterprintTimeoutMs = AFTERPRINT_TIMEOUT_MS;
