"use strict";

(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const STANDARD_WIDTHS = [375, 768, 1280, 1440];
  const NEW_PRESET_OPTION = "__new__";
  const SHARED_SKILL_ID = "shared";
  const AGENT_LOGO_SRC = {
    claude: "./agent-claude.png",
    codex: "./agent-codex.png",
    cursor: "./agent-cursor.svg",
    antigravity: "./agent-antigravity.svg",
    opencode: "./agent-opencode.png",
    copilot: "./agent-copilot.svg",
    gemini: "./agent-gemini.png",
    cline: "./agent-cline.png",
    kiro: "./agent-kiro.svg",
    pi: "./agent-pi.svg",
    grok: "./agent-grok.png",
    kimi: "./agent-kimi.png",
    hermes: "./agent-hermes.png",
    qwen: "./agent-qwen.png",
    dsh: "./agent-dsh.png",
    muse: "./agent-muse.png",
  };
  const MONO_AGENT_LOGOS = new Set(["copilot"]);
  const LIGHT_TILE_AGENT_LOGOS = new Set(["hermes"]);
  const DEFAULT_MANUAL_CLI_CMD =
    "sudo mkdir -p '/usr/local/bin' && sudo ln -s '/Applications/Alibai.app/Contents/MacOS/alibai-sidecar' '/usr/local/bin/alibai'";

  function node(tag, className, ...children) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child);
    }
    return el;
  }

  function svgEl(tag, attrs = {}, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) el.append(child);
    }
    return el;
  }

  function createAppIcon(size = 84) {
    const uid = `al-proof-${size}-${Math.random().toString(36).slice(2, 7)}`;
    const defs = svgEl("defs", {},
      svgEl("linearGradient", { id: `${uid}-bg`, x1: 512, y1: 100, x2: 512, y2: 924, gradientUnits: "userSpaceOnUse" },
        svgEl("stop", { offset: "0%", "stop-color": "#FFFFFF" }),
        svgEl("stop", { offset: "100%", "stop-color": "#F2F2F5" }),
      ),
      svgEl("linearGradient", { id: `${uid}-rim`, x1: 512, y1: 101, x2: 512, y2: 923, gradientUnits: "userSpaceOnUse" },
        svgEl("stop", { offset: "0%", "stop-color": "#000000", "stop-opacity": "0.06" }),
        svgEl("stop", { offset: "100%", "stop-color": "#000000", "stop-opacity": "0.14" }),
      ),
      svgEl("mask", { id: `${uid}-ma`, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: 64, height: 64 },
        svgEl("rect", { width: 64, height: 64, fill: "#fff" }),
        svgEl("polyline", {
          points: "19.5,33.5 27.5,41.5 60,9",
          fill: "none",
          stroke: "#000",
          "stroke-width": 7,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        }),
      ),
      svgEl("clipPath", { id: `${uid}-oa` },
        svgEl("path", {
          "clip-rule": "evenodd",
          d: "M-10-10H74V74H-10ZM6 34a24 24 0 1 0 48 0a24 24 0 1 0-48 0Z",
        }),
      ),
    );

    const squircle = svgEl("path", {
      d: "M 396.64 100.00 L 627.36 100.00 C 747.80 100.00 783.11 100.00 822.77 120.21 C 857.66 137.98 886.02 166.34 903.79 201.23 C 924.00 240.89 924.00 276.20 924.00 396.64 L 924.00 627.36 C 924.00 747.80 924.00 783.11 903.79 822.77 C 886.02 857.66 857.66 886.02 822.77 903.79 C 783.11 924.00 747.80 924.00 627.36 924.00 L 396.64 924.00 C 276.20 924.00 240.89 924.00 201.23 903.79 C 166.34 886.02 137.98 857.66 120.21 822.77 C 100.00 783.11 100.00 747.80 100.00 627.36 L 100.00 396.64 C 100.00 276.20 100.00 240.89 120.21 201.23 C 137.98 166.34 166.34 137.98 201.23 120.21 C 240.89 100.00 276.20 100.00 396.64 100.00 Z",
      fill: `url(#${uid}-bg)`,
      stroke: `url(#${uid}-rim)`,
      "stroke-width": 10,
    });

    const mark = svgEl("g", { transform: "translate(512 512) scale(11.2) translate(-33.25 -33.25)" },
      svgEl("circle", { cx: 30, cy: 34, r: 20, fill: "#E0582E", mask: `url(#${uid}-ma)` }),
      svgEl("line", {
        x1: 27.5, y1: 41.5, x2: 53, y2: 16,
        stroke: "#E0582E", "stroke-width": 7, "stroke-linecap": "round",
        "clip-path": `url(#${uid}-oa)`,
      }),
    );

    return svgEl("svg", {
      viewBox: "0 0 1024 1024",
      width: size,
      height: size,
      "aria-hidden": "true",
    }, defs, squircle, mark);
  }

  function createIcon(name) {
    const base = {
      width: 16, height: 16, viewBox: "0 0 16 16", fill: "none",
      stroke: "currentColor", "stroke-width": "1.5",
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
    };
    if (name === "terminal") {
      return svgEl("svg", base,
        svgEl("rect", { x: 1.75, y: 2.75, width: 12.5, height: 10.5, rx: 2.25 }),
        svgEl("path", { d: "M4.75 6.25L7 8.25L4.75 10.25" }),
        svgEl("path", { d: "M8.5 10.25H11.25" }),
      );
    }
    if (name === "sparkles") {
      return svgEl("svg", base,
        svgEl("path", { d: "M8 2.25L9.4 6.1L13.25 7.5L9.4 8.9L8 12.75L6.6 8.9L2.75 7.5L6.6 6.1L8 2.25Z" }),
      );
    }
    if (name === "devices") {
      return svgEl("svg", base,
        svgEl("rect", { x: 2, y: 2.75, width: 8.5, height: 10.5, rx: 1.75 }),
        svgEl("rect", { x: 9.5, y: 5.75, width: 4.5, height: 7.5, rx: 1.25, fill: "var(--al-bg)" }),
      );
    }
    if (name === "update") {
      return svgEl("svg", base,
        svgEl("path", { d: "M13 8A5 5 0 1 1 11.4 4.35" }),
        svgEl("path", { d: "M13 2.5V5.5H10" }),
      );
    }
    if (name === "check") {
      return svgEl("svg", { ...base, width: 14, height: 14, "stroke-width": 2 },
        svgEl("path", { d: "M3.25 8.5L6.5 11.75L12.75 4.5" }),
      );
    }
    if (name === "alert") {
      return svgEl("svg", { ...base, width: 15, height: 15, "stroke-width": 1.6 },
        svgEl("circle", { cx: 8, cy: 8, r: 6 }),
        svgEl("path", { d: "M8 5V8.5" }),
        svgEl("circle", { cx: 8, cy: 11.2, r: 0.6, fill: "currentColor", stroke: "none" }),
      );
    }
    if (name === "info") {
      return svgEl("svg", { ...base, width: 15, height: 15, "stroke-width": 1.6 },
        svgEl("circle", { cx: 8, cy: 8, r: 6 }),
        svgEl("path", { d: "M8 7.25V11" }),
        svgEl("circle", { cx: 8, cy: 4.9, r: 0.6, fill: "currentColor", stroke: "none" }),
      );
    }
    if (name === "copy") {
      return svgEl("svg", { ...base, width: 14, height: 14 },
        svgEl("rect", { x: 5.25, y: 5.25, width: 8.25, height: 8.25, rx: 1.75 }),
        svgEl("path", { d: "M10.75 5.25V3.5C10.75 2.8 10.2 2.25 9.5 2.25H3.5C2.8 2.25 2.25 2.8 2.25 3.5V9.5C2.25 10.2 2.8 10.75 3.5 10.75H5.25" }),
      );
    }
    if (name === "refresh") {
      return svgEl("svg", { ...base, width: 14, height: 14, "stroke-width": 1.6 },
        svgEl("path", { d: "M13 8A5 5 0 1 1 11.4 4.35" }),
        svgEl("path", { d: "M13 2.5V5.5H10" }),
      );
    }
    if (name === "plus") {
      return svgEl("svg", { ...base, width: 14, height: 14, "stroke-width": 1.75 },
        svgEl("path", { d: "M8 3.25V12.75M3.25 8H12.75" }),
      );
    }
    if (name === "link") {
      return svgEl("svg", { ...base, width: 15, height: 15 },
        svgEl("path", { d: "M6.5 9.5L9.5 6.5" }),
        svgEl("path", { d: "M7.25 4.75L8.75 3.25a2.65 2.65 0 0 1 3.75 3.75L11 8.5" }),
        svgEl("path", { d: "M8.75 11.25L7.25 12.75a2.65 2.65 0 0 1-3.75-3.75L5 7.5" }),
      );
    }
    return svgEl("svg", base);
  }

  function createAgentMark(agentId) {
    const src = Object.hasOwn(AGENT_LOGO_SRC, agentId) ? AGENT_LOGO_SRC[agentId] : null;
    if (src) {
      const classes = ["al-agent-mark"];
      if (MONO_AGENT_LOGOS.has(agentId)) classes.push("al-agent-mark--mono");
      if (LIGHT_TILE_AGENT_LOGOS.has(agentId)) classes.push("al-agent-mark--light-tile");
      const img = node("img", classes.join(" "));
      img.src = src;
      img.alt = "";
      img.width = 20;
      img.height = 20;
      img.decoding = "async";
      img.setAttribute("aria-hidden", "true");
      img.dataset.agentLogo = agentId;
      return img;
    }
    const fallback = createIcon("sparkles");
    fallback.setAttribute("class", "al-agent-mark");
    fallback.dataset.agentLogo = String(agentId || "unknown");
    return fallback;
  }

  function formatVersion(version) {
    if (!version) return "";
    return version.startsWith("v") ? version : `v${version}`;
  }

  function createController() {
    let host = null;
    let active = false;
    let overlayEl = null;
    let toastEl = null;
    let toastTimer = null;
    let cliLoadSeq = 0;
    let cliActionSeq = 0;
    let skillsLoadSeq = 0;
    let skillsInstallSeq = 0;
    let devicesLoadSeq = 0;

    const state = {
      mode: null, // null | 'onboarding' | 'settings'
      appVersion: "0.1.0",
      desktopSessionToken: "",
      obStep: 1, // 1..5
      obNavToken: 0,
      obSessionSeq: 0,
      obFinishing: false,
      obFinishError: null,
      settingsTab: "cli", // 'cli' | 'agents' | 'devices' | 'updates'

      // CLI state
      cliStatus: null,
      cliBusy: false,
      cliActionError: null,
      cliPermissionManualCmd: null,
      cliConfirmSwitch: false,
      cliPendingAction: null, // null | { kind: 'install' | 'repair' | 'switch' }

      // Agents / Skills state
      skillsSnapshot: null,
      skillsBusy: false,
      skillsSelected: new Set(),
      skillsManualPick: false,
      skillsForceOverwrite: false,
      skillsLastResult: null, // { installed: [], failed: [] }
      skillsShowAddDrawer: false,

      // Shared Device Presets state
      deviceData: null,
      devicesBusy: false,
      devicesError: null,
      obPresetSelection: NEW_PRESET_OPTION, // existing preset name or NEW_PRESET_OPTION
      obChosenPresetName: null,
      obPresetName: "",
      obOverwriteConflictName: null,
      obValidationError: null,
      obPresetDirty: false,
      obSetDefault: true,
      obTargetCatalog: new Map(),
      obSelectedTargetKeys: [],
      obSelectedWebWidths: [375, 1440],
      obCustomWidth: "",
      stDevicesMode: "list", // 'list' | 'edit'
      stEditingOriginalName: null, // null when creating new
      stEditName: "",
      stOverwriteConflictName: null,
      stEditTargetCatalog: new Map(),
      stEditSelectedTargetKeys: [],
      stEditWebWidths: [],
      stEditCustomWidth: "",
      stEditAppDefault: false,
      stEditWebDefault: false,
      stEditInitialAppDefault: false,
      stEditInitialWebDefault: false,
      stSelectedPresetName: "",

      // Start step (Step 5)
      promptVariant: "ui", // 'ui' | 'logic'
      copiedPrompt: false,
      copyPromptFailed: false,

      // Updater state
      updaterStatus: null,
    };

    const t = (key, values) => host.t(key, values);

    function skillHeaders(extra = {}) {
      const headers = { ...extra };
      if (state.desktopSessionToken) {
        headers["X-Alibai-Desktop-Token"] = state.desktopSessionToken;
      }
      return headers;
    }

    function showToast(text, tone = "pass") {
      if (!toastEl) {
        toastEl = node("div", "al-toast al-glass");
        toastEl.setAttribute("role", "status");
        toastEl.setAttribute("aria-live", "polite");
        document.body.append(toastEl);
      }
      toastEl.classList.toggle("al-toast--onboarding", state.mode === "onboarding");
      toastEl.replaceChildren(createIcon(tone === "fail" ? "alert" : "check"), node("span", "", text));
      toastEl.classList.add("al-toast--show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastEl?.classList.remove("al-toast--show");
      }, 2400);
    }

    async function copyToClipboard(text, toastLabel) {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        showToast(t("obCopyFailedToast"), "fail");
        return false;
      }
      try {
        await navigator.clipboard.writeText(text);
        showToast(toastLabel || t("obCopiedToast"), "pass");
        return true;
      } catch {
        showToast(t("obCopyFailedToast"), "fail");
        return false;
      }
    }

    function applyReduceTransparency(enabled) {
      document.documentElement.dataset.reduceTransparency = enabled ? "true" : "false";
    }

    async function loadCliStatus() {
      const seq = ++cliLoadSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      state.cliBusy = true;
      render();
      try {
        const nextStatus = await host.desktopInvoke("get_cli_status");
        if (seq !== cliLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.cliStatus = nextStatus;
        state.cliActionError = null;
        state.cliPermissionManualCmd = null;
        state.cliConfirmSwitch = false;
        state.cliPendingAction = null;
      } catch (err) {
        if (seq !== cliLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.cliActionError = String(err?.message ?? err);
      } finally {
        if (seq === cliLoadSeq && (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken))) {
          state.cliBusy = false;
          render();
        }
      }
    }

    async function runCliInstall(replaceExisting) {
      const seq = ++cliActionSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      const replacing = Boolean(replaceExisting);
      state.cliPendingAction = { kind: replacing ? "switch" : "install" };
      state.cliBusy = true;
      state.cliActionError = null;
      state.cliPermissionManualCmd = null;
      render();
      try {
        const res = await host.desktopInvoke("install_cli_command", { replaceExisting: replacing });
        if (seq !== cliActionSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        if (res?.status) state.cliStatus = res.status;
        if (res?.outcome === "installed" || res?.outcome === "already_installed") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          showToast(t("obCliToastInstalled", { path: res.status?.linkPath || "/usr/local/bin/alibai" }));
        } else if (res?.outcome === "switched") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          showToast(t("obCliToastSwitched"));
        } else if (res?.outcome === "repaired") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          showToast(t("obCliToastRepaired"));
        } else if (res?.outcome === "permission_denied") {
          state.cliPermissionManualCmd = res.manualCommand || res.status?.manualInstallCommand || DEFAULT_MANUAL_CLI_CMD;
        } else if (res?.outcome === "path_conflict") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
        } else if (res?.outcome === "failed" || res?.outcome === "sidecar_missing") {
          state.cliActionError = res.message || res.status?.error || "Failed to install CLI.";
        }
      } catch (err) {
        if (seq !== cliActionSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.cliActionError = String(err?.message ?? err);
      } finally {
        if (seq === cliActionSeq && (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken))) {
          state.cliBusy = false;
          render();
        }
      }
    }

    async function runCliRepair() {
      const seq = ++cliActionSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      state.cliPendingAction = { kind: "repair" };
      state.cliBusy = true;
      state.cliActionError = null;
      state.cliPermissionManualCmd = null;
      render();
      try {
        const res = await host.desktopInvoke("repair_cli_command");
        if (seq !== cliActionSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        if (res?.status) state.cliStatus = res.status;
        if (res?.outcome === "repaired" || res?.outcome === "installed") {
          state.cliPendingAction = null;
          showToast(t("obCliToastRepaired"));
        } else if (res?.outcome === "permission_denied") {
          state.cliPermissionManualCmd = res.manualCommand || res.status?.manualInstallCommand || DEFAULT_MANUAL_CLI_CMD;
        } else if (res?.outcome === "failed" || res?.outcome === "sidecar_missing") {
          state.cliActionError = res.message || res.status?.error || "Failed to repair CLI.";
        }
      } catch (err) {
        if (seq !== cliActionSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.cliActionError = String(err?.message ?? err);
      } finally {
        if (seq === cliActionSeq && (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken))) {
          state.cliBusy = false;
          render();
        }
      }
    }

    async function retryPendingCliAction() {
      const pending = state.cliPendingAction;
      if (pending?.kind === "repair") {
        await runCliRepair();
      } else if (pending?.kind === "switch") {
        await runCliInstall(true);
      } else {
        await runCliInstall(false);
      }
    }

    async function loadSkills(preserveSelection = false) {
      const seq = ++skillsLoadSeq;
      const navToken = state.obNavToken;
      const sessionSeq = state.obSessionSeq;
      const startMode = state.mode;
      state.skillsBusy = true;
      render();
      try {
        const res = await fetch("./api/skills", { cache: "no-store", headers: skillHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const snap = await res.json();
        if (
          seq !== skillsLoadSeq ||
          (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken || state.obSessionSeq !== sessionSeq))
        ) {
          return;
        }
        state.skillsSnapshot = snap;
        const hasPendingFailures = state.mode === "onboarding" && (state.skillsLastResult?.failed?.length ?? 0) > 0;
        if (!preserveSelection && !hasPendingFailures) {
          state.skillsSelected = new Set(
            snap.agents
              .filter((a) => (
                state.mode === "settings"
                  ? a.status === "outdated" && !a.usesSharedPathOnly
                  : a.detected && !a.supportsSharedSkills && a.status !== "custom" && a.status !== "error"
              ))
              .map((a) => a.id),
          );
        } else if (hasPendingFailures) {
          for (const item of state.skillsLastResult.failed) {
            if (item.agent !== SHARED_SKILL_ID) {
              state.skillsSelected.add(item.agent);
            }
          }
        }
      } catch {
        // Keep previous snapshot if unavailable.
      } finally {
        if (
          seq === skillsLoadSeq &&
          (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken && state.obSessionSeq === sessionSeq))
        ) {
          state.skillsBusy = false;
          render();
        }
      }
    }

    async function installSelectedSkills(agentIds, forceOverride) {
      const unique = [...new Set(agentIds)].filter(Boolean);
      if (!unique.length) return { ok: true, stale: false, installed: [], failed: [] };
      const seq = ++skillsInstallSeq;
      const navToken = state.obNavToken;
      const sessionSeq = state.obSessionSeq;
      const startMode = state.mode;
      const startStep = state.obStep;
      const isSameSession = () => (
        seq === skillsInstallSeq &&
        state.mode === startMode &&
        (startMode !== "onboarding" || state.obSessionSeq === sessionSeq)
      );
      const isSameStep = () => (
        isSameSession() &&
        (startMode !== "onboarding" || (state.obNavToken === navToken && state.obStep === startStep))
      );
      const applyInstallOutcome = (installed, failed, snapshot) => {
        if (snapshot) state.skillsSnapshot = snapshot;
        const prevInstalled = state.skillsLastResult?.installed ?? [];
        const prevFailed = state.skillsLastResult?.failed ?? [];
        const retriedSet = new Set(unique);
        const remainingFailed = prevFailed.filter((f) => !retriedSet.has(f.agent));
        const mergedFailed = [...remainingFailed, ...failed];
        const failedIds = new Set(mergedFailed.map((f) => f.agent));
        const mergedInstalled = [...new Set([
          ...prevInstalled.filter((id) => !failedIds.has(id)),
          ...installed.filter((id) => !failedIds.has(id)),
        ])];
        state.skillsLastResult = { installed: mergedInstalled, failed: mergedFailed };
        if (mergedFailed.length > 0) {
          const failedIndividualIds = mergedFailed.map((f) => f.agent).filter((id) => id !== SHARED_SKILL_ID);
          state.skillsSelected = new Set(failedIndividualIds);
          const agents = state.skillsSnapshot?.agents ?? [];
          if (failedIndividualIds.length > 0 && !agents.some((a) => a.detected)) {
            state.skillsManualPick = true;
          }
        } else {
          state.skillsSelected = new Set();
          state.skillsForceOverwrite = false;
          if (isSameStep() && installed.length > 0) {
            showToast(t("obAgentsToastInstalled", { count: installed.length }));
          }
        }
        return { installed: mergedInstalled, failed: mergedFailed };
      };
      state.skillsBusy = true;
      render();
      let installed = [];
      let failed = [];
      try {
        const res = await fetch("./api/skills/install", {
          method: "POST",
          headers: skillHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ agents: unique, force: Boolean(forceOverride ?? state.skillsForceOverwrite) }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        installed = Array.isArray(data.installed) ? data.installed : [];
        failed = Array.isArray(data.failed) ? data.failed : [];
        if (!isSameSession()) return { ok: failed.length === 0, stale: true, installed, failed };
        const merged = applyInstallOutcome(installed, failed, data.snapshot);
        return { ok: merged.failed.length === 0, stale: !isSameStep(), installed: merged.installed, failed: merged.failed };
      } catch (err) {
        failed = unique.map((id) => ({ agent: id, error: String(err?.message ?? err) }));
        if (!isSameSession()) return { ok: false, stale: true, installed: [], failed };
        const merged = applyInstallOutcome([], failed, null);
        return { ok: false, stale: !isSameStep(), installed: merged.installed, failed: merged.failed };
      } finally {
        if (isSameStep() || (isSameSession() && startMode === "onboarding" && state.obStep === 3)) {
          state.skillsBusy = false;
          render();
        }
      }
    }

    function mobileTargetsFromData() {
      const targets = state.deviceData?.targets ?? [];
      return targets.filter((d) => d.platform === "ios" || d.platform === "android");
    }

    function presetNamesFromData() {
      return Object.keys(state.deviceData?.presets ?? {});
    }

    function defaultForScreen(data, screen) {
      return data?.defaultPresets?.[screen] ?? data?.defaultPreset ?? null;
    }

    function defaultBadgeLabel(data, name) {
      const isAppDef = defaultForScreen(data, "app") === name;
      const isWebDef = defaultForScreen(data, "web") === name;
      if (isAppDef && isWebDef) return t("stDevicesDefaultBoth");
      if (isAppDef) return t("stDevicesDefaultApp");
      if (isWebDef) return t("stDevicesDefaultWeb");
      return null;
    }

    function targetKey(target) {
      return target.id
        ? `${target.platform}:id:${target.id}`
        : `${target.platform}:${target.formFactor}:${target.device}:${target.os}`;
    }

    function sanitizePresetTarget(d) {
      return {
        ...(d.id ? { id: d.id } : {}),
        platform: d.platform,
        formFactor: d.formFactor,
        device: d.device,
        os: d.os,
      };
    }

    function applyObPresetSelection(selection, data = state.deviceData) {
      state.obOverwriteConflictName = null;
      state.obValidationError = null;
      state.obPresetDirty = false;
      const presets = data?.presets ?? {};
      if (selection && selection !== NEW_PRESET_OPTION && Object.hasOwn(presets, selection)) {
        const preset = presets[selection];
        const savedTargets = (Array.isArray(preset.targets) ? preset.targets : []).map(sanitizePresetTarget);
        state.obPresetSelection = selection;
        state.obTargetCatalog = new Map(savedTargets.map((target) => [targetKey(target), target]));
        state.obSelectedTargetKeys = [...state.obTargetCatalog.keys()];
        state.obSelectedWebWidths = [...(preset.web?.widths ?? [])];
        state.obCustomWidth = "";
        return;
      }
      state.obPresetSelection = NEW_PRESET_OPTION;
      const mobiles = mobileTargetsFromData();
      const booted = mobiles.filter((d) => d.booted);
      const initial = (booted.length ? booted.slice(0, 2) : mobiles.slice(0, 1)).map(sanitizePresetTarget);
      state.obTargetCatalog = new Map(initial.map((target) => [targetKey(target), target]));
      state.obSelectedTargetKeys = [...state.obTargetCatalog.keys()];
      state.obSelectedWebWidths = [375, 1440];
      state.obPresetName = t("obDevicesDefaultPresetName");
      state.obSetDefault = true;
      state.obCustomWidth = "";
    }

    async function loadDevices(resetDraft = false) {
      const seq = ++devicesLoadSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      state.devicesBusy = true;
      state.devicesError = null;
      render();
      try {
        const res = await fetch("./api/devices", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== devicesLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.deviceData = data;
        const names = Object.keys(data?.presets ?? {});
        if (resetDraft) {
          if (names.length > 0) {
            const defName = defaultForScreen(data, "app") || defaultForScreen(data, "web") || names[0];
            const chosen = names.includes(defName) ? defName : names[0];
            state.stSelectedPresetName = chosen;
            applyObPresetSelection(chosen, data);
          } else {
            state.stSelectedPresetName = "";
            applyObPresetSelection(NEW_PRESET_OPTION, data);
          }
        }
      } catch (err) {
        if (seq !== devicesLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.devicesError = String(err?.message ?? err);
      } finally {
        if (seq === devicesLoadSeq && (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken))) {
          state.devicesBusy = false;
          render();
        }
      }
    }

    async function sendDeviceChange(payload) {
      const revision = state.deviceData?.revision;
      if (!revision) throw new Error("Missing preset revision.");
      const res = await fetch("./api/devices", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "If-Match": `"${revision}"`,
        },
        body: JSON.stringify(payload),
      });
      if (res.status === 409) {
        const refreshed = await res.json().catch(() => null);
        if (refreshed?.revision) {
          state.deviceData = {
            ...state.deviceData,
            presets: refreshed.presets ?? {},
            defaultPreset: refreshed.defaultPreset,
            defaultPresets: refreshed.defaultPresets,
            revision: refreshed.revision,
          };
        }
        const err = new Error("Preset config changed or name conflict.");
        err.status = 409;
        throw err;
      }
      if (!res.ok) {
        throw new Error((await res.text()) || `HTTP ${res.status}`);
      }
      const next = await res.json();
      state.deviceData = {
        ...state.deviceData,
        presets: next.presets ?? {},
        defaultPreset: next.defaultPreset,
        defaultPresets: next.defaultPresets,
        revision: next.revision,
      };
      return state.deviceData;
    }

    function buildEditorPresetPayload(selectedKeys, targetCatalog, webWidths) {
      const discoveredByKey = new Map(mobileTargetsFromData().map((d) => [targetKey(d), d]));
      const targets = [];
      const seen = new Set();
      for (const key of selectedKeys) {
        if (seen.has(key)) continue;
        const resolved = discoveredByKey.get(key) ?? targetCatalog.get(key);
        if (!resolved) continue;
        seen.add(key);
        targets.push(sanitizePresetTarget(resolved));
      }
      const widths = [...new Set(webWidths.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
      return {
        targets,
        ...(widths.length ? { web: { widths } } : {}),
      };
    }

    async function applyEditedPlatformDefaults(name, wantApp, wantWeb, initApp, initWeb) {
      if (wantApp === initApp && wantWeb === initWeb) return;
      const legacyDefault = state.deviceData?.defaultPreset;
      if (legacyDefault === name && (!wantApp || !wantWeb)) {
        const otherApp = state.deviceData?.defaultPresets?.app;
        const otherWeb = state.deviceData?.defaultPresets?.web;
        await sendDeviceChange({ action: "set-default", name: null });
        if (wantApp) {
          await sendDeviceChange({ action: "set-default", name, screen: "app" });
        } else if (otherApp && otherApp !== name) {
          await sendDeviceChange({ action: "set-default", name: otherApp, screen: "app" });
        }
        if (wantWeb) {
          await sendDeviceChange({ action: "set-default", name, screen: "web" });
        } else if (otherWeb && otherWeb !== name) {
          await sendDeviceChange({ action: "set-default", name: otherWeb, screen: "web" });
        }
        return;
      }
      if (wantApp !== initApp) {
        await sendDeviceChange({ action: "set-default", name: wantApp ? name : null, screen: "app" });
      }
      if (wantWeb !== initWeb) {
        await sendDeviceChange({ action: "set-default", name: wantWeb ? name : null, screen: "web" });
      }
    }

    async function loadUpdaterStatus() {
      try {
        state.updaterStatus = await host.desktopInvoke("get_updater_status");
      } catch {
        // Updater command unavailable in partial mock.
      }
      render();
    }

    async function triggerUpdateCheck() {
      try {
        state.updaterStatus = await host.desktopInvoke("check_for_updates");
      } catch (err) {
        state.updaterStatus = {
          ...(state.updaterStatus ?? {}),
          phase: "error",
          currentVersion: state.appVersion,
          error: String(err?.message ?? err),
        };
      }
      render();
    }

    async function triggerUpdateInstall() {
      try {
        state.updaterStatus = await host.desktopInvoke("install_available_update");
      } catch (err) {
        state.updaterStatus = {
          ...(state.updaterStatus ?? {}),
          phase: "error",
          currentVersion: state.appVersion,
          error: String(err?.message ?? err),
        };
      }
      render();
    }

    async function toggleAutoCheckUpdates() {
      const next = !(state.updaterStatus?.autoCheckEnabled ?? true);
      try {
        state.updaterStatus = await host.desktopInvoke("set_auto_check_updates", { enabled: next });
      } catch {
        // Ignore error and keep previous state.
      }
      render();
    }

    function resetOnboardingTransientState() {
      state.cliBusy = false;
      state.skillsBusy = false;
      state.devicesBusy = false;
      state.obFinishing = false;
      state.obFinishError = null;
    }

    async function goObStep(step) {
      const target = Math.max(1, Math.min(5, step));
      state.obNavToken++;
      resetOnboardingTransientState();
      if (target !== 2) state.cliPendingAction = null;
      if (target === 5) {
        state.copiedPrompt = false;
        state.copyPromptFailed = false;
      }
      state.obStep = target;
      render();
      if (target === 2) {
        await loadCliStatus();
      } else if (target === 3) {
        const hasPendingFailures = (state.skillsLastResult?.failed?.length ?? 0) > 0;
        if (!hasPendingFailures) {
          state.skillsLastResult = null;
        }
        await loadSkills(hasPendingFailures);
      } else if (target === 4) {
        await loadDevices(true);
      }
    }

    async function finishOnboarding({ completed, skipped }) {
      const navToken = state.obNavToken;
      state.obFinishing = true;
      state.obFinishError = null;
      render();
      try {
        const res = await host.desktopInvoke("set_onboarding_state", {
          completed: Boolean(completed),
          skipped: Boolean(skipped),
        });
        if (res && typeof res === "object" && res.ok === false) {
          throw new Error(res.error || res.message || t("obFinishSaveErrorDesc"));
        }
      } catch (err) {
        if (state.mode !== "onboarding" || state.obNavToken !== navToken) return;
        state.obFinishing = false;
        const msg = err && typeof err === "object" && "message" in err ? String(err.message || "") : String(err || "");
        state.obFinishError = msg.trim() || t("obFinishSaveErrorDesc");
        render();
        return;
      }
      if (state.mode !== "onboarding" || state.obNavToken !== navToken) return;
      state.obSessionSeq++;
      state.obNavToken++;
      state.skillsLastResult = null;
      state.skillsSelected = new Set();
      state.skillsManualPick = false;
      state.skillsForceOverwrite = false;
      resetOnboardingTransientState();
      state.mode = null;
      render();
      await host.refreshRuns();
    }

    async function openOnboarding() {
      state.obSessionSeq++;
      state.obNavToken++;
      resetOnboardingTransientState();
      state.mode = "onboarding";
      state.obStep = 1;
      state.copiedPrompt = false;
      state.copyPromptFailed = false;
      state.obChosenPresetName = null;
      state.obValidationError = null;
      state.obOverwriteConflictName = null;
      state.skillsLastResult = null;
      state.skillsSelected = new Set();
      state.skillsManualPick = false;
      state.skillsForceOverwrite = false;
      render();
    }

    async function openSettings(tab = "cli", triggerCheck = false) {
      state.obSessionSeq++;
      state.obNavToken++;
      resetOnboardingTransientState();
      state.mode = "settings";
      state.settingsTab = ["cli", "agents", "devices", "updates"].includes(tab) ? tab : "cli";
      state.skillsLastResult = null;
      state.skillsManualPick = false;
      state.skillsShowAddDrawer = false;
      state.stDevicesMode = "list";
      render();
      await Promise.all([
        loadCliStatus(),
        loadSkills(false),
        loadDevices(false),
        loadUpdaterStatus(),
      ]);
      if (triggerCheck) {
        await triggerUpdateCheck();
      }
    }

    function closeOverlay() {
      if (state.mode === "settings") {
        state.obSessionSeq++;
        state.obNavToken++;
        resetOnboardingTransientState();
        state.mode = null;
        render();
      }
    }

    // ------------------------------------------------------------------------
    // Shared UI builders
    // ------------------------------------------------------------------------

    function buildBanner(tone, iconName, title, desc, actions = []) {
      const iconWrap = node("span", `al-banner__icon al-banner__icon--${tone}`, createIcon(iconName));
      const body = node("div", "al-banner__body");
      if (title) body.append(node("p", "al-banner__title", title));
      if (desc) {
        const p = node("p", "al-banner__desc");
        if (typeof desc === "string") p.textContent = desc;
        else p.append(...(Array.isArray(desc) ? desc : [desc]));
        body.append(p);
      }
      if (actions.length) {
        const bar = node("div", "al-banner__actions", ...actions);
        body.append(bar);
      }
      return node("div", `al-banner al-banner--${tone}`, iconWrap, body);
    }

    function buildCodeCard(commandText, toastMsg) {
      const copyBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("copy"), t("obCopy"));
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => void copyToClipboard(commandText, toastMsg));
      return node("div", "al-code-card", node("code", "", commandText), copyBtn);
    }

    function buildSharedPresetNotice() {
      const strong = node("strong", "", `${t("obDevicesSharedNoticeLead")} `);
      return buildBanner("info", "info", null, [strong, document.createTextNode(t("obDevicesSharedNoticeBody"))]);
    }

    function buildBadge(tone, iconName, label) {
      return node("span", `al-badge al-badge--${tone}`, iconName ? createIcon(iconName) : null, label);
    }

    function cliStatusBadge(cli, hasPermError, hasActionError) {
      if (hasPermError) return buildBadge("fail", "alert", t("obCliStatusPermDenied"));
      if (hasActionError || cli?.status === "sidecar_missing") return buildBadge("fail", "alert", t("obCliStatusFailed"));
      if (!cli || cli.status === "not_installed") return buildBadge("skip", null, t("obCliStatusNotInstalled"));
      if (cli.status === "installed_bundled") return buildBadge("pass", "check", state.mode === "settings" ? t("obCliStatusConnected") : t("obCliStatusInstalled"));
      if (cli.status === "broken_symlink") return buildBadge("fail", "alert", t("obCliStatusBroken"));
      if (cli.status === "existing_npm") return buildBadge("accent", null, state.mode === "settings" ? t("obCliStatusNpmUsing") : t("obCliStatusNpm"));
      return buildBadge("accent", null, t("obCliStatusOther"));
    }

    function buildLegacyImportBanner() {
      const cmd = "alibai runs import";
      const copyBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("copy"), t("obCliLegacyCopy"));
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => void copyToClipboard(cmd));
      return buildBanner("info", "info", t("obCliLegacyTitle"), t("obCliLegacyDesc"), [copyBtn]);
    }

    function renderCliSection(inSettings) {
      const cli = state.cliStatus;
      const status = cli?.status ?? "not_installed";
      const hasPerm = Boolean(state.cliPermissionManualCmd);
      const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";
      const badge = cliStatusBadge(cli, hasPerm, hasFail);
      const parts = [];

      if (hasPerm) {
        const permActions = [];
        if (inSettings) {
          const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRetry"));
          retryBtn.type = "button";
          retryBtn.disabled = state.cliBusy;
          retryBtn.addEventListener("click", () => void retryPendingCliAction());
          permActions.push(retryBtn);
        }
        parts.push(buildBanner(
          "fail",
          "alert",
          t("obCliPermTitle"),
          t("obCliPermDesc", { path: cli?.linkPath || "/usr/local/bin/alibai" }),
          permActions,
        ));
        parts.push(buildCodeCard(state.cliPermissionManualCmd));
      } else if (hasFail) {
        const failActions = [];
        if (inSettings) {
          const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRetry"));
          retryBtn.type = "button";
          retryBtn.disabled = state.cliBusy;
          retryBtn.addEventListener("click", () => void retryPendingCliAction());
          failActions.push(retryBtn);
        }
        parts.push(buildBanner(
          "fail",
          "alert",
          t("obCliFailTitle"),
          t("obCliFailDesc"),
          failActions,
        ));
      } else if (status === "installed_bundled") {
        if (!inSettings) {
          parts.push(buildBanner("pass", "check", t("obCliInstalledTitle"), t("obCliInstalledDesc")));
        }
        if (cli?.shadowedPath) {
          parts.push(buildBanner("info", "info", null, t("obCliShadowedNote", { path: cli.shadowedPath })));
        }
      } else if (status === "broken_symlink") {
        const actions = [];
        if (inSettings) {
          const repairBtn = node("button", "al-btn al-btn--prominent", createIcon("link"), t("obCliRepairCta"));
          repairBtn.type = "button";
          repairBtn.disabled = state.cliBusy;
          repairBtn.addEventListener("click", () => void runCliRepair());
          actions.push(repairBtn);
        }
        parts.push(buildBanner("fail", "alert", t("obCliBrokenTitle"), t("obCliBrokenDesc"), actions));
      } else if (status === "existing_npm" || status === "existing_other") {
        const actions = [];
        const npmCmd = cli.npmUninstallCommand || "npm uninstall -g alibai";
        if (cli.pathConflict || !cli.canReplaceDirectly) {
          const copyBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("copy"), t("obCliCopyNpmUninstall"));
          copyBtn.type = "button";
          copyBtn.addEventListener("click", () => void copyToClipboard(npmCmd));
          const recheckBtn = node("button", "al-btn al-btn--sm", createIcon("refresh"), t("obRecheck"));
          recheckBtn.type = "button";
          recheckBtn.disabled = state.cliBusy;
          recheckBtn.addEventListener("click", () => void loadCliStatus());
          actions.push(copyBtn, recheckBtn);
          if (!inSettings) {
            const keepBtn = node("button", "al-btn al-btn--sm", t("obCliKeepNpm"));
            keepBtn.type = "button";
            keepBtn.addEventListener("click", () => void goObStep(3));
            actions.push(keepBtn);
          }
          parts.push(buildBanner(
            "info",
            "info",
            t("obCliNpmTitle"),
            t("obCliPathConflictDesc", { path: cli.existingPath || cli.linkPath, target: "/usr/local/bin/alibai" }),
            actions,
          ));
          parts.push(buildCodeCard(npmCmd));
        } else {
          if (state.cliConfirmSwitch) {
            const confirmBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obCliSwitchConfirm"));
            confirmBtn.type = "button";
            confirmBtn.disabled = state.cliBusy;
            confirmBtn.addEventListener("click", () => void runCliInstall(true));
            const cancelBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("stDevicesCancel"));
            cancelBtn.type = "button";
            cancelBtn.addEventListener("click", () => { state.cliConfirmSwitch = false; render(); });
            actions.push(confirmBtn, cancelBtn);
            parts.push(buildBanner(
              "info",
              "info",
              t("obCliNpmTitle"),
              t("obCliSwitchConfirmHint", { path: cli.existingPath || cli.linkPath }),
              actions,
            ));
          } else {
            if (inSettings) {
              const switchBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obCliSwitchCta"));
              switchBtn.type = "button";
              switchBtn.disabled = state.cliBusy;
              switchBtn.addEventListener("click", () => { state.cliConfirmSwitch = true; render(); });
              actions.push(switchBtn);
            }
            const copyBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("copy"), t("obCliCopyNpmUninstall"));
            copyBtn.type = "button";
            copyBtn.addEventListener("click", () => void copyToClipboard(npmCmd));
            actions.push(copyBtn);
            if (!inSettings) {
              const keepBtn = node("button", "al-btn al-btn--sm", t("obCliKeepNpm"));
              keepBtn.type = "button";
              keepBtn.addEventListener("click", () => void goObStep(3));
              actions.push(keepBtn);
            }
            parts.push(buildBanner("info", "info", t("obCliNpmTitle"), t("obCliNpmDesc"), actions));
          }
        }
        if (cli.isLegacyOutdated) {
          parts.push(buildLegacyImportBanner());
        }
      }

      // Details grouped card
      const group = node("div", "al-group");
      if (inSettings) {
        group.append(
          node("div", "al-row",
            node("div", "al-row__main",
              node("div", "al-row__title", t("stCliCommandTitle")),
              node("div", "al-row__sub", t("stCliCommandSub")),
            ),
            node("div", "al-row__end", badge),
          ),
          node("div", "al-row al-row--kv",
            node("div", "al-row__main", node("span", "al-kv-label", t("obCliPathRow"))),
            node("div", "al-row__end", node("span", "al-kv-val", cli?.linkPath || "/usr/local/bin/alibai")),
          ),
          node("div", "al-row al-row--kv",
            node("div", "al-row__main", node("span", "al-kv-label", t("obCliTargetRow"))),
            node("div", "al-row__end", node("span", "al-kv-val", cli?.targetPath || cli?.bundledPath || "—")),
          ),
        );
        if (cli?.existingVersion) {
          group.append(
            node("div", "al-row al-row--kv",
              node("div", "al-row__main", node("span", "al-kv-label", t("obCliExistingRow"))),
              node("div", "al-row__end", node("span", "al-tag", formatVersion(cli.existingVersion))),
            ),
          );
        }
        group.append(
          node("div", "al-row al-row--kv",
            node("div", "al-row__main", node("span", "al-kv-label", t("obCliBundledRow"))),
            node("div", "al-row__end", node("span", "al-tag", formatVersion(cli?.bundledVersion || "0.10.0"))),
          ),
        );
        parts.push(node("div", "",
          node("div", "al-group-header", node("p", "al-group-title", t("stCliStateGroup"))),
          group,
        ));
      } else {
        if (status === "existing_npm" || status === "existing_other") {
          group.append(
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("obCliExistingRow")),
                node("div", "al-row__sub",
                  node("span", "al-inline-code", cli.existingPath || cli.linkPath),
                  cli.targetPath ? document.createTextNode(` → ${cli.targetPath}`) : null,
                ),
              ),
              node("div", "al-row__end", node("span", "al-tag", formatVersion(cli.existingVersion) || "npm")),
            ),
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("obCliBundledTargetRow")),
                node("div", "al-row__sub", node("span", "al-inline-code", cli.bundledPath || "alibai-sidecar")),
              ),
              node("div", "al-row__end", buildBadge("pass", null, t("obCliLatestTag", { version: formatVersion(cli.bundledVersion || "0.10.0") }))),
            ),
          );
        } else if (hasFail) {
          group.append(
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("obCliErrorDetailRow")),
                node("div", "al-row__sub", node("span", "al-inline-code", state.cliActionError || cli?.error || "Sidecar unavailable")),
              ),
              node("div", "al-row__end", badge),
            ),
          );
        } else {
          group.append(
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("obCliPathRow")),
                node("div", "al-row__sub",
                  node("span", "al-inline-code", cli?.linkPath || "/usr/local/bin/alibai"),
                  cli?.targetPath ? document.createTextNode(` → ${cli.targetPath}`) : null,
                ),
              ),
              node("div", "al-row__end", badge),
            ),
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("obCliBundledRow")),
                node("div", "al-row__sub", status === "installed_bundled" ? t("obCliInstalledSub") : t("obCliBundledSub")),
              ),
              node("div", "al-row__end", node("span", "al-tag", formatVersion(cli?.bundledVersion || "0.10.0"))),
            ),
          );
        }
        parts.push(group);
      }

      return parts;
    }

    // ------------------------------------------------------------------------
    // Onboarding renderer (Steps 1–5 centered card layout)
    // ------------------------------------------------------------------------

    function formatDeviceKindSubtitle(dev, offline = false) {
      let platformKind;
      if (dev.platform === "ios") {
        platformKind = t("obDevicesIosSimulator");
      } else if (dev.kind === "android-device") {
        platformKind = t("obDevicesAndroidDevice");
      } else {
        platformKind = t("obDevicesAndroidEmulator");
      }
      const parts = [platformKind];
      if (dev.os) parts.push(dev.os);
      if (offline) parts.push(t("stDevicesOfflineBadge"));
      else if (dev.booted) parts.push(t("obDevicesBooted"));
      return parts.join(" · ");
    }

    function renderOnboardingCliBanners() {
      const cli = state.cliStatus;
      const status = cli?.status ?? "not_installed";
      const hasPerm = Boolean(state.cliPermissionManualCmd);
      const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";
      const parts = [];

      if (hasPerm) {
        const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRetry"));
        retryBtn.type = "button";
        retryBtn.disabled = state.cliBusy;
        retryBtn.addEventListener("click", () => void retryPendingCliAction());
        parts.push(buildBanner(
          "fail",
          "alert",
          t("obCliPermTitle"),
          t("obCliPermDesc", { path: cli?.linkPath || "/usr/local/bin/alibai" }),
          [retryBtn],
        ));
        parts.push(buildCodeCard(state.cliPermissionManualCmd));
      } else if (hasFail) {
        const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRetry"));
        retryBtn.type = "button";
        retryBtn.disabled = state.cliBusy;
        retryBtn.addEventListener("click", () => void retryPendingCliAction());
        parts.push(buildBanner(
          "fail",
          "alert",
          t("obCliFailTitle"),
          state.cliActionError || cli?.error || t("obCliFailDesc"),
          [retryBtn],
        ));
      } else if (status === "installed_bundled") {
        if (cli?.shadowedPath) {
          parts.push(buildBanner("info", "info", null, t("obCliShadowedNote", { path: cli.shadowedPath })));
        }
      } else if (status === "broken_symlink") {
        parts.push(buildBanner("fail", "alert", t("obCliBrokenTitle"), t("obCliBrokenDesc")));
      } else if (status === "existing_npm" || status === "existing_other") {
        const npmCmd = cli.npmUninstallCommand || "npm uninstall -g alibai";
        if (cli.pathConflict || !cli.canReplaceDirectly) {
          const copyBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("copy"), t("obCliCopyNpmUninstall"));
          copyBtn.type = "button";
          copyBtn.addEventListener("click", () => void copyToClipboard(npmCmd));
          const recheckBtn = node("button", "al-btn al-btn--sm", createIcon("refresh"), t("obRecheck"));
          recheckBtn.type = "button";
          recheckBtn.disabled = state.cliBusy;
          recheckBtn.addEventListener("click", () => void loadCliStatus());
          const keepBtn = node("button", "al-btn al-btn--sm", t("obCliKeepNpm"));
          keepBtn.type = "button";
          keepBtn.addEventListener("click", () => void goObStep(3));
          parts.push(buildBanner(
            "info",
            "info",
            t("obCliNpmTitle"),
            t("obCliPathConflictDesc", { path: cli.existingPath || cli.linkPath, target: "/usr/local/bin/alibai" }),
            [copyBtn, recheckBtn, keepBtn],
          ));
          parts.push(buildCodeCard(npmCmd));
        } else if (state.cliConfirmSwitch) {
          const confirmBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obCliSwitchConfirm"));
          confirmBtn.type = "button";
          confirmBtn.disabled = state.cliBusy;
          confirmBtn.addEventListener("click", () => void runCliInstall(true));
          const cancelBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("stDevicesCancel"));
          cancelBtn.type = "button";
          cancelBtn.addEventListener("click", () => { state.cliConfirmSwitch = false; render(); });
          parts.push(buildBanner(
            "info",
            "info",
            t("obCliNpmTitle"),
            t("obCliSwitchConfirmHint", { path: cli.existingPath || cli.linkPath }),
            [confirmBtn, cancelBtn],
          ));
        } else {
          const copyBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("copy"), t("obCliCopyNpmUninstall"));
          copyBtn.type = "button";
          copyBtn.addEventListener("click", () => void copyToClipboard(npmCmd));
          const keepBtn = node("button", "al-btn al-btn--sm", t("obCliKeepNpm"));
          keepBtn.type = "button";
          keepBtn.addEventListener("click", () => void goObStep(3));
          parts.push(buildBanner("info", "info", t("obCliNpmTitle"), t("obCliNpmDesc"), [copyBtn, keepBtn]));
        }
        if (cli.isLegacyOutdated) {
          parts.push(buildLegacyImportBanner());
        }
      }

      return parts;
    }

    function renderOnboarding() {
      const stepLabels = [
        t("obStepWelcome"),
        t("obStepCli"),
        t("obStepAgents"),
        t("obStepDevices"),
        t("obStepFirstRun"),
      ];

      const card = node("section", "ob-card");
      card.dataset.step = String(state.obStep);
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-label", t("obWindowTitle"));

      // Steps 2-5 progress indicator (NO progress indicator on Step 1)
      if (state.obStep >= 2) {
        const lines = node("div", "ob-progress-lines");
        stepLabels.forEach((label, idx) => {
          const stepNum = idx + 1;
          const seg = node("button", "ob-progress-seg");
          seg.type = "button";
          seg.dataset.stepJump = String(stepNum);
          seg.setAttribute("aria-label", `${stepNum} / 5 · ${label}`);
          if (stepNum < state.obStep) seg.setAttribute("data-past", "");
          if (stepNum === state.obStep) seg.setAttribute("aria-current", "step");
          seg.addEventListener("click", () => void goObStep(stepNum));
          lines.append(seg);
        });
        const progressNav = node("nav", "ob-progress",
          lines,
          node("span", "ob-progress-number", `${state.obStep} / 5`),
        );
        progressNav.setAttribute("aria-label", t("obStepNavLabel"));
        card.append(progressNav);
      }

      const content = node("div", "ob-step-content");
      const stage = node("main", "ob-stage", content);
      const footer = node("footer", "ob-card-footer");
      const footerRight = node("div", "ob-card-footer__right");

      const makePrimaryNextBtn = (label, onClick, disabled = false) => {
        const btn = node("button", "ob-btn ob-btn--primary",
          node("span", "", label),
          (() => {
            const arrow = node("span", "ob-arrow", "→");
            arrow.setAttribute("aria-hidden", "true");
            return arrow;
          })(),
        );
        btn.type = "button";
        btn.disabled = Boolean(disabled);
        btn.addEventListener("click", onClick);
        return btn;
      };

      const makeBackBtn = (targetStep) => {
        const btn = node("button", "ob-btn ob-btn--quiet", `‹ ${t("obBack")}`);
        btn.type = "button";
        btn.dataset.obNav = "back";
        btn.addEventListener("click", () => void goObStep(targetStep));
        return btn;
      };

      // ── Step 1: Welcome (centered card, Proof app icon, restored welcome copy, NO progress bar) ──
      if (state.obStep === 1) {
        const mark = createAppIcon(69);
        mark.setAttribute("class", "ob-welcome-mark");
        content.append(
          node("div", "ob-step-heading",
            mark,
            node("h1", "", t("obWelcomeTitle")),
            node("p", "", t("obWelcomeSub")),
          ),
        );

        if (state.obFinishError) {
          const errBanner = buildBanner("fail", "alert", t("obFinishSaveErrorTitle"), state.obFinishError);
          errBanner.setAttribute("role", "alert");
          content.append(errBanner);
        }

        const skipBtn = node("button", "ob-btn ob-btn--quiet", t("obLaterInSettings"));
        skipBtn.type = "button";
        skipBtn.disabled = state.obFinishing;
        skipBtn.dataset.obNav = "skip";
        skipBtn.addEventListener("click", () => void finishOnboarding({ completed: false, skipped: true }));
        footer.append(skipBtn);

        const startBtn = makePrimaryNextBtn(t("obStart"), () => void goObStep(2), state.obFinishing);
        startBtn.dataset.obNav = "next";
        footerRight.append(startBtn);
      }

      // ── Step 2: CLI Setup ──
      else if (state.obStep === 2) {
        const cli = state.cliStatus;
        const status = cli?.status ?? "not_installed";
        const hasPerm = Boolean(state.cliPermissionManualCmd);
        const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";

        const descParts = t("obCliDesc").split("alibai");
        const descP = node("p", "");
        descParts.forEach((part, idx) => {
          if (part) descP.append(document.createTextNode(part));
          if (idx < descParts.length - 1) descP.append(node("code", "al-inline-code", "alibai"));
        });

        content.append(
          node("div", "ob-step-heading",
            node("h1", "", t("obCliTitle")),
            descP,
          ),
        );

        let statusText;
        if (hasPerm) statusText = t("obCliStatusPermDenied");
        else if (hasFail) statusText = t("obCliStatusFailed");
        else if (status === "installed_bundled") statusText = t("obCliStatusConnected");
        else if (status === "broken_symlink") statusText = t("obCliStatusBroken");
        else if (status === "existing_npm") statusText = t("obCliStatusNpm");
        else if (status === "existing_other") statusText = t("obCliStatusOther");
        else statusText = t("obCliStatusNotInstalled");

        let cliActionBtn = null;
        if (hasPerm || hasFail) {
          cliActionBtn = node("button", "ob-btn", createIcon("refresh"), t("obRetry"));
          cliActionBtn.type = "button";
          cliActionBtn.disabled = state.cliBusy;
          cliActionBtn.dataset.obCliAction = "retry";
          cliActionBtn.addEventListener("click", () => void retryPendingCliAction());
        } else if (status === "installed_bundled") {
          cliActionBtn = node("button", "ob-btn", t("obCliInstalledCta"));
          cliActionBtn.type = "button";
          cliActionBtn.disabled = true;
          cliActionBtn.dataset.obCliAction = "installed";
        } else if (status === "broken_symlink") {
          cliActionBtn = node("button", "ob-btn", createIcon("link"), t("obCliRepairCta"));
          cliActionBtn.type = "button";
          cliActionBtn.disabled = state.cliBusy;
          cliActionBtn.dataset.obCliAction = "repair";
          cliActionBtn.addEventListener("click", () => void runCliRepair());
        } else if (status === "existing_npm" || status === "existing_other") {
          if (cli.pathConflict || !cli.canReplaceDirectly) {
            cliActionBtn = node("button", "ob-btn", createIcon("refresh"), t("obRecheck"));
            cliActionBtn.type = "button";
            cliActionBtn.disabled = state.cliBusy;
            cliActionBtn.dataset.obCliAction = "recheck";
            cliActionBtn.addEventListener("click", () => void loadCliStatus());
          } else if (!state.cliConfirmSwitch) {
            cliActionBtn = node("button", "ob-btn", t("obCliSwitchCta"));
            cliActionBtn.type = "button";
            cliActionBtn.disabled = state.cliBusy;
            cliActionBtn.dataset.obCliAction = "switch";
            cliActionBtn.addEventListener("click", () => { state.cliConfirmSwitch = true; render(); });
          }
        } else {
          cliActionBtn = node("button", "ob-btn", t("obCliInstallCta"));
          cliActionBtn.type = "button";
          cliActionBtn.disabled = state.cliBusy;
          cliActionBtn.dataset.obCliAction = "install";
          cliActionBtn.addEventListener("click", () => void runCliInstall(false));
        }

        const linkPathDisplay = cli?.existingPath || cli?.linkPath || "/usr/local/bin/alibai";
        const versionTag = formatVersion(cli?.bundledVersion || "0.10.0");
        const cliRows = node("div", "ob-rows",
          node("div", "ob-row",
            node("div", "ob-row__info",
              node("span", "ob-row__name", "Alibai CLI"),
              node("span", "ob-row__sub", `${statusText} · ${linkPathDisplay} (${versionTag})`),
            ),
            cliActionBtn ? node("div", "ob-row__end", cliActionBtn) : null,
          ),
        );
        content.append(cliRows, ...renderOnboardingCliBanners());

        footerRight.append(makeBackBtn(1));
        const nextBtn = makePrimaryNextBtn(t("obNext"), () => void goObStep(3), state.cliBusy);
        nextBtn.dataset.obNav = "next";
        footerRight.append(nextBtn);
      }

      // ── Step 3: Connect Agents (mandatory shared path + 16 individual agents with official local logos) ──
      else if (state.obStep === 3) {
        const agents = state.skillsSnapshot?.agents ?? [];
        const shared = state.skillsSnapshot?.shared ?? null;
        const detected = agents.filter((a) => a.detected);
        const undetected = agents.filter((a) => !a.detected);
        const failedMap = new Map((state.skillsLastResult?.failed ?? []).map((f) => [f.agent, f.error]));
        const installedCount = state.skillsLastResult?.installed?.length ?? 0;
        const failedCount = failedMap.size;
        const sharedFailed = failedMap.has(SHARED_SKILL_ID);
        const hasIndividualFailure = [...failedMap.keys()].some((id) => id !== SHARED_SKILL_ID);
        const allInstalled = (shared?.status === "up_to_date" || agents.some((a) => a.status === "up_to_date")) &&
          failedCount === 0 && state.skillsLastResult && installedCount > 0;
        const isEmpty = detected.length === 0 && !state.skillsManualPick && !hasIndividualFailure;

        content.append(
          node("div", "ob-step-heading",
            node("h1", "", t("obAgentsTitle")),
            node("p", "", t("obAgentsDesc")),
          ),
        );

        if (failedCount > 0) {
          const retryAllBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obAgentsRetryFailed", { count: failedCount }));
          retryAllBtn.type = "button";
          retryAllBtn.disabled = state.skillsBusy;
          retryAllBtn.addEventListener("click", () => void installSelectedSkills([...failedMap.keys()]));
          content.append(buildBanner(
            "fail",
            "alert",
            t("obAgentsPartialTitle", { installed: installedCount, failed: failedCount }),
            t("obAgentsPartialDesc"),
            [retryAllBtn],
          ));
        } else if (allInstalled) {
          content.append(buildBanner("pass", "check", t("obAgentsDoneTitle"), t("obAgentsDoneDesc")));
        }

        // Mandatory shared skill path row (always checked & disabled; never toggled by Select All)
        const sharedErr = failedMap.get(SHARED_SKILL_ID) || shared?.error || null;
        let sharedStatusNode;
        if (sharedErr || shared?.status === "error") sharedStatusNode = buildBadge("fail", "alert", t("obAgentsStatusFailed"));
        else if (shared?.status === "up_to_date") sharedStatusNode = buildBadge("pass", "check", t("obAgentsStatusInstalled"));
        else if (shared?.status === "outdated") sharedStatusNode = buildBadge("accent", null, t("obAgentsStatusOutdated"));
        else if (shared?.status === "custom") sharedStatusNode = buildBadge("fail", "alert", t("obAgentsStatusCustom"));
        else sharedStatusNode = buildBadge("accent", null, t("obAgentsSharedDefaultBadge"));

        const sharedCb = node("input", "al-check");
        sharedCb.type = "checkbox";
        sharedCb.checked = true;
        sharedCb.disabled = true;
        sharedCb.dataset.sharedSkill = "true";
        sharedCb.setAttribute("aria-label", t("obAgentsSharedTitle"));

        const sharedInfo = node("span", "ob-row__info",
          node("span", "ob-row__name",
            node("span", "ob-shared-icon", createIcon("sparkles")),
            node("span", "", t("obAgentsSharedTitle")),
          ),
          node("span", "ob-row__sub", shared?.displayPath || "~/.agents/skills"),
          sharedErr
            ? node("span", "al-row__error", sharedErr)
            : shared?.status === "custom"
              ? node("span", "ob-row__sub", t("obAgentsCustomHint"))
              : null,
        );
        const sharedEnd = node("div", "ob-row__end", sharedStatusNode);
        if (sharedErr) {
          const retryShared = node("button", "al-btn al-btn--outline al-btn--sm", t("obRetry"));
          retryShared.type = "button";
          retryShared.disabled = state.skillsBusy;
          retryShared.dataset.retryAgent = SHARED_SKILL_ID;
          retryShared.addEventListener("click", () => void installSelectedSkills([SHARED_SKILL_ID]));
          sharedEnd.append(retryShared);
        }
        const sharedRow = node("div", "ob-row ob-row--shared",
          node("label", "ob-row__label", sharedCb, sharedInfo),
          sharedEnd,
        );
        sharedRow.dataset.sharedSkillRow = "true";
        content.append(sharedRow);

        const formatAgentSubtext = (agent) => {
          if (agent.usesSharedPathOnly) return t("obAgentsSharedCoveredOnly");
          if (agent.supportsSharedSkills) {
            return agent.id === "kiro"
              ? t("obAgentsSharedSupportedKiroSub", { path: agent.displayPath })
              : t("obAgentsSharedSupportedSub", { path: agent.displayPath });
          }
          return t("obAgentsDedicatedSub", { path: agent.displayPath });
        };

        if (isEmpty) {
          const redetectBtn = node("button", "al-btn al-btn--prominent", createIcon("refresh"), t("obAgentsRedetect"));
          redetectBtn.type = "button";
          redetectBtn.disabled = state.skillsBusy;
          redetectBtn.addEventListener("click", async () => {
            await loadSkills(false);
            const count = (state.skillsSnapshot?.agents ?? []).filter((a) => a.detected).length;
            showToast(t("obAgentsToastRedetected", { count }));
          });
          const manualBtn = node("button", "al-btn al-btn--outline", t("obAgentsManualPick"));
          manualBtn.type = "button";
          manualBtn.addEventListener("click", () => {
            state.skillsManualPick = true;
            state.skillsSelected = new Set(["claude"]);
            render();
          });
          content.append(
            node("div", "al-empty-box",
              node("div", "al-empty-box__icon", createIcon("sparkles")),
              node("h2", "al-empty-box__title", t("obAgentsEmptyTitle")),
              node("p", "al-empty-box__desc", t("obAgentsEmptyDesc")),
              node("div", "al-inline-actions", redetectBtn, manualBtn),
            ),
          );
        } else {
          const renderAgentRow = (agent) => {
            const checked = state.skillsSelected.has(agent.id);
            const rowErr = failedMap.get(agent.id) || agent.error;

            let statusNode;
            if (rowErr || agent.status === "error") statusNode = buildBadge("fail", "alert", t("obAgentsStatusFailed"));
            else if (agent.status === "up_to_date") statusNode = buildBadge("pass", "check", t("obAgentsStatusInstalled"));
            else if (agent.status === "outdated") statusNode = buildBadge("accent", null, t("obAgentsStatusOutdated"));
            else if (agent.status === "custom") statusNode = buildBadge("fail", "alert", t("obAgentsStatusCustom"));
            else if (!agent.detected) statusNode = node("span", "ob-row__status", t("obAgentsStatusNotDetected"));
            else statusNode = node("span", "ob-row__status", t("obAgentsStatusDetected"));

            const checkbox = node("input", "al-check");
            checkbox.type = "checkbox";
            checkbox.checked = checked;
            checkbox.dataset.agentId = agent.id;
            checkbox.setAttribute("aria-label", agent.name);
            checkbox.addEventListener("change", () => {
              if (checkbox.checked) state.skillsSelected.add(agent.id);
              else state.skillsSelected.delete(agent.id);
              render();
            });

            const info = node("span", "ob-row__info",
              node("span", "ob-row__name", createAgentMark(agent.id), node("span", "", agent.name)),
              rowErr
                ? node("span", "al-row__error", rowErr)
                : agent.status === "custom"
                  ? node("span", "ob-row__sub", t("obAgentsCustomHint"))
                  : node("span", "ob-row__sub", formatAgentSubtext(agent)),
            );

            const label = node("label", "ob-row__label", checkbox, info);
            const end = node("div", "ob-row__end", statusNode);
            if (rowErr) {
              const retryOne = node("button", "al-btn al-btn--outline al-btn--sm", t("obRetry"));
              retryOne.type = "button";
              retryOne.disabled = state.skillsBusy;
              retryOne.dataset.retryAgent = agent.id;
              retryOne.addEventListener("click", () => void installSelectedSkills([agent.id]));
              end.append(retryOne);
            }

            return node("div", "ob-row ob-row--selectable", label, end);
          };

          const showAllInPrimary = state.skillsManualPick && detected.length === 0;
          const primaryList = showAllInPrimary ? agents : detected;
          const checkedPrimaryCount = primaryList.filter((a) => state.skillsSelected.has(a.id)).length;
          const allPrimaryChecked = primaryList.length > 0 && checkedPrimaryCount === primaryList.length;

          const selectAllCb = node("input", "al-check");
          selectAllCb.type = "checkbox";
          selectAllCb.checked = allPrimaryChecked;
          selectAllCb.indeterminate = checkedPrimaryCount > 0 && checkedPrimaryCount < primaryList.length;
          selectAllCb.dataset.obSelectAllAgents = "true";
          selectAllCb.addEventListener("change", () => {
            if (selectAllCb.checked) primaryList.forEach((a) => state.skillsSelected.add(a.id));
            else primaryList.forEach((a) => state.skillsSelected.delete(a.id));
            render();
          });

          const redetectBtn = node("button", "ob-legend-action", createIcon("refresh"), t("obAgentsRedetect"));
          redetectBtn.type = "button";
          redetectBtn.disabled = state.skillsBusy;
          redetectBtn.addEventListener("click", async () => {
            state.skillsLastResult = null;
            await loadSkills(false);
            const count = (state.skillsSnapshot?.agents ?? []).filter((a) => a.detected).length;
            showToast(t("obAgentsToastRedetected", { count }));
          });

          const rows = node("div", "ob-rows",
            node("div", "ob-row",
              node("label", "ob-row__label", selectAllCb, node("span", "", t("obAgentsSelectAllDetected"))),
              node("div", "ob-row__end", redetectBtn),
            ),
            ...primaryList.map(renderAgentRow),
          );
          content.append(rows);

          if (!showAllInPrimary && undetected.length > 0) {
            content.append(
              node("p", "ob-section-label", t("obAgentsUndetectedGroup")),
              node("div", "ob-rows", ...undetected.map(renderAgentRow)),
            );
          }
        }

        const hasSelectedCustom = shared?.status === "custom" ||
          agents.some((a) => (state.skillsSelected.has(a.id) || failedMap.has(a.id)) && a.status === "custom");
        if (hasSelectedCustom) {
          const forceCheck = node("input", "al-check");
          forceCheck.type = "checkbox";
          forceCheck.checked = state.skillsForceOverwrite;
          forceCheck.addEventListener("change", () => {
            state.skillsForceOverwrite = forceCheck.checked;
            render();
          });
          content.append(
            node("div", "ob-rows",
              node("div", "ob-row ob-row--selectable",
                node("label", "ob-row__label", forceCheck, node("span", "ob-row__name", t("obAgentsForceOverwrite"))),
              ),
            ),
          );
        }

        const handleStep3Next = async () => {
          if (failedCount > 0 && !sharedFailed) {
            await goObStep(4);
            return;
          }
          const pending = [];
          const sharedNeedsInstall = shared ? shared.status !== "up_to_date" : true;
          if (sharedNeedsInstall) {
            pending.push(SHARED_SKILL_ID);
          }
          for (const id of state.skillsSelected) {
            const agent = agents.find((a) => a.id === id);
            if (!agent || agent.status === "up_to_date") continue;
            if (shared && agent.path === shared.path && pending.includes(SHARED_SKILL_ID)) continue;
            pending.push(id);
          }
          if (!pending.length) {
            await goObStep(4);
            return;
          }
          const navToken = state.obNavToken;
          const result = await installSelectedSkills(pending);
          if (
            result?.ok &&
            !result.stale &&
            state.mode === "onboarding" &&
            state.obStep === 3 &&
            state.obNavToken === navToken
          ) {
            await goObStep(4);
          }
        };

        footerRight.append(makeBackBtn(2));
        const nextBtn = makePrimaryNextBtn(t("obNext"), () => void handleStep3Next(), state.skillsBusy);
        nextBtn.dataset.obNav = "next";
        footerRight.append(nextBtn);
      }

      // ── Step 4: Real Test Devices & Web Widths + Presets ──
      else if (state.obStep === 4) {
        const names = presetNamesFromData();
        const mobiles = mobileTargetsFromData();
        const isCreatingNew = state.obPresetSelection === NEW_PRESET_OPTION || !names.includes(state.obPresetSelection);
        const discoveredByKey = new Map(mobiles.map((d) => [targetKey(d), d]));
        const offlineSaved = [...state.obTargetCatalog.values()].filter((saved) => !discoveredByKey.has(targetKey(saved)));

        content.append(
          node("div", "ob-step-heading",
            node("h1", "", t("obDevicesTitle")),
            node("p", "", t("obDevicesDesc")),
          ),
        );

        if (state.devicesError) {
          content.append(buildBanner("fail", "alert", null, state.devicesError));
        }

        const saveOrContinueStep4 = async (allowOverwrite = false) => {
          const totalSelected = state.obSelectedTargetKeys.length + state.obSelectedWebWidths.length;
          if (totalSelected === 0) {
            state.obValidationError = t("obDevicesSelectAtLeastOne");
            render();
            return;
          }
          const navToken = state.obNavToken;
          const stillOnStep4 = () => state.mode === "onboarding" && state.obStep === 4 && state.obNavToken === navToken;

          if (isCreatingNew) {
            const presetName = (state.obPresetName || "").trim();
            if (!presetName) {
              state.obValidationError = t("obDevicesEnterName");
              render();
              return;
            }
            if (!allowOverwrite && Object.hasOwn(state.deviceData?.presets ?? {}, presetName)) {
              state.obOverwriteConflictName = presetName;
              state.obValidationError = null;
              state.devicesError = null;
              render();
              return;
            }
            state.devicesBusy = true;
            state.devicesError = null;
            state.obValidationError = null;
            render();
            try {
              const preset = buildEditorPresetPayload(
                state.obSelectedTargetKeys,
                state.obTargetCatalog,
                state.obSelectedWebWidths,
              );
              await sendDeviceChange({
                action: "save",
                name: presetName,
                preset,
                setDefault: state.obSetDefault,
                createOnly: !allowOverwrite,
              });
              if (!stillOnStep4()) return;
              state.obOverwriteConflictName = null;
              state.obPresetDirty = false;
              state.obChosenPresetName = presetName;
              showToast(t("obDevicesToastSaved", { name: presetName }));
              state.devicesBusy = false;
              await goObStep(5);
            } catch (err) {
              if (!stillOnStep4()) return;
              if (err?.status === 409 && !allowOverwrite && Object.hasOwn(state.deviceData?.presets ?? {}, presetName)) {
                state.obOverwriteConflictName = presetName;
                state.devicesError = null;
              } else {
                state.devicesError = String(err?.message ?? err);
              }
              state.devicesBusy = false;
              render();
            }
            return;
          }

          // Existing preset selected
          const existingName = state.obPresetSelection;
          if (!state.obPresetDirty) {
            state.obChosenPresetName = existingName;
            await goObStep(5);
            return;
          }
          state.devicesBusy = true;
          state.devicesError = null;
          state.obValidationError = null;
          render();
          try {
            const preset = buildEditorPresetPayload(
              state.obSelectedTargetKeys,
              state.obTargetCatalog,
              state.obSelectedWebWidths,
            );
            await sendDeviceChange({
              action: "save",
              name: existingName,
              preset,
            });
            if (!stillOnStep4()) return;
            state.obPresetDirty = false;
            state.obChosenPresetName = existingName;
            showToast(t("obDevicesToastSaved", { name: existingName }));
            state.devicesBusy = false;
            await goObStep(5);
          } catch (err) {
            if (!stillOnStep4()) return;
            state.devicesError = String(err?.message ?? err);
            state.devicesBusy = false;
            render();
          }
        };

        if (state.obOverwriteConflictName) {
          const overwriteBtn = node("button", "al-btn al-btn--danger al-btn--sm", t("obDevicesOverwriteCta"));
          overwriteBtn.type = "button";
          overwriteBtn.disabled = state.devicesBusy;
          overwriteBtn.addEventListener("click", () => void saveOrContinueStep4(true));
          content.append(buildBanner(
            "fail",
            "alert",
            null,
            t("obDevicesNameConflict", { name: state.obOverwriteConflictName }),
            [overwriteBtn],
          ));
        }

        // Preset selector row + optional new preset name & default toggle rows
        const presetSelect = node("select", "ob-select");
        presetSelect.id = "al-ob-preset-select";
        for (const name of names) {
          const defLabel = defaultBadgeLabel(state.deviceData, name);
          const opt = new Option(defLabel ? `${name} · ${defLabel}` : name, name);
          presetSelect.append(opt);
        }
        presetSelect.append(new Option(t("obDevicesPresetNewOption"), NEW_PRESET_OPTION));
        presetSelect.value = isCreatingNew ? NEW_PRESET_OPTION : state.obPresetSelection;
        presetSelect.addEventListener("change", () => {
          applyObPresetSelection(presetSelect.value);
          render();
        });

        const presetLabel = node("label", "ob-row__name", t("obDevicesPresetLabel"));
        presetLabel.htmlFor = "al-ob-preset-select";

        const presetRows = node("div", "ob-rows",
          node("div", "ob-row", presetLabel, presetSelect),
        );

        if (isCreatingNew) {
          const nameInput = node("input", "ob-text-input");
          nameInput.id = "al-ob-preset-name";
          nameInput.type = "text";
          nameInput.maxLength = 64;
          nameInput.placeholder = t("obDevicesPresetPlaceholder");
          nameInput.value = state.obPresetName;
          nameInput.addEventListener("input", () => {
            const pos = nameInput.selectionStart;
            state.obPresetName = nameInput.value;
            if (state.obOverwriteConflictName || state.obValidationError) {
              state.obOverwriteConflictName = null;
              state.obValidationError = null;
              render();
              const nextInput = overlayEl?.querySelector("#al-ob-preset-name");
              if (nextInput) {
                nextInput.focus();
                if (typeof pos === "number") nextInput.setSelectionRange(pos, pos);
              }
            }
          });
          const nameLabel = node("label", "", t("obDevicesPresetNameLabel"));
          nameLabel.htmlFor = "al-ob-preset-name";

          const defSwitch = node("button", "al-switch");
          defSwitch.type = "button";
          defSwitch.setAttribute("role", "switch");
          defSwitch.setAttribute("aria-checked", String(state.obSetDefault));
          defSwitch.setAttribute("aria-label", t("obDevicesSetDefaultLabel"));
          defSwitch.addEventListener("click", () => { state.obSetDefault = !state.obSetDefault; render(); });

          presetRows.append(
            node("div", "ob-row", nameLabel, nameInput),
            node("div", "ob-row", node("span", "ob-row__sub", t("obDevicesSetDefaultLabel")), defSwitch),
          );
        }

        content.append(presetRows);

        // Two-column targets grid: Mobile devices (real discovery + offline saved) | Web widths
        const rescanBtn = node("button", "ob-legend-action", createIcon("refresh"), t("obDevicesRescanShort"));
        rescanBtn.type = "button";
        rescanBtn.disabled = state.devicesBusy;
        rescanBtn.addEventListener("click", async () => {
          await loadDevices(false);
          showToast(t("stDevicesRescanToast"));
        });

        const mobileFieldset = node("fieldset", "",
          node("legend", "", node("span", "", t("obDevicesMobileLegend")), rescanBtn),
        );

        if (mobiles.length === 0 && offlineSaved.length === 0) {
          mobileFieldset.append(
            node("div", "ob-device-empty",
              node("p", "ob-device-empty__title", t("obDevicesNoMobileTitle")),
              node("p", "ob-device-empty__desc", t("obDevicesNoMobileDesc")),
            ),
          );
        } else {
          const deviceList = node("div", "ob-device-list");
          for (const dev of mobiles) {
            const key = targetKey(dev);
            const checked = state.obSelectedTargetKeys.includes(key);
            const cb = node("input", "al-check");
            cb.type = "checkbox";
            cb.checked = checked;
            cb.dataset.deviceKey = key;
            cb.addEventListener("change", () => {
              if (cb.checked) {
                state.obTargetCatalog.set(key, sanitizePresetTarget(dev));
                if (!state.obSelectedTargetKeys.includes(key)) {
                  state.obSelectedTargetKeys = [...state.obSelectedTargetKeys, key];
                }
              } else {
                state.obSelectedTargetKeys = state.obSelectedTargetKeys.filter((x) => x !== key);
              }
              state.obPresetDirty = true;
              state.obValidationError = null;
              render();
            });
            deviceList.append(
              node("label", "ob-device-option",
                cb,
                node("span", "ob-device-option__text",
                  dev.device,
                  node("small", "", formatDeviceKindSubtitle(dev, false)),
                ),
              ),
            );
          }
          for (const saved of offlineSaved) {
            const key = targetKey(saved);
            const checked = state.obSelectedTargetKeys.includes(key);
            const cb = node("input", "al-check");
            cb.type = "checkbox";
            cb.checked = checked;
            cb.dataset.deviceKey = key;
            cb.addEventListener("change", () => {
              if (cb.checked) {
                if (!state.obSelectedTargetKeys.includes(key)) {
                  state.obSelectedTargetKeys = [...state.obSelectedTargetKeys, key];
                }
              } else {
                state.obSelectedTargetKeys = state.obSelectedTargetKeys.filter((x) => x !== key);
              }
              state.obPresetDirty = true;
              state.obValidationError = null;
              render();
            });
            deviceList.append(
              node("label", "ob-device-option",
                cb,
                node("span", "ob-device-option__text",
                  saved.device,
                  node("small", "", formatDeviceKindSubtitle(saved, true)),
                ),
              ),
            );
          }
          mobileFieldset.append(deviceList);
        }

        const allWidths = [...new Set([...STANDARD_WIDTHS, ...state.obSelectedWebWidths])].sort((a, b) => a - b);
        const sizesWrap = node("div", "ob-target-sizes");
        for (const w of allWidths) {
          const checked = state.obSelectedWebWidths.includes(w);
          const cb = node("input", "");
          cb.type = "checkbox";
          cb.checked = checked;
          cb.value = String(w);
          cb.dataset.webWidth = String(w);
          cb.addEventListener("change", () => {
            if (cb.checked) {
              if (!state.obSelectedWebWidths.includes(w)) {
                state.obSelectedWebWidths = [...state.obSelectedWebWidths, w].sort((a, b) => a - b);
              }
            } else {
              state.obSelectedWebWidths = state.obSelectedWebWidths.filter((x) => x !== w);
            }
            state.obPresetDirty = true;
            state.obValidationError = null;
            render();
          });
          sizesWrap.append(
            node("label", "ob-width-chip", cb, node("span", "", `${w}px`)),
          );
        }

        const customWidthInput = node("input", "ob-text-input");
        customWidthInput.type = "number";
        customWidthInput.min = "240";
        customWidthInput.max = "3840";
        customWidthInput.placeholder = t("obDevicesCustomWidthPlaceholder");
        customWidthInput.value = state.obCustomWidth;
        customWidthInput.addEventListener("input", () => { state.obCustomWidth = customWidthInput.value; });

        const addWidthBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("plus"), t("obDevicesAddWidth"));
        addWidthBtn.type = "button";
        addWidthBtn.addEventListener("click", () => {
          const val = Number.parseInt(state.obCustomWidth, 10);
          if (!Number.isInteger(val) || val < 240 || val > 3840) {
            showToast(t("obDevicesWidthError"), "fail");
            return;
          }
          if (!state.obSelectedWebWidths.includes(val)) {
            state.obSelectedWebWidths = [...state.obSelectedWebWidths, val].sort((a, b) => a - b);
            state.obPresetDirty = true;
            state.obValidationError = null;
          }
          state.obCustomWidth = "";
          render();
        });

        const webFieldset = node("fieldset", "",
          node("legend", "", t("obDevicesWebWidthsLegend")),
          sizesWrap,
          node("div", "ob-custom-width-row", customWidthInput, addWidthBtn),
        );

        content.append(node("div", "ob-targets", mobileFieldset, webFieldset));

        if (state.obValidationError) {
          const errEl = node("p", "ob-error", state.obValidationError);
          errEl.setAttribute("role", "alert");
          content.append(errEl);
        }

        content.append(node("p", "ob-detail", t("obDevicesSharedNotice")));

        const laterBtn = node("button", "ob-btn ob-btn--quiet", t("obDevicesLater"));
        laterBtn.type = "button";
        laterBtn.dataset.obNav = "skip";
        laterBtn.addEventListener("click", () => {
          state.obChosenPresetName = null;
          void goObStep(5);
        });
        footer.append(laterBtn);

        footerRight.append(makeBackBtn(3));
        const nextBtn = makePrimaryNextBtn(t("obNext"), () => void saveOrContinueStep4(false), state.devicesBusy);
        nextBtn.dataset.obNav = "next";
        footerRight.append(nextBtn);
      }

      // ── Step 5: 시작하기 (chat-input prompt box + instant entry to main viewer) ──
      else if (state.obStep === 5) {
        const chosenPreset = state.obChosenPresetName;
        const promptText = chosenPreset
          ? (state.promptVariant === "ui"
              ? t("obFirstPromptUiWithPreset", { preset: chosenPreset })
              : t("obFirstPromptLogicWithPreset", { preset: chosenPreset }))
          : (state.promptVariant === "ui" ? t("obFirstPromptUi") : t("obFirstPromptLogic"));

        content.append(
          node("div", "ob-step-heading",
            node("h1", "", t("obFirstTitle")),
            node("p", "", t("obFirstDesc")),
          ),
        );

        const uiModeBtn = node("button", "", t("obFirstTabUi"));
        uiModeBtn.type = "button";
        uiModeBtn.dataset.promptMode = "ui";
        uiModeBtn.setAttribute("aria-pressed", String(state.promptVariant === "ui"));
        uiModeBtn.addEventListener("click", () => {
          state.promptVariant = "ui";
          state.copiedPrompt = false;
          state.copyPromptFailed = false;
          render();
        });

        const logicModeBtn = node("button", "", t("obFirstTabLogic"));
        logicModeBtn.type = "button";
        logicModeBtn.dataset.promptMode = "logic";
        logicModeBtn.setAttribute("aria-pressed", String(state.promptVariant === "logic"));
        logicModeBtn.addEventListener("click", () => {
          state.promptVariant = "logic";
          state.copiedPrompt = false;
          state.copyPromptFailed = false;
          render();
        });

        const modeGroup = node("div", "ob-prompt-modes", uiModeBtn, logicModeBtn);
        modeGroup.setAttribute("role", "group");
        modeGroup.setAttribute("aria-label", t("obFirstModesLabel"));

        const composerTop = node("div", "ob-composer-top",
          modeGroup,
          chosenPreset ? node("span", "al-tag", t("obFirstSelectedPresetTag", { preset: chosenPreset })) : null,
        );

        const promptEl = node("p", "ob-prompt-text", promptText);

        const feedbackEl = node("p", `ob-copy-feedback${state.copyPromptFailed ? " ob-copy-feedback--fail" : ""}`);
        feedbackEl.setAttribute("role", "status");
        if (state.copiedPrompt) {
          feedbackEl.textContent = t("obCopied");
        } else if (state.copyPromptFailed) {
          feedbackEl.textContent = t("obCopyFailedHint");
        } else {
          feedbackEl.hidden = true;
        }

        const copyBtn = node("button", "ob-copy-btn",
          state.copiedPrompt ? createIcon("check") : createIcon("copy"),
          node("span", "", state.copiedPrompt ? t("obCopied") : t("obCopy")),
        );
        copyBtn.type = "button";
        copyBtn.dataset.obCopyPrompt = "true";
        copyBtn.addEventListener("click", async () => {
          const ok = await copyToClipboard(promptText);
          state.copiedPrompt = ok;
          state.copyPromptFailed = !ok;
          render();
          if (!ok) {
            const livePrompt = overlayEl?.querySelector(".ob-prompt-text");
            if (livePrompt && typeof document.createRange === "function") {
              const range = document.createRange();
              range.selectNodeContents(livePrompt);
              const selection = window.getSelection?.();
              selection?.removeAllRanges?.();
              selection?.addRange?.(range);
            }
          }
        });

        const composer = node("div", "ob-composer",
          composerTop,
          promptEl,
          node("div", "ob-composer-actions", feedbackEl, copyBtn),
        );
        composer.setAttribute("aria-label", t("obFirstComposerLabel"));
        content.append(composer);

        if (state.obFinishError) {
          const errBanner = buildBanner("fail", "alert", t("obFinishSaveErrorTitle"), state.obFinishError);
          errBanner.setAttribute("role", "alert");
          content.append(errBanner);
        }

        footerRight.append(makeBackBtn(4));
        const enterAppBtn = makePrimaryNextBtn(
          t("obFirstStartAppCta"),
          () => void finishOnboarding({ completed: true, skipped: false }),
          state.obFinishing,
        );
        enterAppBtn.dataset.obNav = "start-app";
        footerRight.append(enterAppBtn);
      }

      footer.append(footerRight);
      card.append(stage, footer);

      const shell = node("div", "ob-shell", card);
      return node("div", "al-desktop-overlay al-desktop-overlay--onboarding", shell);
    }

    // ------------------------------------------------------------------------
    // 4-Tab Desktop Settings renderer
    // ------------------------------------------------------------------------

    function renderSettings() {
      const cli = state.cliStatus;
      const cliAlert = cli?.status === "broken_symlink" || Boolean(state.cliPermissionManualCmd);
      const outdatedAgents = (state.skillsSnapshot?.agents ?? []).filter((a) => a.status === "outdated");
      const outdatedCount = state.skillsSnapshot?.outdatedCount ?? outdatedAgents.length;
      const failedSkillsCount = state.skillsLastResult?.failed?.length ?? 0;
      const agentAlert = outdatedCount > 0 || failedSkillsCount > 0;
      const updateAlert = state.updaterStatus?.phase === "available" || outdatedCount > 0;

      const navItems = [
        { id: "cli", label: t("stNavCli"), icon: "terminal", badge: cliAlert ? buildBadge("fail", null, t("stBadgeRepair")) : null },
        { id: "agents", label: t("stNavAgents"), icon: "sparkles", badge: agentAlert ? buildBadge("accent", null, `${outdatedCount || failedSkillsCount}+`) : null },
        { id: "devices", label: t("stNavDevices"), icon: "devices", badge: null },
        { id: "updates", label: t("stNavUpdates"), icon: "update", badge: updateAlert ? buildBadge("accent", null, t("stBadgeNewVersion")) : null },
      ];

      const nav = node("nav", "al-settings-nav");
      for (const item of navItems) {
        const btn = node("button", "al-settings-nav__item",
          node("span", "al-settings-nav__left", createIcon(item.icon), node("span", "", item.label)),
          item.badge,
        );
        btn.type = "button";
        btn.dataset.settingsTab = item.id;
        if (state.settingsTab === item.id) btn.setAttribute("aria-current", "page");
        btn.addEventListener("click", () => {
          state.settingsTab = item.id;
          state.skillsShowAddDrawer = false;
          state.stDevicesMode = "list";
          render();
        });
        nav.append(btn);
      }

      // Sidebar footer: Language, Theme, Launch at login (cleanly synced with viewer.js)
      const langSeg = node("div", "al-seg al-seg--full");
      for (const [code, label] of [["en", "EN"], ["ko", "한"], ["ja", "日"]]) {
        const b = node("button", "", label);
        b.type = "button";
        b.setAttribute("aria-pressed", String(host.getLocale() === code));
        b.addEventListener("click", () => { host.setLocale(code); render(); });
        langSeg.append(b);
      }

      const themeSeg = node("div", "al-seg al-seg--full");
      for (const [val, key] of [["Light", "light"], ["Dark", "dark"], ["System", "system"]]) {
        const b = node("button", "", t(key));
        b.type = "button";
        b.setAttribute("aria-pressed", String(host.getTheme() === val));
        b.addEventListener("click", () => { host.setTheme(val); render(); });
        themeSeg.append(b);
      }

      const autostartSwitch = node("button", "al-switch");
      autostartSwitch.type = "button";
      autostartSwitch.setAttribute("role", "switch");
      autostartSwitch.setAttribute("aria-checked", String(host.getAutostart()));
      autostartSwitch.setAttribute("aria-label", t("launchAtLogin"));
      autostartSwitch.addEventListener("click", async () => {
        await host.toggleAutostart();
        render();
      });

      const sidebarFooter = node("div", "al-settings-sidebar__footer",
        node("div", "al-sidebar-pref", node("span", "al-sidebar-pref__label", t("languageLabel")), langSeg),
        node("div", "al-sidebar-pref", node("span", "al-sidebar-pref__label", t("theme")), themeSeg),
        node("div", "al-sidebar-pref al-sidebar-pref--row",
          node("span", "al-sidebar-pref__label", t("launchAtLogin")),
          autostartSwitch,
        ),
      );

      const sidebar = node("aside", "al-settings-sidebar al-glass",
        node("div", "al-settings-sidebar__brand",
          createAppIcon(30),
          node("div", "",
            node("div", "al-settings-sidebar__title", t("desktopSettingsTitle")),
            node("div", "al-settings-sidebar__ver", formatVersion(state.appVersion)),
          ),
        ),
        nav,
        sidebarFooter,
      );

      let paneTitle = "";
      const headerActions = [];
      const paneBody = node("div", "al-settings-pane-body");

      // ── Tab: CLI ──
      if (state.settingsTab === "cli") {
        paneTitle = t("stNavCli");
        paneBody.append(...renderCliSection(true));

        const checkBtn = node("button", "al-btn al-btn--outline", t("stCliRecheckCta"));
        checkBtn.type = "button";
        checkBtn.disabled = state.cliBusy;
        checkBtn.addEventListener("click", () => void loadCliStatus());

        const status = cli?.status ?? "not_installed";
        const hasPermOrFail = Boolean(state.cliPermissionManualCmd) || Boolean(state.cliActionError) || status === "sidecar_missing";
        const primaryLabel = status === "broken_symlink"
          ? t("obCliRepairCta")
          : status === "not_installed"
            ? t("obCliInstallCta")
            : t("stCliReinstallCta");
        const primaryAction = node("button", `al-btn${status === "not_installed" && !hasPermOrFail ? " al-btn--prominent" : ""}`, primaryLabel);
        primaryAction.type = "button";
        primaryAction.disabled = state.cliBusy;
        primaryAction.addEventListener("click", () => {
          if (hasPermOrFail && state.cliPendingAction) void retryPendingCliAction();
          else if (status === "broken_symlink") void runCliRepair();
          else if (status === "not_installed") void runCliInstall(false);
          else if (status === "installed_bundled") void runCliInstall(true);
          else {
            state.cliConfirmSwitch = true;
            render();
          }
        });

        const onboardingBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("stCliRunOnboardingCta"));
        onboardingBtn.type = "button";
        onboardingBtn.addEventListener("click", () => void openOnboarding());

        paneBody.append(
          node("div", "",
            node("div", "al-group-header", node("p", "al-group-title", t("stCliManageGroup"))),
            node("div", "al-group",
              node("div", "al-row",
                node("div", "al-row__main",
                  node("div", "al-row__title", t("stCliReinstallTitle")),
                  node("div", "al-row__sub", t("stCliReinstallSub")),
                ),
                node("div", "al-row__end", checkBtn, primaryAction),
              ),
              node("div", "al-row",
                node("div", "al-row__main",
                  node("div", "al-row__title", t("obWindowTitle")),
                  node("div", "al-row__sub", t("obWelcomeSub")),
                ),
                node("div", "al-row__end", onboardingBtn),
              ),
            ),
          ),
        );
      }

      // ── Tab: Agents ──
      else if (state.settingsTab === "agents") {
        paneTitle = t("stNavAgents");
        const agents = state.skillsSnapshot?.agents ?? [];
        const shared = state.skillsSnapshot?.shared ?? null;
        const bundledVer = state.skillsSnapshot?.bundledVersion || "0.10.0";
        const failedMap = new Map((state.skillsLastResult?.failed ?? []).map((f) => [f.agent, f.error]));
        const activeAgents = agents.filter((a) => a.detected || a.status !== "not_installed" || failedMap.has(a.id));
        const undetectedAgents = agents.filter((a) => !activeAgents.includes(a));

        const redetectBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("refresh"), t("obAgentsRedetect"));
        redetectBtn.type = "button";
        redetectBtn.disabled = state.skillsBusy;
        redetectBtn.addEventListener("click", async () => {
          state.skillsLastResult = null;
          await loadSkills(false);
          const count = (state.skillsSnapshot?.agents ?? []).filter((a) => a.detected).length;
          showToast(t("obAgentsToastRedetected", { count }));
        });
        headerActions.push(redetectBtn);

        if (failedMap.size > 0) {
          const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"),
            t("obAgentsRetryFailed", { count: failedMap.size }));
          retryBtn.type = "button";
          retryBtn.disabled = state.skillsBusy;
          retryBtn.addEventListener("click", () => void installSelectedSkills([...failedMap.keys()]));
          paneBody.append(buildBanner("fail", "alert", t("stAgentsPartialFailTitle"), t("stAgentsPartialFailDesc"), [retryBtn]));
        } else if (outdatedCount > 0) {
          paneBody.append(buildBanner(
            "info",
            "info",
            t("stAgentsUpdateBannerTitle", { version: bundledVer }),
            t("stAgentsUpdateBannerDesc", { count: outdatedCount }),
          ));
        }

        // Mandatory shared skill path row (always checked & disabled)
        const sharedErr = failedMap.get(SHARED_SKILL_ID) || shared?.error || null;
        let sharedBadge;
        if (sharedErr || shared?.status === "error") sharedBadge = buildBadge("fail", "alert", t("obAgentsStatusFailed"));
        else if (shared?.status === "up_to_date") sharedBadge = buildBadge("pass", "check", `${t("obAgentsStatusInstalled")} · ${formatVersion(shared.installedVersion || bundledVer)}`);
        else if (shared?.status === "outdated") sharedBadge = buildBadge("accent", null, shared.installedVersion ? `${t("obAgentsStatusOutdated")} · ${formatVersion(shared.installedVersion)}` : t("obAgentsStatusOutdated"));
        else if (shared?.status === "custom") sharedBadge = buildBadge("fail", "alert", t("obAgentsStatusCustom"));
        else sharedBadge = buildBadge("accent", null, t("obAgentsSharedDefaultBadge"));

        const sharedCb = node("input", "al-check");
        sharedCb.type = "checkbox";
        sharedCb.checked = true;
        sharedCb.disabled = true;
        sharedCb.dataset.sharedSkill = "true";
        sharedCb.setAttribute("aria-label", t("obAgentsSharedTitle"));

        const sharedMain = node("div", "al-row__main",
          node("div", "al-row__title", node("span", "ob-shared-icon", createIcon("sparkles")), t("obAgentsSharedTitle")),
          node("div", "al-row__sub", node("span", "al-inline-code", shared?.displayPath || "~/.agents/skills")),
        );
        if (sharedErr) sharedMain.append(node("div", "al-row__error", sharedErr));
        else if (shared?.status === "custom") sharedMain.append(node("div", "al-row__sub", t("obAgentsCustomHint")));

        const sharedEnd = node("div", "al-row__end", sharedBadge);
        if (sharedErr) {
          const retrySharedBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("obRetry"));
          retrySharedBtn.type = "button";
          retrySharedBtn.disabled = state.skillsBusy;
          retrySharedBtn.dataset.retryAgent = SHARED_SKILL_ID;
          retrySharedBtn.addEventListener("click", () => void installSelectedSkills([SHARED_SKILL_ID]));
          sharedEnd.append(retrySharedBtn);
        } else if (shared && shared.status !== "up_to_date") {
          const sharedActionBtn = node("button", "al-btn al-btn--outline al-btn--sm",
            shared.status === "outdated" ? t("stAgentsUpdateSharedCta") : t("stAgentsInstallSharedCta"));
          sharedActionBtn.type = "button";
          sharedActionBtn.disabled = state.skillsBusy;
          sharedActionBtn.addEventListener("click", () => void installSelectedSkills([SHARED_SKILL_ID]));
          sharedEnd.append(sharedActionBtn);
        }

        const sharedRowEl = node("div", "al-row al-row--shared", sharedCb, sharedMain, sharedEnd);
        sharedRowEl.dataset.sharedSkillRow = "true";
        paneBody.append(
          node("div", "",
            node("div", "al-group-header", node("p", "al-group-title", t("stAgentsSharedGroupTitle"))),
            node("div", "al-group", sharedRowEl),
          ),
        );

        const formatSettingsSub = (agent) => {
          if (agent.usesSharedPathOnly) return t("obAgentsSharedCoveredOnly");
          if (agent.supportsSharedSkills) {
            return agent.id === "kiro"
              ? t("obAgentsSharedSupportedKiroSub", { path: agent.displayPath })
              : t("obAgentsSharedSupportedSub", { path: agent.displayPath });
          }
          return t("obAgentsDedicatedSub", { path: agent.displayPath });
        };

        const renderSettingsAgentRow = (agent) => {
          const checked = state.skillsSelected.has(agent.id);
          const rowErr = failedMap.get(agent.id) || agent.error;
          let badge;
          if (rowErr || agent.status === "error") badge = buildBadge("fail", "alert", t("obAgentsStatusFailed"));
          else if (agent.status === "up_to_date") badge = buildBadge("pass", "check", `${t("obAgentsStatusInstalled")} · ${formatVersion(agent.installedVersion || bundledVer)}`);
          else if (agent.status === "outdated") badge = buildBadge("accent", null, agent.installedVersion ? `${t("obAgentsStatusOutdated")} · ${formatVersion(agent.installedVersion)}` : t("obAgentsStatusOutdated"));
          else if (agent.status === "custom") badge = buildBadge("fail", "alert", t("obAgentsStatusCustom"));
          else if (!agent.detected) badge = buildBadge("skip", null, t("obAgentsStatusNotDetected"));
          else badge = buildBadge("skip", null, t("obAgentsStatusReady"));

          const cb = node("input", "al-check");
          cb.type = "checkbox";
          cb.checked = checked;
          cb.dataset.agentId = agent.id;
          cb.setAttribute("aria-label", agent.name);
          cb.addEventListener("change", () => {
            if (cb.checked) state.skillsSelected.add(agent.id);
            else state.skillsSelected.delete(agent.id);
            render();
          });

          const main = node("div", "al-row__main",
            node("div", "al-row__title", createAgentMark(agent.id), agent.name),
            node("div", "al-row__sub", formatSettingsSub(agent)),
          );
          if (rowErr) main.append(node("div", "al-row__error", rowErr));
          else if (agent.status === "custom") main.append(node("div", "al-row__sub", t("obAgentsCustomHint")));

          const end = node("div", "al-row__end", badge);
          if (rowErr) {
            const retryOne = node("button", "al-btn al-btn--outline al-btn--sm", t("obRetry"));
            retryOne.type = "button";
            retryOne.disabled = state.skillsBusy;
            retryOne.dataset.retryAgent = agent.id;
            retryOne.addEventListener("click", () => void installSelectedSkills([agent.id]));
            end.append(retryOne);
          }

          return node("label", `al-row al-row--selectable${checked ? " al-row--selected" : ""}`, cb, main, end);
        };

        const selectableAgents = activeAgents.length > 0 ? activeAgents : agents;
        const allSelected = selectableAgents.length > 0 && selectableAgents.every((a) => state.skillsSelected.has(a.id));
        const toggleAllBtn = node("button", "al-btn al-btn--quiet al-btn--sm",
          allSelected ? t("obAgentsDeselectAll") : t("obAgentsSelectAll"));
        toggleAllBtn.type = "button";
        toggleAllBtn.dataset.stSelectAllAgents = "true";
        toggleAllBtn.addEventListener("click", () => {
          if (allSelected) selectableAgents.forEach((a) => state.skillsSelected.delete(a.id));
          else selectableAgents.forEach((a) => state.skillsSelected.add(a.id));
          render();
        });

        if (activeAgents.length > 0) {
          const activeGroup = node("div", "al-group", ...activeAgents.map(renderSettingsAgentRow));
          paneBody.append(
            node("div", "",
              node("div", "al-group-header",
                node("p", "al-group-title", t("stAgentsGroupTitle", { count: activeAgents.length, version: bundledVer })),
                toggleAllBtn,
              ),
              activeGroup,
            ),
          );
        }

        if (undetectedAgents.length > 0) {
          const undetectedGroup = node("div", "al-group", ...undetectedAgents.map(renderSettingsAgentRow));
          paneBody.append(
            node("div", "",
              node("div", "al-group-header",
                node("p", "al-group-title", t("obAgentsUndetectedGroup")),
                activeAgents.length === 0 ? toggleAllBtn : null,
              ),
              undetectedGroup,
            ),
          );
        }

        const hasSelectedCustom = shared?.status === "custom" ||
          agents.some((a) => (state.skillsSelected.has(a.id) || failedMap.has(a.id)) && a.status === "custom");
        if (hasSelectedCustom) {
          const forceCheck = node("input", "al-check");
          forceCheck.type = "checkbox";
          forceCheck.checked = state.skillsForceOverwrite;
          forceCheck.addEventListener("change", () => {
            state.skillsForceOverwrite = forceCheck.checked;
            render();
          });
          paneBody.append(
            node("div", "al-group",
              node("label", "al-row al-row--selectable",
                forceCheck,
                node("div", "al-row__main", node("div", "al-row__title", t("obAgentsForceOverwrite"))),
              ),
            ),
          );
        }

        const selectedIds = agents.filter((a) => state.skillsSelected.has(a.id)).map((a) => a.id);
        const sharedNeedsInstall = Boolean(shared && shared.status !== "up_to_date");
        const submitTargets = [];
        if (sharedNeedsInstall) submitTargets.push(SHARED_SKILL_ID);
        for (const id of selectedIds) {
          const agent = agents.find((a) => a.id === id);
          if (shared && agent && agent.path === shared.path && submitTargets.includes(SHARED_SKILL_ID)) continue;
          submitTargets.push(id);
        }
        const hasOutdatedOrMissing = sharedNeedsInstall ||
          agents.some((a) => state.skillsSelected.has(a.id) && (a.status === "outdated" || a.status === "not_installed"));
        const useProminent = failedMap.size === 0 && outdatedCount > 0 && submitTargets.length > 0;
        const submitBtn = node("button", `al-btn${useProminent ? " al-btn--prominent" : ""}`,
          hasOutdatedOrMissing
            ? t("stAgentsUpdateSelected", { count: submitTargets.length })
            : t("stAgentsReinstallSelected", { count: submitTargets.length }),
        );
        submitBtn.type = "button";
        submitBtn.disabled = state.skillsBusy || submitTargets.length === 0;
        submitBtn.addEventListener("click", () => void installSelectedSkills(submitTargets));
        paneBody.append(node("div", "al-actions-end", submitBtn));
      }

      // ── Tab: Test Devices ──
      else if (state.settingsTab === "devices") {
        paneTitle = t("stNavDevices");
        const names = presetNamesFromData();
        const mobiles = mobileTargetsFromData();

        const rescanBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("refresh"), t("stDevicesRescan"));
        rescanBtn.type = "button";
        rescanBtn.disabled = state.devicesBusy;
        rescanBtn.addEventListener("click", async () => {
          await loadDevices(false);
          showToast(t("stDevicesRescanToast"));
        });
        headerActions.push(rescanBtn);

        const openEditor = (existingName) => {
          state.stDevicesMode = "edit";
          state.devicesError = null;
          state.stOverwriteConflictName = null;
          if (existingName && state.deviceData?.presets?.[existingName]) {
            const p = state.deviceData.presets[existingName];
            const savedTargets = (Array.isArray(p.targets) ? p.targets : []).map(sanitizePresetTarget);
            state.stEditingOriginalName = existingName;
            state.stEditName = existingName;
            state.stEditTargetCatalog = new Map(savedTargets.map((target) => [targetKey(target), target]));
            state.stEditSelectedTargetKeys = [...state.stEditTargetCatalog.keys()];
            state.stEditWebWidths = [...(p.web?.widths ?? [])];
            const defApp = defaultForScreen(state.deviceData, "app");
            const defWeb = defaultForScreen(state.deviceData, "web");
            state.stEditAppDefault = defApp === existingName;
            state.stEditWebDefault = defWeb === existingName;
            state.stEditInitialAppDefault = state.stEditAppDefault;
            state.stEditInitialWebDefault = state.stEditWebDefault;
          } else {
            const initialMobiles = mobiles.filter((d) => d.booted).slice(0, 2).map(sanitizePresetTarget);
            state.stEditingOriginalName = null;
            state.stEditName = "";
            state.stEditTargetCatalog = new Map(initialMobiles.map((target) => [targetKey(target), target]));
            state.stEditSelectedTargetKeys = [...state.stEditTargetCatalog.keys()];
            state.stEditWebWidths = [375, 1440];
            const autoDef = names.length === 0;
            state.stEditAppDefault = autoDef;
            state.stEditWebDefault = autoDef;
            state.stEditInitialAppDefault = false;
            state.stEditInitialWebDefault = false;
          }
          state.stEditCustomWidth = "";
          render();
        };

        if (state.stDevicesMode !== "edit") {
          const newBtn = node("button", "al-btn al-btn--sm", createIcon("plus"), t("stDevicesNewPreset"));
          newBtn.type = "button";
          newBtn.addEventListener("click", () => openEditor(null));
          headerActions.push(newBtn);
        }

        if (state.devicesError) {
          paneBody.append(buildBanner("fail", "alert", null, state.devicesError));
        }

        if (state.stDevicesMode === "edit") {
          const saveSettingsPreset = async (allowOverwrite) => {
            const nextName = (state.stEditName || "").trim() || t("obDevicesDefaultPresetName");
            const isNew = state.stEditingOriginalName === null;
            if (isNew && !allowOverwrite && Object.hasOwn(state.deviceData?.presets ?? {}, nextName)) {
              state.stOverwriteConflictName = nextName;
              state.devicesError = null;
              render();
              return;
            }
            state.devicesBusy = true;
            state.devicesError = null;
            render();
            try {
              if (state.stEditingOriginalName && state.stEditingOriginalName !== nextName) {
                await sendDeviceChange({
                  action: "rename",
                  name: state.stEditingOriginalName,
                  newName: nextName,
                });
              }
              await sendDeviceChange({
                action: "save",
                name: nextName,
                preset: buildEditorPresetPayload(
                  state.stEditSelectedTargetKeys,
                  state.stEditTargetCatalog,
                  state.stEditWebWidths,
                ),
                createOnly: isNew && !allowOverwrite,
              });
              await applyEditedPlatformDefaults(
                nextName,
                state.stEditAppDefault,
                state.stEditWebDefault,
                state.stEditInitialAppDefault,
                state.stEditInitialWebDefault,
              );
              state.stOverwriteConflictName = null;
              state.stDevicesMode = "list";
              state.stSelectedPresetName = nextName;
              showToast(t("obDevicesToastSaved", { name: nextName }));
            } catch (err) {
              if (err?.status === 409 && isNew && !allowOverwrite && Object.hasOwn(state.deviceData?.presets ?? {}, nextName)) {
                state.stOverwriteConflictName = nextName;
                state.devicesError = null;
              } else {
                state.devicesError = String(err?.message ?? err);
              }
            } finally {
              state.devicesBusy = false;
              render();
            }
          };

          if (state.stOverwriteConflictName) {
            const overwriteBtn = node("button", "al-btn al-btn--danger al-btn--sm", t("obDevicesOverwriteCta"));
            overwriteBtn.type = "button";
            overwriteBtn.disabled = state.devicesBusy;
            overwriteBtn.addEventListener("click", () => void saveSettingsPreset(true));
            paneBody.append(buildBanner(
              "fail",
              "alert",
              null,
              t("obDevicesNameConflict", { name: state.stOverwriteConflictName }),
              [overwriteBtn],
            ));
          }

          const nameInput = node("input", "al-input al-input--name");
          nameInput.id = "al-st-preset-name";
          nameInput.type = "text";
          nameInput.value = state.stEditName;
          nameInput.placeholder = t("obDevicesDefaultPresetName");
          nameInput.addEventListener("input", () => {
            state.stEditName = nameInput.value;
            if (state.stOverwriteConflictName) {
              state.stOverwriteConflictName = null;
              render();
            }
          });
          const nameLabel = node("label", "al-row__title", t("obDevicesPresetNameLabel"));
          nameLabel.htmlFor = "al-st-preset-name";

          const appDefSwitch = node("button", "al-switch");
          appDefSwitch.type = "button";
          appDefSwitch.setAttribute("role", "switch");
          appDefSwitch.setAttribute("aria-checked", String(state.stEditAppDefault));
          appDefSwitch.setAttribute("aria-label", t("stDevicesDefaultAppLabel"));
          appDefSwitch.addEventListener("click", () => { state.stEditAppDefault = !state.stEditAppDefault; render(); });

          const webDefSwitch = node("button", "al-switch");
          webDefSwitch.type = "button";
          webDefSwitch.setAttribute("role", "switch");
          webDefSwitch.setAttribute("aria-checked", String(state.stEditWebDefault));
          webDefSwitch.setAttribute("aria-label", t("stDevicesDefaultWebLabel"));
          webDefSwitch.addEventListener("click", () => { state.stEditWebDefault = !state.stEditWebDefault; render(); });

          const editGroup = node("div", "al-group",
            node("div", "al-row",
              node("div", "al-row__main", nameLabel),
              node("div", "al-row__end", nameInput),
            ),
            node("div", "al-row",
              node("div", "al-row__main", node("div", "al-row__title", t("stDevicesDefaultAppLabel"))),
              node("div", "al-row__end", appDefSwitch),
            ),
            node("div", "al-row",
              node("div", "al-row__main", node("div", "al-row__title", t("stDevicesDefaultWebLabel"))),
              node("div", "al-row__end", webDefSwitch),
            ),
          );

          const discoveredByKey = new Map(mobiles.map((d) => [targetKey(d), d]));
          const offlineSaved = [...state.stEditTargetCatalog.values()].filter((saved) => !discoveredByKey.has(targetKey(saved)));

          if (mobiles.length > 0 || offlineSaved.length > 0) {
            const mChips = node("div", "al-chip-wrap al-chip-wrap--bordered");
            for (const dev of mobiles) {
              const key = targetKey(dev);
              const activeChip = state.stEditSelectedTargetKeys.includes(key);
              const chip = node("button", `al-tag al-tag--btn${activeChip ? " al-tag--selected" : ""}`,
                activeChip ? createIcon("check") : null,
                `${dev.device} · ${dev.os}`,
              );
              chip.type = "button";
              chip.setAttribute("aria-pressed", String(activeChip));
              chip.addEventListener("click", () => {
                if (activeChip) {
                  state.stEditSelectedTargetKeys = state.stEditSelectedTargetKeys.filter((x) => x !== key);
                } else {
                  state.stEditTargetCatalog.set(key, sanitizePresetTarget(dev));
                  state.stEditSelectedTargetKeys = [...state.stEditSelectedTargetKeys, key];
                }
                render();
              });
              mChips.append(chip);
            }
            for (const saved of offlineSaved) {
              const key = targetKey(saved);
              const activeChip = state.stEditSelectedTargetKeys.includes(key);
              const chip = node("button", `al-tag al-tag--btn${activeChip ? " al-tag--selected" : ""}`,
                activeChip ? createIcon("check") : null,
                `${saved.device} · ${saved.os} (${t("stDevicesOfflineBadge")})`,
              );
              chip.type = "button";
              chip.setAttribute("aria-pressed", String(activeChip));
              chip.addEventListener("click", () => {
                if (activeChip) {
                  state.stEditSelectedTargetKeys = state.stEditSelectedTargetKeys.filter((x) => x !== key);
                } else {
                  state.stEditSelectedTargetKeys = [...state.stEditSelectedTargetKeys, key];
                }
                render();
              });
              mChips.append(chip);
            }
            editGroup.append(
              node("div", "al-row",
                node("div", "al-row__main", node("div", "al-row__title", t("obDevicesMobileGroup"))),
              ),
              mChips,
            );
          }

          const allWidths = [...new Set([...STANDARD_WIDTHS, ...state.stEditWebWidths])].sort((a, b) => a - b);
          const wChips = node("div", "al-chip-group");
          for (const w of allWidths) {
            const activeChip = state.stEditWebWidths.includes(w);
            const chip = node("button", `al-tag al-tag--btn${activeChip ? " al-tag--selected" : ""}`,
              activeChip ? createIcon("check") : null,
              `${w}px`,
            );
            chip.type = "button";
            chip.setAttribute("aria-pressed", String(activeChip));
            chip.addEventListener("click", () => {
              if (activeChip) state.stEditWebWidths = state.stEditWebWidths.filter((x) => x !== w);
              else state.stEditWebWidths = [...state.stEditWebWidths, w].sort((a, b) => a - b);
              render();
            });
            wChips.append(chip);
          }
          const customInput = node("input", "al-input al-input--sm");
          customInput.type = "number";
          customInput.min = "240";
          customInput.max = "3840";
          customInput.placeholder = t("obDevicesCustomWidthPlaceholder");
          customInput.value = state.stEditCustomWidth;
          customInput.addEventListener("input", () => { state.stEditCustomWidth = customInput.value; });
          const addBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("plus"), t("obDevicesAddWidth"));
          addBtn.type = "button";
          addBtn.addEventListener("click", () => {
            const val = Number.parseInt(state.stEditCustomWidth, 10);
            if (!Number.isInteger(val) || val < 240 || val > 3840) {
              showToast(t("obDevicesWidthError"));
              return;
            }
            if (!state.stEditWebWidths.includes(val)) {
              state.stEditWebWidths = [...state.stEditWebWidths, val].sort((a, b) => a - b);
            }
            state.stEditCustomWidth = "";
            render();
          });

          editGroup.append(
            node("div", "al-row",
              node("div", "al-row__main", node("div", "al-row__title", t("obDevicesWebWidthsGroup"))),
            ),
            node("div", "al-chip-bar al-chip-wrap--bordered",
              wChips,
              node("div", "al-inline-actions", customInput, addBtn),
            ),
          );

          const cancelBtn = node("button", "al-btn", t("stDevicesCancel"));
          cancelBtn.type = "button";
          cancelBtn.addEventListener("click", () => {
            state.stOverwriteConflictName = null;
            state.stDevicesMode = "list";
            render();
          });

          const totalEditTargets = state.stEditSelectedTargetKeys.length + state.stEditWebWidths.length;
          const saveBtn = node("button", "al-btn al-btn--prominent", t("stDevicesSaveChanges"));
          saveBtn.type = "button";
          saveBtn.disabled = state.devicesBusy || totalEditTargets === 0;
          saveBtn.addEventListener("click", () => void saveSettingsPreset(false));

          paneBody.append(editGroup, node("div", "al-actions-end", cancelBtn, saveBtn), buildSharedPresetNotice());
        } else if (state.devicesBusy && !state.deviceData) {
          paneBody.append(
            node("div", "al-group",
              node("div", "al-row",
                node("div", "al-row__main", node("div", "al-row__title", t("loading"))),
              ),
            ),
            buildSharedPresetNotice(),
          );
        } else if (names.length === 0) {
          const createFirstBtn = node("button", "al-btn al-btn--prominent", createIcon("plus"), t("stDevicesCreateFirst"));
          createFirstBtn.type = "button";
          createFirstBtn.addEventListener("click", () => openEditor(null));
          paneBody.append(
            node("div", "al-empty-box",
              node("div", "al-empty-box__icon", createIcon("devices")),
              node("h2", "al-empty-box__title", t("stDevicesEmptyTitle")),
              node("p", "al-empty-box__desc", t("stDevicesEmptyDesc")),
              createFirstBtn,
            ),
            buildSharedPresetNotice(),
          );
        } else {
          const config = state.deviceData;
          const group = node("div", "al-group");
          for (const name of names) {
            const p = config.presets[name];
            const defLabel = defaultBadgeLabel(config, name);
            const isDef = Boolean(defLabel);

            const titleEl = node("div", "al-row__title", name);
            if (defLabel) titleEl.append(buildBadge("accent", null, defLabel));

            const devSummary = p.targets?.length
              ? p.targets.map((d) => `${d.device} · ${d.os}`).join(" · ")
              : t("stDevicesNoMobileShort");
            const webSummary = p.web?.widths?.length
              ? t("stDevicesWebShort", { widths: p.web.widths.map((w) => `${w}px`).join(", ") })
              : "";
            const subText = webSummary ? `${devSummary}  /  ${webSummary}` : devSummary;

            const end = node("div", "al-row__end");
            if (!isDef) {
              const defBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("stDevicesSetDefault"));
              defBtn.type = "button";
              defBtn.disabled = state.devicesBusy;
              defBtn.addEventListener("click", async (ev) => {
                ev.stopPropagation();
                state.devicesBusy = true;
                try {
                  await sendDeviceChange({ action: "set-default", name });
                  showToast(t("stDevicesDefaultToast", { name }));
                } catch (err) {
                  state.devicesError = String(err?.message ?? err);
                } finally {
                  state.devicesBusy = false;
                  render();
                }
              });
              end.append(defBtn);
            }
            const editBtn = node("button", "al-btn al-btn--sm", t("stDevicesEdit"));
            editBtn.type = "button";
            editBtn.addEventListener("click", (ev) => { ev.stopPropagation(); openEditor(name); });
            end.append(editBtn);

            const delBtn = node("button", "al-btn al-btn--danger al-btn--sm", t("stDevicesDelete"));
            delBtn.type = "button";
            delBtn.disabled = state.devicesBusy;
            delBtn.addEventListener("click", async (ev) => {
              ev.stopPropagation();
              state.devicesBusy = true;
              try {
                await sendDeviceChange({ action: "delete", name });
                showToast(t("stDevicesDeletedToast", { name }));
              } catch (err) {
                state.devicesError = String(err?.message ?? err);
              } finally {
                state.devicesBusy = false;
                render();
              }
            });
            end.append(delBtn);

            const row = node("div", `al-row al-row--selectable${state.stSelectedPresetName === name ? " al-row--selected" : ""}`,
              node("div", "al-row__main", titleEl, node("div", "al-row__sub", subText)),
              end,
            );
            row.addEventListener("click", () => { state.stSelectedPresetName = name; render(); });
            group.append(row);
          }

          paneBody.append(
            node("div", "",
              node("div", "al-group-header", node("p", "al-group-title", t("stDevicesListTitle", { count: names.length }))),
              group,
            ),
            buildSharedPresetNotice(),
          );
        }
      }

      // ── Tab: Updates ──
      else if (state.settingsTab === "updates") {
        paneTitle = t("stNavUpdates");
        const up = state.updaterStatus ?? {
          phase: "idle",
          currentVersion: state.appVersion,
          autoCheckEnabled: true,
          configured: true,
          lastCheckedAt: null,
          downloadedBytes: 0,
          totalBytes: null,
        };
        const phase = up.phase || "idle";
        const checkedLabel = up.lastCheckedAt
          ? new Date(up.lastCheckedAt).toLocaleString()
          : t("stUpdatesNeverChecked");

        const checkBtn = node("button", `al-btn${(phase === "idle" || phase === "up_to_date") && outdatedCount === 0 ? " al-btn--prominent" : ""}`,
          phase === "checking" ? t("stUpdatesChecking") : t("stUpdatesCheckCta"),
        );
        checkBtn.type = "button";
        checkBtn.disabled = phase === "checking" || phase === "downloading" || phase === "installing";
        checkBtn.addEventListener("click", () => void triggerUpdateCheck());

        const autoSwitch = node("button", "al-switch");
        autoSwitch.type = "button";
        autoSwitch.setAttribute("role", "switch");
        autoSwitch.setAttribute("aria-checked", String(Boolean(up.autoCheckEnabled)));
        autoSwitch.setAttribute("aria-label", t("stUpdatesAutoTitle"));
        autoSwitch.addEventListener("click", () => void toggleAutoCheckUpdates());

        paneBody.append(
          node("div", "al-group",
            node("div", "al-row",
              node("div", "al-app-identity",
                createAppIcon(44),
                node("div", "",
                  node("div", "al-row__title", "Alibai", node("span", "al-tag", formatVersion(up.currentVersion || state.appVersion))),
                  node("div", "al-row__sub", t("stUpdatesAppSub", { checked: checkedLabel })),
                ),
              ),
              node("div", "al-row__end",
                phase === "up_to_date" ? buildBadge("pass", "check", t("stUpdatesLatestBadge")) : null,
                checkBtn,
              ),
            ),
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("stUpdatesAutoTitle")),
                node("div", "al-row__sub", t("stUpdatesAutoSub")),
              ),
              node("div", "al-row__end", autoSwitch),
            ),
          ),
        );

        if (phase === "available" || phase === "downloading" || phase === "installing") {
          const installBtn = node("button", "al-btn al-btn--prominent", t("stUpdatesInstallRestart"));
          installBtn.type = "button";
          installBtn.disabled = phase !== "available";
          installBtn.addEventListener("click", () => void triggerUpdateInstall());

          const percent = up.totalBytes && up.totalBytes > 0
            ? Math.min(100, Math.round((up.downloadedBytes / up.totalBytes) * 100))
            : 0;
          const subText = phase === "downloading"
            ? t("stUpdatesDownloading", { percent })
            : phase === "installing"
              ? t("stUpdatesInstalling")
              : t("stUpdatesAvailableSub", { current: up.currentVersion || state.appVersion });

          const availCard = node("div", "al-group",
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title",
                  t("stUpdatesAvailableTitle", { version: up.availableVersion || "" }),
                  buildBadge("accent", null, t("stBadgeNewVersion")),
                ),
                node("div", "al-row__sub", subText),
                phase === "downloading"
                  ? (() => {
                      const bar = node("progress", "al-progress");
                      bar.max = 100;
                      bar.value = percent;
                      return bar;
                    })()
                  : null,
              ),
              node("div", "al-row__end", installBtn),
            ),
          );
          if (up.releaseNotes) {
            availCard.append(
              node("div", "al-row al-row--top",
                node("div", "al-row__main",
                  node("div", "al-row__title", t("stUpdatesNotesTitle")),
                  node("pre", "al-release-notes-pre", up.releaseNotes),
                ),
              ),
            );
          }
          paneBody.append(availCard);
        } else if (phase === "error") {
          const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRecheck"));
          retryBtn.type = "button";
          retryBtn.addEventListener("click", () => void triggerUpdateCheck());
          paneBody.append(buildBanner(
            "fail",
            "alert",
            t("stUpdatesErrorTitle"),
            up.error || t("stUpdatesErrorDesc"),
            [retryBtn],
          ));
        } else if (phase === "unconfigured") {
          paneBody.append(buildBanner("info", "info", t("stUpdatesUnconfiguredTitle"), t("stUpdatesUnconfiguredDesc")));
        }

        // Outdated skill alert banner -> jumps directly to Agents tab with outdated agents pre-selected!
        if (outdatedCount > 0) {
          const bundledVer = state.skillsSnapshot?.bundledVersion || "0.10.0";
          const outdatedNames = [];
          if (state.skillsSnapshot?.shared?.status === "outdated") {
            outdatedNames.push(t("obAgentsSharedTitle"));
          }
          for (const a of outdatedAgents) {
            if (!a.usesSharedPathOnly) outdatedNames.push(a.name);
          }
          const jumpBtn = node("button",
            `al-btn${phase !== "available" && phase !== "error" ? " al-btn--prominent" : " al-btn--outline"} al-btn--sm`,
            t("stUpdatesSkillNoticeCta"),
          );
          jumpBtn.type = "button";
          jumpBtn.addEventListener("click", () => {
            state.skillsSelected = new Set(outdatedAgents.filter((a) => !a.usesSharedPathOnly).map((a) => a.id));
            state.settingsTab = "agents";
            render();
          });
          paneBody.append(buildBanner(
            "info",
            "sparkles",
            t("stUpdatesSkillNoticeTitle", { version: bundledVer }),
            t("stUpdatesSkillNoticeDesc", {
              count: outdatedCount,
              names: outdatedNames.join(", "),
            }),
            [jumpBtn],
          ));
        }

        // Synced components card (bundled CLI auto-sync + skill notice)
        paneBody.append(
          node("div", "",
            node("div", "al-group-header", node("p", "al-group-title", t("stUpdatesSyncedGroup"))),
            node("div", "al-group",
              node("div", "al-row",
                node("div", "al-row__main",
                  node("div", "al-row__title", t("stUpdatesCliCardTitle")),
                  node("div", "al-row__sub", t("stUpdatesCliCardSub")),
                ),
                node("div", "al-row__end", buildBadge("pass", null, t("stUpdatesCliAutoBadge"))),
              ),
              node("div", "al-row",
                node("div", "al-row__main",
                  node("div", "al-row__title", t("stUpdatesSkillCardTitle")),
                  node("div", "al-row__sub", t("stUpdatesSkillCardSub")),
                ),
                node("div", "al-row__end", node("span", "al-tag", formatVersion(state.skillsSnapshot?.bundledVersion || "0.10.0"))),
              ),
            ),
          ),
        );
      }

      const closeBtn = node("button", "al-btn al-btn--quiet al-btn--sm", t("closeSettings"));
      closeBtn.type = "button";
      closeBtn.addEventListener("click", closeOverlay);
      headerActions.push(closeBtn);

      const paneHeader = node("div", "al-settings-pane-header al-glass",
        node("h1", "al-settings-pane-title", paneTitle),
        node("div", "al-settings-pane-actions", ...headerActions),
      );

      const main = node("div", "al-settings-main", paneHeader, paneBody);
      const win = node("section", "al-mac-window al-mac-window--settings", sidebar, main);
      win.setAttribute("role", "dialog");
      win.setAttribute("aria-modal", "true");
      win.setAttribute("aria-label", t("desktopSettingsTitle"));

      const backdrop = node("div", "al-desktop-overlay al-desktop-overlay--modal", win);
      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop) closeOverlay();
      });
      return backdrop;
    }

    function render() {
      if (!active) return;
      if (toastEl) {
        toastEl.classList.toggle("al-toast--onboarding", state.mode === "onboarding");
      }
      if (!state.mode) {
        if (overlayEl) {
          overlayEl.remove();
          overlayEl = null;
        }
        return;
      }
      const next = state.mode === "onboarding" ? renderOnboarding() : renderSettings();
      if (overlayEl) {
        overlayEl.replaceWith(next);
      } else {
        document.body.append(next);
      }
      overlayEl = next;
    }

    async function init(options) {
      host = options;
      if (!host || host.isDemo || !host.desktopInvoke) return;

      let desktopState;
      try {
        desktopState = await host.desktopInvoke("get_desktop_state");
      } catch {
        // Minimal mock or non-desktop context: stay cleanly dormant.
        return;
      }
      if (!desktopState || typeof desktopState !== "object") return;

      active = true;
      state.appVersion = desktopState.appVersion || "0.1.0";
      state.desktopSessionToken = typeof desktopState.desktopSessionToken === "string" ? desktopState.desktopSessionToken : "";
      applyReduceTransparency(Boolean(desktopState.reduceTransparency));

      // Intercept gear button in desktop mode to open the 2-column Settings window directly.
      const gearBtn = document.getElementById("settings-toggle");
      if (gearBtn) {
        gearBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          void openSettings("cli");
        });
      }

      // Also expose a button inside the legacy #settings popover for fallback / accessibility.
      const desktopSection = document.getElementById("settings-desktop");
      if (desktopSection && !document.getElementById("settings-open-desktop")) {
        const openBtn = node("button", "al-btn al-btn--outline al-btn--sm settings-open-desktop", t("openDesktopSettings"));
        openBtn.id = "settings-open-desktop";
        openBtn.type = "button";
        openBtn.addEventListener("click", () => {
          document.getElementById("settings")?.hidePopover?.();
          void openSettings("cli");
        });
        desktopSection.append(openBtn);
      }

      // Keyboard shortcut: Cmd+, (macOS) / Ctrl+, opens Settings; Escape closes Settings.
      document.addEventListener("keydown", (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === ",") {
          ev.preventDefault();
          if (state.mode === "settings") closeOverlay();
          else void openSettings("cli");
        } else if (ev.key === "Escape" && state.mode === "settings") {
          ev.preventDefault();
          closeOverlay();
        }
      });

      if (host.desktopListen) {
        host.desktopListen("alibai://open-settings", (event) => {
          const payload = event?.payload ?? {};
          void openSettings(payload.tab || "cli", Boolean(payload.checkUpdates));
        }).catch(() => {});

        host.desktopListen("alibai://accessibility-changed", (event) => {
          applyReduceTransparency(Boolean(event?.payload?.reduceTransparency));
        }).catch(() => {});

        host.desktopListen("alibai://updater-status", (event) => {
          if (event?.payload && typeof event.payload === "object") {
            state.updaterStatus = event.payload;
            render();
          }
        }).catch(() => {});
      }

      if (desktopState.pendingSettings) {
        await openSettings(desktopState.pendingSettings.tab || "cli", Boolean(desktopState.pendingSettings.checkUpdates));
      } else if (desktopState.shouldShowOnboarding) {
        await openOnboarding();
      }
    }

    function syncExternal() {
      const openBtn = document.getElementById("settings-open-desktop");
      if (openBtn && host) openBtn.textContent = t("openDesktopSettings");
      render();
    }

    return {
      init,
      openOnboarding,
      openSettings,
      closeOverlay,
      syncExternal,
      isActive: () => active,
      getState: () => ({ mode: state.mode, obStep: state.obStep, settingsTab: state.settingsTab }),
    };
  }

  window.AlibaiDesktopUI = createController();
})();
