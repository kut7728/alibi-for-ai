"use strict";

let targetState;
let targetModel;
let targetPreset = null;
let targetPlatform = "all";
let targetScanTime;
let targetScanning = false;
let targetSaving = false;
let targetError = "";
const targetEdits = new Map();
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
  const group = el("div", "target-segment");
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

function selectedPresetName() {
  return targetPreset !== null && Object.hasOwn(targetState.presets, targetPreset) ? targetPreset : null;
}

function acceptTargetState(state) {
  const initializing = !targetState;
  targetState = state;
  if (initializing || (targetPreset !== null && selectedPresetName() === null && !targetEdits.has(targetPreset))) {
    targetPreset = state.defaultPreset ?? Object.keys(state.presets)[0] ?? null;
  }
}

function savedDraft() {
  const name = selectedPresetName();
  return name === null ? { targets: bootedTargets() } : targetState.presets[name];
}

function targetDraft() {
  return targetEdits.get(targetPreset)?.preset ?? savedDraft();
}

function setTargetDraft(next) {
  const signature = ({ targets, web }) =>
    JSON.stringify([targets.map((target) => JSON.stringify(nativeRequest(target))).sort(), (web?.widths ?? []).toSorted((a, b) => a - b)]);
  if (signature(next) === signature(savedDraft())) targetEdits.delete(targetPreset);
  else targetEdits.set(targetPreset, {
    preset: next,
    revision: targetEdits.get(targetPreset)?.revision ?? targetState.revision,
  });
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
  return { resolutions, native, widths, count: native.size + widths.size };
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
    entries.set(JSON.stringify([platform, wanted, missing ? "" : command]), { command, missing, os });
  }
  return [...entries.values()];
}

