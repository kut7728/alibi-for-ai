"use strict";

let targetState;
let targetModel;
const targetScreens = { app: { preset: null, edits: new Map() }, web: { preset: null, edits: new Map() } };
const targetScreen = () => location.hash === "#targets/web" ? "web" : "app";
const targetPreferences = () => targetScreens[targetScreen()];
let targetScanTime;
let targetScanning = false;
let targetSaving = false;
let targetError = "";
const webWidths = [375, 768, 1440];
const presetSelector = "preset-selector";

function targetButton(label, className, action, focusKey) {
  const button = el("button", className, label);
  button.type = "button";
  button.addEventListener("click", action);
  if (focusKey) button.dataset.targetFocus = focusKey;
  return button;
}

function targetSegment(label, options, selected, select) {
  const group = el("div", "target-segment seg glass");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  for (const [value, text] of options) {
    const button = targetButton(text, "", () => select(value), `segment:${value}`);
    button.setAttribute("aria-pressed", String(value === selected));
    group.append(button);
  }
  return group;
}

function factorName(value) {
  return t(value);
}

function nativeRequest({ platform, formFactor, device, os }) {
  return { platform, formFactor, device, os };
}

function bootedTargets() {
  return availableNativeTargets().filter(({ booted, kind }) =>
    booted && (kind === "simulator" || kind === "android-emulator")).map(nativeRequest);
}

function initialPreset(state, screen) {
  return targetModel.defaultForScreen(state, screen) ?? Object.keys(state.presets)[0] ?? null;
}

function selectedPresetName(screen = targetScreen()) {
  const { preset } = targetScreens[screen];
  return preset !== null && Object.hasOwn(targetState.presets, preset) ? preset : null;
}

function acceptTargetState(state) {
  const initializing = !targetState;
  targetState = state;
  for (const [screen, prefs] of Object.entries(targetScreens)) {
    if (initializing || (prefs.preset !== null && selectedPresetName(screen) === null && !prefs.edits.has(prefs.preset))) {
      prefs.preset = initialPreset(state, screen);
    }
  }
}

async function refreshTargetsFromServer(nextState) {
  try {
    const [state, model] = await Promise.all([
      nextState ? Promise.resolve(nextState) : loadTestTargets(),
      deviceModel(),
    ]);
    targetModel = model;
    for (const prefs of Object.values(targetScreens)) {
      prefs.edits.clear();
      prefs.preset = null;
    }
    targetState = undefined;
    acceptTargetState(state);
    targetError = "";
    updateTargets();
  } catch {
    // Keep existing targets view if refresh fails.
  }
}

function savedDraft(screen) {
  const name = selectedPresetName(screen);
  return name === null ? { targets: bootedTargets() } : targetState.presets[name];
}

function targetDraft(screen = targetScreen()) {
  const { preset, edits } = targetScreens[screen];
  return { ...savedDraft(screen), ...edits.get(preset)?.fields };
}

function setTargetDraft(fields) {
  const { preset, edits } = targetPreferences();
  const screen = targetScreen();
  const signature = ({ targets, web }) => JSON.stringify(screen === "app" ?
    targets.map((target) => JSON.stringify(nativeRequest(target))).sort() : (web?.widths ?? []).toSorted((a, b) => a - b));
  if (signature(fields) === signature(savedDraft(screen))) edits.delete(preset);
  else edits.set(preset, { fields, revision: edits.get(preset)?.revision ?? targetState.revision });
  updateTargets();
}

function runtimeKey({ platform, os }) {
  if (platform === "android") return targetModel.androidApi(os) ?? os;
  return os.replace(/^iOS /i, "").replace(/(?:\.0)+$/, "");
}

function mobileKey(device) {
  return JSON.stringify([device.platform, device.formFactor, device.device, runtimeKey(device)]);
}

function availableNativeTargets() {
  return targetState.targets.filter((device) => {
    if (device.platform === "web" || !device.available) return false;
    if (device.platform === "android") return targetModel.compatibleAndroidTarget(device, targetState.minimums.android);
    const minimum = targetState.minimums.ios;
    return device.version && (!minimum || targetModel.compareVersions(device.version, minimum) >= 0);
  });
}

