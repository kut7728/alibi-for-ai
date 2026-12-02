"use strict";

const groupedPhone = matchMedia("(max-width: 760px)");
const groupedPages = new Map();
const commonExhibits = new WeakMap();
let activeGroupedLayout;
groupedPhone.addEventListener("change", () => activeGroupedLayout?.());

function clearGroupedLayout() {
  activeGroupedLayout = undefined;
}

function groupedCounts(cells) {
  const counts = { pass: 0, fail: 0, info: 0 };
  for (const cell of cells) {
    if (cell) counts[cell.result]++;
  }
  return counts;
}

function groupedTally(counts, includeZero = false) {
  return Object.entries(counts).flatMap(([result, count]) => count || (includeZero && result !== "info")
    ? [el("span", result, t({ pass: "targetPasses", fail: "targetFailures", info: "targetInfo" }[result],
      { count: formats.count.format(count) }))]
    : []);
}

function groupedHeader(web, column, cells) {
  const title = targetChip(web, el("b", "", columnLabel(column)));
  return el("div", "grouped-column", title, el("div", "grouped-tally mono", ...groupedTally(groupedCounts(cells), true)));
}

function groupedAction({ kind, item }) {
  return kind === "ui" ? item.action : item.target;
}

function groupedDot(cell, label) {
  const dot = el("span", `grouped-dot ${cell?.result ?? "missing-result"}`,
    el("span", "sr-only", `${label} · ${t(cell?.result ?? "notRecorded")}`));
  dot.title = dot.firstChild.textContent;
  return dot;
}

function groupedRowHeader(row, columns, names, selectRow) {
  const action = groupedAction(row.heading);
  const cells = columns.map((i) => row.cells[i]);
  const outlier = columns.find((i) => row.cells[i]?.differs);
  const ids = row.cells.flatMap((cell) => cell?.exhibits.map(({ item }) => item.id) ?? []);
  return el("div", "grouped-row-info",
    el("div", "grouped-row-kind", selectRow(ids, action),
      el("span", "kind mono", t(row.heading.kind === "ui" ? "uiStep" : "logicCheck"))),
    el("h3", "", action),
    ...(row.heading.kind === "logic" ? [el("code", "grouped-input muted", JSON.stringify(row.heading.item.input))] : []),
    el("div", "grouped-row-results",
      el("span", "grouped-dots", ...columns.map((i) => groupedDot(row.cells[i], names[i]))),
      el("span", "grouped-tally", ...groupedTally(groupedCounts(cells)))),
    ...(outlier === undefined ? [] : [el("span", "grouped-difference", t("differsOnTarget", { target: names[outlier] }))]));
}

function groupedImage(run, item, side, path = item[side]) {
  const image = el("img", "shot");
  image.alt = t("screenshotAlt", { label: t(side), action: item.action });
  image.src = screenshotUrl(run.id, path);
  return image;
}

function groupedThumbs(run, item) {
  return el("span", "grouped-captures", ...screenshotComparisons(item).map(({ title, sides }) => el("span", "grouped-captures",
    el("span", "label", t(title)),
    el("span", `grouped-pair${run.platform !== "web" && item.formFactor === "tablet" ? " tablet" : ""}`, ...sides.map(([side, path]) => {
      const preview = el("span", "grouped-thumb");
      if (path) {
        const image = groupedImage(run, item, side, path);
        image.loading = "lazy";
        image.addEventListener("error", () => image.replaceWith(el("span", "grouped-absent", t("screenshotError"))));
        preview.append(image);
      } else preview.append(el("span", "grouped-absent", t("noScreenshot")));
      preview.append(el("span", "grouped-thumb-caption label", t(side)));
      return preview;
    })))));
}