function updateTargetTab() {
  const count = document.getElementById("target-count");
  count.hidden = !targetState;
  if (targetState) count.textContent = formats.count.format(targetChoices().count);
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
    const configChanged = targetEdits.size > 0 && state.revision !== targetState.revision;
    if (configChanged) {
      const { presets, defaultPreset, revision } = targetState;
      acceptTargetState(model.deviceState(state, { presets, defaultPreset, revision }, state.host));
    } else {
      acceptTargetState(state);
    }
    const edit = targetEdits.get(targetPreset);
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
  const edit = targetEdits.get(targetPreset);
  const revision = (change.action === "save" ? edit?.revision : undefined) ?? targetState.revision;
  try {
    const config = await saveTargetPreset(change, revision);
    if (change.action === "save") {
      if (selectedPresetName() === null) targetEdits.delete(targetPreset);
      targetPreset = change.name;
      targetEdits.delete(targetPreset);
    } else if (change.action === "rename") {
      if (targetEdits.has(change.name)) targetEdits.set(change.newName, targetEdits.get(change.name));
      targetEdits.delete(change.name);
      targetPreset = change.newName;
    } else if (change.action === "delete") {
      const draft = edit ?? { preset: targetDraft(), revision };
      targetEdits.delete(change.name);
      targetPreset = config.defaultPreset ?? Object.keys(config.presets)[0] ?? null;
      if (targetPreset === null) targetEdits.set(null, draft);
    }
    // The accepted revision proves this tab's write was the only change from that snapshot.
    for (const draft of targetEdits.values()) {
      if (draft.revision === revision) draft.revision = config.revision;
    }
    acceptTargetState(targetModel.deviceState(targetState, config, targetState.host));
    targetError = "";
    setTargetDraft(targetDraft());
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

function targetPopover(trigger, outlet, content) {
  const popover = el("div", "target-popover", content);
  popover.setAttribute("popover", "auto");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", content.querySelector("h2")?.textContent ?? t("preset"));
  outlet.replaceChildren(popover);
  popover.showPopover({ source: trigger });
  const rect = trigger.getBoundingClientRect();
  const left = Math.min(innerWidth - popover.offsetWidth - 12, Math.max(12, rect.right - popover.offsetWidth));
  const top = rect.bottom + popover.offsetHeight + 6 < innerHeight
    ? rect.bottom + 6 : Math.max(12, rect.top - popover.offsetHeight - 6);
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
  popover.addEventListener("toggle", ({ newState }) => {
    if (newState === "closed") {
      if (popover.contains(document.activeElement)) trigger.focus({ preventScroll: true });
      popover.remove();
    }
  });
  popover.querySelector("input[type=text], button:not(:disabled)")?.focus({ preventScroll: true });
}

function presetTag() {
  return el("span", "preset-default", t("defaultPreset"));
}

function presetMenu(trigger, outlet) {
  const menu = el("div", "preset-menu");
  const selected = selectedPresetName();
  for (const [name, resolutions] of Object.entries(targetState.resolvedPresets)) {
    const substitutions = resolutions.filter(({ status }) => status === "substituted").length;
    const choose = targetButton("", "preset-option", () => {
      targetPreset = name;
      targetError = "";
      updateTargets(presetSelector);
    });
    if (name === targetPreset) choose.setAttribute("aria-current", "true");
    choose.append(el("span", "preset-check", name === targetPreset ? "✓" : ""),
      el("span", "", name), ...(name === targetState.defaultPreset ? [presetTag()] : []),
      ...(substitutions ? [el("span", "target-substitute", t("substitutionCount", { count: substitutions }))] : []),
      el("span", "preset-count mono", formats.count.format(resolutions.length)));
    menu.append(choose);
  }
  const actions = [
    ["newPreset", () => editPreset(trigger, outlet, "save"), false],
    ["renamePreset", () => editPreset(trigger, outlet, "rename"), selected === null],
    ["setDefaultPreset", async () => {
      if (targetScanning || targetSaving) return;
      const result = await writeTargetPreset({ action: "set-default", name: targetPreset });
      targetError = result === true ? "" : result;
      updateTargets(presetSelector);
    },
      selected === null || targetState.defaultPreset === selected],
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
  const nameEdit = action === "save" || action === "rename";
  const label = { save: "newPresetTitle", rename: "renamePreset", delete: "deletePreset" }[action];
  const title = el("h2", "target-popover-title", t(label));
  const status = el("p", "target-popover-status");
  status.setAttribute("role", "status");
  const field = el("input", "");
  field.type = "text";
  field.required = true;
  field.maxLength = 64;
  field.value = action === "rename" ? targetPreset : "";
  const defaultBox = el("input", "");
  defaultBox.type = "checkbox";
  const cancel = targetButton(t("cancel"), "evidence-button", () => presetMenu(trigger, outlet));
  const submit = el("button", `evidence-button ${action === "delete" ? "danger" : "primary"}`,
    t(action === "delete" ? "deletePreset" : "savePresetShort"));
  const detail = action === "delete"
    ? el("p", "", t("confirmDeletePreset", { name: targetPreset }))
    : el("span", "muted preset-edit-count", t("presetEditCounts", { targets: targetDraft().targets.length, widths: targetChoices().widths.size }));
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
      : { action, name: targetPreset, ...(action === "rename" ? { newName: name } : {}) };
    cancel.disabled = submit.disabled = true;
    const result = await writeTargetPreset(change);
    if (result === "presetChanged") {
      targetError = result;
      updateTargets(presetSelector);
    } else if (result !== true) {
      cancel.disabled = submit.disabled = false;
      status.textContent = t(result);
    } else {
      document.querySelector('[data-target-focus="preset-selector"]')?.focus({ preventScroll: true });
    }
  });
  targetPopover(trigger, outlet, form);
}

function installPopover(trigger, outlet, entries, title, explanation) {
  const panel = el("div", "target-install", el("h2", "target-popover-title", title));
  if (explanation) panel.append(el("p", "muted", explanation));
  for (const { command } of entries) {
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
      panel.parentElement.hidePopover();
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
  setTargetDraft({ ...draft, targets });
}

function mobilePanel(platform, devices, choices, outlet) {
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
  const head = el("div", "target-panel-head", el("span", "target-platform", label),
    el("h2", "", t(ios ? "iosPanel" : "androidPanel")),
    el("span", "target-panel-meta", t(ios ? "iosPanelCounts" : "androidPanelCounts", { devices: nativeCount, installed })));
  const panel = el("section", "target-panel", head);
  if (!rows.size || !ordered.length) {
    panel.append(el("p", "target-empty", t("noNativeTargets", { platform: label })));
    return panel;
  }
  const headerRow = el("tr", "", el("th", "target-device", t("deviceLabel")));
  for (const [key, column] of ordered) {
    const version = !ios && typeof key === "number" ? targetModel.releases[key - 21] : undefined;
    const name = version ? `Android ${version}` : column.os;
    const th = el("th", "", name, ...(column.build ? [el("span", "target-build mono", column.build)] : []));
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
      const originals = [...new Set(matches.map(({ requested }) => requested.device === row.device ? requested.os : requested.device))];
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
          const install = targetButton(t("installTarget"), "target-text-button", () => {
            const command = targetModel.installHint(targetState, request, targetState.host);
            installPopover(install, outlet, [{ command }], t("missingTargetTitle", { os: column.os }),
              t("installTargetHelp", { device: row.device }));
          });
          install.setAttribute("aria-label", `${t("installTarget")} · ${ariaLabel}`);
          install.setAttribute("aria-haspopup", "dialog");
          tr.append(el("td", "target-unavailable", el("span", "", `${t("unavailableTarget")} · `, install)));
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
  const head = el("div", "target-panel-head", el("span", "target-platform", "Web"),
    el("h2", "", t("webWidths")), el("span", "target-panel-meta", t("webWidthsUnit")));
  const row = el("div", "target-widths");
  const changeWidths = (next) => setTargetDraft({ ...targetDraft(), web: { widths: [...next].sort((a, b) => a - b) } });
  for (const [width, factor] of [...webWidths.map((width, i) =>
    [width, ["phoneWidth", "tablet", "desktop"][i]]), ...[...widths].filter((width) => !webWidths.includes(width)).map((width) => [width])]) {
    const chip = targetButton(String(width), "target-width", () => {
      if (widths.has(width)) widths.delete(width);
      else widths.add(width);
      changeWidths(widths);
    }, `width:${width}`);
    chip.setAttribute("aria-pressed", String(widths.has(width)));
    if (factor) chip.append(el("small", "", t(factor)));
    else {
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

function quickTargets() {
  const picks = [
    ["quickSmall", "small-phone"], ["quickLarge", "large-phone"], ["quickTablet", "tablet"],
    ["quickLatest", "latest"], ["quickInstalled", "installed"], ["quickClear", "clear"],
  ];
  const latest = new Map();
  const candidates = availableNativeTargets().filter(({ platform }) => targetPlatform === "all" || platform === targetPlatform);
  for (const device of candidates) {
    const { platform } = device;
    const key = runtimeKey(device);
    const previous = latest.get(platform);
    if (previous === undefined || (platform === "ios" ? targetModel.compareVersions(key, previous) > 0 : key > previous)) {
      latest.set(platform, key);
    }
  }
  const quick = el("div", "target-quick", el("span", "label", t("quickTargets")));
  quick.dataset.targetScroll = "quick";
  for (const [label, pick] of picks) {
    const chip = targetButton(t(label), "chip", () => {
      const selection = candidates.filter((device) => pick === "installed" ||
        (pick === "latest" ? runtimeKey(device) === latest.get(device.platform) : device.formFactor === pick));
      const targets = [...new Map(selection.map((device) => [mobileKey(device), nativeRequest(device)])).values()];
      const widths = pick === "installed" && ["all", "web"].includes(targetPlatform) ? webWidths : [];
      setTargetDraft({ targets, web: { widths } });
    }, `quick:${pick}`);
    chip.disabled = targetPlatform === "web" && !["installed", "clear"].includes(pick);
    quick.append(chip);
  }
  return quick;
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

  const draft = targetDraft();
  const choices = targetChoices(draft);
  const dirty = targetEdits.has(targetPreset);
  const selected = selectedPresetName();
  const presetConflict = targetError === "presetChanged" || targetError === "presetChangedOnScan";
  const preset = targetButton("", "target-preset", () => presetMenu(preset, outlet), presetSelector);
  preset.setAttribute("aria-haspopup", "dialog");
  preset.disabled = targetScanning;
  preset.append(el("span", "muted", t("preset")), el("b", "", selected ?? t("noPreset")),
    ...(selected !== null && selected === targetState.defaultPreset ? [presetTag()] : []),
    ...(dirty ? [el("span", "target-dirty", el("span", "sr-only", t("unsavedPreset")))] : []), el("span", "", "▾"));
  head.append(preset, scanInfo);
  const platforms = [["all", t("all")], ["ios", "iOS"], ["android", "Android"], ["web", t("webPlatform")]];
  page.append(el("div", "target-tools", targetSegment(t("platform"), platforms, targetPlatform, (platform) => {
    targetPlatform = platform;
    updateTargets();
  }), quickTargets()));
  for (const [platform] of platforms.slice(1)) {
    if (targetPlatform !== "all" && targetPlatform !== platform) continue;
    page.append(platform === "web" ? webPanel(choices.widths) :
      mobilePanel(platform, targetState.targets.filter((device) => device.platform === platform), choices, outlet));
  }
  if (targetError && !presetConflict) page.append(el("p", "error", t(targetError)));
  if (targetState.notes.length) {
    page.append(el("details", "target-notes", el("summary", "", t("discoveryNotes")),
      el("ul", "", ...targetState.notes.map((note) => el("li", "", note)))));
  }

  const installs = installEntries(choices.resolutions);
  const missingCount = installs.filter(({ missing }) => missing).length;
  const metric = (key, count, className = "") => {
    const [before, after] = t(key, { count: "|" }).split("|");
    return el("span", className, before, el("b", "mono", formats.count.format(count)), after);
  };
  const missing = metric("missingRuntimes", missingCount, missingCount ? "target-missing" : "");
  if (installs.length) {
    const install = targetButton(t("installCommands"), "target-text-button", () =>
      installPopover(install, outlet, installs, t("installCommands")));
    install.setAttribute("aria-haspopup", "dialog");
    missing.append(" · ", install);
  }
  const summary = el("div", "target-summary",
    metric("selectedCount", choices.count), metric("estimatedRuns", choices.count), missing,
    ...(dirty ? [el("span", "target-summary-dirty muted", t("unsavedPreset"))] : []));
  summary.setAttribute("aria-live", "polite");
  const revert = targetButton(t("revertPreset"), "evidence-button", () => {
    targetEdits.delete(targetPreset);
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
    const result = await writeTargetPreset({ action: "save", name: targetPreset, preset: draft });
    targetError = result === true ? "" : result;
    updateTargets("save");
  }, "save");
  save.disabled = targetScanning || (selected !== null && !dirty);
  const notice = presetConflict ? el("p", "export-status", t(targetError)) : null;
  if (notice) notice.setAttribute("role", "alert");
  page.append(el("div", "target-summary-bar", summary, el("div", "target-actions", revert, save), ...(notice ? [notice] : [])), outlet);
  return { page, title };
}

setInterval(() => {
  const scan = document.querySelector(".target-scan-time");
  if (scan && !targetScanning) scan.textContent = scanLabel();
}, 30000);