function targetChoices(draft = targetDraft()) {
  const resolutions = targetModel.resolvePreset(targetState, draft, targetState.host);
  const native = new Map();
  const widths = new Set();
  for (const entry of resolutions) {
    if (entry.status === "missing") continue;
    const { target } = entry;
    if (target.platform === "web") {
      widths.add(target.width);
    } else {
      const key = mobileKey(target);
      if (!native.has(key)) native.set(key, []);
      native.get(key).push(entry);
    }
  }
  return { resolutions, native, widths };
}

function installEntries(resolutions) {
  const entries = new Map();
  for (const entry of resolutions) {
    const { requested } = entry;
    const { platform, os } = requested;
    if (platform === "web") continue;
    const key = runtimeKey(requested);
    const minimum = targetState.minimums[platform];
    const installed = platform === "ios"
      ? targetState.iosRuntimes.map(({ version }) => version.replace(/(?:\.0)+$/, ""))
      : targetState.androidSystemImages.filter(({ abi }) => abi === targetState.host.abi).map(({ api }) => api);
    const wanted = os === "min" && minimum ? runtimeKey({ platform, os: platform === "ios" ? `iOS ${minimum}` : `Android API ${minimum}` }) : key;
    const missing = typeof wanted === "number" || /^\d/.test(wanted) ? !installed.includes(wanted) : !installed.length;
    if (entry.status !== "missing" && (!missing || entry.status === "ok")) continue;
    const command = entry.status === "missing" ? entry.installCommand : targetModel.installHint(targetState, requested, targetState.host);
    entries.set(JSON.stringify([platform, wanted, missing ? "" : command]), { command, missing });
  }
  return [...entries.values()];
}

function updateTargetTab() {
  const count = document.getElementById("target-count");
  count.hidden = !targetState;
  if (targetState) {
    const app = targetChoices(targetDraft("app")).native.size;
    const web = targetChoices(targetDraft("web")).widths.size;
    count.textContent = formats.count.format(app + web);
  }
}

function updateTargets(focusKey = document.activeElement?.dataset.targetFocus) {
  updateTargetTab();
  const current = document.getElementById("targets-view");
  if (!current) return;
  const scrolls = [...current.querySelectorAll("[data-target-scroll]")].map((node) => [node.dataset.targetScroll, node.scrollLeft]);
  const { page } = renderTargets();
  current.replaceWith(page);
  for (const node of page.querySelectorAll("[data-target-scroll]")) {
    node.scrollLeft = scrolls.find(([key]) => key === node.dataset.targetScroll)?.[1] ?? 0;
  }
  if (focusKey) {
    const controls = [...page.querySelectorAll("[data-target-focus]")];
    (controls.find((node) => node.dataset.targetFocus === focusKey && !node.disabled) ??
      controls.find((node) => node.dataset.targetFocus === presetSelector))?.focus({ preventScroll: true });
  }
}

async function scanTestTargets() {
  if (targetScanning || targetSaving) return;
  targetScanning = true;
  targetError = "";
  updateTargets();
  try {
    const [state, model] = await Promise.all([loadTestTargets(), deviceModel()]);
    targetModel = model;
    const configChanged = Object.values(targetScreens).some(({ edits }) => edits.size) && state.revision !== targetState.revision;
    if (configChanged) {
      const { presets, defaultPreset, defaultPresets, revision } = targetState;
      acceptTargetState(model.deviceState(state, { presets, defaultPreset, defaultPresets, revision }, state.host));
    } else {
      acceptTargetState(state);
    }
    const { edits, preset } = targetPreferences();
    const edit = edits.get(preset);
    if (configChanged || (edit && edit.revision !== state.revision)) targetError = "presetChangedOnScan";
    targetScanTime = Date.now();
  } catch {
    targetError = "scanError";
  } finally {
    targetScanning = false;
    updateTargets();
  }
}

