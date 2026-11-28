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
    return el("li", "comment", el("p", "comment-text", comment.text), bar);
  }));
  list.hidden = thread.length === 0;
  return list;
}

function renderCommentThread(runId, exhibitId, comments) {
  const thread = el("div", "comments", el("h4", "label", t("comments")));
  const message = el("p", "comment-status");
  message.setAttribute("role", "status");
  let list = renderCommentList([]);
  const field = el("textarea", "");
  field.rows = 1;
  field.maxLength = 4000;
  field.required = true;
  field.disabled = true;
  field.placeholder = t("writeComment");
  field.setAttribute("aria-label", t("commentText"));
  const send = iconControl(el("button", "icon-control comment-send"), t("sendComment"), "M3 4l18 8-18 8 4-8zm4 8h14");
  send.type = "submit";
  send.disabled = true;
  const cancel = el("button", "clear-selection", t("cancel"));
  cancel.type = "button";
  cancel.hidden = true;
  const save = el("button", "evidence-button", t("saveComment"));
  save.type = "submit";
  save.hidden = true;
  const form = el("form", "comment-form", field, cancel, save, send);
  thread.append(list, form, message);
  let editing;
  let draft = "";
  let previousAdd;

  function editComment(comment) {
    if (!editing && comment) draft = field.value;
    editing = comment;
    field.value = comment?.text ?? draft;
    field.setAttribute("aria-label", t(comment ? "editComment" : "commentText"));
    send.hidden = Boolean(comment);
    cancel.hidden = save.hidden = !comment;
    message.textContent = "";
  }

  function show(data) {
    const updated = renderCommentList(data, (comment) => {
      const edit = iconControl(el("button", "icon-control comment-edit"), t("editComment"),
        "M4 15v5h5L20 9l-5-5zM13 6l5 5");
      edit.dataset.commentId = comment.id;
      edit.addEventListener("click", () => {
        editComment(comment);
        field.focus();
      });
      const remove = iconControl(el("button", "icon-control comment-delete"), t("deleteComment"),
        "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7");
      remove.addEventListener("click", () => update({ id: comment.id, action: "delete" }, remove));
      return el("div", "comment-actions", edit, remove);
    });
    list.replaceWith(updated);
    list = updated;
  }

  function editButton(id) {
    return [...list.querySelectorAll(".comment-edit")].find((button) => button.dataset.commentId === id);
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
      if (change.action === "add") {
        field.value = "";
        previousAdd = undefined;
      } else if (change.id === editing?.id) {
        editComment();
      }
      focus = change.action === "edit" ? editButton(change.id) ?? field : field;
    } catch {
      message.textContent = t("commentSaveError");
    } finally {
      field.readOnly = false;
      for (const button of buttons) button.disabled = false;
      if (document.activeElement === document.body || thread.contains(document.activeElement)) {
        focus.focus({ preventScroll: true });
      }
    }
  }

  cancel.addEventListener("click", () => {
    const trigger = editButton(editing.id) ?? field;
    editComment();
    trigger.focus();
  });
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    form.requestSubmit();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = field.value.trim();
    if (send.disabled || !text) return;
    if (editing) update({ id: editing.id, action: "edit", text }, field);
    else {
      if (previousAdd?.text !== text) previousAdd = { id: crypto.randomUUID(), action: "add", text };
      update(previousAdd, field);
    }
  });
  comments.then((data) => {
    if (!data) message.textContent = t("commentLoadError");
    else {
      show(data[exhibitId] ?? []);
      field.disabled = send.disabled = false;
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
  const report = await buildReport(run, exhibits, selected);
  if (!print) {
    const href = URL.createObjectURL(new Blob([report], { type: "text/html;charset=utf-8" }));
    const download = link("", href);
    download.download = `alibai-${run.id.slice(0, 8)}.html`;
    download.click();
    setTimeout(() => URL.revokeObjectURL(href), 30_000);
    return;
  }

  const frame = el("iframe", "report-print-frame");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  document.body.append(frame);
  try {
    const page = frame.contentDocument;
    page.open();
    page.write(report);
    page.close();
    await Promise.all([...page.images].map((image) => image.decode().catch(() => {})));
    await page.fonts.ready;
    await new Promise((resolve) => {
      frame.contentWindow.addEventListener("afterprint", resolve, { once: true });
      frame.contentWindow.print();
    });
  } finally {
    frame.remove();
  }
}
