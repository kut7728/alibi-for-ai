"use strict";

const demoComments = new Map();

function commentStorageKey(runId) {
  return `alibai-comments:${location.pathname}:${runId}`;
}

function readDemoComments(runId) {
  if (demoComments.has(runId)) return demoComments.get(runId);
  try {
    const data = JSON.parse(localStorage.getItem(commentStorageKey(runId)));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  }
  catch { return {}; }
}

async function loadComments(runId) {
  if (document.documentElement.dataset.runsUrl) return readDemoComments(runId);
  const response = await fetch(`./api/comments/${runId}`);
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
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

  const comments = readDemoComments(runId);
  const thread = [...(comments[exhibitId] ?? [])];
  const { id, action, text } = change;
  const index = thread.findIndex((comment) => comment.id === id);
  if (action === "delete") {
    if (index === -1) return thread;
    thread.splice(index, 1);
  } else if (action === "add") {
    if (index >= 0) return thread[index].text === text ? thread : null;
    thread.push({ id, text, createdAt: new Date().toISOString() });
  } else {
    if (index === -1) return null;
    if (thread[index].text === text) return thread;
    thread[index] = { ...thread[index], text, updatedAt: new Date().toISOString() };
  }
  if (thread.length) comments[exhibitId] = thread;
  else delete comments[exhibitId];
  try {
    localStorage.setItem(commentStorageKey(runId), JSON.stringify(comments));
    demoComments.delete(runId);
  } catch {
    demoComments.set(runId, comments);
  }
  return thread;
}

function renderCommentList(thread, actions) {
  const list = el("ul", "comment-list", ...thread.map((comment) => {
    const date = timestamp(comment.updatedAt ?? comment.createdAt);
    const bar = el("div", "comment-bar",
      comment.updatedAt ? el("span", "comment-date", t("commentEdited"), " ", date) : date);
    if (actions) bar.append(actions(comment));
    return el("li", "comment", bar, el("p", "comment-text", comment.text));
  }));
  list.hidden = thread.length === 0;
  return list;
}