async function writeTargetPreset(change) {
  targetSaving = true;
  const page = document.getElementById("targets-view");
  if (page) page.inert = true;
  const screen = targetScreen();
  const prefs = targetScreens[screen];
  const edit = prefs.edits.get(prefs.preset);
  const revision = (change.action === "save" ? edit?.revision : undefined) ?? targetState.revision;
  try {
    const config = await saveTargetPreset({ ...change, screen }, revision);
    if (change.action === "save") {
      if (selectedPresetName(screen) === null) prefs.edits.delete(prefs.preset);
      prefs.preset = change.name;
      prefs.edits.delete(change.name);
    } else if (change.action === "rename") {
      if (edit) prefs.edits.set(change.newName, edit);
      prefs.edits.delete(change.name);
      prefs.preset = change.newName;
    } else if (change.action === "delete") {
      prefs.edits.delete(change.name);
    }
    // This write started from the accepted revision, so unrelated drafts are still current.
    for (const { edits } of Object.values(targetScreens)) {
      for (const draft of edits.values()) {
        if (draft.revision === revision) draft.revision = config.revision;
      }
    }
    acceptTargetState(targetModel.deviceState(targetState, config, targetState.host));
    targetError = "";
    return true;
  } catch (error) {
    if (error.latest) {
      acceptTargetState(targetModel.deviceState(targetState, error.latest, targetState.host));
      if (change.action === "save" && edit) edit.revision = error.latest.revision;
      return "presetChanged";
    }
    return error.message === "409" ? "presetConflict" : "presetError";
  } finally {
    targetSaving = false;
    const current = document.getElementById("targets-view");
    if (current) current.inert = false;
  }
}

function targetPopover(trigger, outlet, content, options = {}) {
  const popover = el("div", "target-popover glass", content);
  popover.setAttribute("popover", "auto");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", options.label ?? content.querySelector("h2")?.textContent ?? t("preset"));
  outlet.replaceChildren(popover);
  popover.showPopover({ source: trigger });
  const rect = trigger.getBoundingClientRect();
  const preferredLeft = options.align === "start" ? rect.left : rect.right - popover.offsetWidth;
  const left = Math.min(innerWidth - popover.offsetWidth - 12, Math.max(12, preferredLeft));
  const top = rect.bottom + popover.offsetHeight + 6 < innerHeight
    ? rect.bottom + 6 : Math.max(12, rect.top - popover.offsetHeight - 6);
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
  popover.addEventListener("toggle", ({ newState }) => {
    if (newState === "closed") {
      trigger.setAttribute("aria-expanded", "false");
      if (popover.contains(document.activeElement)) trigger.focus({ preventScroll: true });
      popover.remove();
    }
  });
  trigger.setAttribute("aria-expanded", "true");
  popover.querySelector("input[type=text], button:not(:disabled)")?.focus({ preventScroll: true });
  return popover;
}

function presetTag() {
  return el("span", "preset-default", t("defaultPreset"));
}

function presetMenu(trigger, outlet) {
  const menu = el("div", "preset-menu");
  const selected = selectedPresetName();
  const prefs = targetPreferences();
  const screen = targetScreen();
  const defaultName = targetModel.defaultForScreen(targetState, screen);
  for (const [name, all] of Object.entries(targetState.resolvedPresets)) {
    const resolutions = all.filter(({ requested }) => (requested.platform === "web") === (screen === "web"));
    const substitutions = resolutions.filter(({ status }) => status === "substituted").length;
    const choose = targetButton("", "preset-option", () => {
      prefs.preset = name;
      targetError = "";
      updateTargets(presetSelector);
    });
    if (name === prefs.preset) choose.setAttribute("aria-current", "true");
    choose.append(el("span", "preset-check", name === prefs.preset ? "✓" : ""),
      el("span", "", name), ...(name === defaultName ? [presetTag()] : []),
      ...(substitutions ? [el("span", "target-substitute", t("substitutionCount", { count: substitutions }))] : []),
      el("span", resolutions.length ? "preset-count mono" : "preset-count", resolutions.length ? formats.count.format(resolutions.length) :
        t(screen === "web" ? "noPresetWidths" : "noPresetDevices")));
    menu.append(choose);
  }
  const actions = [
    ["newPreset", () => editPreset(trigger, outlet, "save"), false],
    ["renamePreset", () => editPreset(trigger, outlet, "rename"), selected === null],
    ["setDefaultPreset", async () => {
      if (targetScanning || targetSaving) return;
      const result = await writeTargetPreset({ action: "set-default", name: selected });
      targetError = result === true ? "" : result;
      updateTargets(presetSelector);
    },
      selected === null || defaultName === selected],
    ["deletePreset", () => editPreset(trigger, outlet, "delete"), selected === null],
  ];
  if (menu.childElementCount) menu.append(el("hr", ""));
  for (const [label, action, disabled] of actions) {
    const button = targetButton(t(label), `preset-option${label === "deletePreset" ? " danger" : ""}`, action);
    button.disabled = disabled;
    menu.append(button);
  }
  targetPopover(trigger, outlet, menu);
}

