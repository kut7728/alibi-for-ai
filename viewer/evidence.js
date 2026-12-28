"use strict";

function isPopoverOpen(el) {
  if (!el || typeof el.matches !== "function") return false;
  if (typeof HTMLElement !== "undefined" && !("popover" in HTMLElement.prototype)) return false;
  if (typeof el.showPopover !== "function" && typeof el.hidePopover !== "function") return false;
  try {
    return Boolean(el.matches(":popover-open"));
  } catch {
    return false;
  }
}

function hidePopoverSafely(el) {
  if (!isPopoverOpen(el) || typeof el.hidePopover !== "function") return false;
  try {
    el.hidePopover();
    return true;
  } catch {
    return false;
  }
}

const navigationShortcuts = { ArrowLeft: "previousCase", ArrowRight: "nextCase", j: "nextExhibit", k: "previousExhibit" };

// Case and exhibit shortcuts. They never fire while someone types in a field, works a menu or slider, or has a dialog open.
function navigationShortcut(event, root = globalThis.document) {
  if (!Object.hasOwn(navigationShortcuts, event.key)) return null;
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  const target = event.target;
  if (target?.isContentEditable) return null;
  if (target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="menu"], [role="slider"], [role="radiogroup"]')) return null;
  if (root?.querySelector?.("dialog[open]")) return null;
  return navigationShortcuts[event.key];
}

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
  const thread = new Map(seeds.map(({ id, createdAt, text, author, translations }) =>
    [id, { id, createdAt, ...(author ? { author } : {}), text: translations[locale] ?? text }]));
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

