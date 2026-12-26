"use strict";

(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const STANDARD_WIDTHS = [375, 768, 1280, 1440];
  const SHARED_SKILL_ID = "shared";
  // Official bundled local logos (zero external runtime network requests):
  // - claude: Anthropic official Claude Code VS Code extension (https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code)
  // - codex: OpenAI official Codex VS Code extension (https://marketplace.visualstudio.com/items?itemName=OpenAI.chatgpt)
  // - cursor: Cursor official brand kit (https://cursor.com/en-US/brand, General Logos/Cube/SVG/CUBE_25D.svg)
  // - antigravity: Google Antigravity official press kit (https://antigravity.google/press/)
  // - opencode: https://opencode.ai/favicon-96x96-v3.png (MIT, anomalyco/opencode)
  // - copilot: https://raw.githubusercontent.com/primer/octicons/main/icons/copilot-24.svg (MIT, primer/octicons)
  // - gemini: https://geminicli.com/icon.png (Apache-2.0, google-gemini/gemini-cli)
  // - cline: https://raw.githubusercontent.com/cline/cline/main/assets/icons/icon.png (Apache-2.0, cline/cline)
  // - kiro: https://kiro.dev/icon.svg (Kiro / AWS brand asset)
  // - pi: https://pi.dev/logo.svg (MIT, badlogic/pi-mono)
  // - grok: https://grok.com/images/apple-touch-icon.png (xAI brand asset / xai-org/grok-build Apache-2.0)
  // - kimi: https://raw.githubusercontent.com/MoonshotAI/kimi-code/main/apps/desktop/build/icon.png (MIT, MoonshotAI/kimi-code)
  // - hermes: https://raw.githubusercontent.com/NousResearch/hermes-agent/main/apps/bootstrap-installer/src-tauri/icons/128x128.png (MIT, NousResearch/hermes-agent)
  // - qwen: https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/desktop/src-tauri/icons/128x128.png (Apache-2.0, QwenLM/qwen-code)
  // - dsh: https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/apps/web/public/icon-192.png (MIT, deepseek-ai/deepseek-harness)
  // - muse: Meta Models official publisher/org avatar (https://avatars.githubusercontent.com/u/284106491?v=4, matches https://dev.meta.ai/favicon.ico);
  //         no standalone Muse Code product-specific icon is published on dev.meta.ai or meta-models/muse-code-sdk.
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

  function createAppIcon(size = 84, scope = "mark") {
    const uid = `al-proof-${size}-${scope}`;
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
    if (name === "general") {
      return svgEl("svg", base,
        svgEl("circle", { cx: 8, cy: 8, r: 2.2 }),
        svgEl("path", { d: "M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" }),
      );
    }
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
    if (name === "chevron") {
      return svgEl("svg", { ...base, width: 12, height: 12, viewBox: "0 0 12 12", "stroke-width": 1.8 },
        svgEl("path", { d: "M4.5 2.5L8 6L4.5 9.5" }),
      );
    }
    if (name === "back") {
      return svgEl("svg", { ...base, width: 14, height: 14, viewBox: "0 0 16 16", "stroke-width": 1.7 },
        svgEl("path", { d: "M10 3L5 8l5 5" }),
      );
    }
    if (name === "chevrons") {
      return svgEl("svg", { ...base, width: 10, height: 10, viewBox: "0 0 10 10", "stroke-width": 1.4 },
        svgEl("path", { d: "M2.5 4L5 1.5 7.5 4M2.5 6L5 8.5 7.5 6" }),
      );
    }
    if (name === "folder") {
      return svgEl("svg", { ...base, width: 14, height: 14, viewBox: "0 0 16 16", "stroke-width": 1.5 },
        svgEl("path", { d: "M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" }),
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
    let initPending = false;
    let overlayEl = null;
    let lastRenderedViewKey = "";
    let lastRenderedTheme = "";
    let toastEl = null;
    let toastTimer = null;
    let agentTooltipEl = null;
    let agentTooltipTrigger = null;
    let agentTooltipPinned = false;
    let agentTooltipHideTimer = null;
    let cliLoadSeq = 0;
    let cliActionSeq = 0;
    let skillsLoadSeq = 0;
    let skillsInstallSeq = 0;
    let skillsTargetInstallSeq = new Map();
    let skillsInFlightCount = 0;
    let devicesLoadSeq = 0;
    let cleanupActionSeq = 0;
    let appReturnSnapshot = null;
    let savedDevicesListScroll = null;
    let pendingLanguageFocus = null;
    let pendingManualUpdateCheck = null;
    let manualUpdateCheckSeq = 0;
    let updaterNonCheckingEventSeq = 0;
    let pendingManualCliUpdateCheck = null;
    let manualCliUpdateCheckSeq = 0;
    let cliUpdaterNonCheckingEventSeq = 0;

    const state = {
      mode: null, // null | 'onboarding' | 'settings'
      desktopState: null,
      appVersion: "0.1.0",
      desktopSessionToken: "",
      obStep: 1, // 1..5
      obNavToken: 0,
      obSessionSeq: 0,
      obFinishing: false,
      obFinishError: null,
      settingsTab: "general", // 'general' | 'cli' | 'agents' | 'devices' | 'updates'
      settingsMenuOpen: false,
      stOpenPop: null, // null | 'lang' | 'theme' | 'startView' | 'stalledMinutes'
      defaultStartView: "dashboard",
      dashboardNotifications: {
        enabled: true,
        onDecision: true,
        onCompleted: true,
        onFailureOrStalled: true,
        stalledMinutes: 10,
      },
      dashboardPrefsSaving: false,
      dashboardProviders: null,
      dashboardProvidersBusy: false,

      // CLI state
      cliStatus: null,
      cliBusy: false,
      cliActionError: null,
      cliPermissionManualCmd: null,
      cliManualExpanded: false,
      cliConfirmSwitch: false,
      cliPendingAction: null, // null | { kind: 'install' | 'repair' | 'switch' | 'user', elevate?: boolean }

      // Agents / Skills state
      skillsSnapshot: null,
      skillsLoading: false,
      skillsVerified: false,
      skillsBusy: false,
      skillsInstallingTargets: new Set(),
      skillsSelected: new Set(),
      skillsManualPick: false,
      skillsUndetectedExpanded: false,
      skillsForceOverwriteTargets: new Set(),
      skillsConflictTarget: null,
      skillsLastBackups: [], // Array<{ agent, backupPath }>
      skillsLastResult: null, // { installed: [], failed: [] }
      skillsShowAddDrawer: false,
      stUndetectedExpanded: false,

      // Shared Device Presets state
      deviceData: null,
      devicesBusy: false,
      devicesError: null,
      obStep4Mode: null, // null | 'reuse' | 'create'
      obReuseSelection: null,
      obChosenPresetName: null,
      obPresetName: "",
      obOverwriteConflictName: null,
      obOverwriteBlockedReason: null, // null | 'web' | 'app' | 'default'
      obPartialSaveRetry: null, // null | { name, presetSignature, remainingScreens }
      obBlockedDeletedPresetNames: new Set(), // durable write-block for externally deleted preset names
      obExternalDeleteNoticeName: null, // contextual UI banner visibility only
      obValidationError: null,
      obWidthError: null,
      obStep4DraftInitialized: false,
      obStep4DraftDirty: false,
      obSetDefault: false,
      obSetAppDefault: false,
      obSetWebDefault: false,
      obTargetCatalog: new Map(),
      obSelectedTargetKeys: [],
      obSelectedWebWidths: [375, 1440],
      obCustomAddedWidths: [],
      obCustomWidthOpen: false,
      obCustomWidth: "",
      stDevicesMode: "list", // 'list' | 'edit'
      stEditingOriginalName: null, // null when creating new
      stEditorOpenerKey: null,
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
      stPresetDeleteConfirmName: null,
      stPresetDeleteLastTriggerName: null,

      // Language persistence error state
      languageError: null,
      languageBusy: false,

      // Start step (Step 5)
      promptVariant: "ui", // 'ui' | 'logic'
      copiedPrompt: false,
      copyPromptFailed: false,

      // Updater state
      updaterStatus: null,
      updaterManualErrorSeq: 0,

      // Standalone terminal CLI updater state
      cliUpdaterStatus: null,
      cliUpdaterManualErrorSeq: 0,
      cliUpdaterBusyLocal: false,

      // Settings Cleanup & Reset state
      cleanupConfirmScope: null, // null | 'cli_and_skills' | 'all' | 'pending_runs'
      cleanupLastTriggerScope: null,
      cleanupActiveScope: null,
      cleanupBusy: false,
      cleanupResult: null,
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

    function ensureAgentTooltip() {
      if (!agentTooltipEl) {
        agentTooltipEl = node("div", "ob-agent-tooltip");
        agentTooltipEl.id = "al-ob-agent-tooltip";
        agentTooltipEl.setAttribute("role", "tooltip");
        agentTooltipEl.hidden = true;
        document.body.append(agentTooltipEl);
      }
      return agentTooltipEl;
    }

    function hideAgentTooltip(force = false) {
      clearTimeout(agentTooltipHideTimer);
      if (!force && agentTooltipPinned) return;
      if (agentTooltipTrigger) {
        agentTooltipTrigger.setAttribute("aria-expanded", "false");
        agentTooltipTrigger.removeAttribute("aria-describedby");
      }
      agentTooltipTrigger = null;
      agentTooltipPinned = false;
      if (agentTooltipEl) {
        agentTooltipEl.hidden = true;
        delete agentTooltipEl.dataset.forAgent;
      }
    }

    function positionAgentTooltip(trigger) {
      if (!trigger || !agentTooltipEl || agentTooltipEl.hidden) return;
      if (!trigger.isConnected) {
        hideAgentTooltip(true);
        return;
      }
      const rect = trigger.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        hideAgentTooltip(true);
        return;
      }
      const stage = trigger.closest(".ob-stage");
      if (stage) {
        const stageRect = stage.getBoundingClientRect();
        if (rect.bottom < stageRect.top || rect.top > stageRect.bottom) {
          hideAgentTooltip(true);
          return;
        }
      }
      const margin = 10;
      const gap = 8;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const tipRect = agentTooltipEl.getBoundingClientRect();
      let top = rect.bottom + gap;
      if (top + tipRect.height > vh - margin && rect.top - gap - tipRect.height >= margin) {
        top = rect.top - gap - tipRect.height;
      }
      top = Math.max(margin, Math.min(vh - margin - tipRect.height, top));
      let left = rect.left - 8;
      left = Math.max(margin, Math.min(vw - margin - tipRect.width, left));
      agentTooltipEl.style.top = `${Math.round(top)}px`;
      agentTooltipEl.style.left = `${Math.round(left)}px`;
    }

    function showAgentTooltip(trigger, text, { pin = false } = {}) {
      if (!trigger || !text) return;
      clearTimeout(agentTooltipHideTimer);
      const tip = ensureAgentTooltip();
      if (agentTooltipTrigger && agentTooltipTrigger !== trigger) {
        agentTooltipTrigger.setAttribute("aria-expanded", "false");
        agentTooltipTrigger.removeAttribute("aria-describedby");
      }
      agentTooltipTrigger = trigger;
      agentTooltipPinned = Boolean(pin);
      tip.textContent = text;
      tip.dataset.forAgent = trigger.dataset.agentInfo || "";
      tip.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      trigger.setAttribute("aria-describedby", tip.id);
      positionAgentTooltip(trigger);
    }

    function getStep3AgentHelpText(agent) {
      if (!agent) return "";
      if (agent.usesSharedPathOnly) {
        return t("obAgentsSharedOnlyHelp");
      }
      if (agent.supportsSharedSkills) {
        return agent.id === "kiro"
          ? t("obAgentsSharedSupportedKiroSub", { path: agent.displayPath })
          : t("obAgentsSharedSupportedSub", { path: agent.displayPath });
      }
      return "";
    }

    function createAgentInfoButton(agent) {
      const helpText = getStep3AgentHelpText(agent);
      if (!helpText) return null;
      const glyphSvg = svgEl(
        "svg",
        { viewBox: "0 0 12 12", width: "10", height: "10", fill: "none", "aria-hidden": "true" },
        svgEl("circle", { cx: "6", cy: "6", r: "5.2", stroke: "currentColor", "stroke-width": "1.2" }),
        svgEl("circle", { cx: "6", cy: "3.55", r: "0.75", fill: "currentColor" }),
        svgEl("line", { x1: "6", y1: "5.45", x2: "6", y2: "8.75", stroke: "currentColor", "stroke-width": "1.25", "stroke-linecap": "round" }),
      );
      const glyph = node("span", "ob-agent-info-btn__glyph", glyphSvg);
      glyph.setAttribute("aria-hidden", "true");
      const btn = node("button", "ob-agent-info-btn", glyph);
      btn.type = "button";
      btn.dataset.agentInfo = agent.id;
      btn.setAttribute("aria-label", t("obAgentsInfoAriaLabel", { name: agent.name }));
      btn.setAttribute("aria-expanded", "false");
      btn.addEventListener("mouseenter", () => {
        showAgentTooltip(btn, helpText, { pin: agentTooltipPinned && agentTooltipTrigger === btn });
      });
      btn.addEventListener("mouseleave", () => {
        clearTimeout(agentTooltipHideTimer);
        agentTooltipHideTimer = setTimeout(() => {
          if (!agentTooltipPinned && document.activeElement !== btn) {
            hideAgentTooltip(true);
          }
        }, 90);
      });
      btn.addEventListener("focus", () => {
        showAgentTooltip(btn, helpText, { pin: agentTooltipPinned && agentTooltipTrigger === btn });
      });
      btn.addEventListener("blur", () => {
        clearTimeout(agentTooltipHideTimer);
        agentTooltipHideTimer = setTimeout(() => {
          if (document.activeElement !== btn) {
            hideAgentTooltip(true);
          }
        }, 40);
      });
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (agentTooltipPinned && agentTooltipTrigger === btn && agentTooltipEl && !agentTooltipEl.hidden) {
          hideAgentTooltip(true);
        } else {
          showAgentTooltip(btn, helpText, { pin: true });
        }
      });
      return btn;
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

    function cliNeedsPrivilege(cli) {
      if (state.cliPermissionManualCmd) return true;
      if (!cli?.requiresAdmin) return false;
      const status = cli.status ?? "not_installed";
      if (status === "not_installed" || status === "broken_symlink") return true;
      if ((status === "existing_npm" || status === "existing_other") && state.cliConfirmSwitch && !cli.pathConflict && cli.canReplaceDirectly) {
        return true;
      }
      return false;
    }

    function cliIsAdminUser(cli) {
      return cli?.isAdminUser !== false;
    }

    function isAppManagedCliStatus(status) {
      return status === "installed_bundled" || status === "installed_standalone";
    }

    function isLinuxDesktop() {
      return state.desktopState?.platform === "linux";
    }

    function linkParentDir(linkPath) {
      if (!linkPath || typeof linkPath !== "string") return "";
      const trimmed = linkPath.replace(/\/+$/, "");
      const idx = trimmed.lastIndexOf("/");
      if (idx < 0) return "";
      return idx === 0 ? "/" : trimmed.slice(0, idx);
    }

    function cliLinuxPathGuidance(cli) {
      if (!isLinuxDesktop() || !isAppManagedCliStatus(cli?.status) || cli?.inPath !== false) {
        return null;
      }
      const linkPath = cli?.linkPath || defaultCliLinkPath();
      const dir = linkParentDir(linkPath) || linkPath;
      if (cli?.usesDefaultUserBin === true) {
        return {
          kind: "relogin",
          statusText: t("obCliStatusReloginNeeded"),
          badgeText: t("obCliStatusReloginBadge"),
          title: t("obCliReloginTitle"),
          desc: t("obCliReloginDesc", { path: linkPath, dir }),
          toast: t("obCliToastInstalledRelogin", { path: linkPath }),
        };
      }
      return {
        kind: "add_to_path",
        statusText: t("obCliStatusPathNeeded"),
        badgeText: t("obCliStatusPathNeededBadge"),
        title: t("obCliAddToPathTitle", { dir }),
        desc: t("obCliAddToPathDesc", { path: linkPath, dir }),
        toast: t("obCliToastInstalledAddToPath", { path: linkPath, dir }),
      };
    }

    function defaultCliLinkPath() {
      return state.desktopState?.cliLinkPath || "/usr/local/bin/alibai";
    }

    function cliPathConflictTarget(cli) {
      if (cli?.linkPath && cli.linkPath !== cli.existingPath) {
        return cli.linkPath;
      }
      return defaultCliLinkPath();
    }

    function cliManualCommand(cli) {
      return state.cliPermissionManualCmd || cli?.manualInstallCommand || DEFAULT_MANUAL_CLI_CMD;
    }

    async function loadCliStatus() {
      const seq = ++cliLoadSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      state.cliBusy = true;
      renderForSettingsTabs(["cli"]);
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
        if (isAppManagedCliStatus(nextStatus?.status)) {
          state.cliManualExpanded = false;
        }
      } catch (err) {
        if (seq !== cliLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.cliActionError = String(err?.message ?? err);
      } finally {
        if (seq === cliLoadSeq && (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken))) {
          state.cliBusy = false;
          renderForSettingsTabs(["cli"]);
        }
      }
    }

    async function runCliInstall(replaceExisting, { elevate = false, scope = null } = {}) {
      const seq = ++cliActionSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      const replacing = Boolean(replaceExisting);
      const isUserScope = scope === "user";
      const isElevated = Boolean(elevate) && !isUserScope;
      state.cliPendingAction = {
        kind: isUserScope ? "user" : (replacing ? "switch" : "install"),
        elevate: isElevated,
      };
      state.cliBusy = true;
      state.cliActionError = null;
      if (!isElevated) state.cliPermissionManualCmd = null;
      renderForSettingsTabs(["cli"]);
      try {
        const invokeArgs = { replaceExisting: replacing };
        if (isElevated) invokeArgs.elevate = true;
        if (isUserScope) invokeArgs.scope = "user";
        const res = await host.desktopInvoke("install_cli_command", invokeArgs);
        if (seq !== cliActionSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        if (res?.status) state.cliStatus = res.status;
        if (res?.outcome === "installed" || res?.outcome === "already_installed") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          state.cliPermissionManualCmd = null;
          state.cliManualExpanded = false;
          void loadCliUpdaterStatus();
          const pathGuidance = cliLinuxPathGuidance(res.status);
          showToast(
            pathGuidance
              ? pathGuidance.toast
              : t("obCliToastInstalled", { path: res.status?.linkPath || defaultCliLinkPath() }),
          );
        } else if (res?.outcome === "switched") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          state.cliPermissionManualCmd = null;
          state.cliManualExpanded = false;
          void loadCliUpdaterStatus();
          showToast(t("obCliToastSwitched"));
        } else if (res?.outcome === "repaired") {
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          state.cliPermissionManualCmd = null;
          state.cliManualExpanded = false;
          void loadCliUpdaterStatus();
          showToast(t("obCliToastRepaired"));
        } else if (res?.outcome === "auth_canceled") {
          // User canceled native macOS authorization: return cleanly to normal neutral state without error.
          state.cliActionError = null;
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
          renderForSettingsTabs(["cli"]);
        }
      }
    }

    async function runCliRepair({ elevate = false, metadataRecoveryOnly = false } = {}) {
      const seq = ++cliActionSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      const isElevated = Boolean(elevate);
      const isMetadataRecoveryOnly = Boolean(metadataRecoveryOnly);
      const wasStandaloneMetadataRecovery =
        isMetadataRecoveryOnly ||
        (state.cliStatus?.status === "installed_standalone" &&
          Boolean(state.cliStatus?.metadataNeedsRecovery || state.cliUpdaterStatus?.metadataNeedsRecovery));
      state.cliPendingAction = {
        kind: "repair",
        elevate: isElevated,
        metadataRecoveryOnly: isMetadataRecoveryOnly,
      };
      state.cliBusy = true;
      state.cliActionError = null;
      if (!isElevated) state.cliPermissionManualCmd = null;
      renderForSettingsTabs(["cli"]);
      try {
        const invokeArgs = {};
        if (isElevated) invokeArgs.elevate = true;
        if (isMetadataRecoveryOnly) invokeArgs.metadataRecoveryOnly = true;
        const res = Object.keys(invokeArgs).length > 0
          ? await host.desktopInvoke("repair_cli_command", invokeArgs)
          : await host.desktopInvoke("repair_cli_command");
        if (seq !== cliActionSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        if (res?.status) state.cliStatus = res.status;
        if (res?.outcome === "repaired" || res?.outcome === "installed" || res?.outcome === "already_installed") {
          state.cliPendingAction = null;
          state.cliPermissionManualCmd = null;
          state.cliManualExpanded = false;
          void loadCliUpdaterStatus();
          if (wasStandaloneMetadataRecovery) {
            showToast(t("stCliRecoverMetadataToast", {
              version: res.status?.activeVersion || state.cliStatus?.activeVersion || "",
            }));
          } else {
            const pathGuidance = cliLinuxPathGuidance(res.status);
            showToast(pathGuidance ? pathGuidance.toast : t("obCliToastRepaired"));
          }
        } else if (res?.outcome === "auth_canceled") {
          state.cliActionError = null;
        } else if (res?.outcome === "permission_denied") {
          if (wasStandaloneMetadataRecovery && !res.manualCommand) {
            state.cliActionError = res.message || t("stCliRecoverMetadataPermError");
          } else {
            state.cliPermissionManualCmd = res.manualCommand || res.status?.manualInstallCommand || DEFAULT_MANUAL_CLI_CMD;
          }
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
          renderForSettingsTabs(["cli"]);
        }
      }
    }

    async function runCliElevatedAction() {
      const pending = state.cliPendingAction;
      const status = state.cliStatus?.status ?? "not_installed";
      if (pending?.kind === "repair") {
        await runCliRepair({
          elevate: true,
          metadataRecoveryOnly: Boolean(pending.metadataRecoveryOnly),
        });
      } else if (
        pending?.kind === "switch" ||
        ((status === "existing_npm" || status === "existing_other") && state.cliConfirmSwitch)
      ) {
        await runCliInstall(true, { elevate: true });
      } else if (status === "broken_symlink") {
        await runCliRepair({ elevate: true });
      } else if (
        status === "installed_standalone" &&
        Boolean(state.cliStatus?.metadataNeedsRecovery || state.cliUpdaterStatus?.metadataNeedsRecovery)
      ) {
        await runCliRepair({ elevate: true, metadataRecoveryOnly: true });
      } else {
        await runCliInstall(false, { elevate: true });
      }
    }

    async function retryPendingCliAction() {
      const pending = state.cliPendingAction;
      if (pending?.kind === "repair") {
        await runCliRepair({
          elevate: Boolean(pending.elevate),
          metadataRecoveryOnly: Boolean(pending.metadataRecoveryOnly),
        });
      } else if (pending?.kind === "switch") {
        await runCliInstall(true, { elevate: Boolean(pending.elevate) });
      } else if (pending?.kind === "user") {
        await runCliInstall(false, { scope: "user" });
      } else {
        await runCliInstall(false, { elevate: Boolean(pending?.elevate) });
      }
    }

    async function loadSkills(preserveSelection = false) {
      const seq = ++skillsLoadSeq;
      const navToken = state.obNavToken;
      const sessionSeq = state.obSessionSeq;
      const startMode = state.mode;
      state.skillsLoading = true;
      state.skillsVerified = false;
      state.skillsBusy = true;
      renderForSettingsTabs(["agents", "updates"]);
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
        state.skillsVerified = true;
        // Reconcile unresolved failures against disk snapshot: keep every failure whose target is NOT up_to_date.
        if (state.skillsLastResult?.failed?.length) {
          const stillFailed = state.skillsLastResult.failed.filter((f) => {
            if (f.agent === SHARED_SKILL_ID) return snap.shared?.status !== "up_to_date";
            const a = (snap.agents ?? []).find((item) => item.id === f.agent);
            return !a || a.status !== "up_to_date";
          });
          state.skillsLastResult = {
            installed: state.skillsLastResult.installed ?? [],
            failed: stillFailed,
          };
        }
        if (state.skillsConflictTarget) {
          const conflictCleared = state.skillsConflictTarget === SHARED_SKILL_ID
            ? snap.shared?.status !== "custom"
            : (snap.agents ?? []).find((a) => a.id === state.skillsConflictTarget)?.status !== "custom";
          if (conflictCleared) state.skillsConflictTarget = null;
        }
        const hasPendingFailures = (state.skillsLastResult?.failed?.length ?? 0) > 0;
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
          state.skillsLoading = false;
          state.skillsBusy = false;
          renderForSettingsTabs(["agents", "updates"]);
        }
      }
    }

    function mergeSkillsSnapshot(nextSnap, activeSet, { allowShared = false } = {}) {
      if (!nextSnap) return;
      if (!state.skillsSnapshot) {
        const sharedVal = allowShared ? (nextSnap.shared ?? null) : null;
        const agentsVal = (nextSnap.agents ?? []).filter((a) => activeSet.has(a.id));
        const outdatedCount =
          (sharedVal?.status === "outdated" ? 1 : 0) +
          agentsVal.filter((a) => a.status === "outdated" && (!sharedVal || a.path !== sharedVal.path)).length;
        state.skillsSnapshot = allowShared
          ? nextSnap
          : {
            ...nextSnap,
            shared: sharedVal,
            agents: nextSnap.agents ?? [],
            outdatedCount,
          };
        return;
      }
      const prev = state.skillsSnapshot;
      const mergedShared = allowShared && nextSnap.shared ? nextSnap.shared : prev.shared;
      const nextById = new Map((nextSnap.agents ?? []).map((a) => [a.id, a]));
      const mergedAgents = (prev.agents ?? []).map((a) => (activeSet.has(a.id) && nextById.has(a.id) ? nextById.get(a.id) : a));
      const outdatedCount =
        (mergedShared?.status === "outdated" ? 1 : 0) +
        mergedAgents.filter((a) => a.status === "outdated" && (!mergedShared || a.path !== mergedShared.path)).length;
      state.skillsSnapshot = {
        ...prev,
        bundledVersion: nextSnap.bundledVersion || prev.bundledVersion,
        shared: mergedShared,
        agents: mergedAgents,
        outdatedCount,
      };
    }

    async function installSelectedSkills(agentIds, forceOverride) {
      const unique = [...new Set(agentIds)].filter(Boolean);
      if (!unique.length) return { ok: true, stale: false, installed: [], failed: [] };
      const reqSeq = ++skillsInstallSeq;
      const loadSeqAtStart = skillsLoadSeq;
      const navToken = state.obNavToken;
      const sessionSeq = state.obSessionSeq;
      const startMode = state.mode;
      const startStep = state.obStep;
      for (const id of unique) {
        skillsTargetInstallSeq.set(id, reqSeq);
        state.skillsInstallingTargets.add(id);
      }
      skillsInFlightCount++;
      const isSameSession = () => (
        state.mode === startMode &&
        state.obSessionSeq === sessionSeq
      );
      const isSameStep = () => (
        isSameSession() &&
        (startMode !== "onboarding" || (state.obNavToken === navToken && state.obStep === startStep))
      );
      const installedAgentId = (entry) => (typeof entry === "string" ? entry : entry?.agent || "");
      const applyInstallOutcome = (installedEntries, failed, snapshot) => {
        const loadGenerationCurrent = loadSeqAtStart === skillsLoadSeq && !state.skillsLoading;
        const activeTargets = unique.filter((id) => (
          skillsTargetInstallSeq.get(id) === reqSeq &&
          (id !== SHARED_SKILL_ID || loadGenerationCurrent)
        ));
        if (!activeTargets.length) {
          return { staleTargets: true, installed: [], failed: [] };
        }
        const activeSet = new Set(activeTargets);
        const effectiveInstalledEntries = installedEntries.filter((entry) => activeSet.has(installedAgentId(entry)));
        const effectiveInstalled = effectiveInstalledEntries.map(installedAgentId);
        const effectiveFailed = failed.filter((f) => activeSet.has(f.agent));
        const canUpdateShared = activeSet.has(SHARED_SKILL_ID) && loadGenerationCurrent;
        if (snapshot) {
          mergeSkillsSnapshot(snapshot, activeSet, { allowShared: canUpdateShared });
          if (canUpdateShared) {
            state.skillsVerified = true;
          }
        }

        const newBackups = effectiveInstalledEntries
          .filter((entry) => entry && typeof entry === "object" && typeof entry.backupPath === "string" && entry.backupPath.trim())
          .map((entry) => ({ agent: entry.agent, backupPath: entry.backupPath }));
        if (newBackups.length > 0) {
          const replacedAgents = new Set(newBackups.map((b) => b.agent));
          state.skillsLastBackups = [
            ...state.skillsLastBackups.filter((b) => !replacedAgents.has(b.agent)),
            ...newBackups,
          ];
        }

        const prevInstalled = state.skillsLastResult?.installed ?? [];
        const prevFailed = state.skillsLastResult?.failed ?? [];
        const remainingFailed = prevFailed.filter((f) => !activeSet.has(f.agent));
        const mergedFailed = [...remainingFailed, ...effectiveFailed];
        const failedIds = new Set(mergedFailed.map((f) => f.agent));
        const mergedInstalled = [...new Set([
          ...prevInstalled.filter((id) => !failedIds.has(id)),
          ...effectiveInstalled.filter((id) => !failedIds.has(id)),
        ])];
        state.skillsLastResult = { installed: mergedInstalled, failed: mergedFailed };

        for (const id of effectiveInstalled) {
          state.skillsSelected.delete(id);
          state.skillsForceOverwriteTargets.delete(id);
          if (state.skillsConflictTarget === id) {
            state.skillsConflictTarget = null;
          }
        }
        for (const item of mergedFailed) {
          if (item.agent !== SHARED_SKILL_ID) {
            state.skillsSelected.add(item.agent);
          }
        }

        const agents = state.skillsSnapshot?.agents ?? [];
        if (mergedFailed.length > 0) {
          if (agents.some((a) => !a.detected && failedIds.has(a.id))) {
            state.skillsUndetectedExpanded = true;
          }
        } else if (skillsInFlightCount <= 1) {
          for (const id of activeSet) {
            state.skillsForceOverwriteTargets.delete(id);
            if (state.skillsConflictTarget === id) {
              state.skillsConflictTarget = null;
            }
          }
          if (isSameStep() && effectiveInstalled.length > 0) {
            showToast(
              newBackups.length > 0
                ? t("obAgentsBackupNotice", {
                  path: newBackups[newBackups.length - 1].backupPath.split(/[\\/]/).pop()
                    || newBackups[newBackups.length - 1].backupPath,
                })
                : t("obAgentsToastInstalled", { count: effectiveInstalled.length }),
            );
          }
        }
        return { staleTargets: false, installed: mergedInstalled, failed: mergedFailed };
      };

      // Partition targets strictly by explicit per-target overwrite consent so unconsented custom copies stay protected.
      const forcedIds = unique.filter((id) => forceOverride === true || (forceOverride !== false && state.skillsForceOverwriteTargets.has(id)));
      const safeIds = unique.filter((id) => !forcedIds.includes(id));
      const batches = [];
      if (safeIds.length) batches.push({ targets: safeIds, force: false });
      if (forcedIds.length) batches.push({ targets: forcedIds, force: true });

      state.skillsBusy = true;
      renderForSettingsTabs(["agents", "updates"]);
      const allInstalled = [];
      const allFailed = [];
      let latestSnapshot = null;
      try {
        for (const batch of batches) {
          try {
            const res = await fetch("./api/skills/install", {
              method: "POST",
              headers: skillHeaders({ "Content-Type": "application/json" }),
              body: JSON.stringify({ agents: batch.targets, force: batch.force }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (Array.isArray(data.installed)) allInstalled.push(...data.installed);
            if (Array.isArray(data.failed)) allFailed.push(...data.failed);
            if (data.snapshot) latestSnapshot = data.snapshot;
          } catch (err) {
            for (const id of batch.targets) {
              allFailed.push({ agent: id, error: String(err?.message ?? err) });
            }
          }
        }
        if (!isSameSession()) return { ok: allFailed.length === 0, stale: true, installed: allInstalled, failed: allFailed };
        const merged = applyInstallOutcome(allInstalled, allFailed, latestSnapshot);
        if (merged.staleTargets) return { ok: true, stale: true, installed: [], failed: [] };
        return { ok: merged.failed.length === 0, stale: !isSameStep(), installed: merged.installed, failed: merged.failed };
      } finally {
        if (isSameSession()) {
          for (const id of unique) {
            if (skillsTargetInstallSeq.get(id) === reqSeq) {
              state.skillsInstallingTargets.delete(id);
            }
          }
          skillsInFlightCount = Math.max(0, skillsInFlightCount - 1);
          if (!state.skillsLoading && (skillsInFlightCount === 0 || isSameStep())) {
            state.skillsBusy = false;
          }
          if (isSameStep() || (startMode === "onboarding" && state.obStep === 3)) {
            renderForSettingsTabs(["agents", "updates"]);
          }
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

    function obReuseBadgeLabel(data, name) {
      const isAppDef = defaultForScreen(data, "app") === name;
      const isWebDef = defaultForScreen(data, "web") === name;
      if (isAppDef && isWebDef) return t("obDevicesDefaultBadge");
      if (isAppDef) return t("stDevicesDefaultApp");
      if (isWebDef) return t("stDevicesDefaultWeb");
      return null;
    }

    function sortedReusePresetNames(data = state.deviceData) {
      const names = Object.keys(data?.presets ?? {});
      const appDef = defaultForScreen(data, "app");
      const webDef = defaultForScreen(data, "web");
      const rank = (name) => {
        const isApp = appDef === name;
        const isWeb = webDef === name;
        if (isApp && isWeb) return 0;
        if (isApp) return 1;
        if (isWeb) return 2;
        return 3;
      };
      return names
        .map((name, idx) => ({ name, idx, rank: rank(name) }))
        .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
        .map((item) => item.name);
    }

    function formatObPresetSummary(preset, discoveredByKey) {
      const parts = [];
      const targets = Array.isArray(preset?.targets) ? preset.targets : [];
      for (const target of targets) {
        const key = targetKey(target);
        const online = discoveredByKey.has(key);
        parts.push(online ? target.device : `${target.device} (${t("stDevicesOfflineBadge")})`);
      }
      const widths = [...new Set((preset?.web?.widths ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
        .sort((a, b) => a - b);
      if (widths.length === 1) {
        parts.push(`${widths[0]}px`);
      } else if (widths.length > 1) {
        parts.push(`${widths.slice(0, -1).join(" · ")} · ${widths[widths.length - 1]}px`);
      }
      return parts.length ? parts.join(" · ") : t("stDevicesEmptySummary");
    }

    function syncObDefaultScopesForTargets() {
      const hasMobile = state.obSelectedTargetKeys.length > 0;
      const hasWeb = state.obSelectedWebWidths.length > 0;
      if (!hasMobile) state.obSetAppDefault = false;
      if (!hasWeb) state.obSetWebDefault = false;
      if (state.obSetDefault && !state.obSetAppDefault && !state.obSetWebDefault) {
        state.obSetDefault = false;
      }
    }

    function canonicalTargetSignature(d) {
      const t = sanitizePresetTarget(d);
      const entries = Object.entries(t)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
      return JSON.stringify(Object.fromEntries(entries));
    }

    function normalizedMobileTargets(preset) {
      return [...new Set((Array.isArray(preset?.targets) ? preset.targets : []).map(canonicalTargetSignature))]
        .sort();
    }

    function normalizedWebWidths(preset) {
      return [...new Set((preset?.web?.widths ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
        .sort((a, b) => a - b);
    }

    function arraysEqual(a, b) {
      return a.length === b.length && a.every((v, i) => v === b[i]);
    }

    function presetSignature(preset) {
      const targets = Array.isArray(preset?.targets) ? preset.targets.map(sanitizePresetTarget) : [];
      const widths = normalizedWebWidths(preset);
      return JSON.stringify({ targets, ...(widths.length ? { web: { widths } } : {}) });
    }

    function getUnsafeObCollisionReason(data, name, draftPreset, wantApp, wantWeb) {
      const existing = data?.presets?.[name];
      if (!existing) return null;
      const existingMobileTargets = normalizedMobileTargets(existing);
      const draftMobileTargets = normalizedMobileTargets(draftPreset);
      const existingWebWidths = normalizedWebWidths(existing);
      const draftWebWidths = normalizedWebWidths(draftPreset);
      const existingHasMobile = existingMobileTargets.length > 0;
      const existingHasWeb = existingWebWidths.length > 0;
      const isExistingAppDef = defaultForScreen(data, "app") === name;
      const isExistingWebDef = defaultForScreen(data, "web") === name;
      const draftHasMobile = draftMobileTargets.length > 0;
      const draftHasWeb = draftWebWidths.length > 0;
      const mobileDiffers = !arraysEqual(existingMobileTargets, draftMobileTargets);
      const webDiffers = !arraysEqual(existingWebWidths, draftWebWidths);

      if (!draftHasWeb && (isExistingWebDef || existingHasWeb)) return "web";
      if (!draftHasMobile && (isExistingAppDef || existingHasMobile)) return "app";
      if (((wantApp && !wantWeb) || (isExistingWebDef && !wantWeb)) && webDiffers) return "web";
      if (((wantWeb && !wantApp) || (isExistingAppDef && !wantApp)) && mobileDiffers) return "app";
      if ((isExistingAppDef && !wantApp) || (isExistingWebDef && !wantWeb)) return "default";
      return null;
    }

    function clearObPartialSaveRetry() {
      state.obPartialSaveRetry = null;
    }

    function initObNewPresetDraft(data = state.deviceData, { fromList = false } = {}) {
      state.obStep4Mode = "create";
      state.obOverwriteConflictName = null;
      state.obOverwriteBlockedReason = null;
      state.obPartialSaveRetry = null;
      state.obExternalDeleteNoticeName = null;
      state.obValidationError = null;
      state.obWidthError = null;
      state.devicesError = null;
      state.obStep4DraftInitialized = true;
      state.obStep4DraftDirty = false;
      const mobiles = (data?.targets ?? []).filter((d) => d.platform === "ios" || d.platform === "android");
      const booted = mobiles.filter((d) => d.booted);
      const initial = (booted.length ? booted.slice(0, 1) : mobiles.slice(0, 1)).map(sanitizePresetTarget);
      state.obTargetCatalog = new Map(initial.map((target) => [targetKey(target), target]));
      state.obSelectedTargetKeys = [...state.obTargetCatalog.keys()];
      state.obSelectedWebWidths = [375, 1440];
      state.obCustomAddedWidths = [];
      state.obCustomWidthOpen = false;
      state.obCustomWidth = "";
      state.obPresetName = fromList ? t("obDevicesNewPresetDefaultName") : t("obDevicesDefaultPresetName");
      state.obSetDefault = false;
      state.obSetAppDefault = false;
      state.obSetWebDefault = false;
    }

    function applyObStep4OnLoad(data, resetDraft) {
      const names = sortedReusePresetNames(data);
      if (resetDraft) {
        if (names.length > 0) {
          const defName = defaultForScreen(data, "app") || defaultForScreen(data, "web") || names[0];
          const chosen = names.includes(defName) ? defName : names[0];
          state.stSelectedPresetName = chosen;
          if (!(state.obStep4Mode === "create" && state.obStep4DraftInitialized)) {
            state.obStep4Mode = "reuse";
            const preferred = (state.obReuseSelection && names.includes(state.obReuseSelection))
              ? state.obReuseSelection
              : (state.obChosenPresetName && names.includes(state.obChosenPresetName))
                ? state.obChosenPresetName
                : chosen;
            state.obReuseSelection = preferred;
            state.obOverwriteConflictName = null;
            state.obOverwriteBlockedReason = null;
            state.obExternalDeleteNoticeName = null;
            state.obValidationError = null;
            state.obWidthError = null;
          }
        } else {
          state.stSelectedPresetName = "";
          state.obReuseSelection = null;
          if (!(state.obStep4Mode === "create" && state.obStep4DraftInitialized)) {
            initObNewPresetDraft(data, { fromList: false });
          }
        }
        return;
      }
      if (state.obStep4Mode === "reuse") {
        if (names.length === 0) {
          state.obReuseSelection = null;
          initObNewPresetDraft(data, { fromList: false });
        } else if (!state.obReuseSelection || !names.includes(state.obReuseSelection)) {
          state.obReuseSelection = names[0];
        }
      }
    }

    async function loadDevices(resetDraft = false) {
      const seq = ++devicesLoadSeq;
      const navToken = state.obNavToken;
      const startMode = state.mode;
      state.devicesBusy = true;
      state.devicesError = null;
      renderForSettingsTabs(["devices"]);
      try {
        const res = await fetch("./api/devices", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== devicesLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.deviceData = data;
        applyObStep4OnLoad(data, resetDraft);
      } catch (err) {
        if (seq !== devicesLoadSeq || (startMode === "onboarding" && (state.mode !== "onboarding" || state.obNavToken !== navToken))) {
          return;
        }
        state.devicesError = String(err?.message ?? err);
      } finally {
        if (seq === devicesLoadSeq && (startMode !== "onboarding" || (state.mode === "onboarding" && state.obNavToken === navToken))) {
          state.devicesBusy = false;
          renderForSettingsTabs(["devices"]);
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
      renderForSettingsTabs(["updates"]);
    }

    function settleManualUpdateCheck(nextStatus) {
      const phase = nextStatus?.phase || "idle";
      if (phase === "checking" || phase === "downloading" || phase === "installing") {
        renderForSettingsTabs(["updates"]);
        return;
      }
      const pending = pendingManualUpdateCheck;
      if (pending) pending.settled = true;
      pendingManualUpdateCheck = null;
      if (pending && phase === "error") {
        state.updaterManualErrorSeq++;
      }
      renderForSettingsTabs(["updates"]);
      if (pending?.sourceFocusKey && state.mode === "settings" && state.settingsTab === "updates" && overlayEl) {
        if (typeof pending.scrollTop === "number" && pending.scrollTop > 0) {
          const paneBodyEl = overlayEl.querySelector(".al-settings-pane-body");
          if (paneBodyEl) {
            const maxScroll = Math.max(0, paneBodyEl.scrollHeight - paneBodyEl.clientHeight);
            paneBodyEl.scrollTop = Math.min(pending.scrollTop, maxScroll);
          }
        }
        const ae = document.activeElement;
        const canRestore =
          !ae ||
          ae === document.body ||
          ae === document.documentElement ||
          !overlayEl.contains(ae) ||
          Boolean(ae.matches?.(
            '[data-focus-key="st-updates-check"], [data-focus-key="st-updates-retry"], [data-settings-tab="updates"], [data-settings-page-trigger="true"], .al-settings-pane-body',
          ));
        if (canRestore) {
          const target =
            overlayEl.querySelector(`button[data-focus-key="${pending.sourceFocusKey}"]:not([disabled])`) ||
            overlayEl.querySelector('button[data-focus-key="st-updates-check"]:not([disabled])');
          if (target && typeof target.focus === "function") {
            target.focus({ preventScroll: true });
          }
        }
      }
    }

    async function triggerUpdateCheck(sourceFocusKey = null) {
      const shouldRestoreFocus = Boolean(
        sourceFocusKey && state.mode === "settings" && state.settingsTab === "updates",
      );
      const scrollBeforeCheck = shouldRestoreFocus
        ? (overlayEl?.querySelector(".al-settings-pane-body")?.scrollTop ?? null)
        : null;
      const checkSeq = ++manualUpdateCheckSeq;
      const nonCheckingSeqAtStart = updaterNonCheckingEventSeq;
      const checkReq = {
        sourceFocusKey: shouldRestoreFocus ? sourceFocusKey : null,
        scrollTop: scrollBeforeCheck,
        settled: false,
      };
      pendingManualUpdateCheck = checkReq;
      let nextStatus = null;
      try {
        nextStatus = await host.desktopInvoke("check_for_updates");
      } catch (err) {
        nextStatus = {
          ...(state.updaterStatus ?? {}),
          phase: "error",
          currentVersion: state.appVersion,
          error: String(err?.message ?? err),
        };
      }
      if (checkSeq !== manualUpdateCheckSeq) {
        return;
      }
      if (
        nextStatus?.phase === "checking" &&
        (checkReq.settled || updaterNonCheckingEventSeq !== nonCheckingSeqAtStart)
      ) {
        return;
      }
      state.updaterStatus = nextStatus;
      settleManualUpdateCheck(state.updaterStatus);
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
      if (state.updaterStatus?.phase === "error") {
        state.updaterManualErrorSeq++;
      }
      renderForSettingsTabs(["updates"]);
    }

    async function toggleAutoCheckUpdates() {
      const next = !(state.updaterStatus?.autoCheckEnabled ?? true);
      try {
        state.updaterStatus = await host.desktopInvoke("set_auto_check_updates", { enabled: next });
      } catch {
        // Ignore error and keep previous state.
      }
      renderForSettingsTabs(["updates"]);
    }

    function isCliUpdaterBusyPhase(phase) {
      return phase === "checking" || phase === "downloading" || phase === "verifying" || phase === "installing";
    }

    async function loadCliUpdaterStatus() {
      try {
        const snap = await host.desktopInvoke("get_cli_updater_status");
        if (snap && typeof snap === "object") {
          state.cliUpdaterStatus = snap;
        }
      } catch {
        // Standalone CLI updater command unavailable in partial mock.
      }
      renderForSettingsTabs(["cli"]);
    }

    function settleManualCliUpdateCheck(nextStatus) {
      const phase = nextStatus?.phase || "idle";
      if (isCliUpdaterBusyPhase(phase)) {
        renderForSettingsTabs(["cli"]);
        return;
      }
      state.cliUpdaterBusyLocal = false;
      const pending = pendingManualCliUpdateCheck;
      if (pending) pending.settled = true;
      pendingManualCliUpdateCheck = null;
      if (pending && (phase === "error" || phase === "permission_denied")) {
        state.cliUpdaterManualErrorSeq++;
      }
      renderForSettingsTabs(["cli"]);
      if (pending?.sourceFocusKey && state.mode === "settings" && state.settingsTab === "cli" && overlayEl) {
        if (typeof pending.scrollTop === "number" && pending.scrollTop > 0) {
          const paneBodyEl = overlayEl.querySelector(".al-settings-pane-body");
          if (paneBodyEl) {
            const maxScroll = Math.max(0, paneBodyEl.scrollHeight - paneBodyEl.clientHeight);
            paneBodyEl.scrollTop = Math.min(pending.scrollTop, maxScroll);
          }
        }
        const ae = document.activeElement;
        const canRestore =
          !ae ||
          ae === document.body ||
          ae === document.documentElement ||
          !overlayEl.contains(ae) ||
          Boolean(ae.matches?.(
            '[data-focus-key="st-cli-update-check"], [data-focus-key="st-cli-update-retry"], [data-focus-key="st-cli-update-install"], [data-settings-tab="cli"], [data-settings-page-trigger="true"], .al-settings-pane-body',
          ));
        if (canRestore) {
          const target =
            overlayEl.querySelector(`button[data-focus-key="${pending.sourceFocusKey}"]:not([disabled])`) ||
            overlayEl.querySelector('button[data-focus-key="st-cli-update-check"]:not([disabled])');
          if (target && typeof target.focus === "function") {
            target.focus({ preventScroll: true });
          }
        }
      }
    }

    async function triggerCliUpdateCheck(sourceFocusKey = null) {
      if (state.cliUpdaterBusyLocal || isCliUpdaterBusyPhase(state.cliUpdaterStatus?.phase) || state.cleanupBusy) {
        return;
      }
      const shouldRestoreFocus = Boolean(
        sourceFocusKey && state.mode === "settings" && state.settingsTab === "cli",
      );
      const scrollBeforeCheck = shouldRestoreFocus
        ? (overlayEl?.querySelector(".al-settings-pane-body")?.scrollTop ?? null)
        : null;
      const checkSeq = ++manualCliUpdateCheckSeq;
      const nonCheckingSeqAtStart = cliUpdaterNonCheckingEventSeq;
      const checkReq = {
        sourceFocusKey: shouldRestoreFocus ? sourceFocusKey : null,
        scrollTop: scrollBeforeCheck,
        settled: false,
      };
      pendingManualCliUpdateCheck = checkReq;
      state.cliUpdaterBusyLocal = true;
      renderForSettingsTabs(["cli"]);
      let nextStatus = null;
      try {
        nextStatus = await host.desktopInvoke("check_for_cli_updates");
      } catch (err) {
        nextStatus = {
          ...(state.cliUpdaterStatus ?? {}),
          phase: "error",
          currentAppVersion: state.appVersion,
          error: String(err?.message ?? err),
          errorCode: "network_error",
        };
      } finally {
        state.cliUpdaterBusyLocal = false;
      }
      if (checkSeq !== manualCliUpdateCheckSeq) {
        return;
      }
      if (
        nextStatus?.phase === "checking" &&
        (checkReq.settled || cliUpdaterNonCheckingEventSeq !== nonCheckingSeqAtStart)
      ) {
        return;
      }
      state.cliUpdaterStatus = nextStatus;
      settleManualCliUpdateCheck(state.cliUpdaterStatus);
    }

    async function triggerCliUpdateInstall() {
      if (state.cliUpdaterBusyLocal || isCliUpdaterBusyPhase(state.cliUpdaterStatus?.phase) || state.cliBusy || state.cleanupBusy) {
        return;
      }
      const needsAdminElevation = Boolean(
        state.cliUpdaterStatus?.requiresAdmin ||
        state.cliStatus?.cliScope === "global" ||
        state.cliStatus?.requiresAdmin,
      );
      state.cliUpdaterBusyLocal = true;
      renderForSettingsTabs(["cli"]);
      let nextStatus = null;
      try {
        const args = needsAdminElevation ? { elevate: true } : {};
        nextStatus = await host.desktopInvoke("install_available_cli_update", args);
      } catch (err) {
        nextStatus = {
          ...(state.cliUpdaterStatus ?? {}),
          phase: "error",
          currentAppVersion: state.appVersion,
          error: String(err?.message ?? err),
          errorCode: "install_failed",
        };
      } finally {
        state.cliUpdaterBusyLocal = false;
      }
      if (nextStatus && typeof nextStatus === "object") {
        state.cliUpdaterStatus = nextStatus;
        if (nextStatus.phase === "updated") {
          showToast(t("stCliUpdateToastUpdated", { version: nextStatus.currentCliVersion || "" }));
          void loadCliStatus();
        } else if (nextStatus.phase === "error" || nextStatus.phase === "permission_denied") {
          state.cliUpdaterManualErrorSeq++;
        }
      }
      renderForSettingsTabs(["cli"]);
    }

    function resetOnboardingTransientState() {
      state.cliBusy = false;
      state.cliManualExpanded = false;
      state.skillsBusy = false;
      state.devicesBusy = false;
      state.obFinishing = false;
      state.obFinishError = null;
    }

    function resetSkillsSessionTransient() {
      skillsTargetInstallSeq = new Map();
      skillsInFlightCount = 0;
      state.skillsLoading = false;
      state.skillsVerified = false;
      state.skillsInstallingTargets = new Set();
      state.skillsForceOverwriteTargets = new Set();
      state.skillsConflictTarget = null;
      state.skillsLastBackups = [];
      hideAgentTooltip(true);
    }

    function isSharedSkillSatisfied() {
      if (!state.skillsVerified || state.skillsLoading || state.skillsInstallingTargets.has(SHARED_SKILL_ID)) {
        return false;
      }
      const shared = state.skillsSnapshot?.shared ?? null;
      const failedShared = (state.skillsLastResult?.failed ?? []).some((f) => f.agent === SHARED_SKILL_ID);
      return Boolean(shared && shared.status === "up_to_date" && !failedShared);
    }

    async function goObStep(step) {
      const target = Math.max(1, Math.min(5, step));
      // Universal forward gate across ALL onboarding screens: entering Step 4 or 5 requires verified shared skill install.
      // Normal back navigation (target < state.obStep) and skipping/closing remain allowed.
      if (state.mode === "onboarding" && target >= 4 && target > state.obStep && !isSharedSkillSatisfied()) {
        return;
      }
      hideAgentTooltip(true);
      state.obNavToken++;
      resetOnboardingTransientState();
      if (target !== 2) state.cliPendingAction = null;
      if (target !== 3) {
        state.skillsLoading = false;
        state.skillsBusy = false;
        state.skillsForceOverwriteTargets.clear();
        state.skillsConflictTarget = null;
      } else {
        // Re-entering Step 3 must re-verify disk state before any forward progress opens (never trust stale prior success).
        state.skillsVerified = false;
        state.skillsLoading = true;
        state.skillsBusy = true;
      }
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
        } else {
          const failedIds = new Set((state.skillsLastResult?.failed ?? []).map((f) => f.agent));
          if ((state.skillsSnapshot?.agents ?? []).some((a) => !a.detected && failedIds.has(a.id))) {
            state.skillsUndetectedExpanded = true;
          }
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
      const snapshot = closeActiveOverlay();
      await host.refreshRuns();
      if (state.mode === null && snapshot) {
        const ae = document.activeElement;
        if (!ae || ae === document.body || ae === document.documentElement || !ae.isConnected) {
          restoreAppReturnSnapshot(snapshot, { restoreScrollAndDetails: false });
        }
      }
    }

    function setBackgroundAppHidden(hidden) {
      const appEl = document.getElementById("app");
      const headerEl = document.querySelector("header.appbar");
      if (hidden) {
        if (appEl) appEl.setAttribute("aria-hidden", "true");
        if (headerEl) headerEl.setAttribute("aria-hidden", "true");
      } else {
        if (appEl) appEl.removeAttribute("aria-hidden");
        if (headerEl) headerEl.removeAttribute("aria-hidden");
      }
    }

    function focusSettingsTabButton(tabId, preferNarrow = false) {
      if (!overlayEl) return;
      const pageTrigger = overlayEl.querySelector('button[data-settings-page-trigger="true"]');
      const sidebarBtn = overlayEl.querySelector(`.al-settings-nav button[data-settings-tab="${tabId}"]`);
      const backBtn = overlayEl.querySelector('button[data-settings-back="true"]');
      const compactBackBtn = overlayEl.querySelector('button[data-settings-back-compact="true"]');
      const candidates = preferNarrow
        ? [pageTrigger, sidebarBtn, compactBackBtn, backBtn]
        : [sidebarBtn, pageTrigger, backBtn, compactBackBtn];
      for (const el of candidates) {
        if (el && !el.disabled && typeof el.focus === "function" && el.offsetParent !== null) {
          el.focus({ preventScroll: true });
          return;
        }
      }
      if (backBtn && !backBtn.disabled && typeof backBtn.focus === "function") {
        backBtn.focus({ preventScroll: true });
      }
    }

    function cancelDevicesEditor() {
      const returnName = state.stEditingOriginalName;
      const openerKey = state.stEditorOpenerKey;
      state.stEditorOpenerKey = null;
      state.stOverwriteConflictName = null;
      state.devicesError = null;
      state.stDevicesMode = "list";
      render();
      const esc = (v) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, "\\$&"));
      const candidates = [];
      if (openerKey) candidates.push(`button[data-focus-key="${esc(openerKey)}"]`);
      if (returnName) candidates.push(`button[data-focus-key="st-preset-edit:${esc(returnName)}"]`);
      candidates.push('button[data-focus-key="st-devices-new"]', 'button[data-focus-key="st-devices-create-first"]');
      for (const sel of candidates) {
        const el = overlayEl?.querySelector(sel);
        if (el && !el.disabled && typeof el.focus === "function") {
          el.focus({ preventScroll: true });
          return;
        }
      }
      focusSettingsTabButton("devices");
    }

    function isLanguageBusy() {
      return Boolean(state.languageBusy || host?.isLanguageBusy?.());
    }

    async function selectDesktopLanguage(code) {
      if (isLanguageBusy()) return;
      const wasLangPopOpen = state.mode === "settings" && state.stOpenPop === "lang";
      if (host?.isLocaleSynced ? host.isLocaleSynced(code) : code === host.getLocale()) {
        const changed = Boolean(state.languageError || wasLangPopOpen);
        state.languageError = null;
        if (wasLangPopOpen) state.stOpenPop = null;
        if (changed) {
          render();
          if (wasLangPopOpen) {
            overlayEl?.querySelector('button[data-st-lang-trigger="true"]')?.focus?.({ preventScroll: true });
          }
        }
        return;
      }
      const activeEl = document.activeElement;
      const interactedSelector = state.mode === "onboarding"
        ? `button[data-ob-lang="${code}"]`
        : state.mode === "settings"
          ? 'button[data-st-lang-trigger="true"]'
          : null;
      if (interactedSelector && (
        !activeEl ||
        activeEl === document.body ||
        activeEl.matches?.("button[data-st-lang], button[data-st-lang-trigger], button[data-ob-lang]")
      )) {
        pendingLanguageFocus = {
          targetSelector: state.mode === "settings"
            ? 'button[data-st-lang-trigger="true"]'
            : (captureFocusSelector(activeEl) || interactedSelector),
          fallbackSelector: null,
        };
      }
      if (wasLangPopOpen) state.stOpenPop = null;
      state.languageBusy = true;
      state.languageError = null;
      render();
      let needsRender = false;
      try {
        const result = await host.setLocale(code);
        if (result && result.ok === false && !result.busy) {
          state.languageError = result.error || t("stGeneralLangSaveError");
          showToast(t("stGeneralLangSaveError"), "fail");
          needsRender = true;
        }
      } catch (err) {
        state.languageError = String(err?.message ?? err ?? t("stGeneralLangSaveError"));
        showToast(t("stGeneralLangSaveError"), "fail");
        needsRender = true;
      } finally {
        if (state.languageBusy) {
          state.languageBusy = false;
          needsRender = true;
        }
        if (needsRender) render();
      }
    }

    function closeLegacySettingsPopover() {
      const legacyPopover = document.getElementById("settings");
      if (typeof hidePopoverSafely === "function") {
        hidePopoverSafely(legacyPopover);
        return;
      }
      if (!legacyPopover || typeof legacyPopover.matches !== "function" || typeof legacyPopover.hidePopover !== "function") return;
      try {
        if (legacyPopover.matches(":popover-open")) legacyPopover.hidePopover();
      } catch {
        // Ignore on engines without Popover API support.
      }
    }

    function captureAppReturnSnapshot() {
      // Only capture when transitioning from the main app (state.mode === null) into an overlay.
      // Internal Settings <-> Onboarding transitions must preserve the original return point.
      if (state.mode !== null) return;
      const ae = document.activeElement;
      const focusEl =
        ae &&
        ae !== document.body &&
        ae !== document.documentElement &&
        (!overlayEl || !overlayEl.contains(ae))
          ? ae
          : document.getElementById("settings-toggle");
      const focusDescriptor = focusEl
        ? (host?.captureAppFocus?.(focusEl) ?? null)
        : null;
      const caseDetailsEls = document.querySelectorAll("#app .case-detail .summary details");
      const caseDetails = caseDetailsEls.length > 0
        ? { hash: location.hash, open: [...caseDetailsEls].map((details) => Boolean(details.open)) }
        : null;
      appReturnSnapshot = {
        focusEl,
        focusDescriptor,
        scroll: { x: window.scrollX || 0, y: window.scrollY || 0 },
        caseDetails,
      };
    }

    function restoreAppReturnSnapshot(snapshot, { restoreScrollAndDetails = true } = {}) {
      if (restoreScrollAndDetails && snapshot?.caseDetails && location.hash === snapshot.caseDetails.hash) {
        const detailsEls = document.querySelectorAll("#app .case-detail .summary details");
        detailsEls.forEach((details, index) => {
          if (index < snapshot.caseDetails.open.length) {
            details.open = Boolean(snapshot.caseDetails.open[index]);
          }
        });
      }
      if (restoreScrollAndDetails && snapshot?.scroll) {
        window.scrollTo(snapshot.scroll.x, snapshot.scroll.y);
      }
      const isFocusable = (el) => Boolean(
        el &&
        el.isConnected &&
        !el.disabled &&
        !el.hidden &&
        !el.closest?.("[hidden], [aria-hidden='true']") &&
        typeof el.focus === "function"
      );
      let target = null;
      if (isFocusable(snapshot?.focusEl)) {
        target = snapshot.focusEl;
      } else if (snapshot?.focusDescriptor) {
        const resolved = host?.resolveAppFocus?.(snapshot.focusDescriptor);
        if (isFocusable(resolved)) target = resolved;
      }
      if (!target) {
        const settingsToggle = document.getElementById("settings-toggle");
        if (isFocusable(settingsToggle)) target = settingsToggle;
      }
      if (!target) {
        const fallback = document.querySelector(
          '#app a, #app button:not([disabled]), header.appbar a, header.appbar button:not([disabled])',
        );
        if (isFocusable(fallback)) target = fallback;
      }
      if (target) {
        target.focus({ preventScroll: true });
      }
    }

    function closeActiveOverlay() {
      if (!state.mode) return null;
      if (state.mode === "settings" && state.cleanupBusy) return null;
      const prevMode = state.mode;
      const snapshot = appReturnSnapshot;
      appReturnSnapshot = null;
      pendingLanguageFocus = null;
      pendingManualUpdateCheck = null;
      state.obSessionSeq++;
      state.obNavToken++;
      if (prevMode === "onboarding") {
        state.skillsLastResult = null;
        state.skillsSelected = new Set();
        state.skillsManualPick = false;
        state.skillsUndetectedExpanded = false;
        state.obBlockedDeletedPresetNames = new Set();
        state.obExternalDeleteNoticeName = null;
      }
      resetSkillsSessionTransient();
      resetOnboardingTransientState();
      state.settingsMenuOpen = false;
      state.stOpenPop = null;
      state.cleanupConfirmScope = null;
      state.cleanupLastTriggerScope = null;
      state.cleanupActiveScope = null;
      state.cleanupResult = null;
      state.stPresetDeleteConfirmName = null;
      state.stPresetDeleteLastTriggerName = null;
      state.languageError = null;
      state.mode = null;
      // Render first so al-overlay-open and aria-hidden are removed before restoring scroll and focus.
      render();
      restoreAppReturnSnapshot(snapshot);
      return snapshot;
    }

    async function openOnboarding() {
      if (state.cleanupBusy) return;
      closeLegacySettingsPopover();
      captureAppReturnSnapshot();
      pendingLanguageFocus = null;
      state.obSessionSeq++;
      state.obNavToken++;
      resetSkillsSessionTransient();
      resetOnboardingTransientState();
      state.mode = "onboarding";
      state.obStep = 1;
      state.copiedPrompt = false;
      state.copyPromptFailed = false;
      state.obStep4Mode = null;
      state.obReuseSelection = null;
      state.obChosenPresetName = null;
      state.obPresetName = "";
      state.obValidationError = null;
      state.obWidthError = null;
      state.obOverwriteConflictName = null;
      state.obOverwriteBlockedReason = null;
      state.obPartialSaveRetry = null;
      state.obBlockedDeletedPresetNames = new Set();
      state.obExternalDeleteNoticeName = null;
      state.obStep4DraftInitialized = false;
      state.obStep4DraftDirty = false;
      state.obSetDefault = false;
      state.obSetAppDefault = false;
      state.obSetWebDefault = false;
      state.obTargetCatalog = new Map();
      state.obSelectedTargetKeys = [];
      state.obSelectedWebWidths = [375, 1440];
      state.obCustomAddedWidths = [];
      state.obCustomWidthOpen = false;
      state.obCustomWidth = "";
      state.skillsSnapshot = null;
      state.skillsLastResult = null;
      state.skillsSelected = new Set();
      state.skillsManualPick = false;
      state.skillsUndetectedExpanded = false;
      render();
    }

    async function openSettings(tab = "general", triggerCheck = false) {
      const normalizedTab = ["general", "cli", "agents", "devices", "updates"].includes(tab) ? tab : "general";
      const wasOpen = state.mode === "settings";

      // Protect in-flight cleanup IPC: never close, reset, or switch away while cleanup is running.
      if (wasOpen && state.cleanupBusy) {
        return;
      }

      // Preserve open pre-write confirmation dialogs (cleanup or preset delete) on repeated tray re-entry.
      if (wasOpen && (state.cleanupConfirmScope || state.stPresetDeleteConfirmName)) {
        return;
      }

      if (!wasOpen) {
        closeLegacySettingsPopover();
        captureAppReturnSnapshot();
        state.obSessionSeq++;
        state.obNavToken++;
        resetSkillsSessionTransient();
        resetOnboardingTransientState();
        state.mode = "settings";
        state.settingsTab = normalizedTab;
        state.settingsMenuOpen = false;
        state.stOpenPop = null;
        state.skillsLastResult = null;
        state.skillsManualPick = false;
        state.skillsShowAddDrawer = false;
        state.stUndetectedExpanded = false;
        state.stDevicesMode = "list";
        state.cleanupConfirmScope = null;
        state.cleanupLastTriggerScope = null;
        state.cleanupActiveScope = null;
        state.cleanupBusy = false;
        state.cleanupResult = null;
        state.stPresetDeleteConfirmName = null;
        state.stPresetDeleteLastTriggerName = null;
        state.languageError = null;
        render();
        focusSettingsTabButton(state.settingsTab);
      } else {
        const tabChanged = state.settingsTab !== normalizedTab;
        if (tabChanged) {
          state.skillsForceOverwriteTargets.clear();
          state.skillsConflictTarget = null;
          state.settingsTab = normalizedTab;
          state.settingsMenuOpen = false;
          state.stOpenPop = null;
          state.skillsShowAddDrawer = false;
          render();
          focusSettingsTabButton(state.settingsTab);
        }
      }

      const skipDevicesReload = wasOpen && state.stDevicesMode === "edit";
      await Promise.all([
        loadCliStatus(),
        loadCliUpdaterStatus(),
        loadSkills(false),
        skipDevicesReload ? Promise.resolve() : loadDevices(false),
        loadUpdaterStatus(),
      ]);
      if (triggerCheck && !state.cleanupBusy) {
        await triggerUpdateCheck();
      }
    }

    function closeOverlay() {
      if (state.mode === "settings") {
        closeActiveOverlay();
      }
    }

    function openPresetDeleteConfirm(name) {
      if (state.devicesBusy || state.cleanupBusy) return;
      state.stPresetDeleteConfirmName = name;
      state.stPresetDeleteLastTriggerName = name;
      render();
      const cancelBtn = overlayEl?.querySelector('button[data-preset-delete-cancel="true"]');
      if (cancelBtn && typeof cancelBtn.focus === "function") {
        cancelBtn.focus({ preventScroll: true });
      }
    }

    function dismissPresetDeleteConfirm() {
      if (state.devicesBusy) return;
      const restoreName = state.stPresetDeleteLastTriggerName || state.stPresetDeleteConfirmName;
      state.stPresetDeleteConfirmName = null;
      render();
      if (restoreName) {
        const esc = (v) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, "\\$&"));
        const trigger = overlayEl?.querySelector(`button[data-focus-key="st-preset-delete:${esc(restoreName)}"]`);
        if (trigger && typeof trigger.focus === "function") {
          trigger.focus({ preventScroll: true });
          return;
        }
      }
      focusSettingsTabButton("devices");
    }

    async function executePresetDelete(name) {
      if (state.devicesBusy) return;
      state.devicesBusy = true;
      state.devicesError = null;
      render();
      let deleted = false;
      try {
        await sendDeviceChange({ action: "delete", name });
        state.stPresetDeleteConfirmName = null;
        state.stPresetDeleteLastTriggerName = null;
        if (state.stSelectedPresetName === name) state.stSelectedPresetName = "";
        deleted = true;
        showToast(t("stDevicesDeletedToast", { name }));
      } catch (err) {
        state.stPresetDeleteConfirmName = null;
        state.devicesError = String(err?.message ?? err);
      } finally {
        state.devicesBusy = false;
        render();
        if (deleted) {
          const fallback =
            overlayEl?.querySelector('button[data-focus-key="st-devices-create-first"]') ||
            overlayEl?.querySelector('button[data-focus-key="st-devices-new"]');
          if (fallback && typeof fallback.focus === "function") {
            fallback.focus({ preventScroll: true });
          } else {
            focusSettingsTabButton("devices");
          }
        } else {
          focusSettingsTabButton("devices");
        }
      }
    }

    function openCleanupConfirm(scope) {
      if (state.cleanupBusy) return;
      state.cleanupConfirmScope = scope;
      state.cleanupLastTriggerScope = scope;
      render();
      const cancelBtn = overlayEl?.querySelector('button[data-cleanup-cancel="true"]');
      if (cancelBtn && typeof cancelBtn.focus === "function") {
        cancelBtn.focus({ preventScroll: true });
      }
    }

    function dismissCleanupConfirm() {
      if (state.cleanupBusy) return;
      const restoreScope = state.cleanupLastTriggerScope || state.cleanupConfirmScope;
      state.cleanupConfirmScope = null;
      render();
      if (restoreScope === "pending_runs") {
        const pendingBtn = overlayEl?.querySelector('button[data-cleanup-pending="true"]');
        if (pendingBtn && typeof pendingBtn.focus === "function") {
          pendingBtn.focus({ preventScroll: true });
          return;
        }
      }
      if (restoreScope) {
        const trigger = overlayEl?.querySelector(`button[data-cleanup-trigger="${restoreScope}"]`);
        if (trigger && typeof trigger.focus === "function") {
          trigger.focus({ preventScroll: true });
        }
      }
    }

    async function executeCleanup(scope) {
      if (state.cleanupBusy) return;
      const normalizedScope = scope === "pending_runs"
        ? "pending_runs"
        : scope === "all"
          ? "all"
          : "cli_and_skills";
      const isPendingOnly = normalizedScope === "pending_runs";
      const seq = ++cleanupActionSeq;
      state.cleanupBusy = true;
      state.cleanupActiveScope = normalizedScope;
      render();

      let cliResult = null;
      if (!isPendingOnly) {
        cliResult = { removed: [], skipped: [], failed: [], alreadyAbsent: true, status: null };
        try {
          cliResult = await host.desktopInvoke("uninstall_cli_command");
        } catch (err) {
          cliResult = {
            removed: [],
            skipped: [],
            failed: [{
              path: state.cliStatus?.linkPath || defaultCliLinkPath(),
              code: "failed",
              error: String(err?.message ?? err),
              manualCommand: null,
            }],
            alreadyAbsent: false,
            status: null,
          };
        }
      }

      let sidecarResult = null;
      let sidecarError = null;
      const ipcPayload = {
        scope: isPendingOnly
          ? "pending_runs"
          : normalizedScope === "all"
            ? "skills_and_data"
            : "skills",
      };
      try {
        sidecarResult = await host.desktopInvoke("run_desktop_cleanup_command", ipcPayload);
      } catch (err) {
        sidecarError = String(err?.message ?? err);
      }

      if (seq !== cleanupActionSeq) return;

      const cliFailed = (cliResult?.failed?.length ?? 0) > 0;
      const sidecarFailed =
        (sidecarResult?.skills?.failed?.length ?? 0) > 0 ||
        (sidecarResult?.runs?.failed?.length ?? 0) > 0 ||
        (sidecarResult?.presets?.failed?.length ?? 0) > 0 ||
        Boolean(sidecarError);
      const hasFailure = cliFailed || sidecarFailed;
      const pendingLeftovers = Array.isArray(sidecarResult?.pendingLeftovers)
        ? sidecarResult.pendingLeftovers
        : [];

      state.cleanupConfirmScope = null;
      state.cleanupActiveScope = null;
      state.cleanupBusy = false;
      state.cleanupResult = {
        scope: normalizedScope,
        cli: cliResult,
        skills: sidecarResult?.skills ?? null,
        runs: sidecarResult?.runs ?? null,
        presets: sidecarResult?.presets ?? null,
        pendingLeftovers,
        sidecarError,
      };

      // Immediately refresh affected Settings tabs and main viewer runs/empty state.
      // NEVER resets onboardingCompleted and NEVER auto-reinstalls CLI or skills.
      if (!isPendingOnly) {
        if (cliResult?.status) {
          state.cliStatus = cliResult.status;
          state.cliActionError = null;
          state.cliPermissionManualCmd = null;
          state.cliConfirmSwitch = false;
          state.cliPendingAction = null;
          void loadCliUpdaterStatus();
        } else {
          void loadCliStatus();
          void loadCliUpdaterStatus();
        }

        state.skillsLastResult = null;
        state.skillsLastBackups = [];
        state.skillsConflictTarget = null;
        state.skillsForceOverwriteTargets.clear();
        state.skillsSelected = new Set();
        if (sidecarResult?.snapshots?.skills) {
          state.skillsSnapshot = sidecarResult.snapshots.skills;
          state.skillsVerified = true;
        } else {
          void loadSkills(false);
        }
      }

      if (normalizedScope === "all") {
        state.devicesError = null;
        state.stDevicesMode = "list";
        savedDevicesListScroll = null;
        state.stSelectedPresetName = "";
        state.stOverwriteConflictName = null;
        if (sidecarResult?.snapshots?.devices) {
          state.deviceData = sidecarResult.snapshots.devices;
          await host.refreshTargets?.(sidecarResult.snapshots.devices);
        } else {
          void loadDevices(false);
          await host.refreshTargets?.();
        }
        await host.refreshRuns?.();
      } else if (isPendingOnly) {
        await host.refreshRuns?.();
      }

      showToast(t(hasFailure ? "stCleanupToastPartial" : "stCleanupToastDone"), hasFailure ? "fail" : "pass");
      render();
      const resultPanel = overlayEl?.querySelector('[data-cleanup-result="true"]');
      if (resultPanel && typeof resultPanel.scrollIntoView === "function") {
        resultPanel.scrollIntoView({ block: "nearest" });
      }
    }

    function cleanupSkipReasonLabel(reason) {
      if (reason === "separate_npm_cli") return t("stCleanupReasonSeparateNpmCli");
      if (reason === "separate_other_cli") return t("stCleanupReasonSeparateOtherCli");
      if (reason === "symlink_boundary") return t("stCleanupReasonSymlinkBoundary");
      if (reason === "custom_modified") return t("stCleanupReasonCustomModified");
      if (reason === "in_progress") return t("stCleanupReasonInProgress");
      if (reason === "invalid_run") return t("stCleanupReasonInvalidRun");
      if (reason === "pending_dir_replaced") return t("stCleanupReasonPendingDirReplaced");
      if (reason === "modified_pending_artifact") return t("stCleanupReasonModifiedPendingArtifact");
      if (reason === "unexpected_pending_entry") return t("stCleanupReasonUnexpectedPendingEntry");
      if (reason === "still_referenced") return t("stCleanupReasonStillReferenced");
      return t("stCleanupReasonOwnershipUncertain");
    }

    function cleanupFailureCodeLabel(code) {
      if (code === "permission_denied") return t("stCleanupFailPerm");
      if (code === "locked") return t("stCleanupFailLocked");
      if (code === "conflict") return t("stCleanupFailConflict");
      return t("stCleanupFailGeneric");
    }

    function renderCleanupResultPanel() {
      const result = state.cleanupResult;
      if (!result) return null;

      const removedEntries = [];
      const skippedEntries = [];
      const failedEntries = [];

      for (const item of result.cli?.removed ?? []) {
        removedEntries.push({
          label: t("stCleanupItemCli"),
          path: item.path,
          detail: t("stCleanupRemovedCli"),
        });
      }
      for (const item of result.skills?.removed ?? []) {
        removedEntries.push({
          label: t("stCleanupItemSkill", { name: item.name }),
          path: item.path || item.displayPath,
          detail: t("stCleanupRemovedSkill"),
        });
      }
      for (const item of result.runs?.removed ?? []) {
        removedEntries.push({
          label: t("stCleanupItemRun", { title: item.title || item.id }),
          path: item.path,
          detail: t("stCleanupRemovedRun"),
        });
      }
      if (result.presets && ((result.presets.removedPresets?.length ?? 0) > 0 || result.presets.defaultsCleared)) {
        const names = result.presets.removedPresets ?? [];
        removedEntries.push({
          label: t("stCleanupItemPresets"),
          path: result.presets.path,
          detail: names.length > 0
            ? t("stCleanupRemovedPresets", { count: names.length, names: names.join(", ") })
            : t("stCleanupRemovedPresetsDefaultsOnly"),
        });
      }

      for (const item of result.cli?.skipped ?? []) {
        skippedEntries.push({
          label: t("stCleanupItemCli"),
          path: item.path,
          reason: cleanupSkipReasonLabel(item.reason),
        });
      }
      for (const item of result.skills?.skipped ?? []) {
        skippedEntries.push({
          label: t("stCleanupItemSkill", { name: item.name }),
          path: item.path || item.displayPath,
          reason: cleanupSkipReasonLabel(item.reason),
        });
      }
      for (const item of result.runs?.skipped ?? []) {
        skippedEntries.push({
          label: item.title ? t("stCleanupItemRun", { title: item.title }) : t("stCleanupItemRuns"),
          path: item.path,
          reason: cleanupSkipReasonLabel(item.reason),
        });
      }
      for (const item of result.presets?.skipped ?? []) {
        skippedEntries.push({
          label: t("stCleanupItemPresets"),
          path: item.path,
          reason: cleanupSkipReasonLabel(item.reason),
        });
      }

      for (const item of result.cli?.failed ?? []) {
        failedEntries.push({
          label: t("stCleanupItemCli"),
          path: item.path,
          code: item.code,
          error: item.error,
          manualCommand: item.manualCommand || null,
        });
      }
      for (const item of result.skills?.failed ?? []) {
        failedEntries.push({
          label: t("stCleanupItemSkill", { name: item.name }),
          path: item.path || item.displayPath,
          code: item.code,
          error: item.error,
          manualCommand: null,
        });
      }
      for (const item of result.runs?.failed ?? []) {
        failedEntries.push({
          label: item.title ? t("stCleanupItemRun", { title: item.title }) : t("stCleanupItemRuns"),
          path: item.path,
          code: item.code,
          error: item.error,
          manualCommand: null,
        });
      }
      for (const item of result.presets?.failed ?? []) {
        failedEntries.push({
          label: t("stCleanupItemPresets"),
          path: item.path,
          code: item.code,
          error: item.error,
          manualCommand: null,
        });
      }
      if (result.sidecarError) {
        failedEntries.push({
          label: t("stCleanupGroupTitle"),
          path: null,
          code: "failed",
          error: result.sidecarError,
          manualCommand: null,
        });
      }

      const hasFailures = failedEntries.length > 0;
      const hasSkipped = skippedEntries.length > 0;
      const hasRemoved = removedEntries.length > 0;
      const alreadyClean = !hasFailures && !hasSkipped && !hasRemoved;
      const tone = hasFailures ? "fail" : hasSkipped ? "info" : "pass";
      const titleText = hasFailures
        ? t("stCleanupResultPartialTitle")
        : alreadyClean
          ? t("stCleanupResultAlreadyCleanTitle")
          : hasSkipped
            ? t("stCleanupResultSkippedTitle")
            : t("stCleanupResultDoneTitle");

      const pendingLeftovers = Array.isArray(result.pendingLeftovers) ? result.pendingLeftovers : [];
      const hasPendingLeftovers = hasFailures && pendingLeftovers.length > 0;
      const headerActions = [];
      if (hasPendingLeftovers) {
        const pendingBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("stCleanupPendingCta"));
        pendingBtn.type = "button";
        pendingBtn.disabled = state.cleanupBusy;
        pendingBtn.dataset.cleanupPending = "true";
        // Opens distinct pending-only confirmation dialog with 0 CLI or cleanup API calls until confirmed.
        pendingBtn.addEventListener("click", () => openCleanupConfirm("pending_runs"));
        headerActions.push(pendingBtn);
      }
      const dismissBtn = node("button", "al-btn al-btn--quiet al-btn--sm", t("stCleanupDismissCta"));
      dismissBtn.type = "button";
      dismissBtn.disabled = state.cleanupBusy;
      dismissBtn.dataset.cleanupDismiss = "true";
      dismissBtn.addEventListener("click", () => {
        const restoreScope = result.scope === "pending_runs" ? "all" : result.scope;
        state.cleanupResult = null;
        render();
        overlayEl?.querySelector(`button[data-cleanup-trigger="${restoreScope}"]`)?.focus({ preventScroll: true });
      });
      headerActions.push(dismissBtn);

      const badge = hasFailures
        ? buildBadge("fail", "alert", `${t("stCleanupFailedSection")} ${failedEntries.length}`)
        : hasSkipped
          ? buildBadge("accent", "info", `${t("stCleanupSkippedSection")} ${skippedEntries.length}`)
          : buildBadge("pass", "check", t("stCleanupResultDoneTitle"));

      const panel = node("div", `al-cleanup-result al-cleanup-result--${tone}`);
      panel.setAttribute("role", hasFailures ? "alert" : "status");
      panel.dataset.cleanupResult = "true";
      panel.dataset.cleanupResultScope = result.scope;
      panel.dataset.cleanupResultTone = tone;

      panel.append(
        node("div", "al-cleanup-result__head",
          node("div", "al-cleanup-result__title-wrap",
            badge,
            node("p", "al-cleanup-result__title", titleText),
          ),
          node("div", "al-inline-actions", ...headerActions),
        ),
      );

      if (alreadyClean) {
        panel.append(node("p", "al-cleanup-result__sub", t("stCleanupResultAlreadyCleanDesc")));
      } else if (hasPendingLeftovers) {
        panel.append(node("p", "al-cleanup-result__sub", t("stCleanupPendingHint")));
      }

      if (hasFailures) {
        const list = node("ul", "al-cleanup-result__items");
        for (const item of failedEntries) {
          const li = node("li", "al-cleanup-result__item al-cleanup-result__item--failed",
            node("div", "al-cleanup-result__item-head",
              node("span", "al-cleanup-result__item-name", item.label),
              buildBadge("fail", "alert", cleanupFailureCodeLabel(item.code)),
            ),
            item.path ? node("span", "al-cleanup-result__item-path", item.path) : null,
            node("span", "al-cleanup-result__item-reason", item.error),
          );
          if (item.manualCommand) {
            li.append(buildCodeCard(item.manualCommand));
          }
          list.append(li);
        }
        const sec = node("div", "al-cleanup-result__group",
          node("p", "al-cleanup-result__group-title", `${t("stCleanupFailedSection")} (${failedEntries.length})`),
          list,
        );
        sec.dataset.cleanupSection = "failed";
        panel.append(sec);
      }

      if (hasSkipped) {
        const list = node("ul", "al-cleanup-result__items");
        for (const item of skippedEntries) {
          list.append(
            node("li", "al-cleanup-result__item",
              node("div", "al-cleanup-result__item-head",
                node("span", "al-cleanup-result__item-name", item.label),
              ),
              item.path ? node("span", "al-cleanup-result__item-path", item.path) : null,
              node("span", "al-cleanup-result__item-reason", item.reason),
            ),
          );
        }
        const sec = node("div", "al-cleanup-result__group",
          node("p", "al-cleanup-result__group-title", `${t("stCleanupSkippedSection")} (${skippedEntries.length})`),
          list,
        );
        sec.dataset.cleanupSection = "skipped";
        panel.append(sec);
      }

      if (hasRemoved) {
        const list = node("ul", "al-cleanup-result__items");
        for (const item of removedEntries) {
          list.append(
            node("li", "al-cleanup-result__item",
              node("div", "al-cleanup-result__item-head",
                node("span", "al-cleanup-result__item-name", item.label),
              ),
              item.path ? node("span", "al-cleanup-result__item-path", item.path) : null,
              node("span", "al-cleanup-result__item-reason", item.detail),
            ),
          );
        }
        const sec = node("div", "al-cleanup-result__group",
          node("p", "al-cleanup-result__group-title", `${t("stCleanupRemovedSection")} (${removedEntries.length})`),
          list,
        );
        sec.dataset.cleanupSection = "removed";
        panel.append(sec);
      }

      return panel;
    }

    function renderCleanupConfirmDialog() {
      const scope = state.cleanupConfirmScope;
      if (!scope) return null;
      const isPending = scope === "pending_runs";
      const isAll = scope === "all";
      const pendingCount = Math.max(1, state.cleanupResult?.pendingLeftovers?.length ?? 0);
      const titleId = "al-cleanup-dialog-title";
      const descId = "al-cleanup-dialog-desc";

      const removeItems = isPending
        ? [t("stCleanupRemovePendingItem", { count: pendingCount })]
        : isAll
          ? [
              t("stCleanupRemoveCliItem"),
              t("stCleanupRemoveSkillsItem"),
              t("stCleanupRemoveRunsItem"),
              t("stCleanupRemovePresetsItem"),
            ]
          : [
              t("stCleanupRemoveCliItem"),
              t("stCleanupRemoveSkillsItem"),
            ];

      const preserveItems = isPending
        ? [
            t("stCleanupPreservePendingScopeItem"),
            t("stCleanupPreservePendingModifiedItem"),
            t("stCleanupPreserveAppPrefsItem"),
          ]
        : isAll
          ? [
              t("stCleanupPreserveInProgressItem"),
              t("stCleanupPreserveExternalItem"),
              t("stCleanupPreserveAppPrefsItem"),
            ]
          : [
              t("stCleanupPreserveRunsPresetsItem"),
              t("stCleanupPreserveExternalItem"),
              t("stCleanupPreserveAppPrefsItem"),
            ];

      const cancelBtn = node("button", "al-btn", t("stCleanupCancelCta"));
      cancelBtn.type = "button";
      cancelBtn.disabled = state.cleanupBusy;
      cancelBtn.dataset.cleanupCancel = "true";
      cancelBtn.addEventListener("click", () => dismissCleanupConfirm());

      const confirmBtn = node(
        "button",
        "al-btn al-btn--danger-solid",
        state.cleanupBusy
          ? t("stCleanupRunningCta")
          : isPending
            ? t("stCleanupPendingCta")
            : isAll
              ? t("stCleanupAllCta")
              : t("stCleanupCliSkillsCta"),
      );
      confirmBtn.type = "button";
      confirmBtn.disabled = state.cleanupBusy;
      confirmBtn.dataset.cleanupConfirm = scope;
      confirmBtn.addEventListener("click", () => void executeCleanup(scope));

      const titleEl = node("h2", "al-cleanup-dialog__title",
        isPending
          ? t("stCleanupConfirmPendingTitle")
          : isAll
            ? t("stCleanupConfirmAllTitle")
            : t("stCleanupConfirmCliSkillsTitle"),
      );
      titleEl.id = titleId;

      const leadDesc = node("p", "al-cleanup-dialog__desc");
      if (isPending) {
        leadDesc.append(node("strong", "", t("stCleanupIrreversibleTitle")), " — ", t("stCleanupPendingIrreversibleDesc"));
      } else if (isAll) {
        leadDesc.append(node("strong", "", t("stCleanupIrreversibleTitle")), " — ", t("stCleanupIrreversibleDesc"));
      } else {
        leadDesc.textContent = t("stCleanupCliSkillsSub");
      }

      const scopeSummary = node("dl", "al-cleanup-sheet__dl",
        node("dt", "", t("stCleanupWillRemoveHeading")),
        node("dd", "", node("ul", "al-cleanup-dialog__list", ...removeItems.map((item) => node("li", "", item)))),
        node("dt", "", t("stCleanupWillPreserveHeading")),
        node("dd", "", node("ul", "al-cleanup-dialog__list", ...preserveItems.map((item) => node("li", "", item)))),
      );
      scopeSummary.id = descId;

      const dialog = node("div", "al-cleanup-dialog",
        titleEl,
        leadDesc,
        scopeSummary,
        node("div", "al-cleanup-dialog__actions", cancelBtn, confirmBtn),
      );
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-labelledby", titleId);
      dialog.setAttribute("aria-describedby", descId);
      dialog.dataset.cleanupDialog = "true";
      dialog.dataset.cleanupDialogScope = scope;
      dialog.tabIndex = -1;

      dialog.addEventListener("keydown", (ev) => {
        if (ev.key !== "Tab") return;
        const focusables = [...dialog.querySelectorAll("button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex='-1'])")];
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      });

      const backdrop = node("div", "al-cleanup-modal-backdrop", dialog);
      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop && !state.cleanupBusy) {
          dismissCleanupConfirm();
        }
      });
      return backdrop;
    }

    function renderPresetDeleteConfirmDialog() {
      const name = state.stPresetDeleteConfirmName;
      if (!name) return null;
      const titleId = "al-preset-delete-dialog-title";
      const descId = "al-preset-delete-dialog-desc";
      const defLabel = state.deviceData ? defaultBadgeLabel(state.deviceData, name) : "";

      const cancelBtn = node("button", "al-btn", t("stDevicesCancel"));
      cancelBtn.type = "button";
      cancelBtn.disabled = state.devicesBusy;
      cancelBtn.dataset.presetDeleteCancel = "true";
      cancelBtn.dataset.focusKey = "st-preset-delete-cancel";
      cancelBtn.addEventListener("click", () => dismissPresetDeleteConfirm());

      const confirmBtn = node("button", "al-btn al-btn--danger-solid",
        state.devicesBusy ? t("stDevicesDeletingCta") : t("stDevicesDeleteConfirmCta"),
      );
      confirmBtn.type = "button";
      confirmBtn.disabled = state.devicesBusy;
      confirmBtn.dataset.presetDeleteConfirm = name;
      confirmBtn.dataset.focusKey = "st-preset-delete-confirm";
      confirmBtn.addEventListener("click", () => void executePresetDelete(name));

      const titleEl = node("h2", "al-cleanup-dialog__title", t("stDevicesDeleteConfirmTitle", { name }));
      titleEl.id = titleId;

      const descEl = node("p", "al-cleanup-dialog__desc", t("stDevicesDeleteConfirmDesc"));
      descEl.id = descId;

      const defaultNote = defLabel
        ? node("p", "al-cleanup-dialog__desc", t("stDevicesDeleteConfirmDefaultNote", { scope: defLabel }))
        : null;

      const dialog = node("div", "al-cleanup-dialog",
        titleEl,
        descEl,
        defaultNote,
        node("div", "al-cleanup-dialog__actions", cancelBtn, confirmBtn),
      );
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-labelledby", titleId);
      dialog.setAttribute("aria-describedby", descId);
      dialog.dataset.presetDeleteDialog = "true";
      dialog.dataset.presetDeleteName = name;
      dialog.tabIndex = -1;

      dialog.addEventListener("keydown", (ev) => {
        if (ev.key !== "Tab") return;
        const focusables = [...dialog.querySelectorAll("button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex='-1'])")];
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      });

      const backdrop = node("div", "al-cleanup-modal-backdrop", dialog);
      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop && !state.devicesBusy) {
          dismissPresetDeleteConfirm();
        }
      });
      return backdrop;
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

    function cliStatusBadge(cli, needsPriv, hasActionError) {
      if (hasActionError || cli?.status === "sidecar_missing") return buildBadge("fail", "alert", t("obCliStatusFailed"));
      if (needsPriv) return buildBadge("skip", null, t("obCliStatusPermDenied"));
      if (!cli || cli.status === "not_installed") return buildBadge("skip", null, t("obCliStatusNotInstalled"));
      if (isAppManagedCliStatus(cli.status)) {
        const pathGuidance = cliLinuxPathGuidance(cli);
        if (pathGuidance) {
          return buildBadge("accent", "info", pathGuidance.badgeText);
        }
        return buildBadge("pass", "check", state.mode === "settings" ? t("obCliStatusConnected") : t("obCliStatusInstalled"));
      }
      if (cli.status === "broken_symlink") return buildBadge("fail", "alert", t("obCliStatusBroken"));
      if (cli.status === "existing_npm") return buildBadge("accent", null, state.mode === "settings" ? t("obCliStatusNpmUsing") : t("obCliStatusNpm"));
      return buildBadge("accent", null, t("obCliStatusOther"));
    }

    function buildManualTerminalDisclosure(cli, panelId) {
      const expanded = Boolean(state.cliManualExpanded);
      const toggleBtn = node("button", "ob-disclosure ob-cli-manual-toggle",
        node("span", "ob-disclosure__chevron", createIcon("chevron")),
        node("span", "", t("obCliManualDisclosure")),
      );
      toggleBtn.type = "button";
      toggleBtn.dataset.cliManualToggle = "true";
      toggleBtn.setAttribute("aria-expanded", String(expanded));
      toggleBtn.setAttribute("aria-controls", panelId);
      toggleBtn.addEventListener("click", () => {
        state.cliManualExpanded = !state.cliManualExpanded;
        render();
      });

      const checkBtn = node("button", "al-btn al-btn--outline al-btn--sm", createIcon("refresh"), t("obCliCheckConnection"));
      checkBtn.type = "button";
      checkBtn.disabled = state.cliBusy;
      checkBtn.dataset.cliCheckConnection = "true";
      checkBtn.addEventListener("click", () => void loadCliStatus());

      const panel = node("div", "ob-cli-manual-panel",
        buildCodeCard(cliManualCommand(cli)),
        node("div", "ob-cli-manual-panel__actions", checkBtn),
      );
      panel.id = panelId;
      panel.dataset.cliManualPanel = "true";
      panel.hidden = !expanded;

      return node("div", "ob-cli-manual", toggleBtn, panel);
    }

    function buildCliPrivilegeNotice(cli, inSettings) {
      const linkPath = cli?.linkPath || defaultCliLinkPath();
      const isAdmin = cliIsAdminUser(cli);
      const userScopeReady = Boolean(cli?.userScopeAvailable && cli?.userScopeLinkPath) && (cli?.status ?? "not_installed") === "not_installed";
      const actions = [];
      let title;
      let desc;

      if (isAdmin) {
        const adminBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obCliInstallAdminCta"));
        adminBtn.type = "button";
        adminBtn.disabled = state.cliBusy;
        adminBtn.dataset.obCliAction = "elevate-install";
        adminBtn.addEventListener("click", () => void runCliElevatedAction());
        actions.push(adminBtn);

        if (userScopeReady) {
          const userBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("obCliUserScopeCta"));
          userBtn.type = "button";
          userBtn.disabled = state.cliBusy;
          userBtn.dataset.obCliAction = "user-install";
          userBtn.addEventListener("click", () => void runCliInstall(false, { scope: "user" }));
          actions.push(userBtn);
        }

        title = t("obCliPermTitle");
        desc = t("obCliPermDesc", { path: linkPath });
      } else {
        title = t("obCliNonAdminTitle");
        if (userScopeReady) {
          const userBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obCliUserScopeCta"));
          userBtn.type = "button";
          userBtn.disabled = state.cliBusy;
          userBtn.dataset.obCliAction = "user-install";
          userBtn.addEventListener("click", () => void runCliInstall(false, { scope: "user" }));
          actions.push(userBtn);
          desc = t("obCliNonAdminUserScopeDesc", { path: linkPath, userPath: cli.userScopeLinkPath });
        } else {
          desc = t("obCliNonAdminDesc", { path: linkPath });
        }
      }

      const notice = buildBanner("neutral", "info", title, desc, actions);
      notice.dataset.cliPrivilegeNotice = "true";
      const disclosure = buildManualTerminalDisclosure(cli, inSettings ? "al-st-cli-manual-panel" : "al-ob-cli-manual-panel");
      return [notice, disclosure];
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
      const needsPriv = cliNeedsPrivilege(cli);
      const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";
      const badge = cliStatusBadge(cli, needsPriv, hasFail);
      const parts = [];

      if (hasFail) {
        const failActions = [];
        const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRetry"));
        retryBtn.type = "button";
        retryBtn.disabled = state.cliBusy;
        retryBtn.dataset.obCliAction = "retry";
        retryBtn.addEventListener("click", () => void retryPendingCliAction());
        failActions.push(retryBtn);
        parts.push(buildBanner(
          "fail",
          "alert",
          t("obCliFailTitle"),
          state.cliActionError || cli?.error || t("obCliFailDesc"),
          failActions,
        ));
        if (needsPriv) {
          parts.push(buildManualTerminalDisclosure(cli, inSettings ? "al-st-cli-manual-panel" : "al-ob-cli-manual-panel"));
        }
      } else if (needsPriv) {
        parts.push(...buildCliPrivilegeNotice(cli, inSettings));
      } else if (isAppManagedCliStatus(status)) {
        const pathGuidance = cliLinuxPathGuidance(cli);
        if (pathGuidance) {
          const pathBanner = buildBanner("info", "info", pathGuidance.title, pathGuidance.desc);
          pathBanner.dataset.cliPathNotice = pathGuidance.kind;
          if (pathGuidance.kind === "relogin") {
            pathBanner.dataset.cliReloginNotice = "true";
          }
          parts.push(pathBanner);
        } else if (!inSettings) {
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
            t("obCliPathConflictDesc", { path: cli.existingPath || cli.linkPath, target: cliPathConflictTarget(cli) }),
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
            node("div", "al-row__end", node("span", "al-kv-val", cli?.linkPath || defaultCliLinkPath())),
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
                  node("span", "al-inline-code", cli?.linkPath || defaultCliLinkPath()),
                  cli?.targetPath ? document.createTextNode(` → ${cli.targetPath}`) : null,
                ),
              ),
              node("div", "al-row__end", badge),
            ),
            node("div", "al-row",
              node("div", "al-row__main",
                node("div", "al-row__title", t("obCliBundledRow")),
                node("div", "al-row__sub", isAppManagedCliStatus(status) ? t("obCliInstalledSub") : t("obCliBundledSub")),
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
      const needsPriv = cliNeedsPrivilege(cli);
      const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";
      const parts = [];

      if (hasFail) {
        const retryBtn = node("button", "al-btn al-btn--prominent al-btn--sm", createIcon("refresh"), t("obRetry"));
        retryBtn.type = "button";
        retryBtn.disabled = state.cliBusy;
        retryBtn.dataset.obCliAction = "retry";
        retryBtn.addEventListener("click", () => void retryPendingCliAction());
        parts.push(buildBanner(
          "fail",
          "alert",
          t("obCliFailTitle"),
          state.cliActionError || cli?.error || t("obCliFailDesc"),
          [retryBtn],
        ));
        if (needsPriv) {
          parts.push(buildManualTerminalDisclosure(cli, "al-ob-cli-manual-panel"));
        }
      } else if (needsPriv) {
        parts.push(...buildCliPrivilegeNotice(cli, false));
      } else if (isAppManagedCliStatus(status)) {
        const pathGuidance = cliLinuxPathGuidance(cli);
        if (pathGuidance) {
          const pathBanner = buildBanner("info", "info", pathGuidance.title, pathGuidance.desc);
          pathBanner.dataset.cliPathNotice = pathGuidance.kind;
          if (pathGuidance.kind === "relogin") {
            pathBanner.dataset.cliReloginNotice = "true";
          }
          parts.push(pathBanner);
        }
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
            t("obCliPathConflictDesc", { path: cli.existingPath || cli.linkPath, target: cliPathConflictTarget(cli) }),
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
        const sharedReady = isSharedSkillSatisfied();
        stepLabels.forEach((label, idx) => {
          const stepNum = idx + 1;
          const seg = node("button", "ob-progress-seg");
          seg.type = "button";
          seg.dataset.stepJump = String(stepNum);
          seg.setAttribute("aria-label", `${stepNum} / 5 · ${label}`);
          if (stepNum < state.obStep) seg.setAttribute("data-past", "");
          if (stepNum === state.obStep) seg.setAttribute("aria-current", "step");
          if (stepNum >= 4 && stepNum > state.obStep && !sharedReady) {
            seg.disabled = true;
            seg.setAttribute("aria-disabled", "true");
            seg.title = t("obAgentsSharedRequiredHint");
          }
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
      stage.addEventListener("scroll", () => {
        if (agentTooltipTrigger) positionAgentTooltip(agentTooltipTrigger);
      }, { passive: true });
      const footer = node("footer", "ob-card-footer");
      const footerRight = node("div", "ob-card-footer__right");
      let step4FooterAlerts = null;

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

      // ── Step 1: Welcome (centered card, Proof app icon, restored welcome copy, language switcher, NO progress bar) ──
      if (state.obStep === 1) {
        const mark = createAppIcon(69);
        mark.setAttribute("class", "ob-welcome-mark");
        const langBusy = isLanguageBusy();
        const langSeg = node("div", "al-seg ob-welcome-lang");
        langSeg.setAttribute("role", "group");
        langSeg.setAttribute("aria-label", t("languageLabel"));
        if (langBusy) langSeg.setAttribute("aria-busy", "true");
        for (const [code, label] of [["en", "English"], ["ko", "한국어"], ["ja", "日本語"]]) {
          const btn = node("button", "", label);
          btn.type = "button";
          btn.lang = code;
          btn.dataset.obLang = code;
          btn.disabled = langBusy;
          if (langBusy) btn.setAttribute("aria-busy", "true");
          btn.setAttribute("aria-pressed", String(host.getLocale() === code));
          btn.addEventListener("click", () => {
            void selectDesktopLanguage(code);
          });
          langSeg.append(btn);
        }
        content.append(
          node("div", "ob-step-heading",
            mark,
            node("h1", "", t("obWelcomeTitle")),
            node("p", "", t("obWelcomeSub")),
          ),
          langSeg,
        );

        if (state.languageError) {
          const langErr = node("div", "al-st-row__err", createIcon("alert"), node("span", "", state.languageError));
          langErr.setAttribute("role", "alert");
          langErr.dataset.stLangError = "true";
          content.append(langErr);
        }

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
        const needsPriv = cliNeedsPrivilege(cli);
        const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";
        const pathGuidance = cliLinuxPathGuidance(cli);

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
        if (hasFail) statusText = t("obCliStatusFailed");
        else if (needsPriv) statusText = t("obCliStatusPermDenied");
        else if (isAppManagedCliStatus(status)) statusText = pathGuidance ? pathGuidance.statusText : t("obCliStatusConnected");
        else if (status === "broken_symlink") statusText = t("obCliStatusBroken");
        else if (status === "existing_npm") statusText = t("obCliStatusNpm");
        else if (status === "existing_other") statusText = t("obCliStatusOther");
        else statusText = t("obCliStatusNotInstalled");

        let cliRowEnd = null;
        if (hasFail || needsPriv) {
          // Single-button discipline: the notice/error banner below owns the single primary CTA or Retry button.
          cliRowEnd = cliStatusBadge(cli, needsPriv, hasFail);
        } else if (isAppManagedCliStatus(status)) {
          if (pathGuidance) {
            const badge = cliStatusBadge(cli, needsPriv, hasFail);
            badge.dataset.obCliStatus = pathGuidance.kind === "relogin" ? "relogin-needed" : "path-needed";
            cliRowEnd = badge;
          } else {
            const btn = node("button", "ob-btn", t("obCliInstalledCta"));
            btn.type = "button";
            btn.disabled = true;
            btn.dataset.obCliAction = "installed";
            cliRowEnd = btn;
          }
        } else if (status === "broken_symlink") {
          const btn = node("button", "ob-btn", createIcon("link"), t("obCliRepairCta"));
          btn.type = "button";
          btn.disabled = state.cliBusy;
          btn.dataset.obCliAction = "repair";
          btn.addEventListener("click", () => void runCliRepair());
          cliRowEnd = btn;
        } else if (status === "existing_npm" || status === "existing_other") {
          if (cli.pathConflict || !cli.canReplaceDirectly) {
            const btn = node("button", "ob-btn", createIcon("refresh"), t("obRecheck"));
            btn.type = "button";
            btn.disabled = state.cliBusy;
            btn.dataset.obCliAction = "recheck";
            btn.addEventListener("click", () => void loadCliStatus());
            cliRowEnd = btn;
          } else if (!state.cliConfirmSwitch) {
            const btn = node("button", "ob-btn", t("obCliSwitchCta"));
            btn.type = "button";
            btn.disabled = state.cliBusy;
            btn.dataset.obCliAction = "switch";
            btn.addEventListener("click", () => { state.cliConfirmSwitch = true; render(); });
            cliRowEnd = btn;
          }
        } else {
          const btn = node("button", "ob-btn", t("obCliInstallCta"));
          btn.type = "button";
          btn.disabled = state.cliBusy;
          btn.dataset.obCliAction = "install";
          btn.addEventListener("click", () => void runCliInstall(false));
          cliRowEnd = btn;
        }

        const linkPathDisplay = cli?.existingPath || cli?.linkPath || defaultCliLinkPath();
        const versionTag = formatVersion(cli?.bundledVersion || "0.10.0");
        const cliRows = node("div", "ob-rows",
          node("div", "ob-row",
            node("div", "ob-row__info",
              node("span", "ob-row__name", "Alibai CLI"),
              node("span", "ob-row__sub", `${statusText} · ${linkPathDisplay} (${versionTag})`),
            ),
            cliRowEnd ? node("div", "ob-row__end", cliRowEnd) : null,
          ),
        );
        content.append(cliRows, ...renderOnboardingCliBanners());

        if (!isAppManagedCliStatus(status)) {
          const laterBtn = node("button", "ob-btn ob-btn--quiet", t("obCliLaterCta"));
          laterBtn.type = "button";
          laterBtn.disabled = state.cliBusy;
          laterBtn.dataset.obCliLater = "true";
          laterBtn.addEventListener("click", () => void goObStep(3));
          footer.append(laterBtn);
        }

        footerRight.append(makeBackBtn(1));
        const nextBtn = makePrimaryNextBtn(t("obNext"), () => void goObStep(3), state.cliBusy);
        nextBtn.dataset.obNav = "next";
        footerRight.append(nextBtn);
      }

      // ── Step 3: Connect Agents v2 (fixed header, sticky toolbar, neutral shared row, 2-col/1-col collapsible grid) ──
      else if (state.obStep === 3) {
        const agents = state.skillsSnapshot?.agents ?? [];
        const shared = state.skillsSnapshot?.shared ?? null;
        const detected = agents.filter((a) => a.detected);
        const undetected = agents.filter((a) => !a.detected);
        const failedMap = new Map((state.skillsLastResult?.failed ?? []).map((f) => [f.agent, f.error]));
        const sharedConflict = shared?.status === "custom";
        const sharedErr = failedMap.get(SHARED_SKILL_ID) || shared?.error || null;
        const sharedWriteFail = !sharedConflict && (Boolean(sharedErr) || shared?.status === "error");
        const failedIndividualIds = [...failedMap.keys()].filter((id) => id !== SHARED_SKILL_ID);
        const hasIndividualFailure = failedIndividualIds.length > 0;
        const selectableDetected = detected.filter((a) => !a.usesSharedPathOnly);

        const fixedHeading = node("div", "ob-step-heading ob-step-heading--fixed",
          node("h1", "", t("obAgentsTitle")),
          node("p", "", t("obAgentsDesc")),
        );
        fixedHeading.dataset.obFixedHeader = "true";
        card.append(fixedHeading);
        stage.dataset.obAgentsScroll = "true";

        // Sticky toolbar (top of scrollable list)
        const redetectBtn = node("button", "ob-linkbtn", createIcon("refresh"), t("obAgentsRedetect"));
        redetectBtn.type = "button";
        redetectBtn.dataset.focusKey = "st-agents-redetect";
        redetectBtn.disabled = state.skillsBusy;
        redetectBtn.dataset.obAgentsRedetect = "true";
        redetectBtn.addEventListener("click", async () => {
          // Refresh detection ONLY: preserve unresolved failures, user selections (including manual undetected), retry UI, and disclosure state.
          await loadSkills(true);
          const count = (state.skillsSnapshot?.agents ?? []).filter((a) => a.detected).length;
          showToast(t("obAgentsToastRedetected", { count }));
        });

        let toolbarLeft;
        if (detected.length > 0) {
          const checkedDetectedCount = selectableDetected.filter((a) => state.skillsSelected.has(a.id)).length;
          const allDetectedChecked = selectableDetected.length > 0 && checkedDetectedCount === selectableDetected.length;
          const selectAllCb = node("input", "al-check");
          selectAllCb.type = "checkbox";
          selectAllCb.checked = allDetectedChecked;
          selectAllCb.indeterminate = checkedDetectedCount > 0 && checkedDetectedCount < selectableDetected.length;
          selectAllCb.disabled = selectableDetected.length === 0;
          selectAllCb.dataset.obSelectAllAgents = "true";
          selectAllCb.addEventListener("change", () => {
            if (document.activeElement !== selectAllCb) {
              selectAllCb.focus({ preventScroll: true });
            }
            if (selectAllCb.checked) {
              selectableDetected.forEach((a) => state.skillsSelected.add(a.id));
            } else {
              selectableDetected.forEach((a) => {
                state.skillsSelected.delete(a.id);
                state.skillsForceOverwriteTargets.delete(a.id);
              });
            }
            render();
          });
          toolbarLeft = node("label", "ob-agents-toolbar__all", selectAllCb, node("span", "", t("obAgentsSelectAllDetected")));
        } else {
          toolbarLeft = node("span", "ob-agents-toolbar__empty", t("obAgentsNoneDetected"));
        }
        content.append(node("div", "ob-agents-toolbar", toolbarLeft, redetectBtn));

        // Scoped inline conflict resolution sheet (opens ONLY when user clicks "충돌 해결" on a specific target)
        if (state.skillsConflictTarget) {
          const targetId = state.skillsConflictTarget;
          const isSharedTarget = targetId === SHARED_SKILL_ID;
          const targetObj = isSharedTarget ? shared : agents.find((a) => a.id === targetId);
          const targetLabel = isSharedTarget ? t("obAgentsSharedTitle") : (targetObj?.name || targetId);
          const targetPath = isSharedTarget ? (shared?.fileDisplayPath || "~/.agents/skills/alibai/SKILL.md") : (targetObj?.displayPath || targetId);

          const replaceBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obAgentsConflictReplaceCta"));
          replaceBtn.type = "button";
          replaceBtn.disabled = state.skillsBusy;
          replaceBtn.dataset.obConflictReplace = targetId;
          replaceBtn.addEventListener("click", async () => {
            state.skillsConflictTarget = null;
            await installSelectedSkills([targetId], true);
          });

          const cancelBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("stDevicesCancel"));
          cancelBtn.type = "button";
          cancelBtn.disabled = state.skillsBusy;
          cancelBtn.dataset.obConflictCancel = "true";
          cancelBtn.addEventListener("click", () => {
            state.skillsConflictTarget = null;
            render();
          });

          const sheet = node("div", "ob-conflict-sheet",
            node("p", "ob-conflict-sheet__desc", t("obAgentsConflictPrompt", { target: targetLabel, path: targetPath })),
            node("div", "ob-conflict-sheet__actions", replaceBtn, cancelBtn),
          );
          sheet.setAttribute("role", "alert");
          sheet.dataset.obConflictSheet = targetId;
          content.append(sheet);
        }

        // Show truthful .bak backup location notice(s) after explicit overwrite
        if (state.skillsLastBackups.length > 0) {
          for (const bk of state.skillsLastBackups) {
            const notice = node("div", "ob-backup-notice",
              node("span", "ob-backup-notice__icon", createIcon("check")),
              node("span", "",
                t("obAgentsBackupNotice", { path: "" }),
                node("code", "", bk.backupPath),
              ),
            );
            notice.setAttribute("role", "status");
            notice.dataset.obBackupNotice = bk.agent;
            notice.dataset.backupPath = bk.backupPath;
            content.append(notice);
          }
        }

        // Primary list: Mandatory shared row (always top, neutral style) + detected individual rows
        const primaryListEl = node("div", "ob-agents-list");

        const sharedSubId = "al-ob-shared-desc";
        const sharedInstalling = state.skillsInstallingTargets.has(SHARED_SKILL_ID);
        let sharedSubEl;
        let sharedStateEl;
        if (sharedInstalling) {
          sharedSubEl = node("span", "ob-agent-row__sub", t("obAgentsSharedSub"));
          sharedStateEl = node("span", "ob-agent-state", node("span", "ob-spinner"), t("obAgentsStatusInstalling"));
          sharedStateEl.dataset.installingTarget = SHARED_SKILL_ID;
        } else if (sharedConflict) {
          sharedSubEl = node("span", "ob-agent-row__sub ob-agent-row__sub--fail al-row__error", t("obAgentsSharedConflictHint"));
          sharedSubEl.id = sharedSubId;
          const resolveBtn = node("button", "ob-linkbtn", t("obAgentsResolveConflict"));
          resolveBtn.type = "button";
          resolveBtn.disabled = state.skillsBusy;
          resolveBtn.dataset.resolveConflict = SHARED_SKILL_ID;
          resolveBtn.addEventListener("click", () => {
            state.skillsConflictTarget = SHARED_SKILL_ID;
            render();
          });
          sharedStateEl = node("span", "ob-agent-state ob-agent-state--fail", t("obAgentsConflictStatus"), resolveBtn);
        } else if (sharedWriteFail) {
          sharedSubEl = node("span", "ob-agent-row__sub ob-agent-row__sub--fail al-row__error", sharedErr || t("obAgentsStatusFailed"));
          sharedSubEl.id = sharedSubId;
          const retryShared = node("button", "ob-linkbtn", t("obRetry"));
          retryShared.type = "button";
          retryShared.disabled = state.skillsBusy;
          retryShared.dataset.retryAgent = SHARED_SKILL_ID;
          retryShared.addEventListener("click", () => void installSelectedSkills([SHARED_SKILL_ID]));
          sharedStateEl = node("span", "ob-agent-state ob-agent-state--fail", `! ${t("obAgentsStatusFailed")}`, retryShared);
        } else {
          sharedSubEl = node("span", "ob-agent-row__sub", t("obAgentsSharedSub"));
          if (shared?.status === "up_to_date") {
            sharedStateEl = node("span", "ob-agent-state ob-agent-state--pass", `✓ ${t("obAgentsStatusInstalled")}`);
          } else if (shared?.status === "outdated") {
            sharedStateEl = node("span", "ob-agent-state ob-agent-state--accent", t("obAgentsStatusOutdated"));
          } else {
            sharedStateEl = node("span", "ob-agent-state", t("obAgentsSharedDefaultBadge"));
          }
        }

        const sharedCb = node("input", "al-check");
        sharedCb.type = "checkbox";
        sharedCb.checked = true;
        sharedCb.disabled = true;
        sharedCb.dataset.sharedSkill = "true";
        sharedCb.setAttribute("aria-label", t("obAgentsSharedTitle"));

        const sharedRow = node("div", "ob-agent-row ob-agent-row--locked",
          sharedCb,
          node("span", "ob-folder-tile", createIcon("folder")),
          node("span", "ob-agent-row__info",
            node("span", "ob-agent-row__name", t("obAgentsSharedTitle")),
            sharedSubEl,
          ),
          sharedStateEl,
        );
        sharedRow.dataset.sharedSkillRow = "true";
        if (sharedConflict || sharedWriteFail) {
          sharedRow.setAttribute("aria-describedby", sharedSubId);
        }
        primaryListEl.append(sharedRow);

        const renderStep3AgentRow = (agent) => {
          const rowErr = failedMap.get(agent.id) || agent.error || null;
          const isCustomConflict = agent.status === "custom";
          const isWriteFail = !isCustomConflict && (Boolean(rowErr) || agent.status === "error");
          const descId = `al-ob-agent-desc-${agent.id}`;
          const infoBtn = createAgentInfoButton(agent);

          // Shared-path-only agent (Codex): checked & disabled, zero duplicate install
          if (agent.usesSharedPathOnly) {
            const lockedCb = node("input", "al-check");
            lockedCb.type = "checkbox";
            lockedCb.checked = true;
            lockedCb.disabled = true;
            lockedCb.dataset.agentId = agent.id;
            lockedCb.dataset.sharedOnlyAgent = "true";
            lockedCb.setAttribute("aria-label", `${agent.name}: ${t("obAgentsSharedConnectedBadge")}`);
            return node("div", "ob-agent-row ob-agent-row--locked",
              lockedCb,
              createAgentMark(agent.id),
              node("span", "ob-agent-row__info",
                node("span", "ob-agent-row__name-line",
                  node("span", "ob-agent-row__name", agent.name),
                  infoBtn,
                ),
              ),
              node("span", "ob-agent-state", agent.detected ? t("obAgentsSharedConnectedBadge") : t("obAgentsStatusNotDetected")),
            );
          }

          const checked = state.skillsSelected.has(agent.id);
          const checkboxId = `al-ob-agent-cb-${agent.id}`;
          const checkbox = node("input", "al-check");
          checkbox.id = checkboxId;
          checkbox.type = "checkbox";
          checkbox.checked = checked;
          checkbox.dataset.agentId = agent.id;
          checkbox.setAttribute("aria-label", agent.name);
          checkbox.addEventListener("change", () => {
            if (document.activeElement !== checkbox) {
              checkbox.focus({ preventScroll: true });
            }
            if (checkbox.checked) {
              state.skillsSelected.add(agent.id);
            } else {
              state.skillsSelected.delete(agent.id);
              state.skillsForceOverwriteTargets.delete(agent.id);
            }
            render();
          });

          let subEl = null;
          let stateEl;
          const isInstalling = state.skillsInstallingTargets.has(agent.id);
          if (isInstalling) {
            stateEl = node("span", "ob-agent-state", node("span", "ob-spinner"), t("obAgentsStatusInstalling"));
            stateEl.dataset.installingTarget = agent.id;
          } else if (isCustomConflict) {
            subEl = node("span", "ob-agent-row__sub ob-agent-row__sub--fail al-row__error", rowErr || t("obAgentsSharedConflictHint"));
            subEl.id = descId;
            const resolveBtn = node("button", "ob-linkbtn", t("obAgentsResolveConflict"));
            resolveBtn.type = "button";
            resolveBtn.disabled = state.skillsBusy;
            resolveBtn.dataset.resolveConflict = agent.id;
            resolveBtn.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              state.skillsConflictTarget = agent.id;
              render();
            });
            stateEl = node("span", "ob-agent-state ob-agent-state--fail", t("obAgentsConflictStatus"), resolveBtn);
          } else if (isWriteFail) {
            subEl = node("span", "ob-agent-row__sub ob-agent-row__sub--fail al-row__error", rowErr || t("obAgentsStatusFailed"));
            subEl.id = descId;
            const retryOne = node("button", "ob-linkbtn", t("obRetry"));
            retryOne.type = "button";
            retryOne.disabled = state.skillsBusy;
            retryOne.dataset.retryAgent = agent.id;
            retryOne.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              void installSelectedSkills([agent.id]);
            });
            stateEl = node("span", "ob-agent-state ob-agent-state--fail", `! ${t("obAgentsStatusFailed")}`, retryOne);
          } else {
            if (agent.status === "up_to_date") {
              stateEl = node("span", "ob-agent-state ob-agent-state--pass", `✓ ${t("obAgentsStatusInstalled")}`);
            } else if (agent.status === "outdated") {
              stateEl = node("span", "ob-agent-state ob-agent-state--accent", t("obAgentsStatusOutdated"));
            } else {
              stateEl = node("span", "ob-agent-state", agent.detected ? t("obAgentsStatusDetected") : t("obAgentsStatusNotDetected"));
            }
          }

          const nameLabel = node("label", "ob-agent-row__name", agent.name);
          nameLabel.htmlFor = checkboxId;

          const row = node("div", "ob-agent-row",
            checkbox,
            createAgentMark(agent.id),
            node("span", "ob-agent-row__info",
              node("span", "ob-agent-row__name-line",
                nameLabel,
                infoBtn,
              ),
              subEl,
            ),
            stateEl,
          );
          row.addEventListener("click", (ev) => {
            if (ev.target.closest("button, a, input, label")) return;
            checkbox.click();
          });
          if (isCustomConflict || isWriteFail) {
            row.setAttribute("aria-describedby", descId);
          }
          return row;
        };

        for (const agent of detected) {
          primaryListEl.append(renderStep3AgentRow(agent));
        }
        content.append(primaryListEl);

        // Collapsible undetected supported agents (collapsed by default even when 0 detected; 2-col grid / 1-col narrow)
        if (undetected.length > 0) {
          const expanded = Boolean(state.skillsUndetectedExpanded);
          const pickedUndetectedCount = undetected.filter((a) => !a.usesSharedPathOnly && state.skillsSelected.has(a.id)).length;
          const failedUndetectedCount = undetected.filter((a) => failedMap.has(a.id) || a.status === "error" || a.status === "custom").length;

          let rightMeta = null;
          if (!expanded && failedUndetectedCount > 0) {
            rightMeta = node("span", "ob-disclosure__failed", `! ${t("obAgentsStatusFailed")} ${failedUndetectedCount}`);
          } else if (pickedUndetectedCount > 0) {
            rightMeta = node("span", "ob-disclosure__picked", t("obAgentsSelectedCount", { count: pickedUndetectedCount }));
          }

          const discBtn = node("button", "ob-disclosure",
            node("span", "ob-disclosure__chevron", createIcon("chevron")),
            node("span", "", expanded ? t("obAgentsMoreHide", { count: undetected.length }) : t("obAgentsMoreShow", { count: undetected.length })),
            rightMeta,
          );
          discBtn.type = "button";
          discBtn.dataset.obUndetectedToggle = "true";
          discBtn.setAttribute("aria-expanded", String(expanded));
          discBtn.setAttribute("aria-controls", "al-ob-undetected-panel");
          discBtn.addEventListener("click", () => {
            state.skillsUndetectedExpanded = !state.skillsUndetectedExpanded;
            render();
          });

          const moreGrid = node("div", "ob-agents-more",
            ...undetected.map((a) => renderStep3AgentRow(a)),
          );
          moreGrid.id = "al-ob-undetected-panel";
          moreGrid.dataset.obUndetectedPanel = "true";
          moreGrid.hidden = !expanded;

          content.append(discBtn, moreGrid);
        }

        const handleStep3Next = async () => {
          if (sharedConflict || state.skillsBusy || state.skillsLoading) return;
          const pending = [];
          const sharedNeedsInstall = !isSharedSkillSatisfied();
          if (sharedNeedsInstall) {
            pending.push(SHARED_SKILL_ID);
          }
          for (const id of state.skillsSelected) {
            const agent = agents.find((a) => a.id === id);
            if (!agent || agent.usesSharedPathOnly || agent.status === "up_to_date") continue;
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

        // Footer gating strictly enforces shared skill install success before advancing:
        // 1) Shared conflict -> cannot continue; hint + disabled Next
        // 2) Shared write failure -> cannot continue; Retry primary CTA (NO "Continue Anyway")
        // 3) Shared succeeded AND individual failure -> ONLY case with "Continue Anyway" + "Retry Failed"
        // 4) Individual failure while shared is NOT yet installed -> NO "Continue Anyway"; Retry runs shared + failed targets
        // 5) Normal -> Back + Next (installs shared if needed + selected; advances only when shared is satisfied)
        const sharedReady = isSharedSkillSatisfied();
        const skillsLocked = state.skillsBusy || state.skillsLoading;
        if (sharedConflict) {
          const hint = node("span", "ob-footer-hint--fail", t("obAgentsSharedConflictFooterHint"));
          hint.dataset.obSharedConflictHint = "true";
          footerRight.append(hint, makeBackBtn(2));
          const nextBtn = makePrimaryNextBtn(t("obNext"), () => {}, true);
          nextBtn.dataset.obNav = "next";
          footerRight.append(nextBtn);
        } else if (sharedWriteFail) {
          footerRight.append(makeBackBtn(2));
          const retryTargets = [...new Set([SHARED_SKILL_ID, ...failedIndividualIds])];
          const retryBtn = node("button", "ob-btn ob-btn--primary", t("obRetry"));
          retryBtn.type = "button";
          retryBtn.disabled = skillsLocked;
          retryBtn.dataset.obNav = "retry-shared";
          retryBtn.addEventListener("click", async () => {
            const navToken = state.obNavToken;
            const res = await installSelectedSkills(retryTargets);
            if (res?.ok && !res.stale && isSharedSkillSatisfied() && state.mode === "onboarding" && state.obStep === 3 && state.obNavToken === navToken) {
              await goObStep(4);
            }
          });
          footerRight.append(retryBtn);
        } else if (hasIndividualFailure && sharedReady) {
          footer.append(makeBackBtn(2));
          const continueBtn = node("button", "ob-btn ob-btn--quiet", t("obAgentsContinueAnyway"));
          continueBtn.type = "button";
          continueBtn.disabled = skillsLocked;
          continueBtn.dataset.obNav = "continue-anyway";
          continueBtn.addEventListener("click", () => void goObStep(4));
          const retryFailedBtn = node("button", "ob-btn ob-btn--primary", t("obAgentsRetryFailedBtn"));
          retryFailedBtn.type = "button";
          retryFailedBtn.disabled = skillsLocked;
          retryFailedBtn.dataset.obNav = "retry-failed";
          retryFailedBtn.addEventListener("click", async () => {
            const navToken = state.obNavToken;
            const res = await installSelectedSkills(failedIndividualIds);
            if (res?.ok && !res.stale && isSharedSkillSatisfied() && state.mode === "onboarding" && state.obStep === 3 && state.obNavToken === navToken) {
              await goObStep(4);
            }
          });
          footerRight.append(continueBtn, retryFailedBtn);
        } else if (hasIndividualFailure && !sharedReady) {
          // Shared skill is still not installed: MUST NOT offer Continue Anyway!
          footerRight.append(makeBackBtn(2));
          const retryAllTargets = [...new Set([SHARED_SKILL_ID, ...failedIndividualIds])];
          const retryBtn = node("button", "ob-btn ob-btn--primary", t("obAgentsRetryFailedBtn"));
          retryBtn.type = "button";
          retryBtn.disabled = skillsLocked;
          retryBtn.dataset.obNav = "retry-shared";
          retryBtn.addEventListener("click", async () => {
            const navToken = state.obNavToken;
            const res = await installSelectedSkills(retryAllTargets);
            if (res?.ok && !res.stale && isSharedSkillSatisfied() && state.mode === "onboarding" && state.obStep === 3 && state.obNavToken === navToken) {
              await goObStep(4);
            }
          });
          footerRight.append(retryBtn);
        } else {
          footerRight.append(makeBackBtn(2));
          const nextBtn = makePrimaryNextBtn(t("obNext"), () => void handleStep3Next(), skillsLocked);
          nextBtn.dataset.obNav = "next";
          footerRight.append(nextBtn);
        }
      }

      // ── Step 4: Test Devices (Reuse existing preset list OR Create new preset; NO top dropdown) ──
      else if (state.obStep === 4) {
        const sortedNames = sortedReusePresetNames(state.deviceData);
        const hasExistingPresets = sortedNames.length > 0;
        const effectiveMode = state.obStep4Mode === "create" || !hasExistingPresets ? "create" : "reuse";
        const mobiles = mobileTargetsFromData();
        const discoveredByKey = new Map(mobiles.map((d) => [targetKey(d), d]));
        const offlineSaved = [...state.obTargetCatalog.values()].filter((saved) => !discoveredByKey.has(targetKey(saved)));
        const footerAlertNodes = [];

        const fixedHeading = node("div", "ob-step-heading ob-step-heading--fixed",
          node("h1", "", t("obDevicesTitle")),
          node("p", "", effectiveMode === "reuse" ? t("obDevicesReuseDesc") : t("obDevicesDesc")),
        );
        fixedHeading.dataset.obFixedHeader = "true";
        card.append(fixedHeading);
        stage.dataset.obStep4Mode = effectiveMode;

        const makeStep4PrimaryBtn = (label, onClick, disabled = false) => {
          const btn = node("button", "ob-btn ob-btn--primary", node("span", "", label));
          btn.type = "button";
          btn.disabled = Boolean(disabled);
          btn.dataset.obNav = "next";
          btn.addEventListener("click", onClick);
          return btn;
        };

        const laterBtn = node("button", "ob-btn ob-btn--quiet", t("obDevicesLater"));
        laterBtn.type = "button";
        laterBtn.disabled = state.devicesBusy;
        laterBtn.dataset.obNav = "skip";
        laterBtn.addEventListener("click", () => {
          state.obChosenPresetName = null;
          void goObStep(5);
        });
        footer.append(laterBtn);
        footerRight.append(makeBackBtn(3));

        if (effectiveMode === "reuse") {
          const selectedReuse = (state.obReuseSelection && sortedNames.includes(state.obReuseSelection))
            ? state.obReuseSelection
            : sortedNames[0];
          if (selectedReuse && state.obReuseSelection !== selectedReuse) {
            state.obReuseSelection = selectedReuse;
          }

          if (state.devicesError) {
            const errBanner = buildBanner("fail", "alert", null, state.devicesError);
            errBanner.setAttribute("role", "alert");
            errBanner.dataset.obStep4FooterAlert = "error";
            footerAlertNodes.push(errBanner);
          }

          const radioGroup = node("div", "ob-preset-list");
          radioGroup.setAttribute("role", "radiogroup");
          radioGroup.setAttribute("aria-label", t("obDevicesReuseListLabel"));

          for (const name of sortedNames) {
            const preset = state.deviceData?.presets?.[name];
            const isSelected = name === selectedReuse;
            const badgeText = obReuseBadgeLabel(state.deviceData, name);
            const radio = node("input", "ob-preset-card__radio");
            radio.type = "radio";
            radio.name = "al-ob-reuse-preset";
            radio.value = name;
            radio.checked = isSelected;
            radio.dataset.obReusePreset = name;
            radio.addEventListener("change", () => {
              if (!radio.checked) return;
              state.obReuseSelection = name;
              state.devicesError = null;
              render();
            });

            const nameRow = node("span", "ob-preset-card__name",
              node("span", "ob-preset-card__title", name),
              badgeText ? node("span", "ob-preset-card__badge", badgeText) : null,
            );
            const sumEl = node("span", "ob-preset-card__sum", formatObPresetSummary(preset, discoveredByKey));
            const cardLabel = node("label", `ob-preset-card${isSelected ? " is-selected" : ""}`,
              radio,
              node("span", "ob-preset-card__main", nameRow, sumEl),
            );
            cardLabel.dataset.obPresetCard = name;
            radioGroup.append(cardLabel);
          }

          const newPresetBtn = node("button", "ob-preset-card ob-preset-card--new",
            (() => {
              const plus = node("span", "ob-preset-card__plus", "+");
              plus.setAttribute("aria-hidden", "true");
              return plus;
            })(),
            node("span", "", t("obDevicesPresetNewOption")),
          );
          newPresetBtn.type = "button";
          newPresetBtn.disabled = state.devicesBusy;
          newPresetBtn.dataset.obPresetNew = "true";
          newPresetBtn.addEventListener("click", () => {
            if (!state.obStep4DraftInitialized || !state.obStep4DraftDirty) {
              initObNewPresetDraft(state.deviceData, { fromList: true });
            } else {
              state.obStep4Mode = "create";
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              state.obValidationError = null;
              state.obWidthError = null;
              state.devicesError = null;
            }
            render();
          });

          content.append(
            radioGroup,
            newPresetBtn,
            node("p", "ob-step4-hint ob-step4-hint--reuse", t("obDevicesSharedNotice")),
          );

          // Reuse continuation is strictly read-only: ZERO write API calls, ZERO preset/default mutations.
          footerRight.append(
            makeStep4PrimaryBtn(
              t("obDevicesContinueWithPreset"),
              () => {
                if (!selectedReuse) return;
                state.obStep4DraftDirty = false;
                state.obStep4DraftInitialized = false;
                state.obExternalDeleteNoticeName = null;
                clearObPartialSaveRetry();
                state.obChosenPresetName = selectedReuse;
                void goObStep(5);
              },
              state.devicesBusy || !selectedReuse,
            ),
          );
        } else {
          // Create new preset mode (first-run with 0 presets OR switched from reuse list)
          const totalSelected = state.obSelectedTargetKeys.length + state.obSelectedWebWidths.length;
          const hasMobileSelected = state.obSelectedTargetKeys.length > 0;
          const hasWebSelected = state.obSelectedWebWidths.length > 0;
          const existingAppDefault = defaultForScreen(state.deviceData, "app");
          const existingWebDefault = defaultForScreen(state.deviceData, "web");
          const isFirstPreset = !hasExistingPresets && !existingAppDefault && !existingWebDefault;

          const saveNewPreset = async (allowOverwrite = false, { allowRecreate = false } = {}) => {
            const currentTotal = state.obSelectedTargetKeys.length + state.obSelectedWebWidths.length;
            if (currentTotal === 0) {
              state.obValidationError = t("obDevicesSelectAtLeastOne");
              render();
              return;
            }
            const presetName = (state.obPresetName || "").trim();
            if (!presetName) {
              state.obValidationError = t("obDevicesEnterName");
              render();
              overlayEl?.querySelector("#al-ob-preset-name")?.focus();
              return;
            }
            // Durable external-delete write block: NEVER bypassed by typing/reverting, toggles, reuse<->create,
            // or Step 3<->Step 4 round-trips. Cleared ONLY on explicit recreate CTA, successful save of a
            // genuinely different name, or full onboarding session reset.
            if (state.obBlockedDeletedPresetNames.has(presetName)) {
              if (!allowRecreate) {
                state.obExternalDeleteNoticeName = presetName;
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                state.obValidationError = null;
                state.devicesError = null;
                render();
                return;
              }
              state.obBlockedDeletedPresetNames.delete(presetName);
              state.obExternalDeleteNoticeName = null;
            } else if (state.obExternalDeleteNoticeName) {
              state.obExternalDeleteNoticeName = null;
            }
            const navToken = state.obNavToken;
            const stillOnStep4 = () => state.mode === "onboarding" && state.obStep === 4 && state.obNavToken === navToken;
            const preset = buildEditorPresetPayload(
              state.obSelectedTargetKeys,
              state.obTargetCatalog,
              state.obSelectedWebWidths,
            );
            const currentSig = presetSignature(preset);
            const hasMobilePayload = preset.targets.length > 0;
            const hasWebPayload = (preset.web?.widths?.length ?? 0) > 0;
            const wantApp = isFirstPreset ? true : Boolean(state.obSetDefault && state.obSetAppDefault && hasMobilePayload);
            const wantWeb = isFirstPreset ? true : Boolean(state.obSetDefault && state.obSetWebDefault && hasWebPayload);

            // Preserve initial auto-selected draft once user attempts saving.
            state.obStep4DraftDirty = true;

            // Partial-success retry path: preset was already saved, only default assignment failed.
            // Verify latest server state first; NEVER silently rewrite or recreate the preset.
            const pendingRetry = state.obPartialSaveRetry;
            if (
              pendingRetry &&
              pendingRetry.name === presetName &&
              pendingRetry.presetSignature === currentSig &&
              pendingRetry.remainingScreens.length > 0
            ) {
              state.devicesBusy = true;
              state.devicesError = null;
              state.obValidationError = null;
              state.obWidthError = null;
              render();
              try {
                const res = await fetch("./api/devices", { cache: "no-store" });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const latestData = await res.json();
                if (!stillOnStep4()) return;
                state.deviceData = latestData;
                const latestPreset = latestData?.presets?.[pendingRetry.name];
                if (!latestPreset) {
                  state.obPartialSaveRetry = null;
                  state.obBlockedDeletedPresetNames.add(pendingRetry.name);
                  state.obExternalDeleteNoticeName = pendingRetry.name;
                  state.devicesError = null;
                  state.devicesBusy = false;
                  render();
                  return;
                }
                if (presetSignature(latestPreset) !== pendingRetry.presetSignature) {
                  state.obPartialSaveRetry = null;
                  state.devicesError = t("obDevicesExternalModified", { name: pendingRetry.name });
                  state.devicesBusy = false;
                  render();
                  return;
                }
                for (let i = 0; i < pendingRetry.remainingScreens.length; i++) {
                  const screen = pendingRetry.remainingScreens[i];
                  try {
                    await sendDeviceChange({ action: "set-default", name: pendingRetry.name, screen });
                  } catch (err) {
                    state.obPartialSaveRetry = {
                      ...pendingRetry,
                      remainingScreens: pendingRetry.remainingScreens.slice(i),
                    };
                    throw err;
                  }
                }
                if (!stillOnStep4()) return;
                state.obPartialSaveRetry = null;
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                state.obStep4DraftDirty = false;
                state.obStep4DraftInitialized = false;
                state.obReuseSelection = presetName;
                state.obChosenPresetName = presetName;
                showToast(t("obDevicesToastSaved", { name: presetName }));
                state.devicesBusy = false;
                await goObStep(5);
              } catch (err) {
                if (!stillOnStep4()) return;
                if (err?.status === 409) {
                  const latestPreset = state.deviceData?.presets?.[pendingRetry.name];
                  if (!latestPreset) {
                    state.obPartialSaveRetry = null;
                    state.obBlockedDeletedPresetNames.add(pendingRetry.name);
                    state.obExternalDeleteNoticeName = pendingRetry.name;
                    state.devicesError = null;
                  } else if (presetSignature(latestPreset) !== pendingRetry.presetSignature) {
                    state.obPartialSaveRetry = null;
                    state.devicesError = t("obDevicesExternalModified", { name: pendingRetry.name });
                  } else {
                    state.devicesError = String(err?.message ?? err);
                  }
                } else {
                  state.devicesError = String(err?.message ?? err);
                }
                state.devicesBusy = false;
                render();
              }
              return;
            }

            // Collision & out-of-scope default/target protection (enforced in BOTH directions even when allowOverwrite=true).
            if (Object.hasOwn(state.deviceData?.presets ?? {}, presetName)) {
              const blockedReason = getUnsafeObCollisionReason(state.deviceData, presetName, preset, wantApp, wantWeb);
              if (blockedReason) {
                state.obOverwriteConflictName = presetName;
                state.obOverwriteBlockedReason = blockedReason;
                state.obValidationError = null;
                state.devicesError = null;
                render();
                return;
              }
              if (!allowOverwrite) {
                state.obOverwriteConflictName = presetName;
                state.obOverwriteBlockedReason = null;
                state.obValidationError = null;
                state.devicesError = null;
                render();
                return;
              }
            }

            state.devicesBusy = true;
            state.devicesError = null;
            state.obValidationError = null;
            state.obWidthError = null;
            render();
            try {
              const setUnifiedDefault = isFirstPreset || (wantApp && wantWeb);
              await sendDeviceChange({
                action: "save",
                name: presetName,
                preset,
                setDefault: setUnifiedDefault,
                createOnly: !allowOverwrite,
              });
              const screensToSet = setUnifiedDefault
                ? []
                : [...(wantApp ? ["app"] : []), ...(wantWeb ? ["web"] : [])];
              for (let i = 0; i < screensToSet.length; i++) {
                const screen = screensToSet[i];
                try {
                  await sendDeviceChange({ action: "set-default", name: presetName, screen });
                } catch (err) {
                  state.obPartialSaveRetry = {
                    name: presetName,
                    presetSignature: currentSig,
                    remainingScreens: screensToSet.slice(i),
                  };
                  throw err;
                }
              }
              if (!stillOnStep4()) return;
              state.obPartialSaveRetry = null;
              state.obBlockedDeletedPresetNames.clear();
              state.obExternalDeleteNoticeName = null;
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              state.obStep4DraftDirty = false;
              state.obStep4DraftInitialized = false;
              state.obReuseSelection = presetName;
              state.obChosenPresetName = presetName;
              showToast(t("obDevicesToastSaved", { name: presetName }));
              state.devicesBusy = false;
              await goObStep(5);
            } catch (err) {
              if (!stillOnStep4()) return;
              if (state.obPartialSaveRetry && err?.status === 409) {
                const latestPreset = state.deviceData?.presets?.[presetName];
                if (!latestPreset) {
                  state.obPartialSaveRetry = null;
                  state.obBlockedDeletedPresetNames.add(presetName);
                  state.obExternalDeleteNoticeName = presetName;
                  state.devicesError = null;
                } else if (presetSignature(latestPreset) !== currentSig) {
                  state.obPartialSaveRetry = null;
                  state.devicesError = t("obDevicesExternalModified", { name: presetName });
                } else {
                  state.devicesError = String(err?.message ?? err);
                }
              } else if (err?.status === 409 && !allowOverwrite && Object.hasOwn(state.deviceData?.presets ?? {}, presetName)) {
                state.obOverwriteConflictName = presetName;
                state.obOverwriteBlockedReason = getUnsafeObCollisionReason(state.deviceData, presetName, preset, wantApp, wantWeb);
                state.devicesError = null;
              } else {
                state.devicesError = String(err?.message ?? err);
              }
              state.devicesBusy = false;
              render();
            }
          };

          if (hasExistingPresets) {
            const backToListBtn = node("button", "ob-linkbtn", `‹ ${t("obDevicesBackToSaved")}`);
            backToListBtn.type = "button";
            backToListBtn.disabled = state.devicesBusy;
            backToListBtn.dataset.obPresetBack = "true";
            backToListBtn.addEventListener("click", () => {
              state.obStep4Mode = "reuse";
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              state.obExternalDeleteNoticeName = null;
              state.obValidationError = null;
              state.obWidthError = null;
              state.devicesError = null;
              clearObPartialSaveRetry();
              if (!state.obStep4DraftDirty) {
                state.obStep4DraftInitialized = false;
              }
              if (!state.obReuseSelection || !sortedNames.includes(state.obReuseSelection)) {
                state.obReuseSelection = sortedNames[0] ?? null;
              }
              render();
            });
            content.append(node("div", "ob-step4-back", backToListBtn));
          }

          if (state.obExternalDeleteNoticeName) {
            const recreateBtn = node("button", "al-btn al-btn--prominent al-btn--sm", t("obDevicesRecreateCta"));
            recreateBtn.type = "button";
            recreateBtn.disabled = state.devicesBusy;
            recreateBtn.dataset.obExternalDeleteRecreate = "true";
            recreateBtn.addEventListener("click", () => void saveNewPreset(false, { allowRecreate: true }));

            const renameBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("obDevicesRenameCta"));
            renameBtn.type = "button";
            renameBtn.disabled = state.devicesBusy;
            renameBtn.dataset.obExternalDeleteRename = "true";
            renameBtn.addEventListener("click", () => {
              const inp = overlayEl?.querySelector("#al-ob-preset-name");
              if (inp) { inp.focus(); inp.select?.(); }
            });

            const actions = [recreateBtn, renameBtn];
            if (hasExistingPresets) {
              const useExistingBtn = node("button", "al-btn al-btn--sm", t("obDevicesUseExistingCta"));
              useExistingBtn.type = "button";
              useExistingBtn.disabled = state.devicesBusy;
              useExistingBtn.dataset.obExternalDeleteUseExisting = "true";
              useExistingBtn.addEventListener("click", () => {
                state.obStep4Mode = "reuse";
                state.obExternalDeleteNoticeName = null;
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                state.devicesError = null;
                clearObPartialSaveRetry();
                if (!state.obReuseSelection || !sortedNames.includes(state.obReuseSelection)) {
                  state.obReuseSelection = sortedNames[0] ?? null;
                }
                render();
              });
              actions.push(useExistingBtn);
            }

            const delBanner = buildBanner(
              "fail",
              "alert",
              null,
              t("obDevicesExternalDeleted", { name: state.obExternalDeleteNoticeName }),
              actions,
            );
            delBanner.setAttribute("role", "alert");
            delBanner.dataset.obExternalDeleted = "true";
            delBanner.dataset.obStep4FooterAlert = "error";
            footerAlertNodes.push(delBanner);
          }

          if (state.devicesError) {
            const errBanner = buildBanner("fail", "alert", null, state.devicesError);
            errBanner.setAttribute("role", "alert");
            errBanner.dataset.obStep4FooterAlert = "error";
            footerAlertNodes.push(errBanner);
          }

          if (state.obOverwriteConflictName) {
            const blockedReason = state.obOverwriteBlockedReason;
            if (blockedReason) {
              const msgKey = blockedReason === "web"
                ? "obDevicesCollisionBlockedWeb"
                : blockedReason === "app"
                  ? "obDevicesCollisionBlockedApp"
                  : "obDevicesCollisionBlockedDefault";

              const renameBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("obDevicesRenameCta"));
              renameBtn.type = "button";
              renameBtn.disabled = state.devicesBusy;
              renameBtn.dataset.obOverwriteRename = "true";
              renameBtn.addEventListener("click", () => {
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                render();
                const inp = overlayEl?.querySelector("#al-ob-preset-name");
                if (inp) { inp.focus(); inp.select?.(); }
              });

              const useExistingBtn = node("button", "al-btn al-btn--sm", t("obDevicesUseExistingCta"));
              useExistingBtn.type = "button";
              useExistingBtn.disabled = state.devicesBusy;
              useExistingBtn.dataset.obOverwriteUseExisting = "true";
              useExistingBtn.addEventListener("click", () => {
                const targetName = state.obOverwriteConflictName;
                state.obStep4Mode = "reuse";
                if (targetName && sortedNames.includes(targetName)) {
                  state.obReuseSelection = targetName;
                }
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                state.devicesError = null;
                clearObPartialSaveRetry();
                render();
              });

              const blockedBanner = buildBanner(
                "fail",
                "alert",
                null,
                t(msgKey, { name: state.obOverwriteConflictName }),
                [renameBtn, useExistingBtn],
              );
              blockedBanner.setAttribute("role", "alert");
              blockedBanner.dataset.obOverwriteBlocked = blockedReason;
              blockedBanner.dataset.obStep4FooterAlert = "collision";
              footerAlertNodes.push(blockedBanner);
            } else {
              const overwriteBtn = node("button", "al-btn al-btn--danger al-btn--sm", t("obDevicesOverwriteCta"));
              overwriteBtn.type = "button";
              overwriteBtn.disabled = state.devicesBusy;
              overwriteBtn.dataset.obOverwriteConfirm = "true";
              overwriteBtn.addEventListener("click", () => void saveNewPreset(true));

              const cancelBtn = node("button", "al-btn al-btn--outline al-btn--sm", t("stDevicesCancel"));
              cancelBtn.type = "button";
              cancelBtn.disabled = state.devicesBusy;
              cancelBtn.dataset.obOverwriteCancel = "true";
              cancelBtn.addEventListener("click", () => {
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                render();
                overlayEl?.querySelector("#al-ob-preset-name")?.focus();
              });

              const conflictBanner = buildBanner(
                "fail",
                "alert",
                null,
                t("obDevicesNameConflict", { name: state.obOverwriteConflictName }),
                [overwriteBtn, cancelBtn],
              );
              conflictBanner.setAttribute("role", "alert");
              conflictBanner.dataset.obOverwriteBanner = "true";
              conflictBanner.dataset.obStep4FooterAlert = "collision";
              footerAlertNodes.push(conflictBanner);
            }
          }

          // Left column: Mobile devices (flat hairline list + rescan)
          const rescanBtn = node("button", "ob-linkbtn", t("obDevicesRescanShort"));
          rescanBtn.type = "button";
          rescanBtn.disabled = state.devicesBusy;
          rescanBtn.dataset.obDevicesRescan = "true";
          rescanBtn.addEventListener("click", async () => {
            await loadDevices(false);
            if (!state.devicesError) showToast(t("stDevicesRescanToast"));
          });

          const mobileGroup = node("div", "ob-step4-group",
            node("h4", "ob-step4-group__head",
              node("span", "", t("obDevicesMobileLegend")),
              rescanBtn,
            ),
          );

          if (mobiles.length === 0 && offlineSaved.length === 0) {
            mobileGroup.append(node("p", "ob-step4-empty", t("obDevicesNoMobileInline")));
          } else {
            const deviceList = node("div", "ob-step4-device-list");
            const appendDeviceRow = (dev, offline) => {
              const key = targetKey(dev);
              const checked = state.obSelectedTargetKeys.includes(key);
              const cb = node("input", "al-check");
              cb.type = "checkbox";
              cb.checked = checked;
              cb.dataset.deviceKey = key;
              cb.addEventListener("change", () => {
                if (cb.checked) {
                  if (!offline) state.obTargetCatalog.set(key, sanitizePresetTarget(dev));
                  if (!state.obSelectedTargetKeys.includes(key)) {
                    state.obSelectedTargetKeys = [...state.obSelectedTargetKeys, key];
                  }
                } else {
                  state.obSelectedTargetKeys = state.obSelectedTargetKeys.filter((x) => x !== key);
                }
                state.obStep4DraftDirty = true;
                state.obValidationError = null;
                state.obOverwriteConflictName = null;
                state.obOverwriteBlockedReason = null;
                clearObPartialSaveRetry();
                syncObDefaultScopesForTargets();
                render();
              });
              const titleLine = offline
                ? node("span", "ob-step4-device-row__title-line",
                    node("span", "ob-step4-device-row__name", dev.device),
                    node("span", "ob-step4-offline-badge", t("stDevicesOfflineBadge")),
                  )
                : dev.device;
              const rowEl = node("label", "ob-step4-device-row",
                cb,
                node("span", "ob-step4-device-row__text",
                  titleLine,
                  node("small", "ob-step4-device-row__sub", formatDeviceKindSubtitle(dev, offline)),
                ),
              );
              if (offline) rowEl.dataset.deviceOffline = "true";
              deviceList.append(rowEl);
            };
            for (const saved of offlineSaved) appendDeviceRow(saved, true);
            for (const dev of mobiles) appendDeviceRow(dev, false);
            mobileGroup.append(deviceList);
          }

          // Right column: Web viewport width pills + inline "+ 직접 입력"
          const allWidths = [...new Set([...STANDARD_WIDTHS, ...state.obCustomAddedWidths, ...state.obSelectedWebWidths])]
            .sort((a, b) => a - b);
          const chipsWrap = node("div", "ob-step4-chips");
          for (const w of allWidths) {
            const selected = state.obSelectedWebWidths.includes(w);
            const pill = node("button", "ob-width-pill", `${w}px`);
            pill.type = "button";
            pill.setAttribute("aria-pressed", String(selected));
            pill.dataset.webWidth = String(w);
            pill.addEventListener("click", () => {
              if (state.obSelectedWebWidths.includes(w)) {
                state.obSelectedWebWidths = state.obSelectedWebWidths.filter((x) => x !== w);
              } else {
                state.obSelectedWebWidths = [...state.obSelectedWebWidths, w].sort((a, b) => a - b);
              }
              state.obStep4DraftDirty = true;
              state.obValidationError = null;
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              clearObPartialSaveRetry();
              syncObDefaultScopesForTargets();
              render();
            });
            chipsWrap.append(pill);
          }

          const submitCustomWidth = () => {
            const raw = (state.obCustomWidth || "").trim();
            const val = /^\d+$/.test(raw) ? Number(raw) : NaN;
            if (!Number.isSafeInteger(val) || val < 240 || val > 3840) {
              state.obWidthError = t("obDevicesWidthError");
              render();
              overlayEl?.querySelector("#al-ob-custom-width")?.focus();
              return;
            }
            if (!state.obSelectedWebWidths.includes(val)) {
              state.obSelectedWebWidths = [...state.obSelectedWebWidths, val].sort((a, b) => a - b);
            }
            if (!STANDARD_WIDTHS.includes(val) && !state.obCustomAddedWidths.includes(val)) {
              state.obCustomAddedWidths = [...state.obCustomAddedWidths, val].sort((a, b) => a - b);
            }
            state.obStep4DraftDirty = true;
            state.obValidationError = null;
            state.obOverwriteConflictName = null;
            state.obOverwriteBlockedReason = null;
            clearObPartialSaveRetry();
            state.obWidthError = null;
            state.obCustomWidth = "";
            state.obCustomWidthOpen = false;
            render();
            overlayEl?.querySelector(`[data-web-width="${val}"]`)?.focus();
          };

          if (state.obCustomWidthOpen) {
            const customInput = node("input", "ob-custom-width-inline__input");
            customInput.id = "al-ob-custom-width";
            customInput.type = "number";
            customInput.min = "240";
            customInput.max = "3840";
            customInput.inputMode = "numeric";
            customInput.placeholder = t("obDevicesCustomWidthPlaceholder");
            customInput.setAttribute("aria-label", t("obDevicesCustomWidthPlaceholder"));
            customInput.value = state.obCustomWidth;
            customInput.addEventListener("input", () => {
              state.obCustomWidth = customInput.value;
              if (state.obWidthError) {
                state.obWidthError = null;
                render();
                overlayEl?.querySelector("#al-ob-custom-width")?.focus();
              }
            });
            customInput.addEventListener("keydown", (ev) => {
              if (ev.key === "Enter") {
                ev.preventDefault();
                submitCustomWidth();
              } else if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                state.obCustomWidthOpen = false;
                state.obCustomWidth = "";
                state.obWidthError = null;
                render();
                overlayEl?.querySelector('[data-ob-custom-width-open="true"]')?.focus();
              }
            });

            const addBtn = node("button", "ob-custom-width-inline__add", t("obDevicesAddWidth"));
            addBtn.type = "button";
            addBtn.dataset.obCustomWidthAdd = "true";
            addBtn.addEventListener("click", submitCustomWidth);

            chipsWrap.append(node("div", "ob-custom-width-inline", customInput, addBtn));
          } else {
            const openCustomBtn = node("button", "ob-width-pill ob-width-pill--add", t("obDevicesCustomWidthAddChip"));
            openCustomBtn.type = "button";
            openCustomBtn.dataset.obCustomWidthOpen = "true";
            openCustomBtn.addEventListener("click", () => {
              state.obCustomWidthOpen = true;
              state.obWidthError = null;
              render();
              overlayEl?.querySelector("#al-ob-custom-width")?.focus();
            });
            chipsWrap.append(openCustomBtn);
          }

          const webGroup = node("div", "ob-step4-group",
            node("h4", "ob-step4-group__head", node("span", "", t("obDevicesWebWidthsLegend"))),
            chipsWrap,
            state.obWidthError
              ? (() => {
                  const err = node("p", "ob-step4-error", state.obWidthError);
                  err.setAttribute("role", "alert");
                  return err;
                })()
              : null,
          );

          content.append(node("div", "ob-step4-split", mobileGroup, webGroup));

          // Bottom single-line meta row: Preset Name + Default info or switch
          const nameInput = node("input", "ob-step4-input");
          nameInput.id = "al-ob-preset-name";
          nameInput.type = "text";
          nameInput.maxLength = 64;
          nameInput.placeholder = t("obDevicesPresetPlaceholder");
          nameInput.value = state.obPresetName;
          nameInput.addEventListener("input", () => {
            const pos = nameInput.selectionStart;
            state.obPresetName = nameInput.value;
            state.obStep4DraftDirty = true;
            clearObPartialSaveRetry();
            // Dismiss only the contextual UI notice while typing a different name;
            // NEVER remove the name from durable state.obBlockedDeletedPresetNames.
            const dismissedNotice = Boolean(
              state.obExternalDeleteNoticeName && state.obPresetName.trim() !== state.obExternalDeleteNoticeName,
            );
            if (dismissedNotice) {
              state.obExternalDeleteNoticeName = null;
            }
            if (dismissedNotice || state.obOverwriteConflictName || state.obValidationError) {
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              state.obValidationError = null;
              render();
              const nextInput = overlayEl?.querySelector("#al-ob-preset-name");
              if (nextInput) {
                nextInput.focus();
                if (typeof pos === "number") nextInput.setSelectionRange(pos, pos);
              }
            }
          });

          const nameField = node("label", "ob-step4-meta__field",
            node("span", "", t("obDevicesPresetNameLabel")),
            nameInput,
          );
          nameField.htmlFor = "al-ob-preset-name";

          let defaultControl;
          if (isFirstPreset) {
            defaultControl = node("span", "ob-step4-meta__hint", t("obDevicesFirstDefaultHint"));
          } else {
            const defSwitch = node("button", "al-switch");
            defSwitch.type = "button";
            defSwitch.id = "al-ob-default-switch";
            defSwitch.setAttribute("role", "switch");
            defSwitch.setAttribute("aria-checked", String(state.obSetDefault));
            defSwitch.disabled = totalSelected === 0;
            defSwitch.dataset.obDefaultSwitch = "true";
            defSwitch.addEventListener("click", () => {
              if (state.obSetDefault) {
                state.obSetDefault = false;
                state.obSetAppDefault = false;
                state.obSetWebDefault = false;
              } else {
                if (!hasMobileSelected && !hasWebSelected) return;
                state.obSetDefault = true;
                state.obSetAppDefault = hasMobileSelected;
                state.obSetWebDefault = hasWebSelected;
              }
              state.obStep4DraftDirty = true;
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              clearObPartialSaveRetry();
              render();
            });

            const switchLabel = node("label", "", t("obDevicesSetDefaultLabel"));
            switchLabel.htmlFor = "al-ob-default-switch";
            defaultControl = node("div", "ob-step4-switch-wrap", defSwitch, switchLabel);
          }

          content.append(node("div", "ob-step4-meta", nameField, defaultControl));

          // Explicit App / Web default scope isolation when default switch is enabled with existing presets
          if (!isFirstPreset && state.obSetDefault) {
            const scopesRow = node("div", "ob-step4-scopes");
            scopesRow.setAttribute("role", "group");
            scopesRow.setAttribute("aria-label", t("obDevicesDefaultScopeGroupLabel"));

            const appCb = node("input", "al-check");
            appCb.type = "checkbox";
            appCb.checked = Boolean(state.obSetAppDefault && hasMobileSelected);
            appCb.disabled = !hasMobileSelected;
            appCb.dataset.obDefaultScope = "app";
            appCb.addEventListener("change", () => {
              state.obSetAppDefault = appCb.checked;
              if (!state.obSetAppDefault && !state.obSetWebDefault) state.obSetDefault = false;
              state.obStep4DraftDirty = true;
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              clearObPartialSaveRetry();
              render();
            });
            const appScopeLabel = node("label", `ob-step4-scope${hasMobileSelected ? "" : " is-disabled"}`,
              appCb,
              node("span", "", t("obDevicesDefaultScopeApp")),
              existingAppDefault && hasMobileSelected
                ? node("span", "ob-step4-scope__note", `(${t("obDevicesDefaultReplaces", { name: existingAppDefault })})`)
                : null,
            );

            const webCb = node("input", "al-check");
            webCb.type = "checkbox";
            webCb.checked = Boolean(state.obSetWebDefault && hasWebSelected);
            webCb.disabled = !hasWebSelected;
            webCb.dataset.obDefaultScope = "web";
            webCb.addEventListener("change", () => {
              state.obSetWebDefault = webCb.checked;
              if (!state.obSetAppDefault && !state.obSetWebDefault) state.obSetDefault = false;
              state.obStep4DraftDirty = true;
              state.obOverwriteConflictName = null;
              state.obOverwriteBlockedReason = null;
              clearObPartialSaveRetry();
              render();
            });
            const webScopeLabel = node("label", `ob-step4-scope${hasWebSelected ? "" : " is-disabled"}`,
              webCb,
              node("span", "", t("obDevicesDefaultScopeWeb")),
              existingWebDefault && hasWebSelected
                ? node("span", "ob-step4-scope__note", `(${t("obDevicesDefaultReplaces", { name: existingWebDefault })})`)
                : null,
            );

            scopesRow.append(appScopeLabel, webScopeLabel);
            content.append(scopesRow);
          }

          if (state.obValidationError) {
            const valBanner = buildBanner("fail", "alert", null, state.obValidationError);
            valBanner.setAttribute("role", "alert");
            valBanner.dataset.obStep4FooterAlert = "validation";
            footerAlertNodes.push(valBanner);
          }

          content.append(node("p", "ob-step4-hint", t("obDevicesSharedNotice")));

          footerRight.append(
            makeStep4PrimaryBtn(
              t("obDevicesSaveAndNext"),
              () => void saveNewPreset(false),
              state.devicesBusy || totalSelected === 0,
            ),
          );
        }

        if (footerAlertNodes.length > 0) {
          step4FooterAlerts = node("div", "ob-step4-footer-alerts", ...footerAlertNodes);
          step4FooterAlerts.dataset.obStep4FooterAlerts = "true";
        }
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
      card.append(stage, ...(step4FooterAlerts ? [step4FooterAlerts] : []), footer);

      const shell = node("div", "ob-shell", card);
      return node("div", "al-desktop-overlay al-desktop-overlay--onboarding", shell);
    }

    // ------------------------------------------------------------------------
    // 4-Tab Desktop Settings renderer
    // ------------------------------------------------------------------------
    // Settings renderer (Row-centric macOS System Settings — 5 tabs)
    // ------------------------------------------------------------------------

    function middleEllipsisPath(fullPath, maxLen = 42) {
      if (!fullPath || typeof fullPath !== "string") return "—";
      if (fullPath.length <= maxLen) return fullPath;
      const parts = fullPath.split("/").filter(Boolean);
      if (parts.length >= 4 && fullPath.startsWith("/")) {
        const compact = `/${parts[0]}/${parts[1]}/…/${parts[parts.length - 1]}`;
        if (compact.length <= maxLen + 4) return compact;
      }
      const head = Math.floor((maxLen - 1) / 2);
      const tail = Math.ceil((maxLen - 1) / 2);
      return `${fullPath.slice(0, head)}…${fullPath.slice(-tail)}`;
    }

    function buildSettingsStatus(tone, label) {
      const cls = tone && tone !== "idle" ? `al-st-status al-st-status--${tone}` : "al-st-status";
      return node("span", cls, label);
    }

    function buildSettingsSection(title, contentEl, opts = {}) {
      const auxNodes = Array.isArray(opts.aux) ? opts.aux.filter(Boolean) : (opts.aux ? [opts.aux] : []);
      const head = node("div", "al-st-sec__head",
        node("h2", "al-st-sec__title", title),
        auxNodes.length > 0 ? node("div", "al-st-sec__aux", ...auxNodes) : null,
      );
      const sec = node("section", `al-st-sec${opts.danger ? " al-st-sec--danger" : ""}`, head, contentEl);
      if (opts.dataset) {
        for (const [k, v] of Object.entries(opts.dataset)) sec.dataset[k] = v;
      }
      return sec;
    }

    function buildSettingsFootnote(children) {
      const textWrap = node("span", "");
      if (typeof children === "string") textWrap.textContent = children;
      else textWrap.append(...(Array.isArray(children) ? children : [children]));
      return node("div", "al-st-footnote", createIcon("info"), textWrap);
    }

    function buildSettingsSharedPresetFootnote() {
      const lead = t("obDevicesSharedNoticeLead");
      const body = t("obDevicesSharedNoticeBody");
      return buildSettingsFootnote(`${lead} ${body}`);
    }

    function formatSettingsAgentSub(agent) {
      const wrap = node("div", "al-st-row__sub");
      if (agent.usesSharedPathOnly) {
        const raw = t("obAgentsSharedCoveredOnly");
        const path = "~/.agents/skills";
        const idx = raw.indexOf(path);
        if (idx >= 0) {
          wrap.append(
            document.createTextNode(raw.slice(0, idx)),
            node("code", "", path),
            document.createTextNode(raw.slice(idx + path.length)),
          );
          return wrap;
        }
        wrap.textContent = raw;
        return wrap;
      }
      const key = agent.supportsSharedSkills
        ? (agent.id === "kiro" ? "obAgentsSharedSupportedKiroSub" : "obAgentsSharedSupportedSub")
        : "obAgentsDedicatedSub";
      const token = "__ALIBAI_AGENT_PATH__";
      const parts = t(key, { path: token }).split(token);
      wrap.append(document.createTextNode(parts[0] || ""));
      wrap.append(node("code", "", agent.displayPath || ""));
      if (parts[1]) wrap.append(document.createTextNode(parts[1]));
      return wrap;
    }

    function computeSettingsAlerts() {
      const cliBroken = state.cliStatus?.status === "broken_symlink";
      const cliUpdateAvail = state.cliUpdaterStatus?.phase === "available";
      const cliAlert = cliBroken || cliUpdateAvail;
      const outdatedAgents = (state.skillsSnapshot?.agents ?? []).filter((a) => a.status === "outdated");
      const outdatedCount = state.skillsSnapshot?.outdatedCount ?? outdatedAgents.length;
      const failedSkillsCount = state.skillsLastResult?.failed?.length ?? 0;
      const agentAlert = outdatedCount > 0 || failedSkillsCount > 0;
      const updateAlert = state.updaterStatus?.phase === "available" || outdatedCount > 0;
      return {
        outdatedAgents,
        outdatedCount,
        failedSkillsCount,
        byId: {
          general: { alert: false, alertLabel: "" },
          updates: { alert: updateAlert, alertLabel: t("stBadgeNewVersion") },
          cli: { alert: cliAlert, alertLabel: cliBroken ? t("stBadgeRepair") : t("stBadgeNewVersion") },
          agents: { alert: agentAlert, alertLabel: `${outdatedCount || failedSkillsCount}+` },
          devices: { alert: false, alertLabel: "" },
        },
      };
    }

    function syncSettingsNavBadges() {
      if (!overlayEl || state.mode !== "settings") return;
      const { byId } = computeSettingsAlerts();
      const syncBtnBadge = (btn, id, info, setDataAttr) => {
        if (!btn) return;
        const existingDot = btn.querySelector(".al-settings-nav__dot");
        const existingSr = btn.querySelector(".al-sr-only");
        if (info.alert) {
          const expectedSr = info.alertLabel ? ` (${info.alertLabel})` : "";
          if (expectedSr) {
            if (existingSr) {
              if (existingSr.textContent !== expectedSr) existingSr.textContent = expectedSr;
            } else {
              const sr = node("span", "al-sr-only", expectedSr);
              if (existingDot) btn.insertBefore(sr, existingDot);
              else btn.append(sr);
            }
          } else if (existingSr) {
            existingSr.remove();
          }
          if (!existingDot) {
            const dot = node("span", "al-settings-nav__dot");
            dot.setAttribute("aria-hidden", "true");
            if (setDataAttr) dot.dataset.alertDot = id;
            btn.append(dot);
          }
        } else {
          if (existingDot) existingDot.remove();
          if (existingSr) existingSr.remove();
        }
      };
      for (const [id, info] of Object.entries(byId)) {
        syncBtnBadge(overlayEl.querySelector(`.al-settings-nav button[data-settings-tab="${id}"]`), id, info, true);
        syncBtnBadge(overlayEl.querySelector(`#al-settings-page-menu button[data-settings-tab-menu="${id}"]`), id, info, false);
      }
    }

    function renderForSettingsTabs(relevantTabs) {
      if (!active) return;
      if (state.mode === "settings" && overlayEl && !relevantTabs.includes(state.settingsTab)) {
        syncSettingsNavBadges();
        return;
      }
      render();
    }

    function isDomTreeEquivalent(a, b) {
      if (!a || !b || !a.isEqualNode(b)) return false;
      const aInputs = a.querySelectorAll("input, textarea, select");
      const bInputs = b.querySelectorAll("input, textarea, select");
      if (aInputs.length !== bInputs.length) return false;
      for (let i = 0; i < aInputs.length; i++) {
        if (aInputs[i].value !== bInputs[i].value || aInputs[i].checked !== bInputs[i].checked) {
          return false;
        }
      }
      return true;
    }

    function handleSettingsScrollKey(ev) {
      if (ev.defaultPrevented || ev.isComposing || ev.metaKey || ev.ctrlKey || ev.altKey) return false;
      if (
        !overlayEl ||
        state.cleanupConfirmScope ||
        state.stPresetDeleteConfirmName ||
        state.settingsMenuOpen ||
        state.stOpenPop
      ) {
        return false;
      }
      const key = ev.key;
      const isPageKey = key === "PageDown" || key === "PageUp";
      const isSpaceKey = key === " ";
      const isArrowKey = key === "ArrowDown" || key === "ArrowUp";
      if (!isPageKey && !isSpaceKey && !isArrowKey) return false;
      if ((isPageKey || isArrowKey) && ev.shiftKey) return false;

      const ae = document.activeElement;
      if (ae && ae !== document.body && ae !== document.documentElement) {
        if (
          ae.isContentEditable ||
          ae.matches?.("input:not([type='checkbox']):not([type='radio']):not([type='button']):not([type='submit']):not([type='reset']), textarea, select")
        ) {
          return false;
        }
        if (isSpaceKey || isArrowKey) {
          if (
            ae.matches?.("button, a[href], input, textarea, select, summary, [role='button'], [role='switch'], [role='checkbox'], [role='radio'], [role='menuitem'], [role='menuitemradio'], [role='tab'], [role='option'], [role='slider'], [role='spinbutton']") ||
            ae.closest?.(".al-settings-nav, .al-settings-page-menu, .al-st-pop-menu, [role='menu'], [role='listbox'], [role='radiogroup'], [role='tablist']")
          ) {
            return false;
          }
        }
        if (isPageKey && ae.closest?.(".al-settings-page-menu, .al-st-pop-menu, [role='menu'], [role='listbox']")) {
          return false;
        }
      }

      const paneBody = overlayEl.querySelector(".al-settings-pane-body");
      if (!paneBody || paneBody.scrollHeight <= paneBody.clientHeight) return false;

      const pageStep = Math.max(40, Math.round(paneBody.clientHeight * 0.85));
      let delta = 0;
      if (key === "PageDown") delta = pageStep;
      else if (key === "PageUp") delta = -pageStep;
      else if (key === " ") delta = ev.shiftKey ? -pageStep : pageStep;
      else if (key === "ArrowDown") delta = 56;
      else if (key === "ArrowUp") delta = -56;
      if (!delta) return false;

      ev.preventDefault();
      const maxScroll = Math.max(0, paneBody.scrollHeight - paneBody.clientHeight);
      paneBody.scrollTop = Math.max(0, Math.min(maxScroll, paneBody.scrollTop + delta));
      return true;
    }

    function renderSettings() {
      const cli = state.cliStatus;
      const { outdatedAgents, outdatedCount, byId: alertById } = computeSettingsAlerts();

      const navById = {
        general: { id: "general", label: t("stNavGeneral"), desc: t("stDescGeneral"), icon: "general", ...alertById.general },
        updates: { id: "updates", label: t("stNavUpdates"), desc: t("stDescUpdates"), icon: "update", ...alertById.updates },
        cli: { id: "cli", label: t("stNavCli"), desc: t("stDescCli"), icon: "terminal", ...alertById.cli },
        agents: { id: "agents", label: t("stNavAgents"), desc: t("stDescAgents"), icon: "sparkles", ...alertById.agents },
        devices: { id: "devices", label: t("stNavDevices"), desc: t("stDescDevices"), icon: "devices", ...alertById.devices },
      };

      const navGroups = [
        { id: "app", label: t("stNavGroupApp"), items: [navById.general, navById.updates] },
        { id: "conn", label: t("stNavGroupConn"), items: [navById.cli, navById.agents] },
        { id: "check", label: t("stNavGroupCheck"), items: [navById.devices] },
      ];

      const currentNavItem = navById[state.settingsTab] || navById.general;

      const switchSettingsTab = (tabId, preferNarrow = false) => {
        if (state.cleanupBusy || state.cleanupConfirmScope || state.stPresetDeleteConfirmName) return;
        if (state.settingsTab !== tabId) {
          state.skillsForceOverwriteTargets.clear();
          state.skillsConflictTarget = null;
        }
        state.settingsTab = tabId;
        state.settingsMenuOpen = false;
        state.stOpenPop = null;
        state.skillsShowAddDrawer = false;
        render();
        focusSettingsTabButton(tabId, preferNarrow);
      };

      const backBtn = node("button", "al-settings-back",
        createIcon("back"),
        node("span", "al-settings-back__label", t("stBackToApp")),
        node("kbd", "al-settings-kbd", "esc"),
      );
      backBtn.type = "button";
      backBtn.disabled = state.cleanupBusy;
      backBtn.dataset.settingsBack = "true";
      backBtn.dataset.settingsClose = "true";
      backBtn.setAttribute("aria-label", t("stBackToApp"));
      backBtn.addEventListener("click", closeOverlay);

      const nav = node("nav", "al-settings-nav");
      nav.setAttribute("aria-label", t("desktopSettingsTitle"));
      nav.addEventListener("keydown", (ev) => {
        if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp" && ev.key !== "Home" && ev.key !== "End") return;
        const buttons = [...nav.querySelectorAll("button[data-settings-tab]:not(:disabled)")];
        if (buttons.length === 0) return;
        const idx = buttons.indexOf(document.activeElement);
        if (idx === -1) return;
        ev.preventDefault();
        let nextIdx = idx;
        if (ev.key === "ArrowDown") nextIdx = (idx + 1) % buttons.length;
        else if (ev.key === "ArrowUp") nextIdx = (idx - 1 + buttons.length) % buttons.length;
        else if (ev.key === "Home") nextIdx = 0;
        else if (ev.key === "End") nextIdx = buttons.length - 1;
        buttons[nextIdx].focus({ preventScroll: true });
      });

      const pageMenu = node("div", "al-settings-page-menu");
      pageMenu.id = "al-settings-page-menu";
      pageMenu.setAttribute("role", "menu");
      pageMenu.setAttribute("aria-labelledby", "al-settings-page-trigger");
      pageMenu.dataset.settingsPageMenu = "true";
      pageMenu.hidden = !state.settingsMenuOpen;
      pageMenu.addEventListener("click", (ev) => {
        ev.stopPropagation();
      });
      pageMenu.addEventListener("keydown", (ev) => {
        const items = [...pageMenu.querySelectorAll('[role="menuitem"]:not(:disabled)')];
        if (items.length === 0) return;
        const idx = items.indexOf(document.activeElement);
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          items[(idx + 1 + items.length) % items.length].focus({ preventScroll: true });
        } else if (ev.key === "ArrowUp") {
          ev.preventDefault();
          items[(idx - 1 + items.length) % items.length].focus({ preventScroll: true });
        } else if (ev.key === "Home") {
          ev.preventDefault();
          items[0].focus({ preventScroll: true });
        } else if (ev.key === "End") {
          ev.preventDefault();
          items[items.length - 1].focus({ preventScroll: true });
        }
      });

      for (const group of navGroups) {
        const grpLabel = node("div", "al-settings-nav__group", group.label);
        grpLabel.dataset.settingsNavGroup = group.id;
        nav.append(grpLabel);

        const menuGrpLabel = node("div", "al-settings-nav__group", group.label);
        menuGrpLabel.setAttribute("role", "presentation");
        pageMenu.append(menuGrpLabel);

        for (const item of group.items) {
          const alertDot = item.alert ? node("span", "al-settings-nav__dot") : null;
          if (alertDot) {
            alertDot.setAttribute("aria-hidden", "true");
            alertDot.dataset.alertDot = item.id;
          }
          const alertSr = item.alert && item.alertLabel ? node("span", "al-sr-only", ` (${item.alertLabel})`) : null;

          const btn = node("button", "al-settings-nav__item",
            createIcon(item.icon),
            node("span", "al-settings-nav__label", item.label),
            alertSr,
            alertDot,
          );
          btn.type = "button";
          btn.disabled = state.cleanupBusy;
          btn.dataset.settingsTab = item.id;
          if (state.settingsTab === item.id) btn.setAttribute("aria-current", "page");
          btn.addEventListener("click", () => switchSettingsTab(item.id, false));
          nav.append(btn);

          const menuDot = item.alert ? node("span", "al-settings-nav__dot") : null;
          if (menuDot) menuDot.setAttribute("aria-hidden", "true");
          const menuBtn = node("button", "al-settings-nav__item al-settings-page-menu__item",
            createIcon(item.icon),
            node("span", "al-settings-nav__label", item.label),
            item.alert && item.alertLabel ? node("span", "al-sr-only", ` (${item.alertLabel})`) : null,
            menuDot,
          );
          menuBtn.type = "button";
          menuBtn.setAttribute("role", "menuitem");
          menuBtn.disabled = state.cleanupBusy;
          menuBtn.dataset.settingsTabMenu = item.id;
          if (state.settingsTab === item.id) menuBtn.setAttribute("aria-current", "page");
          menuBtn.addEventListener("click", () => switchSettingsTab(item.id, true));
          pageMenu.append(menuBtn);
        }
      }

      const sidebar = node("aside", "al-settings-sidebar",
        backBtn,
        nav,
        node("div", "al-settings-sidebar__ver", `Alibai ${formatVersion(state.appVersion)}`),
      );

      const compactBackBtn = node("button", "al-settings-back al-settings-back--compact",
        createIcon("back"),
        node("span", "", t("stBackShort")),
      );
      compactBackBtn.type = "button";
      compactBackBtn.disabled = state.cleanupBusy;
      compactBackBtn.dataset.settingsBackCompact = "true";
      compactBackBtn.setAttribute("aria-label", t("stBackToApp"));
      compactBackBtn.addEventListener("click", closeOverlay);

      const pageTriggerDot = currentNavItem.alert ? node("span", "al-settings-nav__dot") : null;
      if (pageTriggerDot) pageTriggerDot.setAttribute("aria-hidden", "true");
      const pageTrigger = node("button", "al-st-pop al-settings-page-trigger",
        createIcon(currentNavItem.icon),
        node("span", "al-settings-page-trigger__label", currentNavItem.label),
        pageTriggerDot,
        createIcon("chevrons"),
      );
      pageTrigger.id = "al-settings-page-trigger";
      pageTrigger.type = "button";
      pageTrigger.disabled = state.cleanupBusy;
      pageTrigger.dataset.settingsPageTrigger = "true";
      pageTrigger.setAttribute("aria-haspopup", "menu");
      pageTrigger.setAttribute("aria-expanded", String(state.settingsMenuOpen));
      pageTrigger.setAttribute("aria-controls", "al-settings-page-menu");
      pageTrigger.setAttribute("aria-label", `${t("stPageSelectorLabel")}: ${currentNavItem.label}`);
      const openPageMenuAndFocus = () => {
        if (state.cleanupBusy) return;
        state.stOpenPop = null;
        state.settingsMenuOpen = true;
        render();
        const activeItem = overlayEl?.querySelector(`#al-settings-page-menu button[data-settings-tab-menu="${state.settingsTab}"]`)
          || overlayEl?.querySelector('#al-settings-page-menu [role="menuitem"]');
        activeItem?.focus?.({ preventScroll: true });
      };
      pageTrigger.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (state.cleanupBusy) return;
        if (state.settingsMenuOpen) {
          state.settingsMenuOpen = false;
          render();
          overlayEl?.querySelector('button[data-settings-page-trigger="true"]')?.focus?.({ preventScroll: true });
        } else {
          openPageMenuAndFocus();
        }
      });
      pageTrigger.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault();
          openPageMenuAndFocus();
        }
      });

      const topbar = node("div", "al-settings-topbar", compactBackBtn, pageTrigger);

      const paneTitle = currentNavItem.label;
      const paneDesc = currentNavItem.desc;
      const pageHead = node("header", "al-settings-page-head",
        node("h1", "al-settings-pane-title", paneTitle),
        node("p", "al-settings-page-desc", paneDesc),
      );
      const paneBody = node("div", "al-settings-pane-body");
      paneBody.tabIndex = -1;
      const paneCol = node("div", "al-settings-col", pageHead);
      paneBody.append(paneCol);
      let paneFooter = null;

      // Helper for compact macOS popup controls on General tab (Language / Theme)
      const buildSettingsPopup = ({
        popKey,
        triggerId,
        menuId,
        triggerDatasetKey,
        menuDatasetKey,
        optionDatasetKey,
        ariaLabel,
        currentLabel,
        options,
        disabled = false,
        busy = false,
        onSelect,
      }) => {
        const isOpen = state.stOpenPop === popKey;
        const wrap = node("div", "al-st-pop-wrap");
        const trigger = node("button", "al-st-pop",
          node("span", "al-st-pop__label", currentLabel),
          createIcon("chevrons"),
        );
        trigger.id = triggerId;
        trigger.type = "button";
        trigger.disabled = disabled;
        if (busy) trigger.setAttribute("aria-busy", "true");
        trigger.dataset[triggerDatasetKey] = "true";
        trigger.setAttribute("aria-haspopup", "menu");
        trigger.setAttribute("aria-expanded", String(isOpen));
        trigger.setAttribute("aria-controls", menuId);
        trigger.setAttribute("aria-label", `${ariaLabel}: ${currentLabel}`);

        const openPopAndFocus = () => {
          if (disabled) return;
          state.settingsMenuOpen = false;
          state.stOpenPop = popKey;
          render();
          const checkedEl = overlayEl?.querySelector(`#${menuId} [aria-checked="true"]`)
            || overlayEl?.querySelector(`#${menuId} [role="menuitemradio"]`);
          checkedEl?.focus?.({ preventScroll: true });
        };
        trigger.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (disabled) return;
          if (isOpen) {
            state.stOpenPop = null;
            render();
            overlayEl?.querySelector(`#${triggerId}`)?.focus?.({ preventScroll: true });
          } else {
            openPopAndFocus();
          }
        });
        trigger.addEventListener("keydown", (ev) => {
          if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            openPopAndFocus();
          }
        });

        const menu = node("div", "al-st-pop-menu");
        menu.id = menuId;
        menu.setAttribute("role", "menu");
        menu.setAttribute("aria-labelledby", triggerId);
        menu.dataset[menuDatasetKey] = "true";
        if (busy) menu.setAttribute("aria-busy", "true");
        menu.hidden = !isOpen;
        menu.addEventListener("click", (ev) => {
          ev.stopPropagation();
        });
        menu.addEventListener("keydown", (ev) => {
          const items = [...menu.querySelectorAll('[role="menuitemradio"]:not(:disabled)')];
          if (items.length === 0) return;
          const idx = items.indexOf(document.activeElement);
          if (ev.key === "ArrowDown") {
            ev.preventDefault();
            items[(idx + 1 + items.length) % items.length].focus({ preventScroll: true });
          } else if (ev.key === "ArrowUp") {
            ev.preventDefault();
            items[(idx - 1 + items.length) % items.length].focus({ preventScroll: true });
          } else if (ev.key === "Home") {
            ev.preventDefault();
            items[0].focus({ preventScroll: true });
          } else if (ev.key === "End") {
            ev.preventDefault();
            items[items.length - 1].focus({ preventScroll: true });
          }
        });

        for (const opt of options) {
          const btn = node("button", "al-st-pop-menu__item",
            node("span", "al-st-pop-menu__check", opt.selected ? createIcon("check") : null),
            node("span", "", opt.label),
          );
          btn.type = "button";
          btn.setAttribute("role", "menuitemradio");
          btn.setAttribute("aria-checked", String(Boolean(opt.selected)));
          btn.setAttribute("aria-pressed", String(Boolean(opt.selected)));
          btn.dataset[optionDatasetKey] = opt.value;
          btn.disabled = disabled;
          if (busy) btn.setAttribute("aria-busy", "true");
          if (opt.lang) btn.lang = opt.lang;
          btn.addEventListener("click", () => onSelect(opt.value));
          menu.append(btn);
        }

        wrap.append(trigger, menu);
        return wrap;
      };

      // ── Tab: General ──
      if (state.settingsTab === "general") {
        const langBusy = isLanguageBusy();
        const langLabels = { en: "English", ko: "한국어", ja: "日本語" };
        const currentLangCode = host.getLocale();
        const langPop = buildSettingsPopup({
          popKey: "lang",
          triggerId: "al-st-lang-trigger",
          menuId: "al-st-lang-menu",
          triggerDatasetKey: "stLangTrigger",
          menuDatasetKey: "stLangMenu",
          optionDatasetKey: "stLang",
          ariaLabel: t("languageLabel"),
          currentLabel: langLabels[currentLangCode] || "English",
          options: [
            { value: "en", label: "English", lang: "en", selected: currentLangCode === "en" },
            { value: "ko", label: "한국어", lang: "ko", selected: currentLangCode === "ko" },
            { value: "ja", label: "日本語", lang: "ja", selected: currentLangCode === "ja" },
          ],
          disabled: langBusy,
          busy: langBusy,
          onSelect: (code) => { void selectDesktopLanguage(code); },
        });

        let langErr = null;
        if (state.languageError) {
          langErr = node("div", "al-st-row__err", createIcon("alert"), node("span", "", state.languageError));
          langErr.setAttribute("role", "alert");
          langErr.dataset.stLangError = "true";
        }

        const currentTheme = host.getTheme();
        const themeLabels = {
          Light: t("light"),
          Dark: t("dark"),
          System: t("stThemeSystemOption"),
        };
        const themePop = buildSettingsPopup({
          popKey: "theme",
          triggerId: "al-st-theme-trigger",
          menuId: "al-st-theme-menu",
          triggerDatasetKey: "stThemeTrigger",
          menuDatasetKey: "stThemeMenu",
          optionDatasetKey: "stTheme",
          ariaLabel: t("theme"),
          currentLabel: themeLabels[currentTheme] || t("stThemeSystemOption"),
          options: [
            { value: "Light", label: t("light"), selected: currentTheme === "Light" },
            { value: "Dark", label: t("dark"), selected: currentTheme === "Dark" },
            { value: "System", label: t("stThemeSystemOption"), selected: currentTheme === "System" },
          ],
          onSelect: (val) => {
            const wasThemePopOpen = state.stOpenPop === "theme";
            state.stOpenPop = null;
            host.setTheme(val);
            render();
            if (wasThemePopOpen) {
              overlayEl?.querySelector('button[data-st-theme-trigger="true"]')?.focus?.({ preventScroll: true });
            }
          },
        });

        const autostartSwitch = node("button", "al-switch");
        autostartSwitch.type = "button";
        autostartSwitch.dataset.stAutostart = "true";
        autostartSwitch.setAttribute("role", "switch");
        autostartSwitch.setAttribute("aria-checked", String(host.getAutostart()));
        autostartSwitch.setAttribute("aria-label", t("launchAtLogin"));
        autostartSwitch.addEventListener("click", async () => {
          await host.toggleAutostart();
          render();
        });

        const appearanceRows = node("div", "al-st-rows",
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("languageLabel"))),
            node("div", "al-st-row__ctl", langPop),
            langErr,
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("theme"))),
            node("div", "al-st-row__ctl", themePop),
          ),
        );

        const onboardingBtn = node("button", "al-btn", t("stCliRunOnboardingCta"));
        onboardingBtn.type = "button";
        onboardingBtn.dataset.stReopenOnboarding = "true";
        onboardingBtn.disabled = state.cleanupBusy;
        onboardingBtn.addEventListener("click", () => void openOnboarding());

        const startupRows = node("div", "al-st-rows",
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stGeneralStartViewTitle")),
              node("div", "al-st-row__sub", t("stGeneralStartViewSub")),
            ),
            node("div", "al-st-row__ctl", buildSettingsPopup({
              popKey: "startView",
              triggerId: "al-st-start-view-trigger",
              menuId: "al-st-start-view-menu",
              triggerDatasetKey: "stStartViewTrigger",
              menuDatasetKey: "stStartViewMenu",
              optionDatasetKey: "stStartView",
              ariaLabel: t("stGeneralStartViewTitle"),
              currentLabel: state.defaultStartView === "cases" ? t("stGeneralStartViewCases") : t("stGeneralStartViewDashboard"),
              options: [
                { value: "dashboard", label: t("stGeneralStartViewDashboard"), selected: state.defaultStartView !== "cases" },
                { value: "cases", label: t("stGeneralStartViewCases"), selected: state.defaultStartView === "cases" },
              ],
              disabled: state.dashboardPrefsSaving,
              onSelect: (val) => {
                state.stOpenPop = null;
                void saveDashboardPrefs({ defaultStartView: val });
              },
            })),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("launchAtLogin")),
              node("div", "al-st-row__sub", t("stGeneralLoginSub")),
            ),
            node("div", "al-st-row__ctl", autostartSwitch),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stGeneralOnboardingTitle")),
              node("div", "al-st-row__sub", t("stGeneralOnboardingSub")),
            ),
            node("div", "al-st-row__ctl", onboardingBtn),
          ),
        );

        const notifs = state.dashboardNotifications;
        const makeNotifSwitch = (key, label, checked, disabled = false) => {
          const sw = node("button", "al-switch");
          sw.type = "button";
          sw.dataset[`stNotif_${key}`] = "true";
          sw.setAttribute("role", "switch");
          sw.setAttribute("aria-checked", String(Boolean(checked)));
          sw.setAttribute("aria-label", label);
          sw.disabled = state.dashboardPrefsSaving || disabled;
          sw.addEventListener("click", () => {
            const next = { ...state.dashboardNotifications, [key]: !checked };
            void saveDashboardPrefs({ dashboardNotifications: next });
          });
          return sw;
        };

        const stalledPop = buildSettingsPopup({
          popKey: "stalledMinutes",
          triggerId: "al-st-stalled-trigger",
          menuId: "al-st-stalled-menu",
          triggerDatasetKey: "stStalledTrigger",
          menuDatasetKey: "stStalledMenu",
          optionDatasetKey: "stStalled",
          ariaLabel: t("stGeneralStalledMinutes"),
          currentLabel: t("stGeneralStalledOpt", { minutes: notifs.stalledMinutes || 10 }),
          options: [5, 10, 15, 30].map((m) => ({
            value: String(m),
            label: t("stGeneralStalledOpt", { minutes: m }),
            selected: (notifs.stalledMinutes || 10) === m,
          })),
          disabled: state.dashboardPrefsSaving || !notifs.enabled,
          onSelect: (val) => {
            state.stOpenPop = null;
            const mins = Number(val) || 10;
            void saveDashboardPrefs({
              dashboardNotifications: { ...state.dashboardNotifications, stalledMinutes: mins },
            });
          },
        });

        const notifRows = node("div", "al-st-rows",
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stGeneralNotifEnabled")),
              node("div", "al-st-row__sub", t("stGeneralNotifEnabledSub")),
            ),
            node("div", "al-st-row__ctl", makeNotifSwitch("enabled", t("stGeneralNotifEnabled"), notifs.enabled)),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("stGeneralNotifDecision"))),
            node("div", "al-st-row__ctl", makeNotifSwitch("onDecision", t("stGeneralNotifDecision"), notifs.onDecision, !notifs.enabled)),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("stGeneralNotifCompleted"))),
            node("div", "al-st-row__ctl", makeNotifSwitch("onCompleted", t("stGeneralNotifCompleted"), notifs.onCompleted, !notifs.enabled)),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("stGeneralNotifFailedStalled"))),
            node("div", "al-st-row__ctl", makeNotifSwitch("onFailureOrStalled", t("stGeneralNotifFailedStalled"), notifs.onFailureOrStalled, !notifs.enabled)),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("stGeneralStalledMinutes"))),
            node("div", "al-st-row__ctl", stalledPop),
          ),
        );

        paneCol.append(
          buildSettingsSection(t("stGeneralAppearanceGroup"), appearanceRows),
          buildSettingsSection(t("stGeneralStartupGroup"), startupRows),
          buildSettingsSection(t("stGeneralNotifGroup"), notifRows),
        );
      }

      // ── Tab: CLI ──
      else if (state.settingsTab === "cli") {
        const status = cli?.status ?? "not_installed";
        const needsPriv = cliNeedsPrivilege(cli);
        const hasFail = Boolean(state.cliActionError) || status === "sidecar_missing";
        const pathGuidance = cliLinuxPathGuidance(cli);

        // Build Row 1 status + inline actions + inline error / workflow extras
        const cmdCtl = node("div", "al-st-row__ctl");
        let cmdErr = null;
        let cmdExtra = null;

        if (hasFail) {
          cmdCtl.append(buildSettingsStatus("bad", t("obCliStatusFailed")));
          const retryBtn = node("button", "al-btn al-btn--prominent", createIcon("refresh"), t("obRetry"));
          retryBtn.type = "button";
          retryBtn.disabled = state.cliBusy;
          retryBtn.dataset.obCliAction = "retry";
          retryBtn.addEventListener("click", () => void retryPendingCliAction());
          cmdCtl.append(retryBtn);
          cmdErr = node("div", "al-st-row__err", createIcon("alert"), node("span", "", state.cliActionError || cli?.error || t("obCliFailDesc")));
          cmdErr.setAttribute("role", "alert");
          if (needsPriv) {
            cmdExtra = node("div", "al-st-row__extra", buildManualTerminalDisclosure(cli, "al-st-cli-manual-panel"));
          }
        } else if (needsPriv) {
          const linkPath = cli?.linkPath || defaultCliLinkPath();
          const isAdmin = cliIsAdminUser(cli);
          const userScopeReady = Boolean(cli?.userScopeAvailable && cli?.userScopeLinkPath) && status === "not_installed";
          cmdCtl.append(buildSettingsStatus("idle", t("obCliStatusPermDenied")));
          const privActions = [];
          let privDesc;
          if (isAdmin) {
            const adminBtn = node("button", "al-btn al-btn--prominent", t("obCliInstallAdminCta"));
            adminBtn.type = "button";
            adminBtn.disabled = state.cliBusy;
            adminBtn.dataset.obCliAction = "elevate-install";
            adminBtn.addEventListener("click", () => void runCliElevatedAction());
            privActions.push(adminBtn);
            if (userScopeReady) {
              const userBtn = node("button", "al-btn", t("obCliUserScopeCta"));
              userBtn.type = "button";
              userBtn.disabled = state.cliBusy;
              userBtn.dataset.obCliAction = "user-install";
              userBtn.addEventListener("click", () => void runCliInstall(false, { scope: "user" }));
              privActions.push(userBtn);
            }
            privDesc = `${t("obCliPermTitle")} — ${t("obCliPermDesc", { path: linkPath })}`;
          } else {
            if (userScopeReady) {
              const userBtn = node("button", "al-btn al-btn--prominent", t("obCliUserScopeCta"));
              userBtn.type = "button";
              userBtn.disabled = state.cliBusy;
              userBtn.dataset.obCliAction = "user-install";
              userBtn.addEventListener("click", () => void runCliInstall(false, { scope: "user" }));
              privActions.push(userBtn);
              privDesc = `${t("obCliNonAdminTitle")} — ${t("obCliNonAdminUserScopeDesc", { path: linkPath, userPath: cli.userScopeLinkPath })}`;
            } else {
              privDesc = `${t("obCliNonAdminTitle")} — ${t("obCliNonAdminDesc", { path: linkPath })}`;
            }
          }
          cmdCtl.append(...privActions);
          const privNote = node("div", "al-st-row__sub", privDesc);
          privNote.dataset.cliPrivilegeNotice = "true";
          cmdExtra = node("div", "al-st-row__extra", privNote, buildManualTerminalDisclosure(cli, "al-st-cli-manual-panel"));
        } else if (isAppManagedCliStatus(status)) {
          const metadataNeedsRecovery =
            status === "installed_standalone" &&
            Boolean(cli?.metadataNeedsRecovery || state.cliUpdaterStatus?.metadataNeedsRecovery);
          if (metadataNeedsRecovery) {
            const recoveryNeedsAdmin = cli?.cliScope === "global" || Boolean(cli?.requiresAdmin);
            const isAdmin = cliIsAdminUser(cli);
            const activeVer = cli?.activeVersion || cli?.managedCliVersion || "";
            cmdCtl.append(buildSettingsStatus("new", t("stCliMetadataRecoveryBadge")));
            if (!recoveryNeedsAdmin || isAdmin) {
              const recoverBtn = node(
                "button",
                "al-btn al-btn--prominent",
                recoveryNeedsAdmin ? t("stCliRecoverMetadataAdminCta") : t("stCliRecoverMetadataCta"),
              );
              recoverBtn.type = "button";
              recoverBtn.disabled = state.cliBusy || state.cleanupBusy;
              recoverBtn.dataset.stCliRecoverMetadata = "true";
              recoverBtn.dataset.focusKey = "st-cli-recover-metadata";
              recoverBtn.addEventListener("click", () => void runCliRepair({
                elevate: recoveryNeedsAdmin,
                metadataRecoveryOnly: true,
              }));
              cmdCtl.append(recoverBtn);
            }
            const extraNodes = [];
            const recoveryDesc = node(
              "div",
              "al-st-row__sub",
              t("stCliRecoverMetadataDesc", { version: activeVer }),
            );
            recoveryDesc.dataset.stCliMetadataRecoveryNotice = "true";
            extraNodes.push(recoveryDesc);
            if (recoveryNeedsAdmin && !isAdmin) {
              const nonAdminNote = node("div", "al-st-row__sub", t("stCliRecoverMetadataNonAdminNote"));
              nonAdminNote.dataset.cliPrivilegeNotice = "true";
              extraNodes.push(nonAdminNote);
            }
            if (cli?.shadowedPath) {
              extraNodes.push(node("div", "al-st-row__sub", t("obCliShadowedNote", { path: cli.shadowedPath })));
            }
            cmdExtra = node("div", "al-st-row__extra", ...extraNodes);
          } else if (pathGuidance) {
            const pathStatus = buildSettingsStatus("new", pathGuidance.statusText);
            pathStatus.dataset.stCliPathStatus = pathGuidance.kind;
            if (pathGuidance.kind === "relogin") {
              pathStatus.dataset.stCliReloginStatus = "true";
            }
            cmdCtl.append(pathStatus);
            const pathNodes = [];
            const pathNote = node("div", "al-st-row__sub", pathGuidance.desc);
            pathNote.dataset.cliPathNotice = pathGuidance.kind;
            if (pathGuidance.kind === "relogin") {
              pathNote.dataset.cliReloginNotice = "true";
            }
            pathNodes.push(pathNote);
            if (cli?.shadowedPath) {
              pathNodes.push(node("div", "al-st-row__sub", t("obCliShadowedNote", { path: cli.shadowedPath })));
            }
            cmdExtra = node("div", "al-st-row__extra", ...pathNodes);
          } else {
            cmdCtl.append(buildSettingsStatus("ok", t("obCliStatusConnected")));
            if (cli?.shadowedPath) {
              cmdExtra = node("div", "al-st-row__extra", node("div", "al-st-row__sub", t("obCliShadowedNote", { path: cli.shadowedPath })));
            }
          }
        } else if (status === "broken_symlink") {
          cmdCtl.append(buildSettingsStatus("bad", t("obCliStatusBroken")));
          const repairBtn = node("button", "al-btn al-btn--prominent", t("obCliRepairCta"));
          repairBtn.type = "button";
          repairBtn.disabled = state.cliBusy;
          repairBtn.dataset.stCliRepair = "true";
          repairBtn.addEventListener("click", () => void runCliRepair());
          cmdCtl.append(repairBtn);
          cmdErr = node("div", "al-st-row__err", createIcon("alert"), node("span", "", cli?.error || t("obCliBrokenDesc")));
          cmdErr.setAttribute("role", "alert");
        } else if (status === "existing_npm" || status === "existing_other") {
          cmdCtl.append(buildSettingsStatus("new", status === "existing_npm" ? t("obCliStatusNpmUsing") : t("obCliStatusOther")));
          const npmCmd = cli.npmUninstallCommand || "npm uninstall -g alibai";
          const extraChildren = [];
          if (cli.pathConflict || !cli.canReplaceDirectly) {
            const copyBtn = node("button", "al-btn", createIcon("copy"), t("obCliCopyNpmUninstall"));
            copyBtn.type = "button";
            copyBtn.addEventListener("click", () => void copyToClipboard(npmCmd));
            const recheckBtn = node("button", "al-btn", createIcon("refresh"), t("obRecheck"));
            recheckBtn.type = "button";
            recheckBtn.disabled = state.cliBusy;
            recheckBtn.addEventListener("click", () => void loadCliStatus());
            extraChildren.push(
              node("div", "al-st-row__sub", t("obCliPathConflictDesc", { path: cli.existingPath || cli.linkPath, target: cliPathConflictTarget(cli) })),
              buildCodeCard(npmCmd),
              node("div", "al-inline-actions", copyBtn, recheckBtn),
            );
          } else if (state.cliConfirmSwitch) {
            const confirmBtn = node("button", "al-btn al-btn--prominent", t("obCliSwitchConfirm"));
            confirmBtn.type = "button";
            confirmBtn.disabled = state.cliBusy;
            confirmBtn.addEventListener("click", () => void runCliInstall(true));
            const cancelBtn = node("button", "al-btn", t("stDevicesCancel"));
            cancelBtn.type = "button";
            cancelBtn.addEventListener("click", () => { state.cliConfirmSwitch = false; render(); });
            extraChildren.push(
              node("div", "al-st-row__sub", t("obCliSwitchConfirmHint", { path: cli.existingPath || cli.linkPath })),
              node("div", "al-inline-actions", confirmBtn, cancelBtn),
            );
          } else {
            const switchBtn = node("button", "al-btn al-btn--prominent", t("obCliSwitchCta"));
            switchBtn.type = "button";
            switchBtn.disabled = state.cliBusy;
            switchBtn.addEventListener("click", () => { state.cliConfirmSwitch = true; render(); });
            const copyBtn = node("button", "al-btn", createIcon("copy"), t("obCliCopyNpmUninstall"));
            copyBtn.type = "button";
            copyBtn.addEventListener("click", () => void copyToClipboard(npmCmd));
            extraChildren.push(
              node("div", "al-st-row__sub", t("obCliNpmDesc")),
              node("div", "al-inline-actions", switchBtn, copyBtn),
            );
          }
          if (cli.isLegacyOutdated) {
            const legacyCopyBtn = node("button", "al-btn", createIcon("copy"), t("obCliLegacyCopy"));
            legacyCopyBtn.type = "button";
            legacyCopyBtn.addEventListener("click", () => void copyToClipboard("alibai runs import"));
            extraChildren.push(
              node("div", "al-st-row__sub", `${t("obCliLegacyTitle")} — ${t("obCliLegacyDesc")}`),
              node("div", "al-inline-actions", legacyCopyBtn),
            );
          }
          cmdExtra = node("div", "al-st-row__extra", ...extraChildren);
        } else {
          cmdCtl.append(buildSettingsStatus("idle", t("obCliStatusNotInstalled")));
        }

        const linkFull = cli?.linkPath || defaultCliLinkPath();
        const linkVal = node("span", "al-st-row__val al-st-row__val--mono", middleEllipsisPath(linkFull));
        linkVal.title = linkFull;

        const targetFull = cli?.targetPath || cli?.bundledPath || "—";
        const targetVal = node("span", "al-st-row__val al-st-row__val--mono", middleEllipsisPath(targetFull));
        targetVal.title = targetFull;

        const cliStateRows = node("div", "al-st-rows",
          node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stCliCommandTitle")),
              node("div", "al-st-row__sub", t("stCliCommandSub")),
            ),
            cmdCtl,
            cmdErr,
            cmdExtra,
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("obCliPathRow"))),
            node("div", "al-st-row__ctl", linkVal),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("obCliTargetRow"))),
            node("div", "al-st-row__ctl", targetVal),
          ),
        );
        if (isAppManagedCliStatus(status)) {
          const activeVer = cli?.activeVersion || (status === "installed_standalone" ? cli?.managedCliVersion : cli?.bundledVersion) || "0.10.0";
          const sourceLabel = status === "installed_standalone" ? t("stCliSourceStandalone") : t("stCliSourceBundled");
          const scopeLabel = cli?.cliScope === "global"
            ? t("stCliScopeGlobal")
            : cli?.cliScope === "user"
              ? t("stCliScopeUser")
              : "";
          const activeVal = node("span", "al-st-row__val",
            scopeLabel
              ? `${formatVersion(activeVer)} · ${sourceLabel} · ${scopeLabel}`
              : `${formatVersion(activeVer)} · ${sourceLabel}`,
          );
          activeVal.dataset.stCliActiveVersion = "true";
          cliStateRows.append(
            node("div", "al-st-row al-st-row--keep",
              node("div", "al-st-row__main", node("div", "al-st-row__title", t("stCliActiveVersionRow"))),
              node("div", "al-st-row__ctl", activeVal),
            ),
          );
        }
        if (cli?.existingVersion) {
          cliStateRows.append(
            node("div", "al-st-row al-st-row--keep",
              node("div", "al-st-row__main", node("div", "al-st-row__title", t("obCliExistingRow"))),
              node("div", "al-st-row__ctl", node("span", "al-st-row__val", formatVersion(cli.existingVersion))),
            ),
          );
        }
        cliStateRows.append(
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main", node("div", "al-st-row__title", t("obCliBundledRow"))),
            node("div", "al-st-row__ctl", node("span", "al-st-row__val", formatVersion(cli?.bundledVersion || "0.10.0"))),
          ),
        );

        // Standalone CLI Update section
        const cliUp = state.cliUpdaterStatus ?? {
          phase: "idle",
          currentCliVersion: cli?.activeVersion || cli?.bundledVersion || null,
          currentCliSource: cli?.cliSource || (status === "installed_standalone" ? "standalone" : status === "installed_bundled" ? "bundled" : null),
          cliScope: cli?.cliScope || null,
          bundledCliVersion: cli?.bundledVersion || null,
          currentAppVersion: state.appVersion,
          availableVersion: null,
          minAppVersion: null,
          maxAppVersion: null,
          releaseNotes: null,
          downloadedBytes: 0,
          totalBytes: null,
          lastCheckedAt: null,
          configured: true,
          canUpdateCli: isAppManagedCliStatus(status),
          metadataNeedsRecovery: Boolean(cli?.metadataNeedsRecovery),
          requiresAdmin: cli?.cliScope === "global" || Boolean(cli?.requiresAdmin),
          manualCommand: null,
          error: null,
          errorCode: null,
        };
        const cliUpPhase = cliUp.phase || "idle";
        const cliUpBusy = state.cliUpdaterBusyLocal || isCliUpdaterBusyPhase(cliUpPhase) || state.cliBusy || state.cleanupBusy;
        const cliUpCheckedLabel = cliUp.lastCheckedAt
          ? new Date(cliUp.lastCheckedAt).toLocaleString()
          : t("stUpdatesNeverChecked");
        const canUpdateCli = typeof cliUp.canUpdateCli === "boolean"
          ? cliUp.canUpdateCli && isAppManagedCliStatus(status)
          : isAppManagedCliStatus(status);
        const needsAdminElevation = Boolean(
          cliUp.requiresAdmin || cli?.cliScope === "global" || cli?.requiresAdmin,
        );

        const cliUpCheckBtn = node("button", "al-btn",
          cliUpPhase === "checking" ? t("stCliUpdateChecking") : t("stCliUpdateCheckCta"),
        );
        cliUpCheckBtn.type = "button";
        cliUpCheckBtn.dataset.stCliUpdateCheck = "true";
        cliUpCheckBtn.dataset.focusKey = "st-cli-update-check";
        cliUpCheckBtn.disabled = cliUpBusy;
        cliUpCheckBtn.addEventListener("click", () => void triggerCliUpdateCheck("st-cli-update-check"));

        const cliUpCtl = node("div", "al-st-row__ctl");
        if (cliUpPhase === "up_to_date") {
          cliUpCtl.append(buildSettingsStatus("ok", t("stCliUpdateLatestBadge")));
        } else if (cliUpPhase === "updated") {
          cliUpCtl.append(buildSettingsStatus("ok", t("stCliUpdateUpdatedBadge")));
        } else if (cliUpPhase === "available" || cliUpPhase === "downloading" || cliUpPhase === "verifying" || cliUpPhase === "installing") {
          cliUpCtl.append(buildSettingsStatus("new", t("stBadgeNewVersion")));
        } else if (cliUpPhase === "incompatible") {
          cliUpCtl.append(buildSettingsStatus("bad", t("stCliUpdateIncompatibleBadge")));
        } else if (cliUpPhase === "error" || cliUpPhase === "permission_denied") {
          cliUpCtl.append(buildSettingsStatus("bad", t("stCliUpdateErrorBadge")));
        }
        cliUpCtl.append(cliUpCheckBtn);

        let cliUpErr = null;
        if (cliUpPhase === "auth_canceled") {
          cliUpErr = node("div", "al-st-row__extra",
            node("div", "al-st-row__sub", cliUp.error || t("stCliUpdateAuthCanceled")),
          );
          cliUpErr.dataset.cliUpdaterAuthCanceled = "true";
        } else if (cliUpPhase === "error" || cliUpPhase === "permission_denied" || cliUpPhase === "unconfigured") {
          const errChildren = [
            node("div", "al-st-row__err",
              createIcon("alert"),
              node("span", "", cliUp.error || (cliUpPhase === "unconfigured" ? t("stCliUpdateUnconfigured") : t("stCliUpdateErrorFallback"))),
            ),
          ];
          const actionRow = node("div", "al-inline-actions");
          if (cliUp.manualCommand) {
            errChildren.push(buildCodeCard(cliUp.manualCommand));
            const copyManualBtn = node("button", "al-btn", createIcon("copy"), t("obCopy"));
            copyManualBtn.type = "button";
            copyManualBtn.addEventListener("click", () => void copyToClipboard(cliUp.manualCommand));
            actionRow.append(copyManualBtn);
          }
          if (cliUpPhase !== "unconfigured") {
            const retryCliUpBtn = node("button", "al-btn al-btn--prominent", createIcon("refresh"), t("obRetry"));
            retryCliUpBtn.type = "button";
            retryCliUpBtn.dataset.stCliUpdateRetry = "true";
            retryCliUpBtn.dataset.focusKey = "st-cli-update-retry";
            retryCliUpBtn.disabled = cliUpBusy;
            retryCliUpBtn.addEventListener("click", () => void triggerCliUpdateCheck("st-cli-update-retry"));
            actionRow.append(retryCliUpBtn);
          }
          if (actionRow.childElementCount > 0) {
            errChildren.push(actionRow);
          }
          cliUpErr = node("div", "al-st-row__extra", ...errChildren);
          cliUpErr.setAttribute("role", "alert");
          cliUpErr.dataset.cliUpdaterAlert = "true";
          cliUpErr.dataset.cliUpdaterErrorSeq = String(state.cliUpdaterManualErrorSeq);
        }

        const cliUpdateRows = node("div", "al-st-rows",
          node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stCliUpdateRowTitle")),
              node("div", "al-st-row__sub", t("stCliUpdateRowSub", { checked: cliUpCheckedLabel })),
            ),
            cliUpCtl,
            cliUpErr,
          ),
        );

        if (cliUpPhase === "available" || cliUpPhase === "downloading" || cliUpPhase === "verifying" || cliUpPhase === "installing") {
          const percent = cliUp.totalBytes && cliUp.totalBytes > 0
            ? Math.min(100, Math.round((cliUp.downloadedBytes / cliUp.totalBytes) * 100))
            : 0;
          const currentVerLabel = cliUp.currentCliVersion || cli?.activeVersion || cli?.bundledVersion || "0.10.0";
          let subText;
          if (cliUpPhase === "downloading") {
            subText = t("stCliUpdateDownloading", { percent });
          } else if (cliUpPhase === "verifying") {
            subText = t("stCliUpdateVerifying");
          } else if (cliUpPhase === "installing") {
            subText = t("stCliUpdateInstalling");
          } else if (!canUpdateCli) {
            if (status === "existing_npm" || status === "existing_other") {
              subText = t("stCliUpdateBlockedThirdParty");
            } else if (status === "broken_symlink") {
              subText = t("stCliUpdateBlockedBroken");
            } else {
              subText = t("stCliUpdateBlockedNotInstalled");
            }
          } else {
            subText = needsAdminElevation
              ? `${t("stCliUpdateAvailableSub", { current: currentVerLabel })} ${t("stCliUpdateGlobalAdminNote")}`
              : `${t("stCliUpdateAvailableSub", { current: currentVerLabel })} ${t("stCliUpdateUserScopeNote")}`;
          }

          const updateBtn = node("button", "al-btn al-btn--prominent",
            needsAdminElevation ? t("stCliUpdateAdminCta") : t("stCliUpdateCta"),
          );
          updateBtn.type = "button";
          updateBtn.dataset.stCliUpdateInstall = "true";
          updateBtn.dataset.focusKey = "st-cli-update-install";
          updateBtn.disabled = cliUpPhase !== "available" || !canUpdateCli || cliUpBusy;
          updateBtn.addEventListener("click", () => void triggerCliUpdateInstall());

          cliUpdateRows.append(
            node("div", "al-st-row",
              node("div", "al-st-row__main",
                node("div", "al-st-row__title",
                  t("stCliUpdateAvailableTitle", { version: cliUp.availableVersion || "" }),
                  buildSettingsStatus("new", t("stBadgeNewVersion")),
                ),
                node("div", "al-st-row__sub", subText),
                cliUpPhase === "downloading"
                  ? (() => {
                      const bar = node("progress", "al-progress");
                      bar.max = 100;
                      bar.value = percent;
                      return bar;
                    })()
                  : null,
              ),
              node("div", "al-st-row__ctl", updateBtn),
            ),
          );
          if (cliUp.releaseNotes) {
            cliUpdateRows.append(
              node("div", "al-st-row",
                node("div", "al-st-row__main",
                  node("div", "al-st-row__title", t("stUpdatesNotesTitle")),
                  node("pre", "al-release-notes-pre", cliUp.releaseNotes),
                ),
              ),
            );
          }
        } else if (cliUpPhase === "incompatible") {
          const openAppUpdatesBtn = node("button", "al-btn al-btn--prominent", t("stCliUpdateOpenAppUpdates"));
          openAppUpdatesBtn.type = "button";
          openAppUpdatesBtn.dataset.stCliOpenAppUpdates = "true";
          openAppUpdatesBtn.addEventListener("click", () => switchSettingsTab("updates", false));
          const compatRow = node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stCliUpdateIncompatibleTitle", {
                version: cliUp.availableVersion || "",
                minAppVersion: cliUp.minAppVersion || "",
              })),
              node("div", "al-st-row__sub", cliUp.error || t("stCliUpdateIncompatibleSub", {
                currentApp: cliUp.currentAppVersion || state.appVersion,
              })),
            ),
            node("div", "al-st-row__ctl", openAppUpdatesBtn),
          );
          compatRow.setAttribute("role", "alert");
          compatRow.dataset.cliUpdaterIncompatible = "true";
          cliUpdateRows.append(compatRow);
        }

        const cliUpdateSection = buildSettingsSection(t("stCliUpdateGroup"), cliUpdateRows, {
          dataset: { cliUpdaterSection: "true" },
        });

        const checkBtn = node("button", "al-btn al-btn--outline", t("stCliRecheckCta"));
        checkBtn.type = "button";
        checkBtn.dataset.stCliRecheck = "true";
        checkBtn.disabled = state.cliBusy;
        checkBtn.addEventListener("click", () => void loadCliStatus());

        const isStandaloneInstalled = status === "installed_standalone";
        const manageLabel = status === "not_installed"
          ? t("obCliInstallCta")
          : isStandaloneInstalled
            ? t("stCliReinstallBundledCta")
            : t("stCliReinstallCta");
        const manageSubText = isStandaloneInstalled
          ? t("stCliReinstallBundledSub", { bundled: formatVersion(cli?.bundledVersion || "0.10.0") })
          : t("stCliReinstallSub");
        let manageAction = null;
        if (!needsPriv && !hasFail) {
          manageAction = node("button", `al-btn${status === "not_installed" ? " al-btn--prominent" : ""}`, manageLabel);
          manageAction.type = "button";
          manageAction.dataset.focusKey = "st-cli-manage";
          if (isStandaloneInstalled) {
            manageAction.dataset.stCliManageReinstallBundled = "true";
          }
          manageAction.disabled = state.cliBusy;
          manageAction.addEventListener("click", () => {
            if (status === "broken_symlink") void runCliRepair();
            else if (status === "not_installed") void runCliInstall(false);
            else if (isAppManagedCliStatus(status)) void runCliInstall(true);
            else {
              state.cliConfirmSwitch = true;
              render();
            }
          });
        }

        const manageRows = node("div", "al-st-rows",
          node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stCliReinstallTitle")),
              node("div", "al-st-row__sub", manageSubText),
            ),
            node("div", "al-st-row__ctl", checkBtn, manageAction),
          ),
        );

        const cliSkillsRunning = state.cleanupBusy && state.cleanupActiveScope === "cli_and_skills";
        const allRunning = state.cleanupBusy && state.cleanupActiveScope === "all";

        const cleanupCliSkillsBtn = node("button", "al-btn al-btn--danger",
          cliSkillsRunning ? t("stCleanupRunningCta") : t("stCleanupCliSkillsCta"));
        cleanupCliSkillsBtn.type = "button";
        cleanupCliSkillsBtn.disabled = cliSkillsRunning;
        cleanupCliSkillsBtn.dataset.cleanupTrigger = "cli_and_skills";
        cleanupCliSkillsBtn.addEventListener("click", () => openCleanupConfirm("cli_and_skills"));

        const cleanupAllBtn = node("button", "al-btn al-btn--danger",
          allRunning ? t("stCleanupRunningCta") : t("stCleanupAllCta"));
        cleanupAllBtn.type = "button";
        cleanupAllBtn.disabled = allRunning;
        cleanupAllBtn.dataset.cleanupTrigger = "all";
        cleanupAllBtn.addEventListener("click", () => openCleanupConfirm("all"));

        const cleanupRows = node("div", "al-st-rows",
          node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stCleanupCliSkillsTitle")),
              node("div", "al-st-row__sub", t("stCleanupCliSkillsSub")),
            ),
            node("div", "al-st-row__ctl", cleanupCliSkillsBtn),
          ),
          node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stCleanupAllTitle")),
              node("div", "al-st-row__sub", t("stCleanupAllSub")),
            ),
            node("div", "al-st-row__ctl", cleanupAllBtn),
          ),
        );

        const cleanupSection = buildSettingsSection(t("stCleanupGroupTitle"), cleanupRows, {
          danger: true,
          dataset: { cleanupSectionRoot: "true" },
        });

        paneCol.append(
          buildSettingsSection(t("stCliStateGroup"), cliStateRows),
          cliUpdateSection,
          buildSettingsSection(t("stCliManageGroup"), manageRows),
          cleanupSection,
        );
        const cleanupResultPanel = renderCleanupResultPanel();
        if (cleanupResultPanel) {
          paneCol.append(cleanupResultPanel);
        }
      }

      // ── Tab: Agents ──
      else if (state.settingsTab === "agents") {
        const agents = state.skillsSnapshot?.agents ?? [];
        const shared = state.skillsSnapshot?.shared ?? null;
        const bundledVer = state.skillsSnapshot?.bundledVersion || "0.10.0";
        const failedMap = new Map((state.skillsLastResult?.failed ?? []).map((f) => [f.agent, f.error]));
        const activeAgents = agents.filter((a) => a.detected || a.status !== "not_installed" || failedMap.has(a.id));
        const undetectedAgents = agents.filter((a) => !activeAgents.includes(a));

        const redetectBtn = node("button", "al-btn", createIcon("refresh"), t("obAgentsRedetect"));
        redetectBtn.type = "button";
        redetectBtn.dataset.focusKey = "st-agents-redetect";
        redetectBtn.disabled = state.skillsBusy;
        redetectBtn.addEventListener("click", async () => {
          await loadSkills(true);
          const count = (state.skillsSnapshot?.agents ?? []).filter((a) => a.detected).length;
          showToast(t("obAgentsToastRedetected", { count }));
        });

        if (state.skillsLastBackups.length > 0) {
          for (const bk of state.skillsLastBackups) {
            const notice = node("div", "al-st-inline-notice al-st-inline-notice--pass",
              createIcon("check"),
              node("span", "", t("obAgentsBackupNotice", { path: "" }), node("code", "", bk.backupPath)),
            );
            notice.setAttribute("role", "status");
            notice.dataset.obBackupNotice = bk.agent;
            notice.dataset.backupPath = bk.backupPath;
            paneCol.append(notice);
          }
        }

        if (failedMap.size > 0) {
          const retryBtn = node("button", "al-btn al-btn--prominent", createIcon("refresh"),
            t("obAgentsRetryFailed", { count: failedMap.size }));
          retryBtn.type = "button";
          retryBtn.disabled = state.skillsBusy;
          retryBtn.addEventListener("click", () => void installSelectedSkills([...failedMap.keys()]));
          const failRow = node("div", "al-st-row",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stAgentsPartialFailTitle")),
              node("div", "al-st-row__sub", t("stAgentsPartialFailDesc")),
            ),
            node("div", "al-st-row__ctl", retryBtn),
          );
          failRow.setAttribute("role", "alert");
          paneCol.append(failRow);
        }

        // Section 1: Shared skill path
        const sharedErr = failedMap.get(SHARED_SKILL_ID) || shared?.error || null;
        const sharedCb = node("input", "al-check");
        sharedCb.type = "checkbox";
        sharedCb.checked = true;
        sharedCb.disabled = true;
        sharedCb.dataset.sharedSkill = "true";
        sharedCb.setAttribute("aria-label", t("obAgentsSharedTitle"));

        const sharedSub = node("div", "al-st-row__sub",
          document.createTextNode(`${t("obAgentsSharedDefaultBadge")} · `),
          node("code", "", shared?.displayPath || "~/.agents/skills"),
        );
        const sharedMain = node("div", "al-st-row__main",
          node("div", "al-st-row__title", t("obAgentsSharedTitle")),
          sharedSub,
          shared?.status === "custom" ? node("div", "al-st-row__sub", t("obAgentsCustomHint")) : null,
        );

        const sharedCtl = node("div", "al-st-row__ctl");
        if (sharedErr) {
          sharedCtl.append(buildSettingsStatus("bad", t("obAgentsStatusFailed")));
          const retrySharedBtn = node("button", "al-btn", t("obRetry"));
          retrySharedBtn.type = "button";
          retrySharedBtn.disabled = state.skillsBusy;
          retrySharedBtn.dataset.retryAgent = SHARED_SKILL_ID;
          retrySharedBtn.addEventListener("click", () => void installSelectedSkills([SHARED_SKILL_ID]));
          sharedCtl.append(retrySharedBtn);
        } else if (shared && shared.status !== "up_to_date") {
          const sharedActionBtn = node("button", "al-btn",
            shared.status === "outdated" ? t("stAgentsUpdateSharedCta") : t("stAgentsInstallSharedCta"));
          sharedActionBtn.type = "button";
          sharedActionBtn.dataset.focusKey = "st-agents-shared-action";
          sharedActionBtn.disabled = state.skillsBusy;
          sharedActionBtn.addEventListener("click", () => void installSelectedSkills([SHARED_SKILL_ID]));
          sharedCtl.append(sharedActionBtn);
        } else {
          sharedCtl.append(buildSettingsStatus("ok", `${t("obAgentsStatusInstalled")} · ${formatVersion(shared?.installedVersion || bundledVer)}`));
        }

        const sharedRowEl = node("div", "al-st-row al-st-row--lead",
          sharedCb,
          sharedMain,
          sharedCtl,
          sharedErr ? node("div", "al-st-row__err", createIcon("alert"), node("span", "", sharedErr)) : null,
        );
        sharedRowEl.dataset.sharedSkillRow = "true";

        paneCol.append(
          buildSettingsSection(t("stAgentsSharedGroupTitle"), node("div", "al-st-rows", sharedRowEl)),
        );

        const renderSettingsAgentRow = (agent) => {
          const locked = Boolean(agent.usesSharedPathOnly);
          const checked = !locked && state.skillsSelected.has(agent.id);
          const rowErr = failedMap.get(agent.id) || agent.error;

          let statusNode;
          if (rowErr || agent.status === "error") statusNode = buildSettingsStatus("bad", t("obAgentsStatusFailed"));
          else if (agent.status === "up_to_date") statusNode = buildSettingsStatus("ok", `${t("obAgentsStatusInstalled")} · ${formatVersion(agent.installedVersion || bundledVer)}`);
          else if (agent.status === "outdated") statusNode = buildSettingsStatus("new", agent.installedVersion ? `${t("obAgentsStatusOutdated")} · ${formatVersion(agent.installedVersion)}` : t("obAgentsStatusOutdated"));
          else if (agent.status === "custom") statusNode = buildSettingsStatus("bad", t("obAgentsStatusCustom"));
          else if (!agent.detected) statusNode = buildSettingsStatus("idle", t("obAgentsStatusNotDetected"));
          else statusNode = buildSettingsStatus("idle", t("obAgentsStatusReady"));

          const cb = node("input", "al-check");
          cb.type = "checkbox";
          cb.checked = checked;
          cb.disabled = locked;
          cb.dataset.agentId = agent.id;
          cb.setAttribute("aria-label", agent.name);
          if (!locked) {
            cb.addEventListener("change", () => {
              if (document.activeElement !== cb) {
                cb.focus({ preventScroll: true });
              }
              if (cb.checked) state.skillsSelected.add(agent.id);
              else {
                state.skillsSelected.delete(agent.id);
                state.skillsForceOverwriteTargets.delete(agent.id);
              }
              render();
            });
          }

          const infoCol = node("div", "al-st-row__main",
            node("div", "al-st-row__title", agent.name),
            formatSettingsAgentSub(agent),
            agent.status === "custom" ? node("div", "al-st-row__sub", t("obAgentsCustomHint")) : null,
          );

          const leadIco = node("div", "al-st-lead-ico", createAgentMark(agent.id), infoCol);

          const end = node("div", "al-st-row__ctl", statusNode);
          if (rowErr) {
            const retryOne = node("button", "al-btn", t("obRetry"));
            retryOne.type = "button";
            retryOne.disabled = state.skillsBusy;
            retryOne.dataset.retryAgent = agent.id;
            retryOne.addEventListener("click", (ev) => {
              ev.preventDefault();
              void installSelectedSkills([agent.id]);
            });
            end.append(retryOne);
          }

          return node("label", `al-st-row al-st-row--lead${locked ? "" : " al-st-row--interactive"}`,
            cb,
            leadIco,
            end,
            rowErr ? node("div", "al-st-row__err", createIcon("alert"), node("span", "", rowErr)) : null,
          );
        };

        const selectableAgents = (activeAgents.length > 0 ? activeAgents : agents).filter((a) => !a.usesSharedPathOnly);
        const allSelected = selectableAgents.length > 0 && selectableAgents.every((a) => state.skillsSelected.has(a.id));
        const toggleAllBtn = node("button", "al-btn al-btn--plain",
          allSelected ? t("obAgentsDeselectAll") : t("obAgentsSelectAll"));
        toggleAllBtn.type = "button";
        toggleAllBtn.dataset.stSelectAllAgents = "true";
        toggleAllBtn.addEventListener("click", () => {
          if (allSelected) {
            selectableAgents.forEach((a) => {
              state.skillsSelected.delete(a.id);
              state.skillsForceOverwriteTargets.delete(a.id);
            });
          } else {
            selectableAgents.forEach((a) => state.skillsSelected.add(a.id));
          }
          render();
        });

        if (activeAgents.length > 0) {
          paneCol.append(
            buildSettingsSection(
              t("stAgentsGroupTitle", { count: activeAgents.length, version: bundledVer }),
              node("div", "al-st-rows", ...activeAgents.map(renderSettingsAgentRow)),
              { aux: [toggleAllBtn, redetectBtn] },
            ),
          );
        }

        if (undetectedAgents.length > 0) {
          const expanded = Boolean(state.stUndetectedExpanded);
          const panelId = "al-st-undetected-panel";
          const moreBtn = node("button", "al-st-more",
            node("span", "al-st-more__chev", createIcon("chevron")),
            node("span", "", expanded ? t("stAgentsShowLess") : t("stAgentsShowMore", { count: undetectedAgents.length })),
          );
          moreBtn.type = "button";
          moreBtn.dataset.stUndetectedToggle = "true";
          moreBtn.setAttribute("aria-expanded", String(expanded));
          moreBtn.setAttribute("aria-controls", panelId);
          moreBtn.addEventListener("click", () => {
            state.stUndetectedExpanded = !state.stUndetectedExpanded;
            render();
          });

          const morePanel = node("div", "al-st-more-panel", ...undetectedAgents.map(renderSettingsAgentRow));
          morePanel.id = panelId;
          morePanel.hidden = !expanded;

          paneCol.append(
            buildSettingsSection(
              t("obAgentsUndetectedGroup"),
              node("div", "al-st-rows", moreBtn, morePanel),
              { aux: activeAgents.length === 0 ? [toggleAllBtn, redetectBtn] : null },
            ),
          );
        } else if (activeAgents.length === 0) {
          paneCol.append(
            buildSettingsSection(
              t("stAgentsGroupTitle", { count: 0, version: bundledVer }),
              node("div", "al-st-rows"),
              { aux: [redetectBtn] },
            ),
          );
        }

        const customConsentTargets = [];
        if (shared?.status === "custom") {
          customConsentTargets.push({ id: SHARED_SKILL_ID, label: t("obAgentsSharedTitle") });
        }
        for (const a of agents) {
          if ((state.skillsSelected.has(a.id) || failedMap.has(a.id)) && a.status === "custom" && (!shared || a.path !== shared.path)) {
            customConsentTargets.push({ id: a.id, label: a.name });
          }
        }
        if (customConsentTargets.length > 0) {
          const allConsented = customConsentTargets.every((item) => state.skillsForceOverwriteTargets.has(item.id));
          const forceCheck = node("input", "al-check");
          forceCheck.type = "checkbox";
          forceCheck.checked = allConsented;
          forceCheck.dataset.obForceOverwrite = "true";
          forceCheck.addEventListener("change", () => {
            if (document.activeElement !== forceCheck) {
              forceCheck.focus({ preventScroll: true });
            }
            state.skillsForceOverwriteTargets.clear();
            if (forceCheck.checked) {
              for (const item of customConsentTargets) {
                state.skillsForceOverwriteTargets.add(item.id);
              }
            }
            render();
          });
          paneCol.append(
            node("div", "al-st-sec",
              node("div", "al-st-rows",
                node("label", "al-st-row al-st-row--lead al-st-row--interactive",
                  forceCheck,
                  node("div", "al-st-row__main",
                    node("div", "al-st-row__title", t("obAgentsForceOverwrite")),
                    node("div", "al-st-row__sub", t("obAgentsForceScope", { targets: customConsentTargets.map((i) => i.label).join(", ") })),
                  ),
                ),
              ),
            ),
          );
        }

        const selectedIds = agents.filter((a) => !a.usesSharedPathOnly && state.skillsSelected.has(a.id)).map((a) => a.id);
        const sharedNeedsInstall = Boolean(shared && shared.status !== "up_to_date");
        const submitTargets = [];
        if (sharedNeedsInstall) submitTargets.push(SHARED_SKILL_ID);
        for (const id of selectedIds) {
          const agent = agents.find((a) => a.id === id);
          if (shared && agent && agent.path === shared.path && submitTargets.includes(SHARED_SKILL_ID)) continue;
          submitTargets.push(id);
        }
        const hasOutdatedOrMissing = sharedNeedsInstall ||
          agents.some((a) => !a.usesSharedPathOnly && state.skillsSelected.has(a.id) && (a.status === "outdated" || a.status === "not_installed"));
        const submitBtn = node("button", "al-btn al-btn--prominent",
          hasOutdatedOrMissing
            ? t("stAgentsUpdateSelected", { count: submitTargets.length })
            : t("stAgentsReinstallSelected", { count: submitTargets.length }),
        );
        submitBtn.type = "button";
        submitBtn.dataset.stAgentsApply = "true";
        submitBtn.dataset.focusKey = "st-agents-submit";
        submitBtn.disabled = state.skillsBusy || submitTargets.length === 0;
        submitBtn.addEventListener("click", () => void installSelectedSkills(submitTargets));

        if (!state.dashboardProviders && !state.dashboardProvidersBusy && state.desktopSessionToken) {
          void loadDashboardProviders();
        }
        if (Array.isArray(state.dashboardProviders) && state.dashboardProviders.length > 0) {
          const providerRows = state.dashboardProviders.map((prov) => {
            const badge = node("span", "al-st-badge", t("stAgentsReadOnlyBadge"));
            badge.dataset.stProviderMode = prov.readMode || "ro";
            const row = node("div", "al-st-row al-st-row--keep",
              node("div", "al-st-row__main",
                node("div", "al-st-row__title", `${prov.label || prov.app} · ${prov.detected ? t("stAgentsProviderDetected") : t("stAgentsProviderNotDetected")}`),
                node("div", "al-st-row__sub", `${prov.summary}${prov.limitation ? ` ${prov.limitation}` : ""}`),
              ),
              node("div", "al-st-row__ctl", badge),
            );
            row.dataset.stDashboardProvider = prov.app;
            return row;
          });
          const readOnlySection = buildSettingsSection(
            t("stAgentsReadOnlyGroup"),
            node("div", "al-st-rows", ...providerRows),
            { subtitle: t("stAgentsReadOnlySub") },
          );
          readOnlySection.dataset.stDashboardReadonly = "true";
          paneCol.append(readOnlySection);
        }

        paneFooter = node("div", "al-settings-pane-footer",
          node("span", "al-settings-pane-footer__sel", t("stAgentsSelectedCount", { count: submitTargets.length })),
          node("div", "al-actions-end", submitBtn),
        );
      }

      // ── Tab: Test Devices ──
      else if (state.settingsTab === "devices") {
        const names = presetNamesFromData();
        const mobiles = mobileTargetsFromData();

        const rescanBtn = node("button", "al-btn", createIcon("refresh"), t("stDevicesRescan"));
        rescanBtn.type = "button";
        rescanBtn.dataset.focusKey = "st-devices-rescan";
        rescanBtn.disabled = state.devicesBusy;
        rescanBtn.addEventListener("click", async () => {
          await loadDevices(false);
          showToast(t("stDevicesRescanToast"));
        });

        const openEditor = (existingName, openerKey = null) => {
          if (state.stDevicesMode !== "edit") {
            const currentPane = overlayEl?.querySelector(".al-settings-pane-body");
            savedDevicesListScroll = currentPane ? Math.max(0, currentPane.scrollTop) : 0;
          }
          state.stDevicesMode = "edit";
          state.stEditorOpenerKey = openerKey;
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
            const currentMobiles = mobileTargetsFromData();
            const currentNames = presetNamesFromData();
            const initialMobiles = currentMobiles.filter((d) => d.booted).slice(0, 2).map(sanitizePresetTarget);
            state.stEditingOriginalName = null;
            state.stEditName = "";
            state.stEditTargetCatalog = new Map(initialMobiles.map((target) => [targetKey(target), target]));
            state.stEditSelectedTargetKeys = [...state.stEditTargetCatalog.keys()];
            state.stEditWebWidths = [375, 1440];
            const autoDef = currentNames.length === 0;
            state.stEditAppDefault = autoDef;
            state.stEditWebDefault = autoDef;
            state.stEditInitialAppDefault = false;
            state.stEditInitialWebDefault = false;
          }
          state.stEditCustomWidth = "";
          render();
          overlayEl?.querySelector("#al-st-preset-name")?.focus?.({ preventScroll: true });
        };

        const newBtn = node("button", "al-btn", createIcon("plus"), t("stDevicesNewPreset"));
        newBtn.type = "button";
        newBtn.dataset.focusKey = "st-devices-new";
        newBtn.addEventListener("click", () => openEditor(null, "st-devices-new"));

        if (state.devicesError) {
          const errLine = node("div", "al-st-row__err", createIcon("alert"), node("span", "", state.devicesError));
          errLine.setAttribute("role", "alert");
          paneCol.append(node("div", "al-st-sec", errLine));
        }

        if (state.stDevicesMode === "edit") {
          const saveSettingsPreset = async (allowOverwrite) => {
            const nextName = (state.stEditName || "").trim() || t("obDevicesDefaultPresetName");
            const isNew = state.stEditingOriginalName === null;
            const isRename = Boolean(state.stEditingOriginalName && state.stEditingOriginalName !== nextName);
            if (isNew && !allowOverwrite && Object.hasOwn(state.deviceData?.presets ?? {}, nextName)) {
              state.stOverwriteConflictName = nextName;
              state.devicesError = null;
              render();
              return;
            }
            const editedPreset = buildEditorPresetPayload(
              state.stEditSelectedTargetKeys,
              state.stEditTargetCatalog,
              state.stEditWebWidths,
            );
            const defaultScopes = {};
            if (state.stEditAppDefault !== state.stEditInitialAppDefault) {
              defaultScopes.app = state.stEditAppDefault;
            }
            if (state.stEditWebDefault !== state.stEditInitialWebDefault) {
              defaultScopes.web = state.stEditWebDefault;
            }
            const hasDefaultScopeChanges = Object.keys(defaultScopes).length > 0;
            state.devicesBusy = true;
            state.devicesError = null;
            render();
            let saved = false;
            try {
              if (isRename) {
                await sendDeviceChange({
                  action: "rename",
                  name: state.stEditingOriginalName,
                  newName: nextName,
                  preset: editedPreset,
                  ...(hasDefaultScopeChanges ? { defaultScopes } : {}),
                });
              } else {
                await sendDeviceChange({
                  action: "save",
                  name: nextName,
                  preset: editedPreset,
                  createOnly: isNew && !allowOverwrite,
                  ...(hasDefaultScopeChanges ? { defaultScopes } : {}),
                });
              }
              state.stOverwriteConflictName = null;
              state.stDevicesMode = "list";
              state.stSelectedPresetName = nextName;
              saved = true;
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
              if (saved) {
                const esc = (v) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, "\\$&"));
                const editTarget = overlayEl?.querySelector(`button[data-focus-key="st-preset-edit:${esc(nextName)}"]`);
                if (editTarget && typeof editTarget.focus === "function") {
                  editTarget.focus({ preventScroll: true });
                } else {
                  focusSettingsTabButton("devices");
                }
              }
            }
          };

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
          const nameLabel = node("label", "al-st-row__title", t("obDevicesPresetNameLabel"));
          nameLabel.htmlFor = "al-st-preset-name";

          const appDefSwitch = node("button", "al-switch");
          appDefSwitch.type = "button";
          appDefSwitch.dataset.focusKey = "st-edit-app-default";
          appDefSwitch.setAttribute("role", "switch");
          appDefSwitch.setAttribute("aria-checked", String(state.stEditAppDefault));
          appDefSwitch.setAttribute("aria-label", t("stDevicesDefaultAppLabel"));
          appDefSwitch.addEventListener("click", () => { state.stEditAppDefault = !state.stEditAppDefault; render(); });

          const webDefSwitch = node("button", "al-switch");
          webDefSwitch.type = "button";
          webDefSwitch.dataset.focusKey = "st-edit-web-default";
          webDefSwitch.setAttribute("role", "switch");
          webDefSwitch.setAttribute("aria-checked", String(state.stEditWebDefault));
          webDefSwitch.setAttribute("aria-label", t("stDevicesDefaultWebLabel"));
          webDefSwitch.addEventListener("click", () => { state.stEditWebDefault = !state.stEditWebDefault; render(); });

          let conflictRow = null;
          if (state.stOverwriteConflictName) {
            const overwriteBtn = node("button", "al-btn al-btn--danger", t("obDevicesOverwriteCta"));
            overwriteBtn.type = "button";
            overwriteBtn.dataset.focusKey = "st-edit-overwrite";
            overwriteBtn.disabled = state.devicesBusy;
            overwriteBtn.addEventListener("click", () => void saveSettingsPreset(true));
            conflictRow = node("div", "al-st-row",
              node("div", "al-st-row__err", createIcon("alert"), node("span", "", t("obDevicesNameConflict", { name: state.stOverwriteConflictName }))),
              node("div", "al-st-row__ctl", overwriteBtn),
            );
            conflictRow.setAttribute("role", "alert");
            conflictRow.dataset.stOverwriteConflict = "true";
          }

          const editRows = node("div", "al-st-rows",
            node("div", "al-st-row",
              node("div", "al-st-row__main", nameLabel),
              node("div", "al-st-row__ctl", nameInput),
            ),
            conflictRow,
            node("div", "al-st-row al-st-row--keep",
              node("div", "al-st-row__main", node("div", "al-st-row__title", t("stDevicesDefaultAppLabel"))),
              node("div", "al-st-row__ctl", appDefSwitch),
            ),
            node("div", "al-st-row al-st-row--keep",
              node("div", "al-st-row__main", node("div", "al-st-row__title", t("stDevicesDefaultWebLabel"))),
              node("div", "al-st-row__ctl", webDefSwitch),
            ),
          );

          paneCol.append(buildSettingsSection(
            state.stEditingOriginalName ? t("stDevicesEdit") : t("stDevicesNewPreset"),
            editRows,
            { aux: [rescanBtn] },
          ));

          const discoveredByKey = new Map(mobiles.map((d) => [targetKey(d), d]));
          const offlineSaved = [...state.stEditTargetCatalog.values()].filter((saved) => !discoveredByKey.has(targetKey(saved)));

          if (mobiles.length > 0 || offlineSaved.length > 0) {
            const mChips = node("div", "al-st-chip-wrap");
            for (const dev of mobiles) {
              const key = targetKey(dev);
              const activeChip = state.stEditSelectedTargetKeys.includes(key);
              const chip = node("button", `al-tag al-tag--btn${activeChip ? " al-tag--selected" : ""}`,
                activeChip ? createIcon("check") : null,
                `${dev.device} · ${dev.os}`,
              );
              chip.type = "button";
              chip.dataset.focusKey = `st-edit-mobile:${key}`;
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
              chip.dataset.focusKey = `st-edit-mobile:${key}`;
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
            paneCol.append(buildSettingsSection(t("obDevicesMobileGroup"), node("div", "al-st-rows", mChips)));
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
            chip.dataset.focusKey = `st-edit-web-width:${w}`;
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
          customInput.dataset.focusKey = "st-edit-custom-width";
          customInput.min = "240";
          customInput.max = "3840";
          customInput.placeholder = t("obDevicesCustomWidthPlaceholder");
          customInput.value = state.stEditCustomWidth;
          customInput.addEventListener("input", () => { state.stEditCustomWidth = customInput.value; });
          const addBtn = node("button", "al-btn", createIcon("plus"), t("obDevicesAddWidth"));
          addBtn.type = "button";
          addBtn.dataset.focusKey = "st-edit-add-width";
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

          paneCol.append(
            buildSettingsSection(
              t("obDevicesWebWidthsGroup"),
              node("div", "al-st-rows",
                node("div", "al-st-chip-bar", wChips, node("div", "al-inline-actions", customInput, addBtn)),
              ),
            ),
          );

          const cancelBtn = node("button", "al-btn", t("stDevicesCancel"));
          cancelBtn.type = "button";
          cancelBtn.dataset.focusKey = "st-edit-cancel";
          cancelBtn.addEventListener("click", () => cancelDevicesEditor());

          const totalEditTargets = state.stEditSelectedTargetKeys.length + state.stEditWebWidths.length;
          const saveBtn = node("button", "al-btn al-btn--prominent", t("stDevicesSaveChanges"));
          saveBtn.type = "button";
          saveBtn.dataset.focusKey = "st-edit-save";
          saveBtn.disabled = state.devicesBusy || totalEditTargets === 0;
          saveBtn.addEventListener("click", () => void saveSettingsPreset(false));

          paneCol.append(
            node("div", "al-actions-end al-st-edit-actions", cancelBtn, saveBtn),
            buildSettingsSharedPresetFootnote(),
          );
        } else if (state.devicesBusy && !state.deviceData) {
          paneCol.append(
            buildSettingsSection(
              t("stNavDevices"),
              node("div", "al-st-rows",
                node("div", "al-st-row", node("div", "al-st-row__main", node("div", "al-st-row__title", t("loading")))),
              ),
              { aux: [rescanBtn, newBtn] },
            ),
            buildSettingsSharedPresetFootnote(),
          );
        } else if (names.length === 0) {
          const createFirstBtn = node("button", "al-btn al-btn--prominent al-st-empty__cta", createIcon("plus"), t("stDevicesCreateFirst"));
          createFirstBtn.type = "button";
          createFirstBtn.dataset.focusKey = "st-devices-create-first";
          createFirstBtn.addEventListener("click", () => openEditor(null, "st-devices-create-first"));
          paneCol.append(
            buildSettingsSection(
              t("obDevicesReuseListLabel"),
              node("div", "al-st-empty",
                node("div", "al-st-empty__icon", createIcon("devices")),
                node("h2", "al-st-empty__title", t("stDevicesEmptyTitle")),
                node("p", "al-st-empty__desc", t("stDevicesEmptyDesc")),
                createFirstBtn,
              ),
              { aux: [rescanBtn, newBtn] },
            ),
            buildSettingsSharedPresetFootnote(),
          );
        } else {
          const config = state.deviceData;
          const listRows = node("div", "al-st-rows");
          for (const name of names) {
            const p = config.presets[name];
            const defLabel = defaultBadgeLabel(config, name);
            const isDef = Boolean(defLabel);

            const titleEl = node("div", "al-st-row__title", name);
            if (defLabel) titleEl.append(buildSettingsStatus("new", defLabel));

            const devSummary = p.targets?.length
              ? p.targets.map((d) => `${d.device} · ${d.os}`).join(" · ")
              : t("stDevicesNoMobileShort");
            const webSummary = p.web?.widths?.length
              ? t("stDevicesWebShort", { widths: p.web.widths.map((w) => `${w}px`).join(", ") })
              : "";
            const subText = webSummary ? `${devSummary}  /  ${webSummary}` : devSummary;

            const end = node("div", "al-st-row__ctl");
            if (!isDef) {
              const defBtn = node("button", "al-btn", t("stDevicesSetDefault"));
              defBtn.type = "button";
              defBtn.dataset.focusKey = `st-preset-default:${name}`;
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
            const editBtn = node("button", "al-btn", t("stDevicesEdit"));
            editBtn.type = "button";
            editBtn.dataset.focusKey = `st-preset-edit:${name}`;
            editBtn.addEventListener("click", (ev) => { ev.stopPropagation(); openEditor(name, `st-preset-edit:${name}`); });
            end.append(editBtn);

            const delBtn = node("button", "al-btn al-btn--danger", t("stDevicesDelete"));
            delBtn.type = "button";
            delBtn.dataset.presetDeleteTrigger = name;
            delBtn.dataset.focusKey = `st-preset-delete:${name}`;
            delBtn.disabled = state.devicesBusy;
            delBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              openPresetDeleteConfirm(name);
            });
            end.append(delBtn);

            const row = node("div", `al-st-row al-st-row--interactive${state.stSelectedPresetName === name ? " al-st-row--selected" : ""}`,
              node("div", "al-st-row__main", titleEl, node("div", "al-st-row__sub", subText)),
              end,
            );
            row.dataset.presetRow = name;
            row.addEventListener("click", () => { state.stSelectedPresetName = name; render(); });
            listRows.append(row);
          }

          paneCol.append(
            buildSettingsSection(t("stDevicesListTitle", { count: names.length }), listRows, { aux: [rescanBtn, newBtn] }),
            buildSettingsSharedPresetFootnote(),
          );
        }
      }

      // ── Tab: Updates ──
      else if (state.settingsTab === "updates") {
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

        const checkBtn = node("button", "al-btn",
          phase === "checking" ? t("stUpdatesChecking") : t("stUpdatesCheckCta"),
        );
        checkBtn.type = "button";
        checkBtn.dataset.focusKey = "st-updates-check";
        checkBtn.disabled = phase === "checking" || phase === "downloading" || phase === "installing";
        checkBtn.addEventListener("click", () => void triggerUpdateCheck("st-updates-check"));

        const autoSwitch = node("button", "al-switch");
        autoSwitch.type = "button";
        autoSwitch.dataset.stAutoCheckUpdates = "true";
        autoSwitch.dataset.focusKey = "st-updates-auto-check";
        autoSwitch.setAttribute("role", "switch");
        autoSwitch.setAttribute("aria-checked", String(Boolean(up.autoCheckEnabled)));
        autoSwitch.setAttribute("aria-label", t("stUpdatesAutoTitle"));
        autoSwitch.addEventListener("click", () => void toggleAutoCheckUpdates());

        const appIcon = createAppIcon(32);
        appIcon.setAttribute("class", "al-st-appico");

        const appCtl = node("div", "al-st-row__ctl");
        if (phase === "up_to_date") {
          appCtl.append(buildSettingsStatus("ok", t("stUpdatesLatestBadge")));
        } else if (phase === "available" || phase === "downloading" || phase === "installing") {
          appCtl.append(buildSettingsStatus("new", t("stBadgeNewVersion")));
        } else if (phase === "error") {
          appCtl.append(buildSettingsStatus("bad", t("stUpdatesErrorTitle")));
        }
        appCtl.append(checkBtn);

        let appErr = null;
        if (phase === "error") {
          const retryBtn = node("button", "al-btn al-btn--prominent", createIcon("refresh"), t("obRecheck"));
          retryBtn.type = "button";
          retryBtn.dataset.stUpdatesRetry = "true";
          retryBtn.dataset.focusKey = "st-updates-retry";
          retryBtn.addEventListener("click", () => void triggerUpdateCheck("st-updates-retry"));
          appErr = node("div", "al-st-row__extra",
            node("div", "al-st-row__err", createIcon("alert"), node("span", "", up.error || t("stUpdatesErrorDesc"))),
            node("div", "al-inline-actions", retryBtn),
          );
          appErr.setAttribute("role", "alert");
          appErr.dataset.updaterAlert = "true";
          appErr.dataset.updaterErrorSeq = String(state.updaterManualErrorSeq);
        }

        const appRows = node("div", "al-st-rows",
          node("div", "al-st-row al-st-row--lead",
            appIcon,
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", `Alibai ${up.currentVersion || state.appVersion}`),
              node("div", "al-st-row__sub", t("stUpdatesAppSub", { checked: checkedLabel })),
            ),
            appCtl,
            appErr,
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stUpdatesAutoTitle")),
              node("div", "al-st-row__sub", t("stUpdatesAutoSub")),
            ),
            node("div", "al-st-row__ctl", autoSwitch),
          ),
        );

        if (phase === "available" || phase === "downloading" || phase === "installing") {
          const installBtn = node("button", "al-btn al-btn--prominent", t("stUpdatesInstallRestart"));
          installBtn.type = "button";
          installBtn.dataset.focusKey = "st-updates-install";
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

          appRows.append(
            node("div", "al-st-row",
              node("div", "al-st-row__main",
                node("div", "al-st-row__title",
                  t("stUpdatesAvailableTitle", { version: up.availableVersion || "" }),
                  buildSettingsStatus("new", t("stBadgeNewVersion")),
                ),
                node("div", "al-st-row__sub", subText),
                phase === "downloading"
                  ? (() => {
                      const bar = node("progress", "al-progress");
                      bar.max = 100;
                      bar.value = percent;
                      return bar;
                    })()
                  : null,
              ),
              node("div", "al-st-row__ctl", installBtn),
            ),
          );
          if (up.releaseNotes) {
            appRows.append(
              node("div", "al-st-row",
                node("div", "al-st-row__main",
                  node("div", "al-st-row__title", t("stUpdatesNotesTitle")),
                  node("pre", "al-release-notes-pre", up.releaseNotes),
                ),
              ),
            );
          }
        }

        const syncedRows = node("div", "al-st-rows",
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stUpdatesCliCardTitle")),
              node("div", "al-st-row__sub", t("stUpdatesCliCardSub")),
            ),
            node("div", "al-st-row__ctl", node("span", "al-st-row__val",
              state.cliStatus?.status === "installed_standalone" && state.cliStatus?.activeVersion
                ? t("stUpdatesCliStandaloneBadge", { version: state.cliStatus.activeVersion })
                : t("stUpdatesCliAutoBadge"),
            )),
          ),
          node("div", "al-st-row al-st-row--keep",
            node("div", "al-st-row__main",
              node("div", "al-st-row__title", t("stUpdatesSkillCardTitle")),
              node("div", "al-st-row__sub", t("stUpdatesSkillCardSub")),
            ),
            node("div", "al-st-row__ctl", node("span", "al-st-row__val", formatVersion(state.skillsSnapshot?.bundledVersion || "0.10.0"))),
          ),
        );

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
            `al-btn${phase !== "available" && phase !== "error" ? " al-btn--prominent" : ""}`,
            t("stUpdatesSkillNoticeCta"),
          );
          jumpBtn.type = "button";
          jumpBtn.dataset.stUpdatesJumpAgents = "true";
          jumpBtn.dataset.focusKey = "st-updates-jump-agents";
          jumpBtn.addEventListener("click", () => {
            state.skillsSelected = new Set(outdatedAgents.filter((a) => !a.usesSharedPathOnly).map((a) => a.id));
            state.settingsTab = "agents";
            render();
            focusSettingsTabButton("agents");
          });
          syncedRows.append(
            node("div", "al-st-row",
              node("div", "al-st-row__main",
                node("div", "al-st-row__title",
                  t("stUpdatesSkillNoticeTitle", { version: bundledVer }),
                  buildSettingsStatus("new", `${outdatedCount}`),
                ),
                node("div", "al-st-row__sub", t("stUpdatesSkillNoticeDesc", {
                  count: outdatedCount,
                  names: outdatedNames.join(", "),
                })),
              ),
              node("div", "al-st-row__ctl", jumpBtn),
            ),
          );
        }

        paneCol.append(
          buildSettingsSection("Alibai", appRows),
          buildSettingsSection(t("stUpdatesSyncedGroup"), syncedRows),
        );

        if (phase === "unconfigured") {
          paneCol.append(buildSettingsFootnote(`${t("stUpdatesUnconfiguredTitle")} — ${t("stUpdatesUnconfiguredDesc")}`));
        }
      }

      const main = node("div", "al-settings-main", topbar, pageMenu, paneBody, paneFooter);
      const win = node("section", "al-mac-window al-mac-window--settings al-settings-page", sidebar, main);
      win.tabIndex = -1;
      win.setAttribute("role", "region");
      win.setAttribute("aria-label", t("desktopSettingsTitle"));
      win.addEventListener("keydown", (ev) => {
        if (ev.key !== "Tab" || state.cleanupConfirmScope || state.stPresetDeleteConfirmName) return;
        const focusables = [...win.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
          .filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (ev.shiftKey && (document.activeElement === first || document.activeElement === win || !win.contains(document.activeElement))) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && (document.activeElement === last || !win.contains(document.activeElement))) {
          ev.preventDefault();
          first.focus();
        }
      });

      const shell = node("div", "al-settings-shell", win);
      return node("div", "al-desktop-overlay al-desktop-overlay--settings-page", shell, renderCleanupConfirmDialog(), renderPresetDeleteConfirmDialog());
    }

    function captureFocusSelector(el) {
      if (!el || el === document.body) return null;
      const esc = (v) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, "\\$&"));
      const d = el.dataset || {};
      if (d.focusKey) return `[data-focus-key="${esc(d.focusKey)}"]`;
      if (d.obLang) return `button[data-ob-lang="${esc(d.obLang)}"]`;
      if (d.cliManualToggle) return `button[data-cli-manual-toggle="true"]`;
      if (d.cliCheckConnection) return `button[data-cli-check-connection="true"]`;
      if (d.obCliAction) return `button[data-ob-cli-action="${esc(d.obCliAction)}"]`;
      if (d.obCliLater) return `button[data-ob-cli-later="true"]`;
      if (d.agentId) return `input[data-agent-id="${esc(d.agentId)}"]`;
      if (d.agentInfo) return `button[data-agent-info="${esc(d.agentInfo)}"]`;
      if (d.obSelectAllAgents) return `input[data-ob-select-all-agents="true"]`;
      if (d.obUndetectedToggle) return `button[data-ob-undetected-toggle="true"]`;
      if (d.retryAgent) return `button[data-retry-agent="${esc(d.retryAgent)}"]`;
      if (d.resolveConflict) return `button[data-resolve-conflict="${esc(d.resolveConflict)}"]`;
      if (d.obConflictReplace) return `button[data-ob-conflict-replace="${esc(d.obConflictReplace)}"]`;
      if (d.obConflictCancel) return `button[data-ob-conflict-cancel="true"]`;
      if (d.obForceOverwrite) return `input[data-ob-force-overwrite="true"]`;
      if (d.obAgentsRedetect) return `button[data-ob-agents-redetect="true"]`;
      if (d.obAgentsRetryAll) return `button[data-ob-agents-retry-all="true"]`;
      if (d.deviceKey) return `input[data-device-key="${esc(d.deviceKey)}"]`;
      if (d.webWidth) return `[data-web-width="${esc(d.webWidth)}"]`;
      if (d.obReusePreset) return `input[data-ob-reuse-preset="${esc(d.obReusePreset)}"]`;
      if (d.obPresetNew) return `button[data-ob-preset-new="true"]`;
      if (d.obPresetBack) return `button[data-ob-preset-back="true"]`;
      if (d.obDevicesRescan) return `button[data-ob-devices-rescan="true"]`;
      if (d.obCustomWidthOpen) return `button[data-ob-custom-width-open="true"]`;
      if (d.obCustomWidthAdd) return `button[data-ob-custom-width-add="true"]`;
      if (d.obDefaultSwitch) return `button[data-ob-default-switch="true"]`;
      if (d.obDefaultScope) return `input[data-ob-default-scope="${esc(d.obDefaultScope)}"]`;
      if (d.obOverwriteConfirm) return `button[data-ob-overwrite-confirm="true"]`;
      if (d.obOverwriteCancel) return `button[data-ob-overwrite-cancel="true"]`;
      if (d.obOverwriteRename) return `button[data-ob-overwrite-rename="true"]`;
      if (d.obOverwriteUseExisting) return `button[data-ob-overwrite-use-existing="true"]`;
      if (d.obExternalDeleteRecreate) return `button[data-ob-external-delete-recreate="true"]`;
      if (d.obExternalDeleteRename) return `button[data-ob-external-delete-rename="true"]`;
      if (d.obExternalDeleteUseExisting) return `button[data-ob-external-delete-use-existing="true"]`;
      if (d.promptMode) return `button[data-prompt-mode="${esc(d.promptMode)}"]`;
      if (d.obNav) return `button[data-ob-nav="${esc(d.obNav)}"]`;
      if (d.stepJump) return `button[data-step-jump="${esc(d.stepJump)}"]`;
      if (d.cleanupTrigger) return `button[data-cleanup-trigger="${esc(d.cleanupTrigger)}"]`;
      if (d.cleanupCancel) return `button[data-cleanup-cancel="true"]`;
      if (d.cleanupConfirm) return `button[data-cleanup-confirm="${esc(d.cleanupConfirm)}"]`;
      if (d.cleanupPending) return `button[data-cleanup-pending="true"]`;
      if (d.cleanupDismiss) return `button[data-cleanup-dismiss="true"]`;
      if (d.presetDeleteCancel) return `button[data-preset-delete-cancel="true"]`;
      if (d.presetDeleteConfirm) return `button[data-preset-delete-confirm="${esc(d.presetDeleteConfirm)}"]`;
      if (d.presetDeleteTrigger) return `button[data-preset-delete-trigger="${esc(d.presetDeleteTrigger)}"]`;
      if (d.settingsTab) return `button[data-settings-tab="${esc(d.settingsTab)}"]`;
      if (d.settingsTabMenu) return `button[data-settings-tab-menu="${esc(d.settingsTabMenu)}"]`;
      if (d.settingsPageTrigger) return `button[data-settings-page-trigger="true"]`;
      if (d.settingsBack) return `button[data-settings-back="true"]`;
      if (d.settingsBackCompact) return `button[data-settings-back-compact="true"]`;
      if (d.settingsClose) return `button[data-settings-close="true"]`;
      if (d.stLangTrigger) return `button[data-st-lang-trigger="true"]`;
      if (d.stThemeTrigger) return `button[data-st-theme-trigger="true"]`;
      if (d.stLang) return `button[data-st-lang="${esc(d.stLang)}"]`;
      if (d.stTheme) return `button[data-st-theme="${esc(d.stTheme)}"]`;
      if (d.stAutostart) return `button[data-st-autostart="true"]`;
      if (d.stAutoCheckUpdates) return `button[data-st-auto-check-updates="true"]`;
      if (d.stReopenOnboarding) return `button[data-st-reopen-onboarding="true"]`;
      if (d.stUndetectedToggle) return `button[data-st-undetected-toggle="true"]`;
      if (d.stSelectAllAgents) return `button[data-st-select-all-agents="true"]`;
      if (d.stCliRepair) return `button[data-st-cli-repair="true"]`;
      if (d.stCliRecheck) return `button[data-st-cli-recheck="true"]`;
      if (el.classList?.contains("al-settings-pane-body")) return ".al-settings-pane-body";
      if (el.id) return `#${esc(el.id)}`;
      return null;
    }

    function render() {
      if (!active) return;
      setBackgroundAppHidden(state.mode === "settings");
      document.documentElement.classList.toggle("al-overlay-open", Boolean(state.mode));
      if (toastEl) {
        toastEl.classList.toggle("al-toast--onboarding", state.mode === "onboarding");
      }
      if (!state.mode) {
        if (overlayEl) {
          overlayEl.remove();
          overlayEl = null;
        }
        lastRenderedViewKey = "";
        lastRenderedTheme = "";
        savedDevicesListScroll = null;
        if (!isLanguageBusy()) pendingLanguageFocus = null;
        return;
      }
      const prevViewKey = lastRenderedViewKey;
      const nextViewKey = state.mode === "onboarding"
        ? (state.obStep === 4 ? `ob:4:${state.obStep4Mode || "init"}` : `ob:${state.obStep}`)
        : state.mode === "settings"
          ? (state.settingsTab === "devices" ? `st:devices:${state.stDevicesMode || "list"}` : `st:${state.settingsTab}`)
          : "";
      if (!nextViewKey.startsWith("st:devices:")) {
        savedDevicesListScroll = null;
      }
      const sameView = Boolean(overlayEl && nextViewKey && nextViewKey === prevViewKey);
      const prevSettingsSidebarScroll = state.mode === "settings" && overlayEl?.classList?.contains("al-desktop-overlay--settings-page")
        ? (overlayEl.querySelector(".al-settings-sidebar")?.scrollTop ?? null)
        : null;
      const savedScrolls = sameView
        ? [
            [".ob-stage", overlayEl.querySelector(".ob-stage")?.scrollTop ?? null],
            [".al-settings-pane-body", overlayEl.querySelector(".al-settings-pane-body")?.scrollTop ?? null],
            [".al-settings-sidebar", prevSettingsSidebarScroll],
          ]
        : [];
      const prevOverlayHadFocus = Boolean(overlayEl && overlayEl.contains(document.activeElement));
      const activeEl = sameView && prevOverlayHadFocus ? document.activeElement : null;
      const focusSelector = activeEl ? captureFocusSelector(activeEl) : null;
      const selStart = activeEl && typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null;
      const selEnd = activeEl && typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null;

      const nextTheme = document.documentElement.dataset.theme || "";
      const next = state.mode === "onboarding" ? renderOnboarding() : renderSettings();
      if (
        sameView &&
        state.mode === "settings" &&
        nextTheme === lastRenderedTheme
      ) {
        if (isDomTreeEquivalent(overlayEl, next)) {
          if (!isLanguageBusy() && pendingLanguageFocus) {
            pendingLanguageFocus = null;
          }
          return;
        }
        if (state.settingsTab === "updates" || state.settingsTab === "cli") {
          const alertAttr = state.settingsTab === "updates" ? "data-updater-alert" : "data-cli-updater-alert";
          const seqKey = state.settingsTab === "updates" ? "updaterErrorSeq" : "cliUpdaterErrorSeq";
          const prevAlert = overlayEl.querySelector(`[${alertAttr}="true"]`);
          const nextAlert = next.querySelector(`[${alertAttr}="true"]`);
          if (
            prevAlert &&
            nextAlert &&
            prevAlert.dataset[seqKey] !== nextAlert.dataset[seqKey]
          ) {
            const nextSeq = nextAlert.dataset[seqKey];
            nextAlert.dataset[seqKey] = prevAlert.dataset[seqKey];
            const onlyAlertSeqChanged = isDomTreeEquivalent(overlayEl, next);
            nextAlert.dataset[seqKey] = nextSeq;
            if (onlyAlertSeqChanged) {
              const alertHadFocus = prevAlert.contains(document.activeElement);
              prevAlert.replaceWith(nextAlert);
              if (alertHadFocus && focusSelector) {
                const focusTarget = nextAlert.querySelector(focusSelector) || overlayEl.querySelector(focusSelector);
                if (focusTarget && !focusTarget.disabled && typeof focusTarget.focus === "function") {
                  focusTarget.focus({ preventScroll: true });
                }
              }
              for (const [sel, top] of savedScrolls) {
                if (typeof top === "number" && top > 0) {
                  const target = overlayEl.querySelector(sel);
                  if (target) target.scrollTop = top;
                }
              }
              if (!isLanguageBusy() && pendingLanguageFocus) {
                pendingLanguageFocus = null;
              }
              return;
            }
          }
        }
      }
      hideAgentTooltip(true);
      if (overlayEl) {
        overlayEl.replaceWith(next);
      } else {
        document.body.append(next);
      }
      overlayEl = next;
      lastRenderedViewKey = nextViewKey;
      lastRenderedTheme = nextTheme;

      if (sameView) {
        for (const [sel, top] of savedScrolls) {
          if (typeof top === "number" && top > 0) {
            const target = overlayEl.querySelector(sel);
            if (target) target.scrollTop = top;
          }
        }
        if (focusSelector) {
          const focusTarget = overlayEl.querySelector(focusSelector);
          if (focusTarget && !focusTarget.disabled && typeof focusTarget.focus === "function") {
            focusTarget.focus({ preventScroll: true });
            if (typeof selStart === "number" && typeof focusTarget.setSelectionRange === "function") {
              try { focusTarget.setSelectionRange(selStart, selEnd ?? selStart); } catch { /* ignore */ }
            }
          }
        }
        for (const [sel, top] of savedScrolls) {
          if (typeof top === "number" && top > 0) {
            const target = overlayEl.querySelector(sel);
            if (target) target.scrollTop = top;
          }
        }
      } else if (state.mode === "settings") {
        if (typeof prevSettingsSidebarScroll === "number" && prevSettingsSidebarScroll > 0) {
          const sidebarEl = overlayEl.querySelector(".al-settings-sidebar");
          if (sidebarEl) sidebarEl.scrollTop = prevSettingsSidebarScroll;
        }
        if (
          prevViewKey === "st:devices:edit" &&
          nextViewKey === "st:devices:list" &&
          typeof savedDevicesListScroll === "number"
        ) {
          const paneBodyEl = overlayEl.querySelector(".al-settings-pane-body");
          if (paneBodyEl) {
            const maxScroll = Math.max(0, paneBodyEl.scrollHeight - paneBodyEl.clientHeight);
            paneBodyEl.scrollTop = Math.min(savedDevicesListScroll, maxScroll);
          }
          savedDevicesListScroll = null;
        }
      }

      // Guarantee Settings/Onboarding focus never falls back to document.body after a re-render.
      if (state.mode === "settings" && prevOverlayHadFocus && !overlayEl.contains(document.activeElement)) {
        if (state.cleanupConfirmScope) {
          const el = overlayEl.querySelector('button[data-cleanup-cancel="true"]:not([disabled])') ||
            overlayEl.querySelector('[data-cleanup-dialog="true"]');
          el?.focus?.({ preventScroll: true });
        } else if (state.stPresetDeleteConfirmName) {
          const el = overlayEl.querySelector('button[data-preset-delete-cancel="true"]:not([disabled])') ||
            overlayEl.querySelector('[data-preset-delete-dialog="true"]');
          el?.focus?.({ preventScroll: true });
        } else {
          focusSettingsTabButton(state.settingsTab);
        }
      } else if (state.mode === "onboarding" && prevOverlayHadFocus && !overlayEl.contains(document.activeElement)) {
        const fallback = overlayEl.querySelector('button[data-ob-nav="next"]:not([disabled]), button:not([disabled])');
        fallback?.focus?.({ preventScroll: true });
      }

      if (isLanguageBusy()) {
        if (pendingLanguageFocus && !pendingLanguageFocus.fallbackSelector) {
          pendingLanguageFocus.fallbackSelector = captureFocusSelector(document.activeElement);
        }
      } else if (pendingLanguageFocus) {
        const pending = pendingLanguageFocus;
        pendingLanguageFocus = null;
        const curSel = captureFocusSelector(document.activeElement);
        const stillOnFallback = !document.activeElement
          || document.activeElement === document.body
          || !overlayEl.contains(document.activeElement)
          || (pending.fallbackSelector && curSel === pending.fallbackSelector);
        if (stillOnFallback && pending.targetSelector) {
          const restoreTarget = overlayEl.querySelector(pending.targetSelector);
          if (restoreTarget && !restoreTarget.disabled && typeof restoreTarget.focus === "function") {
            restoreTarget.focus({ preventScroll: true });
          }
        }
      }
    }

    async function init(options) {
      host = options;
      if (!host || host.isDemo || !host.desktopInvoke) {
        initPending = false;
        host?.onDesktopInitSettled?.(false);
        return;
      }

      initPending = true;
      let desktopState;
      try {
        desktopState = await host.desktopInvoke("get_desktop_state");
      } catch {
        // Minimal mock or non-desktop context: stay cleanly dormant.
        initPending = false;
        host.onDesktopInitSettled?.(false);
        return;
      }
      if (!desktopState || typeof desktopState !== "object") {
        initPending = false;
        host.onDesktopInitSettled?.(false);
        return;
      }

      active = true;
      initPending = false;
      state.desktopState = desktopState;
      state.appVersion = desktopState.appVersion || "0.1.0";
      state.desktopSessionToken = typeof desktopState.desktopSessionToken === "string" ? desktopState.desktopSessionToken : "";
      if (desktopState.defaultStartView === "dashboard" || desktopState.defaultStartView === "cases") {
        state.defaultStartView = desktopState.defaultStartView;
      }
      if (desktopState.dashboardNotifications && typeof desktopState.dashboardNotifications === "object") {
        state.dashboardNotifications = {
          ...state.dashboardNotifications,
          ...desktopState.dashboardNotifications,
        };
      }
      applyReduceTransparency(Boolean(desktopState.reduceTransparency));
      host.hydrateDesktopPrefs?.({
        language: typeof desktopState.language === "string" ? desktopState.language : null,
        runsTableColumns: desktopState.runsTableColumns && typeof desktopState.runsTableColumns === "object"
          ? desktopState.runsTableColumns
          : null,
        defaultStartView: typeof desktopState.defaultStartView === "string" ? desktopState.defaultStartView : null,
      });
      host.onDesktopInitSettled?.(true);

      // Intercept gear button in desktop mode to open the Settings window directly.
      const gearBtn = document.getElementById("settings-toggle");
      if (gearBtn) {
        gearBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          void openSettings("general");
        });
      }

      // Also expose a button inside the legacy #settings popover for fallback / accessibility.
      const desktopSection = document.getElementById("settings-desktop");
      if (desktopSection && !document.getElementById("settings-open-desktop")) {
        const openBtn = node("button", "al-btn al-btn--outline al-btn--sm settings-open-desktop", t("openDesktopSettings"));
        openBtn.id = "settings-open-desktop";
        openBtn.type = "button";
        openBtn.addEventListener("click", () => {
          closeLegacySettingsPopover();
          void openSettings("general");
        });
        desktopSection.append(openBtn);
      }

      // Keyboard shortcuts: Cmd+, / Ctrl+, toggles Settings; Cmd+[ returns to app; layered Escape peels one layer at a time.
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && agentTooltipEl && !agentTooltipEl.hidden) {
          ev.preventDefault();
          ev.stopPropagation();
          hideAgentTooltip(true);
          return;
        }
        if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key === ",") {
          ev.preventDefault();
          if (state.mode === "settings") closeOverlay();
          else void openSettings("general");
          return;
        }
        if (ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key === "[" && state.mode === "settings") {
          if (state.cleanupBusy || state.cleanupConfirmScope || state.stPresetDeleteConfirmName) return;
          ev.preventDefault();
          closeOverlay();
          return;
        }
        if (ev.key === "Tab" && state.mode === "settings" && !state.cleanupConfirmScope && !state.stPresetDeleteConfirmName && overlayEl) {
          const winEl = overlayEl.querySelector(".al-settings-page");
          if (winEl && !winEl.contains(document.activeElement)) {
            const focusables = [...winEl.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
              .filter((el) => el.offsetParent !== null);
            if (focusables.length > 0) {
              ev.preventDefault();
              (ev.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus({ preventScroll: true });
              return;
            }
          }
        }
        if (state.mode === "settings" && handleSettingsScrollKey(ev)) {
          return;
        }
        if (ev.key !== "Escape" || state.mode !== "settings") return;

        // Guard: in-flight cleanup blocks Escape completely.
        if (state.cleanupBusy) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
        // Layer 1: Confirmation sheets (cleanup or preset delete).
        if (state.cleanupConfirmScope) {
          ev.preventDefault();
          ev.stopPropagation();
          dismissCleanupConfirm();
          return;
        }
        if (state.stPresetDeleteConfirmName) {
          ev.preventDefault();
          ev.stopPropagation();
          dismissPresetDeleteConfirm();
          return;
        }
        // Layer 2a: Narrow top page-selector menu.
        if (state.settingsMenuOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          state.settingsMenuOpen = false;
          render();
          overlayEl?.querySelector('button[data-settings-page-trigger="true"]')?.focus?.({ preventScroll: true });
          return;
        }
        // Layer 2b: Open General tab popup menu (Language / Theme).
        if (state.stOpenPop) {
          ev.preventDefault();
          ev.stopPropagation();
          const closedPop = state.stOpenPop;
          state.stOpenPop = null;
          render();
          const triggerSel = closedPop === "lang"
            ? 'button[data-st-lang-trigger="true"]'
            : 'button[data-st-theme-trigger="true"]';
          overlayEl?.querySelector(triggerSel)?.focus?.({ preventScroll: true });
          return;
        }
        // Layer 2c: Active text/number input or textarea inside Settings.
        const ae = document.activeElement;
        if (ae && overlayEl?.contains(ae) && ae.matches?.("input:not([type='checkbox']):not([type='radio']), textarea")) {
          ev.preventDefault();
          ev.stopPropagation();
          const escapeTarget =
            overlayEl.querySelector('button[data-focus-key="st-edit-cancel"]:not([disabled])') ||
            overlayEl.querySelector(".al-settings-page");
          if (escapeTarget && typeof escapeTarget.focus === "function") {
            escapeTarget.focus({ preventScroll: true });
          } else {
            ae.blur();
          }
          return;
        }
        // Layer 2d: Nested Devices preset editor.
        if (state.settingsTab === "devices" && state.stDevicesMode === "edit") {
          ev.preventDefault();
          ev.stopPropagation();
          cancelDevicesEditor();
          return;
        }
        // Layer 3: Top-level Settings page -> return to main app.
        ev.preventDefault();
        closeOverlay();
      });

      document.addEventListener("pointerdown", (ev) => {
        if (agentTooltipEl && !agentTooltipEl.hidden) {
          const inTip = agentTooltipEl.contains(ev.target);
          const inTrig = agentTooltipTrigger && agentTooltipTrigger.contains(ev.target);
          if (!inTip && !inTrig) hideAgentTooltip(true);
        }
      });

      document.addEventListener("click", (ev) => {
        if (state.mode !== "settings") return;
        let changed = false;
        if (state.settingsMenuOpen) {
          const menuEl = overlayEl?.querySelector('[data-settings-page-menu="true"]');
          const triggerEl = overlayEl?.querySelector('button[data-settings-page-trigger="true"]');
          if (!menuEl?.contains(ev.target) && !triggerEl?.contains(ev.target)) {
            state.settingsMenuOpen = false;
            changed = true;
          }
        }
        if (state.stOpenPop) {
          const activeMenuId = state.stOpenPop === "lang" ? "al-st-lang-menu" : "al-st-theme-menu";
          const activeWrap = overlayEl?.querySelector(`#${activeMenuId}`)?.closest?.(".al-st-pop-wrap");
          if (!activeWrap || !activeWrap.contains(ev.target)) {
            state.stOpenPop = null;
            changed = true;
          }
        }
        if (changed) render();
      });

      window.addEventListener("resize", () => {
        if (agentTooltipTrigger && agentTooltipEl && !agentTooltipEl.hidden) {
          positionAgentTooltip(agentTooltipTrigger);
        }
      });

      if (host.desktopListen) {
        host.desktopListen("alibai://navigate-view", (event) => {
          if (typeof event?.payload === "string") {
            closeOverlay();
            host.navigateView?.(event.payload);
          }
        }).catch(() => {});

        host.desktopListen("alibai://open-settings", (event) => {
          const payload = event?.payload ?? {};
          void openSettings(payload.tab || "general", Boolean(payload.checkUpdates));
        }).catch(() => {});

        host.desktopListen("alibai://accessibility-changed", (event) => {
          applyReduceTransparency(Boolean(event?.payload?.reduceTransparency));
        }).catch(() => {});

        host.desktopListen("alibai://updater-status", (event) => {
          if (event?.payload && typeof event.payload === "object") {
            if (event.payload.phase !== "checking") {
              updaterNonCheckingEventSeq++;
            }
            state.updaterStatus = event.payload;
            if (pendingManualUpdateCheck) {
              settleManualUpdateCheck(event.payload);
            } else {
              renderForSettingsTabs(["updates"]);
            }
          }
        }).catch(() => {});

        host.desktopListen("alibai://cli-updater-status", (event) => {
          if (event?.payload && typeof event.payload === "object") {
            const nextPayload = event.payload;
            const prevPhase = state.cliUpdaterStatus?.phase;
            if (nextPayload.phase !== "checking") {
              cliUpdaterNonCheckingEventSeq++;
            }
            state.cliUpdaterStatus = nextPayload;
            if (nextPayload.phase === "updated" && prevPhase !== "updated") {
              showToast(t("stCliUpdateToastUpdated", { version: nextPayload.currentCliVersion || "" }));
              void loadCliStatus();
            }
            if (pendingManualCliUpdateCheck) {
              settleManualCliUpdateCheck(nextPayload);
            } else {
              renderForSettingsTabs(["cli"]);
            }
          }
        }).catch(() => {});
      }

      if (desktopState.pendingSettings) {
        await openSettings(desktopState.pendingSettings.tab || "general", Boolean(desktopState.pendingSettings.checkUpdates));
      } else if (desktopState.shouldShowOnboarding) {
        await openOnboarding();
      }
    }

    function syncExternal() {
      const openBtn = document.getElementById("settings-open-desktop");
      if (openBtn && host) openBtn.textContent = t("openDesktopSettings");
      render();
    }

    function setLanguageBusy(busy, { skipRender = false, clearError = false } = {}) {
      const nextBusy = Boolean(busy);
      if (nextBusy && !state.languageBusy && !pendingLanguageFocus) {
        const activeEl = document.activeElement;
        if (activeEl?.matches?.("button[data-st-lang], button[data-st-lang-trigger], button[data-ob-lang]")) {
          pendingLanguageFocus = {
            targetSelector: activeEl.matches("button[data-ob-lang]")
              ? captureFocusSelector(activeEl)
              : 'button[data-st-lang-trigger="true"]',
            fallbackSelector: null,
          };
        }
      }
      const changed = state.languageBusy !== nextBusy || (clearError && state.languageError !== null);
      state.languageBusy = nextBusy;
      if (clearError) state.languageError = null;
      if (!skipRender && changed) render();
    }

    function clearLanguageError() {
      if (state.languageError) {
        state.languageError = null;
        render();
      }
    }

    function reportLanguageError(error) {
      state.languageError = error || t("stGeneralLangSaveError");
      showToast(t("stGeneralLangSaveError"), "fail");
      render();
    }

    async function saveDashboardPrefs(patch) {
      if (!host?.desktopInvoke || state.dashboardPrefsSaving) return;
      state.dashboardPrefsSaving = true;
      render();
      try {
        const updated = await host.desktopInvoke("set_dashboard_prefs", { prefs: patch });
        if (updated?.defaultStartView === "dashboard" || updated?.defaultStartView === "cases") {
          state.defaultStartView = updated.defaultStartView;
        }
        if (updated?.dashboardNotifications) {
          state.dashboardNotifications = { ...state.dashboardNotifications, ...updated.dashboardNotifications };
        }
        window.AlibaiDashboard?.refresh?.();
      } catch {
        showToast("설정을 저장하지 못했습니다.", "fail");
      } finally {
        state.dashboardPrefsSaving = false;
        render();
      }
    }

    async function loadDashboardProviders() {
      if (!state.desktopSessionToken || state.dashboardProvidersBusy) return;
      state.dashboardProvidersBusy = true;
      try {
        const resp = await fetch("./api/dashboard/hooks", {
          headers: { "X-Alibai-Desktop-Token": state.desktopSessionToken },
        });
        if (resp.ok) {
          const data = await resp.json();
          state.dashboardProviders = Array.isArray(data?.providers) ? data.providers : [];
        }
      } catch {
        // Leave providers null if endpoint unavailable.
      } finally {
        state.dashboardProvidersBusy = false;
        renderForSettingsTabs(["agents"]);
      }
    }

    return {
      init,
      openOnboarding,
      openSettings,
      closeOverlay,
      syncExternal,
      setLanguageBusy,
      clearLanguageError,
      reportLanguageError,
      isLanguageBusy,
      getDesktopSessionToken: () => state.desktopSessionToken,
      getDashboardPrefs: () => ({
        defaultStartView: state.defaultStartView,
        dashboardNotifications: { ...state.dashboardNotifications },
      }),
      isInitializing: () => initPending,
      isActive: () => active,
      getState: () => ({ mode: state.mode, obStep: state.obStep, settingsTab: state.settingsTab }),
    };
  }

  window.AlibaiDesktopUI = createController();
})();