function editPreset(trigger, outlet, action) {
  if (targetScanning || targetSaving) return;
  const selected = selectedPresetName();
  const screen = targetScreen();
  const nameEdit = action === "save" || action === "rename";
  const label = { save: "newPresetTitle", rename: "renamePreset", delete: "deletePreset" }[action];
  const title = el("h2", "target-popover-title", t(label));
  const status = el("p", "target-popover-status");
  status.setAttribute("role", "status");
  const field = el("input", "");
  field.type = "text";
  field.required = true;
  field.maxLength = 64;
  field.value = action === "rename" ? selected : "";
  const defaultBox = el("input", "");
  defaultBox.type = "checkbox";
  const cancel = targetButton(t("cancel"), "evidence-button", () => presetMenu(trigger, outlet));
  const submit = el("button", `evidence-button ${action === "delete" ? "danger" : "primary"}`,
    t(action === "delete" ? "deletePreset" : "savePresetShort"));
  const detail = action === "delete"
    ? el("p", "", t("confirmDeletePreset", { name: selected }))
    : el("span", "muted preset-edit-count", t("selectedCount", { count: screen === "app" ? targetDraft().targets.length : targetChoices().widths.size }));
  const form = el("form", "preset-editor", title,
    ...(nameEdit ? [el("label", "preset-field", el("span", "label", t("presetName")), field)] : []),
    ...(action === "save" ? [el("label", "preset-default-field", defaultBox, t("setDefaultPreset"))] : []),
    detail, status, el("div", "target-actions", cancel, submit));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (targetSaving || targetScanning) return;
    const name = field.value.trim();
    if (nameEdit && !targetModel.isPresetName(name)) {
      status.textContent = t("invalidPresetName");
      field.focus();
      return;
    }
    const change = action === "save"
      ? { action, name, preset: targetDraft(), setDefault: defaultBox.checked, createOnly: true }
      : { action, name: selected, ...(action === "rename" ? { newName: name } : {}) };
    cancel.disabled = submit.disabled = true;
    const result = await writeTargetPreset(change);
    if (result === "presetChanged") {
      targetError = result;
      updateTargets(presetSelector);
    } else if (result !== true) {
      cancel.disabled = submit.disabled = false;
      status.textContent = t(result);
    } else {
      updateTargets(presetSelector);
    }
  });
  targetPopover(trigger, outlet, form);
}

function installPopover(trigger, outlet, commands) {
  const panel = el("div", "target-install", el("h2", "target-popover-title", t("installCommands")));
  for (const command of commands) {
    const copy = targetButton(t("copyCommand"), "evidence-button", async () => {
      try {
        await navigator.clipboard.writeText(command);
        copy.textContent = t("commandCopied");
      } catch {
        copy.textContent = t("commandCopyError");
      }
    });
    panel.append(el("div", "install-command", el("code", "", command), copy));
  }
  const rescan = targetButton(t("rescanTargets"), "evidence-button", () => {
    document.querySelector('[data-target-focus="rescan"]')?.focus({ preventScroll: true });
    scanTestTargets();
  });
  panel.append(el("div", "target-actions",
    targetButton(t("closeTargetPopover"), "evidence-button", () => {
      hidePopoverSafely(panel.parentElement);
      trigger.focus({ preventScroll: true });
    }), rescan));
  targetPopover(trigger, outlet, panel);
}

function toggleNative(devices, choices) {
  const draft = targetDraft();
  const added = devices.filter((device) => !choices.native.has(mobileKey(device)));
  const remove = new Set(devices.flatMap((device) =>
    (choices.native.get(mobileKey(device)) ?? []).map(({ requested }) => requested)));
  const targets = added.length ? [...draft.targets, ...added.map(nativeRequest)]
    : draft.targets.filter((request) => !remove.has(request));
  setTargetDraft({ targets });
}