function commentEditor({ value = "", label, submitLabel, hint, isCompact, onSubmit, onCancel, onEscape }) {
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
  const escapeHandler = onEscape ?? onCancel;
  const handleEscape = (event) => {
    if (event.isComposing || event.keyCode === 229 || event.key !== "Escape" || !escapeHandler) return;
    event.preventDefault();
    event.stopPropagation();
    escapeHandler();
  };
  field.addEventListener("input", sync);
  form.addEventListener("focusin", sync);
  form.addEventListener("focusout", () => setTimeout(sync));
  field.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      form.requestSubmit();
    } else if (event.key === "Escape") {
      handleEscape(event);
    }
  });
  form.addEventListener("keydown", (event) => {
    if (event.target !== field) handleEscape(event);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = field.value.trim();
    if (text && !busy) onSubmit(text);
  });
  sync();
  return {
    form, field, sync,
    get busy() {
      return busy;
    },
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
  const menu = el("div", "comment-menu glass");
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
  const threadId = `comment-thread-${crypto.randomUUID()}`;
  const formId = `comment-form-${crypto.randomUUID()}`;
  const threadToggle = el("button", "comment-thread-toggle");
  threadToggle.type = "button";
  threadToggle.setAttribute("aria-controls", threadId);
  threadToggle.setAttribute("aria-expanded", "false");
  threadToggle.hidden = true;

  const trigger = el("button", "comment-trigger", t("addComment"));
  trigger.type = "button";
  trigger.setAttribute("aria-controls", formId);
  trigger.setAttribute("aria-expanded", "false");
  trigger.disabled = true;

  const actionsRow = el("div", "comment-actions", threadToggle, trigger);
  const olderSummary = el("summary", "comment-older-summary");
  const olderList = el("ul", "comment-list comment-older-list");
  const olderDetails = el("details", "comment-older", olderSummary, olderList);
  const list = el("ul", "comment-list");
  const threadPanel = el("div", "comment-thread", list);
  threadPanel.id = threadId;
  threadPanel.hidden = true;

  const message = el("p", "comment-status");
  message.setAttribute("role", "status");
  let thread = [];
  let threadExpanded = false;
  let composerOpen = false;
  let loaded = false;
  let previousAdd;
  let pointerActive = false;
  let collapseAfterPointer = false;
  let listenersAttached = false;
  const items = new Map();
  const editing = (item) => item.querySelector(".comment-edit-form, .comment-confirm");

  function isVisibleFocusable(node) {
    if (!node || !node.isConnected || node.disabled) return false;
    if (node.closest("[hidden], [inert]")) return false;
    const closedDetails = node.closest("details:not([open])");
    if (closedDetails) {
      const isDirectSummary = node.tagName === "SUMMARY" && node.parentElement === closedDetails;
      if (!isDirectSummary || closedDetails.parentElement?.closest("details:not([open])")) return false;
    }
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (section.getClientRects().length > 0 && node.getClientRects().length === 0) return false;
    return true;
  }

  function focusFirstVisible(candidates) {
    const listCandidates = Array.isArray(candidates) ? candidates : [candidates];
    for (const candidate of listCandidates) {
      if (!isVisibleFocusable(candidate)) continue;
      candidate.focus({ preventScroll: true });
      if (document.activeElement === candidate) return true;
    }
    return false;
  }

  function visibleCommentFocusCandidates(preferred = []) {
    return [
      ...preferred,
      ...list.querySelectorAll(".comment-menu-button"),
      ...olderList.querySelectorAll(".comment-menu-button"),
      olderSummary,
      threadToggle,
      trigger,
      composer.field,
    ];
  }

  function detachComposerListeners() {
    if (!listenersAttached) return;
    listenersAttached = false;
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("focusin", onDocumentFocusIn, true);
    window.removeEventListener("pointerup", onPointerRelease, true);
    window.removeEventListener("pointercancel", onPointerRelease, true);
    pointerActive = false;
    collapseAfterPointer = false;
  }

  function attachComposerListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    document.addEventListener("focusin", onDocumentFocusIn, true);
    window.addEventListener("pointerup", onPointerRelease, true);
    window.addEventListener("pointercancel", onPointerRelease, true);
  }

  function maybeCollapseEmptyComposer() {
    if (!section.isConnected) {
      detachComposerListeners();
      return;
    }
    if (!composerOpen || composer.busy || composer.field.value.trim()) return;
    if (composer.form.contains(document.activeElement)) return;
    composer.field.value = "";
    previousAdd = undefined;
    closeComposer(false);
  }

  function onDocumentPointerDown(event) {
    if (!section.isConnected) {
      detachComposerListeners();
      return;
    }
    if (!composerOpen) return;
    pointerActive = true;
    collapseAfterPointer = !composer.form.contains(event.target);
  }

  function onDocumentFocusIn(event) {
    if (!section.isConnected) {
      detachComposerListeners();
      return;
    }
    if (!composerOpen || pointerActive || composer.busy || composer.field.value.trim()) return;
    if (!composer.form.contains(event.target)) {
      composer.field.value = "";
      previousAdd = undefined;
      closeComposer(false);
    }
  }

  function onPointerRelease() {
    if (!pointerActive) return;
    const shouldCollapse = collapseAfterPointer;
    pointerActive = false;
    collapseAfterPointer = false;
    if (shouldCollapse) {
      setTimeout(maybeCollapseEmptyComposer, 0);
    }
  }

  function syncControls() {
    const count = thread.length;
    if (count === 0) threadExpanded = false;
    const showThread = count > 0 && threadExpanded;
    threadToggle.hidden = count === 0;
    threadToggle.textContent = showThread
      ? t("hideComments")
      : t(count === 1 ? "viewCommentsOne" : "viewComments", { count: formats.count.format(count) });
    threadToggle.setAttribute("aria-expanded", String(showThread));
    threadPanel.hidden = !showThread;

    trigger.textContent = t("addComment");
    trigger.hidden = composerOpen;
    trigger.setAttribute("aria-expanded", String(composerOpen));
    actionsRow.hidden = threadToggle.hidden && trigger.hidden;
    composer.form.hidden = !composerOpen;
    if (!composerOpen) detachComposerListeners();
    composer.sync();
  }

  function closeComposer(restoreFocus = false) {
    composerOpen = false;
    syncControls();
    if (restoreFocus) {
      focusFirstVisible([trigger, threadToggle]);
    }
  }

  const composer = commentEditor({
    label: t("commentText"),
    submitLabel: t("postComment"),
    hint: t("commentHint"),
    onEscape: () => {
      if (composer.field.value.trim()) {
        if (document.activeElement !== composer.field) {
          composer.field.focus({ preventScroll: true });
        }
        return;
      }
      composer.field.value = "";
      previousAdd = undefined;
      closeComposer(true);
    },
    onCancel: () => {
      composer.field.value = "";
      previousAdd = undefined;
      closeComposer(true);
    },
    onSubmit: (text) => {
      if (previousAdd?.text !== text) previousAdd = { id: crypto.randomUUID(), action: "add", text };
      update(previousAdd, () => {
        composer.field.value = "";
        previousAdd = undefined;
        threadExpanded = true;
        composerOpen = false;
        return () => [trigger, threadToggle];
      });
    },
  });
  composer.form.classList.add("comment-composer");
  composer.form.id = formId;
  composer.form.hidden = true;
  composer.field.disabled = true;

  composer.form.addEventListener("focusout", (event) => {
    if (!composerOpen || pointerActive || composer.busy || composer.field.value.trim()) return;
    if (composer.form.contains(event.relatedTarget)) return;
    queueMicrotask(maybeCollapseEmptyComposer);
  });

  threadToggle.addEventListener("click", () => {
    if (thread.length === 0) return;
    threadExpanded = !threadExpanded;
    syncControls();
  });

  trigger.addEventListener("click", () => {
    if (!loaded || trigger.disabled) return;
    composerOpen = true;
    attachComposerListeners();
    syncControls();
    composer.field.focus({ preventScroll: true });
  });

  const section = el("section", "comments", actionsRow, threadPanel, composer.form, message);
  section.setAttribute("aria-label", t("comments"));

  function syncList(container, entries) {
    let next = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const item = entries[i].item;
      if (item.parentNode !== container || item.nextSibling !== next) {
        container.insertBefore(item, next);
      }
      next = item;
    }
  }

  function show(data) {
    thread = data;
    const ids = new Set(thread.map(({ id }) => id));
    for (const [id, { item }] of items) {
      if (!ids.has(id) && !editing(item)) {
        item.remove();
        items.delete(id);
      }
    }
    const orderedEntries = thread.map((comment) => {
      let entry = items.get(comment.id);
      if (!entry || (!editing(entry.item) && !sameData(entry.comment, comment))) {
        entry?.item.remove();
        entry = renderComment(comment);
        items.set(comment.id, entry);
      }
      return entry;
    });
    if (orderedEntries.length <= 3) {
      for (const node of [...olderList.children]) {
        if (editing(node)) list.prepend(node);
        else node.remove();
      }
      olderDetails.open = false;
      olderDetails.remove();
      syncList(list, orderedEntries);
    } else {
      const olderCount = orderedEntries.length - 2;
      olderSummary.textContent = t(olderCount === 1 ? "viewOlderCommentsOne" : "viewOlderComments", {
        count: formats.count.format(olderCount),
      });
      syncList(olderList, orderedEntries.slice(0, -2));
      syncList(list, orderedEntries.slice(-2));
      if (olderDetails.parentNode !== threadPanel || olderDetails.nextSibling !== list) {
        threadPanel.insertBefore(olderDetails, list);
      }
    }
    list.hidden = !list.childElementCount;
    syncControls();
  }

  function renderComment(comment) {
    const item = el("li", "comment");
    const body = commentBody(comment.text);
    const authorName = typeof comment.author === "string" && comment.author.trim()
      ? comment.author.trim()
      : t("commentAuthorSelf");
    const author = el("strong", "comment-author", authorName);
    const { wrap, button } = commentMenu([
      { action: "edit", label: t("editComment"), run: () => edit() },
      { action: "delete", label: t("deleteComment"), run: () => confirmDelete() },
    ]);
    const headEnd = el("span", "comment-head-end", commentDate(comment, true), wrap);
    item.append(el("div", "comment-head", author, headEnd), body);
    const restoreFocus = () => {
      wrap.hidden = false;
      show(thread);
      focusFirstVisible(visibleCommentFocusCandidates([items.get(comment.id)?.button]));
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
          () => () => visibleCommentFocusCandidates([items.get(comment.id)?.button]), editor),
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
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel.click();
        }
      });
      remove.addEventListener("click", () => {
        const deletedIndex = thread.findIndex((entry) => entry.id === comment.id);
        update({ id: comment.id, action: "delete" }, () => () => {
          if (thread.length === 0) return [trigger, composer.field];
          const preferred = [];
          if (deletedIndex >= 0) {
            const clamped = Math.min(deletedIndex, thread.length - 1);
            preferred.push(items.get(thread[clamped]?.id)?.button);
            if (clamped > 0) preferred.push(items.get(thread[clamped - 1]?.id)?.button);
          }
          return visibleCommentFocusCandidates(preferred);
        });
      });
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
      if (section.isConnected && (!document.activeElement || document.activeElement === document.body || section.contains(document.activeElement))) {
        const targets = typeof focus === "function" ? focus() : focus;
        if (targets) focusFirstVisible(targets);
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
      if (!loaded) {
        loaded = true;
        message.textContent = "";
        composer.field.disabled = false;
        trigger.disabled = false;
        show(latest);
        return;
      }
      if (!sameData(thread, latest)) show(latest);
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
  })).then((sheets) => sheets.join("\n")).catch((error) => {
    reportStyles = undefined;
    throw error;
  });
}