function renderCommentEditor(runId, exhibitId, comments) {
  const add = el("button", "evidence-button comment-add", t("addComment"));
  add.hidden = true;
  const label = el("h4", "label", t("comments"));
  const thread = el("div", "comments",
    el("div", "comment-bar", label, add));
  const message = el("p", "comment-status");
  message.setAttribute("role", "status");
  let list = renderCommentList([]);
  const field = el("textarea", "");
  field.rows = 2;
  field.maxLength = 4000;
  field.required = true;
  field.setAttribute("aria-label", t("commentText"));
  const save = el("button", "evidence-button", t("saveComment"));
  save.type = "submit";
  const cancel = el("button", "clear-selection", t("cancel"));
  cancel.type = "button";
  const form = el("form", "comment-form", field, el("div", "comment-actions", save, cancel));
  form.hidden = true;
  thread.append(list, form, message);
  let editing;
  let trigger;

  function start(button, comment) {
    trigger = button;
    editing = comment ? { id: comment.id, action: "edit" } : { id: crypto.randomUUID(), action: "add" };
    field.value = comment?.text ?? "";
    message.textContent = "";
    form.hidden = false;
    field.focus();
  }

  function show(data) {
    const updated = renderCommentList(data, (comment) => {
      const edit = el("button", "clear-selection comment-edit", t("editComment"));
      edit.dataset.commentId = comment.id;
      edit.addEventListener("click", () => start(edit, comment));
      const remove = el("button", "clear-selection", t("deleteComment"));
      remove.addEventListener("click", () => update({ id: comment.id, action: "delete" }, remove));
      return el("div", "comment-actions", edit, remove);
    });
    list.replaceWith(updated);
    list = updated;
  }

  async function update(change, retryFocus) {
    const buttons = thread.querySelectorAll("button");
    for (const button of buttons) button.disabled = true;
    field.readOnly = true;
    message.textContent = "";
    let focus = retryFocus;
    try {
      const saved = await saveComment(runId, exhibitId, change);
      if (saved === null) {
        message.textContent = t("commentConflict");
        return;
      }
      show(saved);
      form.hidden = true;
      focus = [...list.querySelectorAll(".comment-edit")].find((button) => button.dataset.commentId === change.id) ?? add;
    } catch {
      message.textContent = t("commentSaveError");
    } finally {
      field.readOnly = false;
      for (const button of buttons) button.disabled = false;
      focus?.focus({ preventScroll: true });
    }
  }

  add.addEventListener("click", () => start(add));
  cancel.addEventListener("click", () => {
    form.hidden = true;
    message.textContent = "";
    trigger.focus();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = field.value.trim();
    if (!save.disabled && text) update({ ...editing, text }, field);
  });
  comments.then((data) => {
    if (!data) message.textContent = t("commentLoadError");
    else {
      show(data[exhibitId] ?? []);
      add.hidden = false;
    }
  });
  return thread;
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

async function buildReport(run, exhibits, selected) {
  const included = exhibits.map((exhibit, index) => ({ exhibit, index }))
    .filter(({ exhibit }) => selected.has(exhibit.item.id));
  const paths = new Set(included.flatMap(({ exhibit: { kind, item } }) =>
    kind === "ui" ? [item.before, item.after].filter(Boolean) : []));
  const [css, comments, images] = await Promise.all([
    inlineReportStyles(),
    loadComments(run.id).catch(() => null),
    Promise.all([...paths].map(async (path) => {
      const data = await inlineAsset(screenshotUrl(run.id, path), /^image\/(?:png|jpeg|webp)$/).catch(() => null);
      return [path, data];
    })).then((entries) => new Map(entries)),
  ]);
  const report = document.implementation.createHTMLDocument(`${run.title} · alibai`);
  report.documentElement.lang = locale;
  report.documentElement.dataset.theme = document.documentElement.dataset.theme;
  const charset = el("meta", "");
  charset.setAttribute("charset", "utf-8");
  const viewport = el("meta", "");
  viewport.name = "viewport";
  viewport.content = "width=device-width, initial-scale=1";
  report.head.prepend(charset, viewport);
  report.head.append(el("style", "", css));
  const { summary } = renderCaseSummary(run, exhibits);
  const cards = included.map(({ exhibit, index }) => {
    const card = renderExhibit(run, exhibit, index, images);
    const thread = comments?.[exhibit.item.id];
    if (thread?.length) card.append(el("div", "comments", el("h4", "label", t("comments")),
      renderCommentList(thread)));
    return card;
  });
  report.body.append(el("main", "case-report", summary,
    el("section", "report-evidence", el("h2", "", t("selectedEvidence")),
      ...(comments === null ? [el("p", "warning", t("reportCommentsUnavailable"))] : []),
      el("ol", "timeline", ...cards))));
  return "<!doctype html>\n" + report.documentElement.outerHTML;
}

async function exportReport(run, exhibits, selected, print) {
  const popup = print ? window.open("", "_blank") : null;
  try {
    if (print && !popup) throw new Error("Could not open the print window.");
    if (popup) {
      popup.opener = null;
      popup.document.body.textContent = t("preparingReport");
    }
    const report = await buildReport(run, exhibits, selected);
    if (!popup) {
      const href = URL.createObjectURL(new Blob([report], { type: "text/html;charset=utf-8" }));
      const download = link("", href);
      download.download = `alibai-${run.id.slice(0, 8)}.html`;
      download.click();
      setTimeout(() => URL.revokeObjectURL(href), 30_000);
      return;
    }
    if (popup.closed) return;
    popup.document.open();
    popup.document.write(report);
    popup.document.close();
    await Promise.all([...popup.document.images].map((image) => image.decode().catch(() => {})));
    await popup.document.fonts.ready;
    if (!popup.closed) {
      popup.focus();
      popup.print();
    }
  } catch (error) {
    popup?.close();
    throw error;
  }
}