function mobilePanel(platform, devices, choices, commands) {
  const ios = platform === "ios";
  const label = ios ? "iOS" : "Android";
  const runtimes = ios ? targetState.iosRuntimes : targetState.androidSystemImages;
  const options = availableNativeTargets().filter((device) => device.platform === platform);
  const available = new Map(options.map((device) => [mobileKey(device), device]));
  const columnTarget = ({ api, version, osBuild }) => ios ? { platform, os: `iOS ${version}`, build: osBuild }
    : { platform, os: `Android API ${api}`, build: `API ${api}` };
  const columns = new Map(runtimes.map((runtime) => {
    const column = columnTarget(runtime);
    return [runtimeKey(column), column];
  }));
  const rows = new Map();
  const requests = choices.resolutions.filter(({ requested }) => requested.platform === platform);
  for (const device of [...devices, ...requests.filter(({ status }) => status === "missing").map(({ requested }) => requested)]) {
    const rowKey = JSON.stringify([device.formFactor, device.device]);
    if (!rows.has(rowKey)) rows.set(rowKey, device);
  }
  const exactRequests = requests.map(({ requested }) => requested).filter(({ os }) => os !== "min" && os !== "latest");
  for (const device of [...devices, ...exactRequests]) {
    const key = runtimeKey(device);
    const existing = columns.get(key);
    columns.set(key, {
      platform, os: device.os,
      build: ios ? device.osBuild ?? existing?.build : typeof key === "number" ? `API ${key}` : "",
    });
  }
  const ordered = [...columns].sort(([a], [b]) => ios ? targetModel.compareVersions(a, b) :
    typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));
  const nativeCount = new Set(devices.map(({ device }) => device)).size;
  const installed = new Set(runtimes.map((runtime) => runtimeKey(columnTarget(runtime)))).size;
  const head = el("div", "target-panel-head", el("h2", "", t(ios ? "iosPanel" : "androidPanel")),
    el("span", "target-panel-meta", t(ios ? "iosPanelCounts" : "androidPanelCounts", { devices: nativeCount, installed })));
  const panel = el("section", "target-panel", head);
  if (!rows.size || !ordered.length) {
    panel.append(el("p", "target-empty", t("noNativeTargets", { platform: label })));
    return panel;
  }
  const firstHeader = el("th", "target-device", t("deviceLabel"));
  firstHeader.scope = "col";
  const headerRow = el("tr", "", firstHeader);
  for (const [key, column] of ordered) {
    const version = !ios && typeof key === "number" ? targetModel.releases[key - 21] : undefined;
    const name = version ? `Android ${version}` : column.os;
    const eligible = [...available.values()].filter((device) => runtimeKey(device) === key);
    const select = targetButton(name, "target-column", () => toggleNative(eligible, choices), `column:${platform}:${key}`);
    select.disabled = !eligible.length;
    select.setAttribute("aria-label", t("wholeTargetColumn", { os: name }));
    select.setAttribute("aria-pressed", String(eligible.length > 0 && eligible.every((device) => choices.native.has(mobileKey(device)))));
    if (column.build) select.append(el("span", "target-build mono", column.build));
    const th = el("th", "", select);
    th.scope = "col";
    headerRow.append(th);
  }
  const table = el("table", "target-matrix", el("thead", "", headerRow));
  table.style.setProperty("--target-columns", ordered.length);
  for (const factor of targetModel.formFactors) {
    const group = [...rows.values()].filter(({ formFactor }) => formFactor === factor);
    if (!group.length) continue;
    const eligible = [...available.values()].filter(({ formFactor }) => formFactor === factor);
    const selected = eligible.filter((device) => choices.native.has(mobileKey(device))).length;
    const rowSelect = targetButton(t("wholeTargetRow"), "target-text-button",
      () => toggleNative(eligible, choices), `row:${platform}:${factor}`);
    rowSelect.disabled = !eligible.length;
    rowSelect.setAttribute("aria-label", `${t("wholeTargetRow")} · ${factorName(factor)}`);
    rowSelect.setAttribute("aria-pressed", String(eligible.length > 0 && selected === eligible.length));
    const groupName = el("th", "", el("div", "target-group-controls",
      el("span", "target-group-name", factorName(factor)),
      el("span", "mono", t("targetRowCount", { selected, total: eligible.length })), rowSelect));
    groupName.scope = "rowgroup";
    groupName.colSpan = ordered.length + 1;
    const body = el("tbody", "", el("tr", "target-group", groupName));
    for (const row of group) {
      const matches = [...choices.native.values()].flat().filter(({ target, status }) =>
        status === "substituted" && target.platform === platform &&
        target.formFactor === row.formFactor && target.device === row.device);
      const originals = [...new Set(matches.map(({ requested, target }) =>
        requested.id && target.id !== requested.id && requested.device === row.device && requested.os === target.os
          ? requested.id : requested.device === row.device ? requested.os : requested.device))];
      const device = el("th", "target-device", el("span", "target-device-name", row.device));
      device.scope = "row";
      if (originals.length) {
        const substitution = el("span", "target-substitute", t("targetSubstituted"));
        substitution.title = `← ${originals.join(", ")}`;
        substitution.setAttribute("aria-label", `${t("targetSubstituted")} ← ${originals.join(", ")}`);
        device.append(substitution);
      }
      if (row.screen || originals.length) {
        device.append(el("span", "target-device-detail mono", [row.screen, originals.length ? `← ${originals.join(", ")}` : ""].filter(Boolean).join(" · ")));
      }
      const tr = el("tr", "", device);
      for (const [, column] of ordered) {
        const request = { ...nativeRequest(row), os: column.os };
        const key = mobileKey(request);
        const target = available.get(key);
        const ariaLabel = `${row.device} · ${column.os}`;
        if (target) {
          const toggle = targetButton("", "target-toggle", () => toggleNative([target], choices), key);
          toggle.setAttribute("role", "checkbox");
          toggle.setAttribute("aria-label", ariaLabel);
          toggle.setAttribute("aria-checked", String(choices.native.has(key)));
          tr.append(el("td", "", toggle));
        } else {
          commands.add(targetModel.installHint(targetState, request, targetState.host));
          const missing = el("span", "", "—", el("span", "sr-only", t("unavailableTarget")));
          tr.append(el("td", "target-unavailable", missing));
        }
      }
      body.append(tr);
    }
    table.append(body);
  }
  const scroll = el("div", "target-matrix-scroll", table);
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", t(ios ? "iosPanel" : "androidPanel"));
  scroll.dataset.targetScroll = platform;
  panel.append(scroll);
  return panel;
}