let reportFavicon;
function inlineFavicon() {
  return reportFavicon ??= fetch("./favicon.svg").then(async (response) => {
    if (!response.ok) throw new Error(String(response.status));
    const svg = (await response.text()).trim();
    if (!svg.startsWith("<svg")) throw new Error("Unexpected favicon markup.");
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }).catch((error) => {
    reportFavicon = undefined;
    throw error;
  });
}

// Official 05 Proof horizontal lockup (zero font dependency, light/dark token aware).
const reportBrandSvg = `<svg xmlns="http://www.w3.org/2000/svg" class="report-brand-logo" viewBox="0 0 175 64" width="120" height="44" role="img" aria-label="alibai — Alibi for AI"><defs><mask id="al-report-brand-ma" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64"><rect width="64" height="64" fill="#fff"/><polyline points="19.5,33.5 27.5,41.5 60,9" fill="none" stroke="#000" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></mask><clipPath id="al-report-brand-oa"><path clip-rule="evenodd" d="M-10-10H74V74H-10ZM6 34a24 24 0 1 0 48 0a24 24 0 1 0-48 0Z"/></clipPath></defs><g transform="translate(-1.25 -1.25)"><circle cx="30" cy="34" r="20" class="brand-accent-fill" mask="url(#al-report-brand-ma)"/><line x1="27.5" y1="41.5" x2="53" y2="16" class="brand-accent-stroke" stroke-width="7" stroke-linecap="round" clip-path="url(#al-report-brand-oa)"/></g><path class="brand-wordmark-fill" d="M90.64 38.89Q88.84 38.89 88.06 37.93Q87.28 36.97 87.08 35.53H86.88Q86.2 37.45 84.64 38.41Q83.08 39.37 80.92 39.37Q77.64 39.37 75.82 37.69Q74 36.01 74 33.13Q74 30.21 76.14 28.65Q78.28 27.09 82.8 27.09H86.88V25.05Q86.88 22.85 85.68 21.69Q84.48 20.53 82 20.53Q80.12 20.53 78.86 21.37Q77.6 22.21 76.76 23.61L74.84 21.81Q75.68 20.13 77.52 18.95Q79.36 17.77 82.16 17.77Q85.92 17.77 88 19.61Q90.08 21.45 90.08 24.73V36.09H92.44V38.89ZM81.44 36.65Q82.64 36.65 83.64 36.38Q84.64 36.09 85.36 35.57Q86.08 35.05 86.48 34.37Q86.88 33.69 86.88 32.89V29.49H82.64Q79.88 29.49 78.62 30.29Q77.36 31.09 77.36 32.61V33.45Q77.36 34.97 78.46 35.81Q79.56 36.65 81.44 36.65ZM100.4 38.89Q98.72 38.89 97.86 37.95Q97 37.01 97 35.57V9.29H100.2V36.09H103.24V38.89ZM109.48 13.41Q108.44 13.41 107.98 12.91Q107.52 12.41 107.52 11.61V11.09Q107.52 10.29 107.98 9.79Q108.44 9.29 109.48 9.29Q110.52 9.29 110.98 9.79Q111.44 10.29 111.44 11.09V11.61Q111.44 12.41 110.98 12.91Q110.52 13.41 109.48 13.41ZM107.88 18.25H111.08V38.89H107.88ZM117.88 9.29H121.08V21.61H121.24Q122.04 19.65 123.58 18.71Q125.12 17.77 127.28 17.77Q129.2 17.77 130.76 18.53Q132.32 19.29 133.42 20.69Q134.52 22.09 135.1 24.09Q135.68 26.09 135.68 28.57Q135.68 31.05 135.1 33.05Q134.52 35.05 133.42 36.45Q132.32 37.85 130.76 38.61Q129.2 39.37 127.28 39.37Q123.08 39.37 121.24 35.53H121.08V38.89H117.88ZM126.4 36.49Q129.12 36.49 130.68 34.8Q132.24 33.09 132.24 30.33V26.81Q132.24 24.05 130.68 22.35Q129.12 20.65 126.4 20.65Q125.32 20.65 124.34 20.95Q123.36 21.25 122.64 21.77Q121.92 22.29 121.5 23.03Q121.08 23.77 121.08 24.61V32.29Q121.08 33.29 121.5 34.07Q121.92 34.85 122.64 35.39Q123.36 35.93 124.34 36.21Q125.32 36.49 126.4 36.49ZM156.08 38.89Q154.28 38.89 153.5 37.93Q152.72 36.97 152.52 35.53H152.32Q151.64 37.45 150.08 38.41Q148.52 39.37 146.36 39.37Q143.08 39.37 141.26 37.69Q139.44 36.01 139.44 33.13Q139.44 30.21 141.58 28.65Q143.72 27.09 148.24 27.09H152.32V25.05Q152.32 22.85 151.12 21.69Q149.92 20.53 147.44 20.53Q145.56 20.53 144.3 21.37Q143.04 22.21 142.2 23.61L140.28 21.81Q141.12 20.13 142.96 18.95Q144.8 17.77 147.6 17.77Q151.36 17.77 153.44 19.61Q155.52 21.45 155.52 24.73V36.09H157.88V38.89ZM146.88 36.65Q148.08 36.65 149.08 36.38Q150.08 36.09 150.8 35.57Q151.52 35.05 151.92 34.37Q152.32 33.69 152.32 32.89V29.49H148.08Q145.32 29.49 144.06 30.29Q142.8 31.09 142.8 32.61V33.45Q142.8 34.97 143.9 35.81Q145 36.65 146.88 36.65ZM164.04 13.41Q163 13.41 162.54 12.91Q162.08 12.41 162.08 11.61V11.09Q162.08 10.29 162.54 9.79Q163 9.29 164.04 9.29Q165.08 9.29 165.54 9.79Q166 10.29 166 11.09V11.61Q166 12.41 165.54 12.91Q165.08 13.41 164.04 13.41ZM162.44 18.25H165.64V38.89H162.44Z"/><path class="brand-tagline-fill" d="M78.95 54.7 78.3 52.52H75.61L74.96 54.7H74L76.35 47.03H77.58L79.93 54.7ZM77 48.01H76.9L75.83 51.71H78.08ZM83.12 54.7V47.03H84.04V53.9H87.68V54.7ZM90.86 54.7V53.97H92.78V47.76H90.86V47.03H95.62V47.76H93.7V53.97H95.62V54.7ZM99.05 47.03H101.65Q102.64 47.03 103.21 47.57Q103.77 48.1 103.77 49.01Q103.77 49.7 103.43 50.1Q103.1 50.49 102.57 50.66V50.69Q103.22 50.84 103.63 51.27Q104.05 51.69 104.05 52.49Q104.05 52.96 103.9 53.36Q103.74 53.77 103.46 54.07Q103.18 54.36 102.8 54.53Q102.42 54.7 101.98 54.7H99.05ZM101.71 53.9Q102.35 53.9 102.71 53.62Q103.07 53.33 103.07 52.74V52.28Q103.07 51.7 102.71 51.41Q102.35 51.12 101.71 51.12H99.97V53.9ZM101.56 50.36Q102.14 50.36 102.47 50.1Q102.8 49.84 102.8 49.31V48.89Q102.8 48.36 102.47 48.09Q102.14 47.83 101.56 47.83H99.97V50.36ZM107.14 54.7V53.97H109.06V47.76H107.14V47.03H111.9V47.76H109.98V53.97H111.9V54.7ZM123.49 54.7V47.03H128.33V47.83H124.41V50.41H128V51.22H124.41V54.7ZM133.94 54.84Q133.24 54.84 132.73 54.57Q132.22 54.3 131.89 53.79Q131.56 53.29 131.41 52.55Q131.26 51.81 131.26 50.87Q131.26 49.93 131.41 49.19Q131.56 48.45 131.89 47.94Q132.22 47.43 132.73 47.16Q133.24 46.89 133.94 46.89Q134.64 46.89 135.15 47.16Q135.66 47.43 135.99 47.94Q136.31 48.45 136.47 49.19Q136.62 49.93 136.62 50.87Q136.62 51.81 136.47 52.55Q136.31 53.29 135.99 53.79Q135.66 54.3 135.15 54.57Q134.64 54.84 133.94 54.84ZM133.94 54.03Q134.4 54.03 134.72 53.85Q135.04 53.67 135.25 53.34Q135.46 53.01 135.55 52.54Q135.64 52.08 135.64 51.49V50.24Q135.64 49.67 135.55 49.19Q135.46 48.72 135.25 48.39Q135.04 48.06 134.72 47.88Q134.4 47.7 133.94 47.7Q133.48 47.7 133.16 47.88Q132.84 48.06 132.63 48.39Q132.42 48.72 132.33 49.19Q132.23 49.67 132.23 50.24V51.49Q132.23 52.08 132.33 52.54Q132.42 53.01 132.63 53.34Q132.84 53.67 133.16 53.85Q133.48 54.03 133.94 54.03ZM140.69 54.7H139.77V47.03H142.56Q143.63 47.03 144.19 47.61Q144.75 48.19 144.75 49.24Q144.75 50.17 144.27 50.73Q143.78 51.3 142.86 51.38L144.82 54.7H143.78L141.91 51.43H140.69ZM142.54 50.65Q143.12 50.65 143.45 50.35Q143.77 50.06 143.77 49.52V48.95Q143.77 48.41 143.45 48.12Q143.12 47.83 142.54 47.83H140.69V50.65ZM160.35 54.7 159.7 52.52H157.01L156.36 54.7H155.4L157.75 47.03H158.97L161.33 54.7ZM158.4 48.01H158.3L157.23 51.71H159.48ZM164.12 54.7V53.97H166.04V47.76H164.12V47.03H168.87V47.76H166.96V53.97H168.87V54.7Z"/></svg>`;