function groupedCell(run, row, index, names, open) {
  const cell = row.cells[index];
  if (!cell) return el("div", "grouped-no-record",
    el("b", "", t("notRecorded")), el("span", "", t("targetNotRecorded")));
  const { kind, item } = cell.latest;
  const time = item.createdAt ? timestamp(item.createdAt) : null;
  if (time) time.textContent = formats.time.format(new Date(item.createdAt));
  const extra = cell.exhibits.length - 1;
  const summary = el("span", "grouped-cell-top", badge(cell.result, cell.result), ...(time ? [time] : []));
  if (cell.differs) summary.append(el("span", "grouped-difference", t("differsHere")));
  const content = kind === "ui" ? groupedThumbs(run, item) : el("span", "grouped-values",
    ...[["after", "resultLabel"], ["expected", "expected"]].flatMap(([key, label]) => [
      el("span", "muted", t(label)),
      el("code", key === "after" && item.result === "fail" ? "fail" : "",
        Object.hasOwn(item, key) ? JSON.stringify(item[key]) : t(key === "after" && item.error ? "threw" : "notRecorded")),
    ]));
  const button = targetButton("", `grouped-cell ${cell.result}`, () => open(button));
  button.append(summary, content, ...(extra ? [el("span", "grouped-extra muted", t("additionalEvidence", { count: extra }))] : []));
  button.dataset.exhibitId = item.id;
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-label", t("openTargetEvidence", {
    action: groupedAction(row.heading), target: names[index], result: t(cell.result),
  }));
  return button;
}

function groupedNavigation(change, position) {
  const arrow = (offset, label, path) =>
    iconControl(targetButton("", "icon-control", () => change(offset)), t(label), path);
  const previous = arrow(-1, "previousTarget", "m15 5-7 7 7 7");
  const next = arrow(1, "nextTarget", "m9 5 7 7-7 7");
  position.setAttribute("aria-live", "polite");
  const node = el("div", "grouped-navigation", previous, position, next);
  node.setAttribute("role", "group");
  node.setAttribute("aria-label", t("targetNavigation"));
  return {
    node,
    update(current, total) {
      previous.setAttribute("aria-disabled", String(current === 0));
      next.setAttribute("aria-disabled", String(current === total - 1));
    },
  };
}

function groupedArrowKeys(container, change) {
  container.addEventListener("keydown", (event) => {
    if (event.target.matches("input, textarea, select") || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    change(event.key === "ArrowLeft" ? -1 : 1);
  });
}

function openGroupedCell(run, row, columns, names, index, trigger) {
  const targets = columns.filter((i) => row.cells[i]);
  let current = targets.indexOf(index);
  const action = groupedAction(row.heading);
  const position = el("span", "mono");
  const nav = groupedNavigation(move, position);
  const meta = el("div", "grouped-dialog-meta");
  const body = el("div", "grouped-dialog-body");
  const note = el("span", "muted");
  const strip = el("div", "grouped-strip");
  strip.setAttribute("role", "group");
  strip.setAttribute("aria-label", t("targetColumns"));
  const dialog = screenshotDialog(action, action, "closeTargetPopover", meta, body, el("footer", "", strip, note));
  dialog.classList.add("grouped-dialog");
  dialog.querySelector(".compare-head").insertBefore(nav.node, dialog.querySelector(".dialog-close"));
  const chips = targets.map((i, j) => {
    const dot = groupedDot(row.cells[i], names[i]);
    dot.setAttribute("aria-hidden", "true");
    const chip = targetButton(names[i], "chip", () => show(j));
    chip.prepend(dot);
    chip.setAttribute("aria-label", `${names[i]} · ${t(row.cells[i].result)}`);
    return chip;
  });
  strip.append(...chips);
  function show(next) {
    current = next;
    const i = targets[current];
    const cell = row.cells[i];
    const { kind, item } = cell.latest;
    const detail = evidenceTargetLabel(run.platform, item);
    meta.replaceChildren(targetChip(run.platform === "web", el("b", "", detail || names[i])),
      badge(cell.result, cell.result), ...(cell.differs ? [el("span", "grouped-difference", t("differsHere"))] : []));
    position.textContent = t("casePosition", { current: current + 1, total: targets.length });
    nav.update(current, targets.length);
    chips.forEach((chip, index) => chip.setAttribute("aria-pressed", String(index === current)));
    note.textContent = kind === "ui" ? item.note ?? "" : "";
    const typedCapture = kind === "ui" && (item.capture || item.design || item.reference);
    body.classList.toggle("logic-body", kind === "logic" || Boolean(typedCapture));
    if (kind === "logic") {
      body.replaceChildren(renderCheck(item));
      return;
    }
    if (typedCapture) {
      note.textContent = "";
      body.replaceChildren(renderScreenshots(run.id, item));
      return;
    }
    const sides = ["before", "after"].filter((side) => item[side]);
    const images = sides.map((side) => groupedImage(run, item, side));
    const unavailable = new Set();
    for (const image of images) {
      image.addEventListener("error", () => {
        if (!body.contains(image)) return;
        unavailable.add(image);
        const restoreFocus = body.contains(document.activeElement);
        const stills = images.map((capture, index) => {
          const content = unavailable.has(capture) ? el("p", "grouped-absent", t("screenshotError")) : capture;
          return el("figure", "", el("figcaption", "label", t(sides[index])), el("div", "image-viewport", content));
        });
        body.replaceChildren(el("div", "grouped-stills", ...stills));
        if (restoreFocus) dialog.querySelector(".dialog-close").focus();
      });
    }
    body.replaceChildren(...(images.length === 2 ? comparisonContent(action, images) : images.length === 1
      ? [el("div", "compare-captions label", t(sides[0])), el("div", "image-viewport", images[0])]
      : [el("p", "grouped-absent", t("noScreenshot"))]));
  }
  function move(offset) {
    const next = current + offset;
    if (next >= 0 && next < targets.length) show(next);
  }
  groupedArrowKeys(dialog, move);
  const container = trigger.closest(".grouped-view");
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (!trigger.isConnected) {
      const id = CSS.escape(trigger.dataset.exhibitId);
      const focus = container.querySelector(`.grouped-cell[data-exhibit-id="${id}"]`) ??
        container.querySelector(".grouped-scroll, .grouped-navigation button");
      focus?.focus({ preventScroll: true });
    }
  }, { once: true });
  show(current);
  showScreenshotDialog(container, dialog, trigger);
}