function webPanel(widths) {
  const head = el("div", "target-panel-head", el("h2", "", t("webWidths")),
    el("span", "target-panel-meta", t("webWidthsUnit")));
  const row = el("div", "target-widths");
  const changeWidths = (next) => setTargetDraft({ web: { widths: [...next].sort((a, b) => a - b) } });
  for (const width of new Set([...webWidths, ...widths].sort((a, b) => a - b))) {
    const chip = targetButton(t("widthPx", { width }), "target-width", () => {
      if (widths.has(width)) widths.delete(width);
      else widths.add(width);
      changeWidths(widths);
    }, `width:${width}`);
    chip.setAttribute("aria-pressed", String(widths.has(width)));
    if (!webWidths.includes(width)) {
      chip.append(el("span", "", "×"));
      chip.setAttribute("aria-label", t("removeWidth", { width }));
    }
    row.append(chip);
  }
  const input = el("input", "");
  input.inputMode = "numeric";
  input.type = "text";
  input.required = true;
  input.placeholder = t("customWidth");
  input.setAttribute("aria-label", t("customWidth"));
  input.dataset.targetFocus = "custom-width";
  const form = el("form", "target-width-input", input, el("span", "", "px"), el("button", "", t("addWidth")));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const width = Number(input.value);
    if (!/^\d+$/.test(input.value) || !Number.isSafeInteger(width) || width <= 0) {
      input.setCustomValidity(t("invalidWidth"));
      input.reportValidity();
      return;
    }
    input.focus();
    widths.add(width);
    changeWidths(widths);
  });
  input.addEventListener("input", () => input.setCustomValidity(""));
  row.append(form);
  return el("section", "target-panel", head, row);
}

function scanLabel() {
  if (!targetScanTime) return t("targetsNotScanned");
  const minutes = Math.floor((Date.now() - targetScanTime) / 60000);
  return minutes ? t("scannedMinutes", { count: formats.count.format(minutes) }) : t("scannedNow");
}