function renderReportBrand(targetDocument) {
  const parsed = new DOMParser().parseFromString(reportBrandSvg, "image/svg+xml");
  return targetDocument.importNode(parsed.documentElement, true);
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
  const [css, faviconHref, comments, images] = await Promise.all([
    inlineReportStyles(),
    inlineFavicon(),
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
  const favicon = el("link", "");
  favicon.rel = "icon";
  favicon.type = "image/svg+xml";
  favicon.href = faviconHref;
  report.head.prepend(charset, viewport, favicon);
  report.head.append(el("style", "", grouped ? `${css}\n@page { size: A4 landscape; }` : css));
  const brand = el("header", "report-brand", renderReportBrand(report));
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
  report.body.append(el("main", "case-report", brand, summary, evidence));
  for (const details of report.querySelectorAll("details")) details.open = false;
  return "<!doctype html>\n" + report.documentElement.outerHTML;
}

const AFTERPRINT_TIMEOUT_MS = 10_000;
const DESKTOP_DOWNLOAD_TIMEOUT_MS = 8_000;
let activePrintFrame = null;

async function exportReport(run, exhibits, selected, print, groupBy, options = {}) {
  const report = await buildReport(run, exhibits, selected, groupBy);
  if (!print) {
    const requestId = typeof options?.requestId === "string" && options.requestId.trim()
      ? options.requestId.trim()
      : crypto.randomUUID();
    const filename = `alibai-${run.id.slice(0, 8)}.html`;
    const href = URL.createObjectURL(new Blob([report], { type: "text/html;charset=utf-8" }));
    try {
      if (typeof desktopInvoke === "function") {
        await desktopInvoke("register_html_export", { requestId, url: href });
      }
      const download = link("", href);
      download.download = filename;
      download.dataset.exportRequestId = requestId;
      download.click();
    } catch (error) {
      URL.revokeObjectURL(href);
      throw error;
    }
    setTimeout(() => URL.revokeObjectURL(href), 30_000);
    return { filename, requestId, confirmed: false };
  }

  if (typeof desktopInvoke === "function") {
    await desktopInvoke("print_report_html", { html: report });
    return { printed: true };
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
exportReport.desktopDownloadTimeoutMs = DESKTOP_DOWNLOAD_TIMEOUT_MS;