function renderGroupedView(run, { columns, rows, withoutTarget }, selection, previous) {
  const container = previous ?? el("div", "grouped-view", el("div", ""), el("div", ""));
  const indices = columns.map((_, i) => i);
  const names = columns.map(columnLabel);
  const [outlet, common] = container.children;
  const header = (i) => groupedHeader(run.platform === "web", columns[i], rows.map(({ cells }) => cells[i]));
  const rowHeader = (row) => groupedRowHeader(row, indices, names, selection.selectRow);
  const cell = (row, i) => groupedCell(run, row, i, names, (trigger) => {
    groupedPages.set(run.id, columns[i].key);
    openGroupedCell(run, row, indices, names, i, trigger);
  });

  function renderWithoutTarget() {
    if (!withoutTarget.length) {
      common.replaceChildren();
      return;
    }
    const list = (!demoRunsUrl && common.querySelector("ul")) || el("ul", "");
    const existing = new Map([...list.children].map((node) => [commonExhibits.get(node).item.id, node]));
    const entries = withoutTarget.map((exhibit) => {
      const { kind, item } = exhibit;
      const action = groupedAction(exhibit);
      const pick = selection.selectRow([item.id], action);
      const previous = existing.get(item.id);
      if (previous && sameData(exhibit, commonExhibits.get(previous))) {
        previous.firstChild.replaceWith(pick);
        return previous;
      }
      const value = kind === "logic" ? (Object.hasOwn(item, "after") ? JSON.stringify(item.after) : item.error) : "";
      const target = evidenceTargetLabel(run.platform, item);
      const details = el("details", "", el("summary", "", badge(item.result, item.result), el("b", "", action),
        ...(target ? [targetChip(run.platform === "web", target)] : []),
        ...(value ? [el("code", "muted", value)] : [])));
      details.open = previous?.lastChild.open ?? false;
      details.addEventListener("toggle", () => {
        if (details.open && details.childElementCount === 1) {
          details.append(kind === "logic" ? renderCheck(item) : renderScreenshots(run.id, item));
        }
      });
      const node = el("li", "", pick, details);
      commonExhibits.set(node, exhibit);
      return node;
    });
    const current = new Set(entries);
    for (const node of existing.values()) if (!current.has(node)) node.remove();
    let next = null;
    for (const node of entries.reverse()) {
      if (node.parentNode !== list || node.nextSibling !== next) list.insertBefore(node, next);
      next = node;
    }
    if (!list.parentNode) common.replaceChildren(el("section", "grouped-common", el("h3", "", t("checksWithoutTarget")), list));
  }

  function renderTable() {
    const th = (scope, className, content) => {
      const node = el("th", className, content);
      node.scope = scope;
      return node;
    };
    const head = el("thead", "", el("tr", "", th("col", "grouped-row-heading", el("span", "label", t("action"))),
      ...indices.map((i) => th("col", "", header(i)))));
    const body = el("tbody", "", ...rows.map((row) => el("tr", "", th("row", "grouped-row-heading", rowHeader(row)),
      ...indices.map((i) => el("td", "", cell(row, i))))));
    const table = el("table", "grouped-grid", head, body);
    table.style.setProperty("--grouped-columns", indices.length);
    const scroll = outlet.querySelector(".grouped-scroll") ?? el("div", "grouped-scroll");
    const { scrollLeft, scrollTop } = scroll;
    scroll.replaceChildren(table);
    if (!scroll.parentNode) {
      scroll.tabIndex = 0;
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", t("groupedEvidence"));
      outlet.replaceChildren(scroll);
    }
    scroll.scrollTo(scrollLeft, scrollTop);
  }

  function renderPager() {
    const remembered = columns.findIndex(({ key }) => key === groupedPages.get(run.id));
    let page = Math.max(0, indices.indexOf(remembered));
    const position = el("div", "grouped-pager-position");
    const nav = groupedNavigation(move, position);
    const cards = el("div", "grouped-cards");
    const pager = el("div", "grouped-pager", nav.node);
    const show = () => {
      selection.startRows();
      renderWithoutTarget();
      const i = indices[page];
      const dots = el("div", "grouped-page-dots", ...indices.map((_, index) =>
        el("span", index === page ? "current" : "")));
      dots.setAttribute("aria-hidden", "true");
      position.replaceChildren(header(i),
        el("span", "sr-only", t("casePosition", { current: page + 1, total: indices.length })), dots);
      nav.update(page, indices.length);
      cards.replaceChildren(...rows.map((row) => {
        const others = indices.filter((j) => j !== i).map((j) =>
          el("span", "grouped-other", groupedDot(row.cells[j], names[j]), el("span", "", names[j])));
        return el("article", "grouped-card", rowHeader(row), cell(row, i),
          el("div", "grouped-others", el("span", "muted", t("otherTargets")), ...others));
      }));
      selection.updateSelection();
    };
    function move(offset) {
      const next = page + offset;
      if (next < 0 || next >= indices.length) return;
      page = next;
      groupedPages.set(run.id, columns[indices[page]].key);
      show();
    }
    groupedArrowKeys(pager, move);
    let touch;
    const track = (event) => { touch = event.touches.length === 1 ? event.touches[0] : undefined; };
    const swipe = (event) => {
      if (touch && !event.touches.length) {
        const dx = event.changedTouches[0].clientX - touch.clientX;
        const dy = event.changedTouches[0].clientY - touch.clientY;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) {
          if (event.cancelable) event.preventDefault();
          move(dx < 0 ? 1 : -1);
        }
      }
      touch = undefined;
    };
    // Bind to the new layout so switching breakpoints discards its handlers.
    const layout = el("div", "grouped-phone", pager, cards);
    layout.addEventListener("touchstart", track, { passive: true });
    layout.addEventListener("touchend", swipe);
    layout.addEventListener("touchcancel", () => { touch = undefined; });
    outlet.replaceChildren(layout);
    show();
  }

  const layout = () => {
    selection.startRows();
    if (groupedPhone.matches && indices.length > 2) renderPager();
    else {
      renderWithoutTarget();
      if (indices.length) renderTable();
      else outlet.replaceChildren();
      selection.updateSelection();
    }
  };
  activeGroupedLayout = indices.length > 2 ? layout : undefined;
  layout();
  return container;
}