function renderTargets() {
  const title = heading(t("testTargets"));
  const page = el("div", "targets-view");
  page.id = "targets-view";
  page.inert = targetSaving;
  const outlet = el("div", "target-popover-outlet");
  const rescan = targetButton(t("rescanTargets"), "target-text-button", scanTestTargets, "rescan");
  rescan.disabled = targetScanning;
  const scan = el("span", "target-scan-time", targetScanning ? t("scanningTargets") : scanLabel());
  const scanInfo = el("div", "target-scan", scan, el("span", "", "·"), rescan);
  const head = el("div", "target-page-head", title);
  page.append(head);
  if (!targetState) {
    head.append(scanInfo);
    if (targetError) page.append(el("p", "error", t(targetError)));
    return { page, title };
  }

  const screen = targetScreen();
  const web = screen === "web";
  const prefs = targetPreferences();
  const draft = targetDraft();
  const choices = targetChoices(draft);
  const dirty = prefs.edits.has(prefs.preset);
  const selected = selectedPresetName();
  const presetConflict = targetError === "presetChanged" || targetError === "presetChangedOnScan";
  const preset = targetButton("", "target-preset", () => presetMenu(preset, outlet), presetSelector);
  preset.setAttribute("aria-haspopup", "dialog");
  preset.disabled = targetScanning;
  preset.append(el("span", "muted", t("preset")), el("b", "", selected ?? t("noPreset")),
    ...(selected !== null && selected === targetModel.defaultForScreen(targetState, screen) ? [presetTag()] : []),
    ...(dirty ? [el("span", "target-dirty", el("span", "sr-only", t("unsavedPreset")))] : []), el("span", "", "▾"));
  head.append(preset);
  const nav = el("nav", "target-screens");
  nav.setAttribute("aria-label", t("testTargets"));
  for (const [id, label] of [["app", "appDevices"], ["web", "webWidths"]]) {
    const count = id === "web" ? targetChoices(targetDraft("web")).widths.size : targetChoices(targetDraft("app")).native.size;
    const tab = link("", `#targets/${id}`, "target-screen");
    tab.append(platformIcon(id === "web"), t(label), el("span", "mono muted", formats.count.format(count)));
    if (id === screen) tab.setAttribute("aria-current", "page");
    nav.append(tab);
  }
  page.append(el("div", "target-tools", nav, scanInfo));
  const installs = web ? [] : installEntries(choices.resolutions);
  const commands = new Set(installs.map(({ command }) => command));
  if (web) page.append(webPanel(choices.widths));
  else {
    for (const platform of ["ios", "android"]) {
      page.append(mobilePanel(platform, targetState.targets.filter((device) => device.platform === platform), choices, commands));
    }
  }
  if (targetError && !presetConflict) page.append(el("p", "error", t(targetError)));
  if (!web && targetState.notes.length) {
    page.append(el("details", "target-notes", el("summary", "", t("discoveryNotes")),
      el("ul", "", ...targetState.notes.map((note) => el("li", "", note)))));
  }

  const missingCount = installs.filter(({ missing }) => missing).length;
  const metric = (key, count, className = "") => {
    const [before, after] = t(key, { count: "|" }).split("|");
    return el("span", className, before, el("b", "mono", formats.count.format(count)), after);
  };
  const missing = missingCount ? metric("missingRuntimes", missingCount, "target-missing") : el("span", "");
  if (commands.size) {
    const install = targetButton(t("installCommands"), "target-text-button", () =>
      installPopover(install, outlet, commands), "install-commands");
    install.setAttribute("aria-haspopup", "dialog");
    if (missingCount) missing.append(" · ");
    missing.append(install);
  }
  const count = web ? choices.widths.size : choices.native.size;
  const summary = el("div", "target-summary",
    metric("selectedCount", count), metric("estimatedRuns", count), ...(missingCount || commands.size ? [missing] : []),
    ...(dirty ? [el("span", "target-summary-dirty muted", t("unsavedPreset"))] : []));
  summary.setAttribute("aria-live", "polite");
  const revert = targetButton(t("revertPreset"), "evidence-button", () => {
    prefs.edits.delete(prefs.preset);
    targetError = "";
    updateTargets();
  }, "revert");
  revert.disabled = !dirty || targetScanning;
  const save = targetButton(t("saveToPreset"), "evidence-button primary", async () => {
    if (targetSaving || targetScanning) return;
    if (selected === null) {
      editPreset(save, outlet, "save");
      return;
    }
    save.disabled = true;
    const result = await writeTargetPreset({ action: "save", name: selected, preset: draft });
    targetError = result === true ? "" : result;
    updateTargets("save");
  }, "save");
  save.disabled = targetScanning || (selected !== null && !dirty);
  const notice = presetConflict ? el("p", "export-status", t(targetError)) : null;
  if (notice) notice.setAttribute("role", "alert");
  page.append(el("div", "target-summary-bar glass", summary, el("div", "target-actions", revert, save), ...(notice ? [notice] : [])), outlet);
  return { page, title };
}

setInterval(() => {
  const scan = document.querySelector(".target-scan-time");
  if (scan && !targetScanning) scan.textContent = scanLabel();
}, 30000);
