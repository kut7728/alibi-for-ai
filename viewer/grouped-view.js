"use strict";

const groupedPhone = matchMedia("(max-width: 760px)");
const groupedPages = new Map();
const activeGroupedLayouts = new Set();
groupedPhone.addEventListener("change", () => activeGroupedLayouts.forEach((layout) => layout()));

function clearGroupedLayout() {
  activeGroupedLayouts.clear();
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

function groupedImage(run, item, side) {
  const image = el("img", "shot");
  image.alt = t("screenshotAlt", { label: t(side), action: item.action });
  image.src = screenshotUrl(run.id, item[side]);
  return image;
}

function groupedThumbs(run, item) {
  return el("span", `grouped-pair${evidenceScreen(run.platform, item) === "app" && item.formFactor === "tablet" ? " tablet" : ""}`, ...["before", "after"].map((side) => {
    const preview = el("span", "grouped-thumb");
    if (item[side]) {
      const image = groupedImage(run, item, side);
      image.loading = "lazy";
      image.addEventListener("error", () => image.replaceWith(el("span", "grouped-absent", t("screenshotError"))));
      preview.append(image);
    } else preview.append(el("span", "grouped-absent", t("noScreenshot")));
    preview.append(el("span", "grouped-thumb-caption label", t(side)));
    return preview;
  }));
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
    meta.replaceChildren(targetChip(evidenceScreen(run.platform, item) === "web", el("b", "", detail || names[i])),
      badge(cell.result, cell.result), ...(cell.differs ? [el("span", "grouped-difference", t("differsHere"))] : []));
    position.textContent = t("casePosition", { current: current + 1, total: targets.length });
    nav.update(current, targets.length);
    chips.forEach((chip, index) => chip.setAttribute("aria-pressed", String(index === current)));
    note.textContent = kind === "ui" ? item.note ?? "" : "";
    body.classList.toggle("logic-body", kind === "logic");
    if (kind === "logic") {
      body.replaceChildren(renderCheck(item));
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
      container.querySelector(`.grouped-cell[data-exhibit-id="${id}"]`)?.focus();
    }
  }, { once: true });
  show(current);
  showScreenshotDialog(container, dialog, trigger);
}

function renderGroupedView(run, { sections, withoutTarget }, selection) {
  const container = el("div", "grouped-collections", ...sections.map((section) => {
    const grid = renderGroupedSection(run, section, selection);
    if (sections.length === 1) return grid;
    return el("section", "platform-evidence", el("h3", "", platformBadge(section.screen)), grid);
  }));
  if (withoutTarget.length) {
    selection.startRows("common");
    container.append(el("section", "grouped-common", el("h3", "", t("checksWithoutTarget")),
      el("ul", "", ...withoutTarget.map(({ kind, item }) => {
        const action = groupedAction({ kind, item });
        const value = kind === "logic" ? (Object.hasOwn(item, "after") ? JSON.stringify(item.after) : item.error) : "";
        const target = evidenceTargetLabel(run.platform, item);
        const details = el("details", "", el("summary", "", badge(item.result, item.result), el("b", "", action),
          ...(target ? [targetChip(evidenceScreen(run.platform, item) === "web", target)] : []),
          ...(value ? [el("code", "muted", value)] : [])));
        details.addEventListener("toggle", () => {
          if (details.open && details.childElementCount === 1) {
            details.append(kind === "logic" ? renderCheck(item) : renderScreenshots(run.id, item));
          }
        });
        return el("li", "", selection.selectRow("common", [item.id], action), details);
      }))));
  }
  return container;
}

function renderGroupedSection(run, { screen, columns, rows }, selection) {
  const container = el("div", "grouped-view");
  const indices = columns.map((_, i) => i);
  const names = columns.map(columnLabel);
  const outlet = el("div", "");
  container.append(outlet);
  const pageKey = `${run.id}:${screen}`;
  const header = (i) => groupedHeader(screen === "web", columns[i], rows.map(({ cells }) => cells[i]));
  const rowHeader = (row) => groupedRowHeader(row, indices, names, (ids, action) => selection.selectRow(screen, ids, action));
  const cell = (row, i) => groupedCell(run, row, i, names, (trigger) => {
    groupedPages.set(pageKey, columns[i].key);
    openGroupedCell(run, row, indices, names, i, trigger);
  });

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
    const scroll = el("div", "grouped-scroll", table);
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", t("groupedEvidence"));
    outlet.replaceChildren(scroll);
  }

  function renderPager() {
    const remembered = columns.findIndex(({ key }) => key === groupedPages.get(pageKey));
    let page = Math.max(0, indices.indexOf(remembered));
    const position = el("div", "grouped-pager-position");
    const nav = groupedNavigation(move, position);
    const cards = el("div", "grouped-cards");
    const pager = el("div", "grouped-pager", nav.node);
    const show = () => {
      selection.startRows(screen);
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
      groupedPages.set(pageKey, columns[indices[page]].key);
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
    if (groupedPhone.matches && indices.length > 2) renderPager();
    else {
      selection.startRows(screen);
      renderTable();
      selection.updateSelection();
    }
  };
  if (indices.length > 2) activeGroupedLayouts.add(layout);
  layout();
  return container;
}
