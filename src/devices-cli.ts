import { emitKeypressEvents, type Key } from "node:readline";
import { createInterface } from "node:readline/promises";
import { compatibleAndroidTarget, isPresetName, isWebWidth, type Device, type PresetTarget } from "./device-state";
import { changeConfig, importPresets, loadDeviceState, selectPreset, sharedConfigPath } from "./presets";

function label(target: Device) {
  return target.platform === "web" ? `${target.width}px` :
    `${target.device} · ${target.os}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

export async function listDevices(root: string | undefined, name: string | undefined, json: boolean) {
  const state = await loadDeviceState(root);
  const selection = selectPreset(state, name);
  if (json) {
    console.log(JSON.stringify({ ...state, selection }));
    return;
  }
  console.table(state.targets.map((target) => ({
    platform: target.platform, target: label(target), formFactor: target.formFactor,
    status: !target.available ? "unavailable" :
      target.kind === "viewport" ? "ready" : target.booted ? target.kind === "android-device" ? "connected" : "booted" : "installed",
  })));
  for (const [platform, minimum] of Object.entries(state.minimums)) {
    if (minimum != null) console.log(`Project minimum ${platform}: ${platform === "android" ? "API " : ""}${minimum}`);
  }
  if (state.iosRuntimes.length) console.log(`iOS runtimes: ${[...new Set(state.iosRuntimes.map(({ version }) => version))].join(", ")}`);
  if (state.androidSystemImages.length) {
    console.log(`Android system images: ${state.androidSystemImages.map(({ id }) => id).join(", ")}`);
  }
  for (const note of state.notes) console.log(note);
  for (const [preset, targets] of Object.entries(state.resolvedPresets)) {
    if (name !== undefined && name !== preset) continue;
    const screens = (["app", "web"] as const).filter((screen) => state.defaultPresets?.[screen] === preset);
    const defaults = [preset === state.defaultPreset ? "default" : "", ...screens.map((screen) => `${screen} default`)].filter(Boolean);
    console.log(`Preset ${preset}${defaults.length ? ` (${defaults.join(", ")})` : ""}`);
    for (const row of targets) {
      const { requested, status } = row;
      const description = requested.platform === "web" ? `${requested.width}px` : `${requested.device} · ${requested.os}`;
      const detail = status === "missing" ? ` — ${row.reason} ${row.installCommand}` :
        status === "substituted" ? ` → ${label(row.target)}${row.reason ? ` (${row.reason})` : ""}` : "";
      console.log(`  ${status}\t${requested.platform}\t${description}${detail}`);
    }
  }
  if (selection.source === "booted") {
    console.log(selection.targets.length
      ? `Run targets (booted): ${selection.targets.map((row) => "target" in row ? label(row.target) : "").join(", ")}`
      : "No eligible booted simulator or emulator.");
  }
}

async function toggleTargets(targets: Device[]): Promise<Device[]> {
  const input = process.stdin;
  const output = process.stderr;
  const selected = new Set<number>();
  const previousRaw = input.isRaw;
  let cursor = 0;
  let first = 0;
  function draw() {
    const rows = Math.max(1, (output.rows || 24) - 4);
    first = Math.max(0, Math.min(first, cursor), cursor - rows + 1);
    const lines = targets.slice(first, first + rows).map((target, i) => {
      const index = first + i;
      return `${cursor === index ? ">" : " "} [${selected.has(index) ? "x" : " "}] ${target.platform} · ${label(target)}`;
    });
    output.write(`\x1b[H\x1b[2J↑/↓ move  Space toggle  Enter continue  Ctrl+C cancel\n${lines.join("\n")}\n${selected.size} selected · ${cursor + 1}/${targets.length}\n`);
  }
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  output.write("\x1b[?1049h");
  try {
    return await new Promise<Device[]>((resolve, reject) => {
      const finish = (cancelled: boolean) => {
        input.off("keypress", onKey);
        input.off("end", onEnd);
        output.off("resize", draw);
        if (cancelled) reject(new Error("Device selection cancelled."));
        else resolve(targets.filter((_, index) => selected.has(index)));
      };
      const onEnd = () => finish(true);
      const onKey = (_: string, key: Key) => {
        if (key.ctrl && (key.name === "c" || key.name === "d")) return finish(true);
        if (key.name === "return" && selected.size) return finish(false);
        if (key.name === "up") cursor = Math.max(0, cursor - 1);
        if (key.name === "down") cursor = Math.min(targets.length - 1, cursor + 1);
        if (key.name === "space" && !selected.delete(cursor)) selected.add(cursor);
        draw();
      };
      input.on("keypress", onKey);
      input.once("end", onEnd);
      output.on("resize", draw);
      draw();
    });
  } finally {
    output.write("\x1b[?1049l");
    input.setRawMode(previousRaw);
    input.pause();
  }
}

function checkPresetName(name: string) {
  if (!isPresetName(name)) throw new Error("Use a preset name of 1–64 letters, digits, spaces, dots, underscores, plus signs or hyphens, starting with a letter or digit.");
}

function devicePreset(chosen: Device[], widths: number[] = []) {
  const targets: PresetTarget[] = [];
  const webWidths = new Set(widths);
  for (const target of new Set(chosen)) {
    if (target.platform === "web") webWidths.add(target.width);
    else {
      const { platform, formFactor, device, os } = target;
      const id = target.kind === "android-emulator" && target.avd ? target.avd : target.id;
      targets.push({ id, platform, formFactor, device, os });
    }
  }
  return { targets, ...(webWidths.size ? { web: { widths: [...webWidths] } } : {}) };
}

export async function saveDevices(
  root: string | undefined, name: string, ids: string[], rawWidths: string[], setDefault: boolean, force: boolean, json: boolean,
) {
  checkPresetName(name);
  if (!ids.length && !rawWidths.length) throw new Error("Supply at least one --target or --web-width.");
  const widths = rawWidths.map((value) => {
    const width = Number(value);
    if (!/^\d+$/.test(value) || !isWebWidth(width)) throw new Error(`Invalid --web-width "${value}". Use a positive integer in CSS pixels.`);
    return width;
  });
  const chosen: Device[] = [];
  if (ids.length) {
    const { targets, minimums } = await loadDeviceState(root);
    for (const id of ids) {
      const exact = targets.filter((target) => target.id === id || (target.platform === "android" && target.avd === id));
      const matches = exact.length ? exact : targets.filter((target) => target.platform !== "web" && target.device === id);
      if (matches.length > 1) throw new Error(`Ambiguous target "${id}". Choose an exact ID from alibai devices --json.`);
      const [target] = matches;
      if (!target) throw new Error(`Unknown target "${id}". See alibai devices --json.`);
      if (!target.available || !compatibleAndroidTarget(target, minimums.android)) {
        throw new Error(`Target "${id}" is unavailable or incompatible with the project. See alibai devices --json.`);
      }
      chosen.push(target);
    }
  }
  const preset = devicePreset(chosen, widths);
  const saved = await changeConfig({ action: "save", name, preset, setDefault, createOnly: !force }, undefined, root);
  if (!saved) throw new Error(`Preset "${name}" already exists. Use --force to replace it.`);
  console.log(json ? JSON.stringify({ name, preset, setDefault }) : `Saved preset "${name}" to ${sharedConfigPath()}.`);
}

export async function importDevices(sourcePath: string, json: boolean) {
  const result = await importPresets(sourcePath);
  if (result.conflicts.length) {
    const error = `Preset conflict while importing from ${result.source}: ${result.conflicts.join(", ")} already exist in ${result.target} with different content. No presets were overwritten.`;
    if (json) console.log(JSON.stringify({ ...result, error }));
    else console.error(`alibai: ${error}`);
    process.exitCode = 1;
    return;
  }
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.imported.length || result.defaultsImported) {
    const parts = [
      `Imported ${result.imported.length} preset(s) from ${result.source} into ${result.target}`,
      result.unchanged.length ? `(${result.unchanged.length} already identical)` : "",
      result.defaultsImported ? "(defaults imported)" : "",
    ].filter(Boolean);
    console.log(`${parts.join(" ")}. Original file preserved.`);
    return;
  }
  if (result.unchanged.length) {
    console.log(`All ${result.unchanged.length} preset(s) from ${result.source} already match ${result.target}. No changes written.`);
    return;
  }
  console.log(`No presets found in ${result.source}.`);
}

export async function pickDevices(root: string | undefined, json: boolean) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error("alibai devices pick requires an interactive terminal (TTY).");
  }
  const state = await loadDeviceState(root);
  if (state.minimums.android === null) {
    console.error("Project Android minimum SDK unknown. Android targets are excluded from selection.");
  }
  const chosen = await toggleTargets(state.targets.filter((target) =>
    target.available && compatibleAndroidTarget(target, state.minimums.android)));
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const name = (await input.question("Preset name: ")).trim();
    checkPresetName(name);
    const setDefault = /^y(?:es)?$/i.test((await input.question("Use as the default preset? [y/N] ")).trim());
    const preset = devicePreset(chosen);
    const saved = await changeConfig({ action: "save", name, preset, setDefault }, async (existing) => {
      console.error(JSON.stringify(existing, null, 2));
      return /^y(?:es)?$/i.test((await input.question(`Replace this version of preset "${name}"? [y/N] `)).trim());
    }, root);
    if (!saved) return;
    console.log(json ? JSON.stringify({ name, preset, setDefault }) : `Saved preset "${name}" to ${sharedConfigPath()}.`);
  } finally {
    input.close();
  }
}
