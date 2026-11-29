"use strict";

let demoDeviceData;
let demoDeviceConfig;
const deviceModel = () => import("./device-state.js");

async function getDemoDeviceData() {
  demoDeviceData ??= Promise.all([
    deviceModel(),
    fetch("./devices.json").then((response) => {
      if (!response.ok) throw new Error(String(response.status));
      return response.json();
    }),
  ]).catch((error) => {
    demoDeviceData = undefined;
    throw error;
  });
  return demoDeviceData;
}

function presetStorageKey() {
  return `alibai-presets:${location.pathname}`;
}

function readDemoConfig(isConfig, fallback) {
  if (demoDeviceConfig) return demoDeviceConfig;
  try {
    const saved = JSON.parse(localStorage.getItem(presetStorageKey()));
    if (isConfig(saved)) return saved;
  } catch {
    // Read the demo presets when storage is unavailable.
  }
  return structuredClone(fallback);
}

async function loadTestTargets() {
  if (document.documentElement.dataset.runsUrl) {
    const [{ deviceState, isConfig }, { discovery, config }] = await getDemoDeviceData();
    return deviceState(discovery, readDemoConfig(isConfig, config));
  }
  const response = await fetch("./api/devices");
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

async function saveTargetPreset(change, revision) {
  if (document.documentElement.dataset.runsUrl) {
    const [{ applyPresetChange, isConfig, isPresetChange }, { config }] = await getDemoDeviceData();
    if (!isPresetChange(change)) throw new Error("400");
    const updated = applyPresetChange(readDemoConfig(isConfig, config), change);
    if (!updated) throw new Error(change.action === "rename" || change.createOnly ? "409" : "404");
    try {
      localStorage.setItem(presetStorageKey(), JSON.stringify(updated));
      demoDeviceConfig = undefined;
    } catch {
      demoDeviceConfig = updated;
    }
    return updated;
  }
  const response = await fetch("./api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
    body: JSON.stringify(change),
  });
  if (response.status === 409 && response.headers.get("Content-Type")?.startsWith("application/json")) {
    throw Object.assign(new Error("409"), { latest: await response.json() });
  }
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
