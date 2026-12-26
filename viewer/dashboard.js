"use strict";

(() => {
  const POLL_INTERVAL_MS = 4000;
  const LEFT_MIN = 196;
  const LEFT_MAX = 340;
  const RIGHT_MIN = 270;
  const RIGHT_MAX = 440;

  let mounted = false;
  let host = null;
  let rootEl = null;
  let pollTimer = null;
  let toastTimer = null;
  let lastEtag = null;
  let fetchInFlight = false;
  let snapshotSeq = 0;
  let appliedSeq = 0;
  let appliedOverrideGeneration = -1;
  let deliveredAlertIds = new Set();

  const state = {
    view: "dashboard", // dashboard | detail
    leftOpen: window.innerWidth > 780,
    rightOpen: window.innerWidth > 1040,
    leftW: 244,
    rightW: 332,
    query: "",
    listFilter: "all", // all | active | finished
    collapsedGroups: { active: false, finished: false },
    activeReqId: null,
    selectedId: null,
    unfoldedPreview: new Set(),
    loading: true,
    loadError: null,
    snapshot: null,
  };

  function escHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function effectiveTheme() {
    const raw = host?.getTheme?.() ?? "System";
    if (raw === "Dark") return "dark";
    if (raw === "Light") return "light";
    return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function showToast(msg) {
    const toastEl = rootEl?.querySelector("#dashToast");
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("is-open");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("is-open"), 2800);
  }

  function getRequests() {
    return Array.isArray(state.snapshot?.requests) ? state.snapshot.requests : [];
  }

  function filteredRequests() {
    const src = getRequests();
    const q = state.query.trim().toLowerCase();
    if (!q) return src;
    return src.filter((r) => {
      const hay = [
        r.title,
        r.repo,
        r.branch,
        r.pr ?? "",
        ...(r.activeSessions ?? []).map((s) => `${s.role} ${s.appLabel} ${s.nowWork} ${s.statusLabel}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }

  function parseDashboardHash() {
    const h = location.hash || "";
    if (h.startsWith("#dashboard/req/")) {
      const rest = h.slice("#dashboard/req/".length);
      const [reqPart, queryPart] = rest.split("?", 2);
      const reqId = decodeURIComponent(reqPart || "");
      const params = new URLSearchParams(queryPart || "");
      if (reqId) {
        state.view = "detail";
        state.activeReqId = reqId;
        const sel = params.get("sel");
        if (sel) state.selectedId = sel;
        return;
      }
    }
    state.view = "dashboard";
  }

  function syncDashboardHash() {
    if (!mounted) return;
    const target =
      state.view === "detail" && state.activeReqId
        ? `#dashboard/req/${encodeURIComponent(state.activeReqId)}${state.selectedId ? `?sel=${encodeURIComponent(state.selectedId)}` : ""}`
        : "#dashboard";
    if (location.hash !== target) {
      try {
        history.replaceState(history.state, "", target);
      } catch {
        // Ignore history restriction.
      }
    }
  }

  function desktopHeaders(extra = {}) {
    const token = host?.getDesktopSessionToken?.() || "";
    return {
      ...(token ? { "X-Alibai-Desktop-Token": token } : {}),
      ...extra,
    };
  }

  function notificationsEnabled() {
    const prefs = host?.getDashboardPrefs?.()?.dashboardNotifications;
    if (!prefs) return true;
    return prefs.enabled !== false;
  }

  function readSnapshotGeneration(data) {
    return typeof data?.overrideGeneration === "number" && Number.isFinite(data.overrideGeneration)
      ? data.overrideGeneration
      : null;
  }

  function shouldApplySnapshot(data, mySeq, isOverridePost) {
    const gen = readSnapshotGeneration(data);
    if (gen !== null) {
      if (gen > appliedOverrideGeneration) return true;
      if (gen < appliedOverrideGeneration) return false;
      return mySeq >= appliedSeq;
    }
    // Fallback if a mock response omits overrideGeneration: override POST always applies.
    if (isOverridePost) return true;
    return mySeq >= appliedSeq;
  }

  function applySnapshotState(data, mySeq, etag, isOverridePost) {
    const gen = readSnapshotGeneration(data);
    if (gen !== null && gen > appliedOverrideGeneration) {
      appliedOverrideGeneration = gen;
      appliedSeq = Math.max(appliedSeq, mySeq);
    } else if (isOverridePost) {
      appliedSeq = Math.max(appliedSeq, snapshotSeq);
    } else {
      appliedSeq = Math.max(appliedSeq, mySeq);
    }
    lastEtag = isOverridePost ? "" : etag;
    state.snapshot = data;
  }

  async function fetchSnapshot({ force = false } = {}) {
    if (fetchInFlight) return;
    if (!mounted && !notificationsEnabled()) return;
    const token = host?.getDesktopSessionToken?.() || "";
    if (!token) {
      state.loading = false;
      if (mounted) renderAll();
      return;
    }
    const mySeq = ++snapshotSeq;
    fetchInFlight = true;
    try {
      const stalledMinutes = host?.getDashboardPrefs?.()?.dashboardNotifications?.stalledMinutes ?? 10;
      const params = new URLSearchParams();
      if (force) params.set("force", "1");
      params.set("stalledMinutes", String(stalledMinutes));
      const headers = desktopHeaders(!force && lastEtag ? { "If-None-Match": lastEtag } : {});
      const resp = await fetch(`./api/dashboard/snapshot?${params.toString()}`, { headers });
      if (resp.status === 304) {
        state.loading = false;
        return;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!shouldApplySnapshot(data, mySeq, false)) {
        state.loading = false;
        return;
      }
      applySnapshotState(data, mySeq, resp.headers.get("ETag"), false);
      state.loading = false;
      state.loadError = null;
      dispatchAlerts(data.alerts);
      if (mounted) renderAll();
    } catch (err) {
      state.loading = false;
      if (!state.snapshot) state.loadError = String(err?.message || err);
      if (mounted) renderAll();
    } finally {
      fetchInFlight = false;
    }
  }

  function dispatchAlerts(alerts) {
    if (!Array.isArray(alerts) || alerts.length === 0 || !host?.desktopInvoke) return;
    for (const alert of alerts) {
      if (!alert?.id || deliveredAlertIds.has(alert.id)) continue;
      deliveredAlertIds.add(alert.id);
      if (deliveredAlertIds.size > 200) {
        deliveredAlertIds = new Set([...deliveredAlertIds].slice(-100));
      }
      void host.desktopInvoke("dispatch_dashboard_notification", { alert }).catch(() => {});
    }
  }

  async function postOverride(payload, successToast) {
    const mySeq = ++snapshotSeq;
    try {
      const resp = await fetch("./api/dashboard/overrides", {
        method: "POST",
        headers: desktopHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      });
      let data = null;
      try {
        data = await resp.json();
      } catch {
        data = null;
      }
      if (!resp.ok || data?.ok === false) {
        showToast(
          (typeof data?.error === "string" && data.error.trim()) ||
            `변경 사항을 저장하지 못했습니다 (HTTP ${resp.status}).`,
        );
        return false;
      }
      if (shouldApplySnapshot(data, mySeq, true)) {
        applySnapshotState(data, mySeq, resp.headers.get("ETag"), true);
      }
      if (successToast) showToast(successToast);
      renderAll();
      return true;
    } catch {
      showToast("변경 사항을 저장하지 못했습니다.");
      return false;
    }
  }

  function findRequestById(reqs, reqId) {
    if (!reqId) return undefined;
    return reqs.find((x) => x.id === reqId) || reqs.find((x) => Array.isArray(x.aliases) && x.aliases.includes(reqId));
  }

  function findItemById(items, selId) {
    if (!selId || !Array.isArray(items)) return undefined;
    return items.find((item) => item.id === selId) || items.find((item) => Array.isArray(item.aliases) && item.aliases.includes(selId));
  }

  async function openOriginal(item) {
    const target = item?.openTarget;
    if (!target) {
      showToast("열 수 있는 원본 세션 정보가 없습니다.");
      return;
    }
    if (!host?.desktopInvoke) {
      showToast("데스크톱 앱에서만 원본 세션 열기를 지원합니다.");
      return;
    }
    try {
      const res = await host.desktopInvoke("open_dashboard_source", { request: target });
      if (!res || typeof res !== "object") {
        showToast("원본 세션 열기 결과를 확인할 수 없습니다.");
        return;
      }
      if (res.ok) {
        if (res.mode === "terminal-window" && res.verifiedResumeCmd && typeof host?.t === "function") {
          showToast(host.t("dashTerminalDispatched", { cmd: res.verifiedResumeCmd }));
          return;
        }
        const msg = res.message || (res.opened ? "원본 세션을 열었습니다." : "복사되었습니다.");
        showToast(msg);
        return;
      }
      // P1-5: Never fake success or copy unverified resume commands when open fails.
      const errDetail = res.error ? ` (${res.error})` : "";
      showToast(`${res.message || "원본 세션을 열지 못했습니다."}${errDetail}`);
    } catch (err) {
      const reason = err?.message || String(err || "IPC 오류");
      showToast(`원본 세션을 열지 못했습니다: ${reason}`);
    }
  }

  function openDashboard() {
    state.view = "dashboard";
    const src = getRequests();
    const cur = src.find((x) => x.id === state.activeReqId) || src[0];
    if (cur && !(cur.activeSessions || []).some((s) => s.id === state.selectedId)) {
      state.selectedId = cur.defaultSessionId;
    }
    if (window.innerWidth <= 780) state.leftOpen = false;
    syncDashboardHash();
    renderAll();
  }

  function openDetail(reqId, selId = null) {
    if (!reqId) return;
    const src = getRequests();
    const r = src.find((x) => x.id === reqId);
    state.activeReqId = reqId;
    state.view = "detail";
    state.selectedId = selId || r?.defaultSessionId || r?.events?.[0]?.id || null;
    if (window.innerWidth <= 780) state.leftOpen = false;
    if (window.innerWidth > 1040) state.rightOpen = true;
    syncDashboardHash();
    renderAll();
  }

  function buildShellHtml() {
    return `
      <div class="al-dash-root" id="workbench" data-wire-id="app.shell">
        <header class="titlebar" id="app-titlebar" data-wire-id="topbar" data-alibai-drag-region>
          <div class="tb-left" data-alibai-drag-region>
            <button type="button" class="brand-btn" id="btn-brand-home" data-wire-id="topbar.brand-home" aria-label="Alibai 대시보드로 이동">
              <span translate="no">alibai</span>
            </button>
            <button type="button" class="tb-icon-btn" id="btn-toggle-sidebar" data-wire-id="topbar.toggle-sidebar" aria-label="왼쪽 사이드바 토글" aria-pressed="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><rect x="1.8" y="2.3" width="12.4" height="11.4" rx="2"/><path d="M5.6 2.5v11"/></svg>
            </button>
          </div>
          <div class="tb-drag-spacer" id="titlebar-drag-spacer" data-wire-id="topbar.drag-region" data-alibai-drag-region aria-hidden="true"></div>
          <div class="tb-right" data-alibai-drag-region>
            <a class="tb-text-btn" id="btn-open-cases" data-wire-id="topbar.open-cases" href="#cases">사건 기록</a>
            <button type="button" class="tb-text-btn" id="btn-toggle-theme" data-wire-id="topbar.toggle-theme" aria-label="화면 테마 전환">
              <span id="dashThemeIcon" aria-hidden="true"></span>
              <span id="dashThemeLabel">다크</span>
            </button>
            <button type="button" class="tb-icon-btn" id="btn-open-settings" data-wire-id="topbar.open-settings" aria-label="설정 열기" title="설정 (⌘,)">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2h4l.6 2.5 2.1 1.2 2.5-.7 2 3.5-1.9 1.8v2.4l1.9 1.8-2 3.5-2.5-.7-2.1 1.2L14 22h-4l-.6-2.5-2.1-1.2-2.5.7-2-3.5 1.9-1.8v-2.4L2.8 8.5l2-3.5 2.5.7 2.1-1.2L10 2Z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
            <button type="button" class="tb-icon-btn" id="btn-toggle-inspector" data-wire-id="topbar.toggle-inspector" aria-label="오른쪽 인스펙터 토글" aria-pressed="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><rect x="1.8" y="2.3" width="12.4" height="11.4" rx="2"/><path d="M10.4 2.5v11"/></svg>
            </button>
          </div>
        </header>

        <div class="shell-body">
          <div class="drawer-scrim" id="dashDrawerScrim" hidden></div>

          <aside class="pane-left" id="pane-sidebar" data-wire-id="sidebar" aria-label="탐색 사이드바">
            <div class="sb-top">
              <button type="button" class="sb-link" id="nav-item-dashboard" data-wire-id="sidebar.menu.dashboard" aria-current="page">
                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-panel-top" aria-hidden="true">
                  <rect width="18" height="18" x="3" y="3" rx="2"/>
                  <path d="M3 9h18"/>
                </svg>
                <span class="sb-link__txt">대시보드</span>
              </button>
              <label class="sr-only" for="sidebar-search-input">작업 및 세션 검색</label>
              <div class="sb-search" id="sidebar-search-box" data-wire-id="sidebar.search">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.8"/><path d="M10.8 10.8L14 14"/></svg>
                <input type="search" id="sidebar-search-input" data-wire-id="sidebar.search.input" name="sidebarFilter" autocomplete="off" spellcheck="false" placeholder="작업 검색…" />
              </div>
            </div>
            <nav class="sb-nav" id="sidebar-nav" data-wire-id="sidebar.requests" aria-label="에이전트 작업 목록"></nav>
            <div class="sb-footer" id="sidebar-footer" data-wire-id="sidebar.footer">
              <span id="dashFooterApps">연결된 앱 0</span>
              <span>로컬 전용</span>
            </div>
          </aside>

          <div class="resizer resizer-left" id="resizer-left" data-wire-id="shell.resizer-left" role="separator" aria-orientation="vertical" aria-label="왼쪽 사이드바 너비 조절" aria-valuemin="${LEFT_MIN}" aria-valuemax="${LEFT_MAX}" aria-valuenow="244" tabindex="0"></div>

          <section class="workspace" id="mainCanvas" data-wire-id="main" tabindex="-1">
            <div class="ws-scroll" id="wsScroll"></div>
          </section>

          <div class="resizer resizer-right" id="resizer-right" data-wire-id="shell.resizer-right" role="separator" aria-orientation="vertical" aria-label="오른쪽 인스펙터 너비 조절" aria-valuemin="${RIGHT_MIN}" aria-valuemax="${RIGHT_MAX}" aria-valuenow="332" tabindex="0"></div>

          <aside class="pane-right" id="pane-inspector" data-wire-id="inspector" aria-label="세션 상세 인스펙터">
            <div class="insp-head" id="inspector-header" data-wire-id="inspector.header">
              <span class="insp-head__title" id="inspHeadTitle">세션 상세</span>
              <button type="button" class="tb-icon-btn" id="btn-close-inspector" data-wire-id="inspector.close" aria-label="인스펙터 닫기">
                <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7"/></svg>
              </button>
            </div>
            <div class="insp-body" id="inspBody" data-wire-id="inspector.body"></div>
          </aside>
        </div>

        <div class="dash-toast" id="dashToast" role="status" aria-live="polite"></div>
      </div>`;
  }

  function renderChrome() {
    if (!rootEl) return;
    rootEl.style.setProperty("--al-d-left-w", `${state.leftW}px`);
    rootEl.style.setProperty("--al-d-right-w", `${state.rightW}px`);
    rootEl.classList.toggle("left-collapsed", !state.leftOpen);
    rootEl.classList.toggle("right-collapsed", !state.rightOpen);

    rootEl.querySelector("#btn-toggle-sidebar")?.setAttribute("aria-pressed", String(state.leftOpen));
    rootEl.querySelector("#btn-toggle-inspector")?.setAttribute("aria-pressed", String(state.rightOpen));

    const overlay = (window.innerWidth <= 780 && state.leftOpen) || (window.innerWidth <= 1040 && state.rightOpen);
    const scrim = rootEl.querySelector("#dashDrawerScrim");
    if (scrim) scrim.hidden = !overlay;

    const eff = effectiveTheme();
    const labelEl = rootEl.querySelector("#dashThemeLabel");
    const iconEl = rootEl.querySelector("#dashThemeIcon");
    if (labelEl) labelEl.textContent = eff === "dark" ? "다크" : "라이트";
    if (iconEl) {
      iconEl.innerHTML =
        eff === "dark"
          ? `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12.6 10.2A5.3 5.3 0 0 1 5.8 3.4a5.5 5.5 0 1 0 6.8 6.8Z"/></svg>`
          : `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/></svg>`;
    }

    const apps = state.snapshot?.connectedApps ?? [];
    const detectedCount = apps.filter((a) => a.detected).length;
    const footerApps = rootEl.querySelector("#dashFooterApps");
    if (footerApps) footerApps.textContent = `연결된 앱 ${detectedCount}`;
  }

  function renderSidebar() {
    if (!rootEl) return;
    const sidebarNav = rootEl.querySelector("#sidebar-nav");
    const navDash = rootEl.querySelector("#nav-item-dashboard");
    if (!sidebarNav || !navDash) return;

    const items = filteredRequests();
    const active = items.filter((r) => r.bucket === "active");
    const finished = items.filter((r) => r.bucket === "finished");
    const isDash = state.view === "dashboard";
    const hasQuery = state.query.trim().length > 0;

    if (isDash) navDash.setAttribute("aria-current", "page");
    else navDash.removeAttribute("aria-current");

    const renderReqItem = (r) => {
      const isCur = state.view === "detail" && state.activeReqId === r.id;
      const isDone = r.bucket === "finished";
      const hasDecision = (r.activeSessions ?? []).some((s) => s.status === "needs_decision");
      const hasFailed = (r.activeSessions ?? []).some((s) => s.status === "failed");
      const dotCls = isDone
        ? "dot--done"
        : hasDecision
          ? "dot--needs_decision"
          : hasFailed
            ? "dot--failed"
            : "dot--running";
      const meta = isDone ? `${r.repo} · ${r.updatedAt}` : `${r.repo} · 세션 ${(r.activeSessions ?? []).length}`;
      return `
        <li>
          <button type="button" class="sb-req-btn ${isDone ? "sb-req-btn--done" : ""}" id="sidebar-req-${escHtml(r.id)}" data-wire-id="sidebar.request.${escHtml(r.id)}" data-req-id="${escHtml(r.id)}" data-sidebar-req="${escHtml(r.id)}" ${isCur ? 'aria-current="page"' : ""} title="${escHtml(r.title)}">
            <span class="sb-req-btn__r1">
              <i class="dot ${dotCls}" aria-hidden="true"></i>
              <span class="sb-req-btn__title">${escHtml(r.title)}</span>
            </span>
            <span class="sb-req-btn__meta" translate="no">${escHtml(meta)}</span>
          </button>
        </li>`;
    };

    const activeOpen = !state.collapsedGroups.active;
    const finishedOpen = !state.collapsedGroups.finished;
    const chevronSvg = `<svg class="sb-group-chevron" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5"/></svg>`;

    sidebarNav.innerHTML = `
      ${hasQuery && items.length === 0 ? `<div class="sb-empty" id="sidebar-empty-filter" data-wire-id="sidebar.empty-filter" role="status">일치하는 작업이 없습니다</div>` : ""}

      ${
        !hasQuery || active.length > 0
          ? `
        <section class="sb-group" id="sidebar-group-active" data-wire-id="sidebar.group.active" aria-labelledby="sidebar-group-active-lbl">
          <button type="button" class="sb-group-toggle" id="sidebar-toggle-active" data-wire-id="sidebar.group.active.toggle" data-toggle-group="active" aria-expanded="${activeOpen}" aria-controls="sidebar-list-active">
            <span class="sb-group-toggle__left">
              ${chevronSvg}
              <span class="sb-group-lbl" id="sidebar-group-active-lbl">진행 중</span>
            </span>
            <span class="sb-group-cnt">${active.length}</span>
          </button>
          <div id="sidebar-list-active" ${activeOpen ? "" : "hidden"}>
            ${
              active.length
                ? `<ul class="sb-req-list">${active.map(renderReqItem).join("")}</ul>`
                : `<div class="sb-empty" id="sidebar-empty-active" data-wire-id="sidebar.empty-active">진행 중인 작업 없음</div>`
            }
          </div>
        </section>`
          : ""
      }

      ${
        finished.length
          ? `
        <section class="sb-group" id="sidebar-group-finished" data-wire-id="sidebar.group.finished" aria-labelledby="sidebar-group-finished-lbl">
          <button type="button" class="sb-group-toggle" id="sidebar-toggle-finished" data-wire-id="sidebar.group.finished.toggle" data-toggle-group="finished" aria-expanded="${finishedOpen}" aria-controls="sidebar-list-finished">
            <span class="sb-group-toggle__left">
              ${chevronSvg}
              <span class="sb-group-lbl" id="sidebar-group-finished-lbl">최근 끝남</span>
            </span>
            <span class="sb-group-cnt">${finished.length}</span>
          </button>
          <div id="sidebar-list-finished" ${finishedOpen ? "" : "hidden"}>
            <ul class="sb-req-list">${finished.map(renderReqItem).join("")}</ul>
          </div>
        </section>`
          : ""
      }
    `;

    sidebarNav.querySelectorAll("[data-toggle-group]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const grp = btn.dataset.toggleGroup;
        state.collapsedGroups[grp] = !state.collapsedGroups[grp];
        renderSidebar();
        rootEl?.querySelector(`#sidebar-toggle-${grp}`)?.focus();
      });
    });

    sidebarNav.querySelectorAll("[data-sidebar-req]").forEach((btn) => {
      btn.addEventListener("click", () => openDetail(btn.dataset.sidebarReq));
    });
  }

  function renderList() {
    if (!rootEl) return;
    const wsScroll = rootEl.querySelector("#wsScroll");
    if (!wsScroll) return;

    if (state.loading && !state.snapshot) {
      wsScroll.innerHTML = `
        <header class="page-bar" id="dashboard-header" data-wire-id="dashboard.header">
          <h1 id="dashboard-title" data-wire-id="dashboard.title">대시보드</h1>
        </header>
        <section class="empty-state" role="status">
          <p class="empty-state__title">로컬 에이전트 작업 현황을 읽고 있습니다…</p>
          <p class="empty-state__desc">Claude Code, Codex, Orca, Cursor, Antigravity의 로컬 저장소를 읽기 전용으로 확인합니다.</p>
        </section>`;
      renderEmptyInspector("active");
      return;
    }

    const items = filteredRequests();
    const active = items.filter((r) => r.bucket === "active");
    const finished = items.filter((r) => r.bucket === "finished");
    const hasQuery = state.query.trim().length > 0;
    const show = (b) => state.listFilter === "all" || state.listFilter === b;
    const visibleItems = [...(show("active") ? active : []), ...(show("finished") ? finished : [])];

    const curReq = findRequestById(visibleItems, state.activeReqId) || visibleItems[0];
    let curSess = null;
    if (curReq) {
      state.activeReqId = curReq.id;
      curSess = findItemById(curReq.activeSessions || [], state.selectedId) || curReq.activeSessions?.[0];
      if (curSess) state.selectedId = curSess.id;
    }

    const renderReqBlock = (r) => {
      const isOpenPrev = Boolean(r.multiBot && state.unfoldedPreview.has(r.id));
      const previewHTML =
        isOpenPrev && r.miniLanes?.length
          ? `
        <div class="req-preview" id="req-preview-panel-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.preview-panel">
          <div class="mini-board" data-mini-board="${escHtml(r.id)}">
            <svg class="mini-svg" data-mini-svg="${escHtml(r.id)}" aria-hidden="true"></svg>
            ${r.miniLanes
              .map(
                (ln) => `
              <div class="mini-lane">
                <div class="mini-who">${escHtml(ln.who)}</div>
                <div class="mini-track">
                  ${ln.bars
                    .map(
                      (b) =>
                        `<span class="mini-bar ${b.cls ? `mini-bar--${escHtml(b.cls)}` : ""}" data-mbar="${escHtml(b.id)}" style="left:${b.l}%;width:${b.w}%">${escHtml(b.t)}</span>`,
                    )
                    .join("")}
                </div>
              </div>`,
              )
              .join("")}
          </div>
        </div>`
          : "";

      return `
        <article class="req-block" id="req-card-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}" data-req-id="${escHtml(r.id)}" aria-labelledby="req-title-${escHtml(r.id)}">
          <div class="req-block__head">
            <button type="button" class="req-title-btn" id="req-title-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.title" data-open-detail="${escHtml(r.id)}">${escHtml(r.title)}</button>
            <div class="req-head-right" id="req-meta-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.meta">
              <code translate="no">${escHtml(r.repo)}</code>
              <code translate="no">${escHtml(r.branch)}</code>
              ${r.pr ? `<code translate="no">${escHtml(r.pr)}</code>` : ""}
              <button type="button" class="req-flow-link" id="req-open-detail-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.open-detail" data-open-detail="${escHtml(r.id)}">흐름 상세 →</button>
            </div>
          </div>

          <ul class="sess-list" id="req-sessions-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.sessions" aria-label="${escHtml(r.title)} 세션 목록">
            ${(r.activeSessions || [])
              .map((s) => {
                const isSel = state.activeReqId === r.id && state.selectedId === s.id;
                const dotCls = `dot--${s.status}`;
                const stCls = `st-text--${s.status}`;
                return `
                <li id="sess-item-${escHtml(r.id)}-${escHtml(s.id)}">
                  <button type="button" class="sess-row ${s.isSubagent ? "sess-row--sub" : ""} ${isSel ? "is-selected" : ""}" id="sess-row-${escHtml(r.id)}-${escHtml(s.id)}" data-wire-id="dashboard.session.${escHtml(s.id)}" data-req-id="${escHtml(r.id)}" data-session-id="${escHtml(s.id)}" data-pick-sess="${escHtml(r.id)}::${escHtml(s.id)}" aria-pressed="${isSel}">
                    <i class="dot ${dotCls}" aria-hidden="true"></i>
                    <span class="sess-row__role">${escHtml(s.role)} <span class="sess-row__app" translate="no">· ${escHtml(s.appLabel)}</span></span>
                    <span class="sess-row__work">${escHtml(s.nowWork)}</span>
                    <span class="st-text ${stCls}">${escHtml(s.statusLabel)}</span>
                    <span class="sess-row__time">${escHtml(s.elapsed)}</span>
                  </button>
                </li>`;
              })
              .join("")}
          </ul>

          ${
            r.latestHandoff || r.unlinkedNote || (r.multiBot && r.miniLanes?.length)
              ? `
            <div class="req-handoff-line" id="req-handoff-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.handoff">
              <span class="req-handoff-line__txt">
                ${r.latestHandoff ? `<span>최근 인계</span><strong>${escHtml(r.latestHandoff)}</strong>` : ""}
                ${r.latestHandoff && r.unlinkedNote ? `<span>·</span>` : ""}
                ${r.unlinkedNote ? `<span>${escHtml(r.unlinkedNote)}</span>` : ""}
              </span>
              ${
                r.multiBot && r.miniLanes?.length
                  ? `<button type="button" class="btn--quiet" id="btn-preview-toggle-${escHtml(r.id)}" data-wire-id="dashboard.request.${escHtml(r.id)}.preview-toggle" data-toggle-prev="${escHtml(r.id)}" aria-expanded="${isOpenPrev}">${isOpenPrev ? "미리보기 접기 ▴" : "흐름 미리보기 ▾"}</button>`
                  : ""
              }
            </div>`
              : ""
          }

          ${previewHTML}
        </article>`;
    };

    let bodyContent = "";
    if (hasQuery && visibleItems.length === 0) {
      bodyContent = `
        <section class="empty-state" id="dashboard-empty-filter" data-wire-id="dashboard.empty-filter" aria-label="필터 결과 없음" role="status">
          <h2 class="empty-state__title">조건에 맞는 작업이 없습니다</h2>
          <p class="empty-state__desc">‘${escHtml(state.query.trim())}’ 검색어와 현재 상태 필터에 해당하는 요청이나 세션이 없습니다.</p>
          <div class="empty-state__actions">
            <button type="button" class="quiet-meta-link" id="btn-reset-filter" data-wire-id="dashboard.empty-filter.reset">검색·필터 초기화</button>
          </div>
        </section>`;
    } else {
      const activeEmptyBlock =
        show("active") && active.length === 0
          ? `
        <section class="flat-group" id="dashboard-group-active" data-wire-id="dashboard.group.active" aria-labelledby="dashboard-group-active-title">
          <div class="flat-group__head"><h2 id="dashboard-group-active-title">진행 중</h2><span class="flat-group__cnt">0</span></div>
          <div class="empty-state" id="dashboard-empty-active" data-wire-id="dashboard.empty-active" role="status">
            <p class="empty-state__title">진행 중인 에이전트 세션이 없습니다</p>
            <p class="empty-state__desc">Codex, Claude Code, Antigravity, Cursor 또는 Orca에서 작업을 시작하면 요청별 활성 세션과 확인된 인계 흐름이 여기에 표시됩니다.</p>
            ${
              state.listFilter === "active" && finished.length > 0
                ? `<div class="empty-state__actions"><button type="button" class="quiet-meta-link" id="btn-show-finished" data-wire-id="dashboard.empty-active.show-finished">최근 끝남 작업 보기 (${finished.length})</button></div>`
                : ""
            }
          </div>
        </section>`
          : "";

      const activeListBlock =
        show("active") && active.length > 0
          ? `
        <section class="flat-group" id="dashboard-group-active" data-wire-id="dashboard.group.active" aria-labelledby="dashboard-group-active-title">
          <div class="flat-group__head"><h2 id="dashboard-group-active-title">진행 중</h2><span class="flat-group__cnt">${active.length}</span></div>
          ${active.map(renderReqBlock).join("")}
        </section>`
          : "";

      const finishedListBlock =
        show("finished") && finished.length > 0
          ? `
        <section class="flat-group" id="dashboard-group-finished" data-wire-id="dashboard.group.finished" aria-labelledby="dashboard-group-finished-title">
          <div class="flat-group__head"><h2 id="dashboard-group-finished-title">최근 끝남</h2><span class="flat-group__cnt">${finished.length}</span></div>
          ${finished.map(renderReqBlock).join("")}
        </section>`
          : "";

      const finishedEmptyBlock =
        show("finished") && !show("active") && finished.length === 0
          ? `
        <section class="empty-state" id="dashboard-empty-filter" data-wire-id="dashboard.empty-filter" role="status">
          <h2 class="empty-state__title">최근 끝남 작업이 없습니다</h2>
          <p class="empty-state__desc">완료된 요청 기록이 아직 없거나 현재 검색 조건에 맞지 않습니다.</p>
          <div class="empty-state__actions">
            <button type="button" class="quiet-meta-link" id="btn-reset-filter" data-wire-id="dashboard.empty-filter.reset">전체 작업 보기</button>
          </div>
        </section>`
          : "";

      bodyContent = `${activeEmptyBlock}${activeListBlock}${finishedListBlock}${finishedEmptyBlock}`;
    }

    const providerIssues = (state.snapshot?.connectedApps ?? []).filter((a) => a.error || a.warning);
    const providerDiagHTML =
      providerIssues.length > 0
        ? `
      <section class="provider-diag" id="dashboard-provider-diagnostics" data-wire-id="dashboard.diagnostics" role="status" aria-label="공급자 수집 상태 안내">
        ${providerIssues
          .map((a) => {
            const isErr = Boolean(a.error);
            const cls = isErr ? "provider-diag__item--error" : "provider-diag__item--warning";
            const msg = a.error || a.warning;
            return `<div class="provider-diag__item ${cls}" data-provider-diag="${escHtml(a.app)}" data-diag-level="${isErr ? "error" : "warning"}"><strong>${escHtml(a.label)}</strong><span>${escHtml(msg)}</span></div>`;
          })
          .join("")}
      </section>`
        : "";

    wsScroll.innerHTML = `
      <header class="page-bar" id="dashboard-header" data-wire-id="dashboard.header">
        <h1 id="dashboard-title" data-wire-id="dashboard.title">대시보드</h1>
        <div class="filter-tabs" id="dashboard-filter-group" data-wire-id="dashboard.filters" role="group" aria-label="상태 필터">
          <button type="button" id="filter-btn-all" data-wire-id="dashboard.filter.all" data-lf="all" aria-pressed="${state.listFilter === "all"}">전체</button>
          <button type="button" id="filter-btn-active" data-wire-id="dashboard.filter.active" data-lf="active" aria-pressed="${state.listFilter === "active"}">진행 중</button>
          <button type="button" id="filter-btn-finished" data-wire-id="dashboard.filter.finished" data-lf="finished" aria-pressed="${state.listFilter === "finished"}">최근 끝남</button>
        </div>
      </header>
      ${providerDiagHTML}
      ${bodyContent}
    `;

    wsScroll.querySelectorAll("#dashboard-filter-group button").forEach((b) => {
      b.addEventListener("click", () => {
        state.listFilter = b.dataset.lf;
        renderList();
      });
    });

    wsScroll.querySelector("#btn-reset-filter")?.addEventListener("click", () => {
      state.query = "";
      state.listFilter = "all";
      const input = rootEl?.querySelector("#sidebar-search-input");
      if (input) input.value = "";
      renderAll();
    });

    wsScroll.querySelector("#btn-show-finished")?.addEventListener("click", () => {
      state.listFilter = "finished";
      renderList();
    });

    wsScroll.querySelectorAll("[data-open-detail]").forEach((b) => {
      b.addEventListener("click", () => openDetail(b.dataset.openDetail));
    });

    // 3-way click separation: clicking empty card surface opens request detail (ignoring text drag & inner controls)
    wsScroll.querySelectorAll("article.req-block").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("button, a, input, [data-pick-sess], [data-toggle-prev], [data-open-detail]")) return;
        if (window.getSelection && window.getSelection().toString().trim()) return;
        openDetail(card.dataset.reqId);
      });
    });

    wsScroll.querySelectorAll("[data-pick-sess]").forEach((b) => {
      b.addEventListener("click", () => {
        const idx = b.dataset.pickSess.indexOf("::");
        const reqId = b.dataset.pickSess.slice(0, idx);
        const sessId = b.dataset.pickSess.slice(idx + 2);
        state.activeReqId = reqId;
        state.selectedId = sessId;
        state.rightOpen = true;
        renderAll();
      });
    });

    wsScroll.querySelectorAll("[data-toggle-prev]").forEach((b) => {
      b.addEventListener("click", () => {
        const id = b.dataset.togglePrev;
        if (state.unfoldedPreview.has(id)) state.unfoldedPreview.delete(id);
        else state.unfoldedPreview.add(id);
        renderAll();
      });
    });

    if (curReq && curSess) {
      renderSessionInspector(curReq, curSess, true);
    } else {
      renderEmptyInspector(hasQuery ? "filter" : "active");
    }
    requestAnimationFrame(drawMiniEdges);
  }

  function drawMiniEdges() {
    if (!rootEl) return;
    const reqs = getRequests();
    rootEl.querySelectorAll("[data-mini-board]").forEach((board) => {
      const r = reqs.find((x) => x.id === board.dataset.miniBoard);
      const svg = board.querySelector(`[data-mini-svg]`);
      if (!r || !svg) return;
      const rect = board.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      svg.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
      svg.innerHTML = "";
      (r.miniEdges || []).forEach((ed) => {
        const a = board.querySelector(`[data-mbar="${CSS.escape(ed.a)}"]`);
        const b = board.querySelector(`[data-mbar="${CSS.escape(ed.b)}"]`);
        if (!a || !b) return;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const x1 = ra.right - rect.left;
        const y1 = ra.top + ra.height / 2 - rect.top;
        const x2 = rb.left - rect.left;
        const y2 = rb.top + rb.height / 2 - rect.top;
        const mx = x1 + (x2 - x1) * 0.5;
        const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
        p.setAttribute("d", `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`);
        p.setAttribute("class", `edge-path ${ed.dec ? "edge-path--dec" : ed.fail ? "edge-path--fail" : ed.hi ? "edge-path--hi" : ""}`);
        svg.appendChild(p);
      });
    });
  }

  function renderDetail() {
    if (!rootEl) return;
    const wsScroll = rootEl.querySelector("#wsScroll");
    if (!wsScroll) return;

    // P2-9: Preserve initial detail URL (#dashboard/req/<id>?sel=<sid>) while first snapshot is loading.
    if (!state.snapshot && state.loading) {
      wsScroll.innerHTML = `
        <header class="detail-top" id="detail-header" data-wire-id="detail.header" data-req-id="${escHtml(state.activeReqId || "")}">
          <nav class="detail-crumb" aria-label="현재 위치">
            <button type="button" id="crumb-dashboard">대시보드</button>
            <span aria-hidden="true">/</span>
            <span>불러오는 중…</span>
          </nav>
          <div class="detail-top__r1">
            <button type="button" class="detail-back-btn" id="btn-back-dashboard" data-wire-id="detail.back-dashboard" aria-label="대시보드로 돌아가기" title="대시보드로 돌아가기">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2L5.2 8l4.8 4.8"/></svg>
            </button>
            <h1 id="detail-title" data-wire-id="detail.title">요청 상세 불러오는 중…</h1>
          </div>
        </header>
        <section class="empty-state" role="status">
          <p class="empty-state__title">선택한 요청 정보를 불러오고 있습니다…</p>
        </section>`;
      wsScroll.querySelector("#btn-back-dashboard")?.addEventListener("click", () => openDashboard());
      wsScroll.querySelector("#crumb-dashboard")?.addEventListener("click", () => openDashboard());
      renderEmptyInspector("active");
      return;
    }

    const reqs = getRequests();
    const r = findRequestById(reqs, state.activeReqId);
    // P2-9: When a requested ID no longer exists after snapshot load, NEVER substitute another request.
    if (!r) {
      wsScroll.innerHTML = `
        <header class="detail-top" id="detail-header" data-wire-id="detail.header" data-req-id="${escHtml(state.activeReqId || "")}">
          <nav class="detail-crumb" aria-label="현재 위치">
            <button type="button" id="crumb-dashboard">대시보드</button>
            <span aria-hidden="true">/</span>
            <span>만료된 요청</span>
          </nav>
          <div class="detail-top__r1">
            <button type="button" class="detail-back-btn" id="btn-back-dashboard" data-wire-id="detail.back-dashboard" aria-label="대시보드로 돌아가기" title="대시보드로 돌아가기">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2L5.2 8l4.8 4.8"/></svg>
            </button>
            <h1 id="detail-title" data-wire-id="detail.title">요청을 찾을 수 없습니다</h1>
          </div>
        </header>
        <section class="empty-state" id="detail-not-found" data-wire-id="detail.not-found" role="status">
          <h2 class="empty-state__title">요청이 만료되었거나 목록에서 사라졌습니다</h2>
          <p class="empty-state__desc">요청 ID(<code>${escHtml(state.activeReqId || "")}</code>)에 해당하는 현재 활성 또는 최근 기록을 찾을 수 없습니다.</p>
          <div class="empty-state__actions">
            <button type="button" class="quiet-meta-link" id="btn-not-found-back" data-wire-id="detail.not-found.back">대시보드로 돌아가기</button>
          </div>
        </section>`;
      wsScroll.querySelector("#btn-back-dashboard")?.addEventListener("click", () => openDashboard());
      wsScroll.querySelector("#crumb-dashboard")?.addEventListener("click", () => openDashboard());
      wsScroll.querySelector("#btn-not-found-back")?.addEventListener("click", () => openDashboard());
      renderEmptyInspector("active");
      return;
    }
    const selEv =
      findItemById(r.events || [], state.selectedId) ||
      findItemById(r.events || [], r.defaultSessionId) ||
      r.events?.[0];
    if (selEv) state.selectedId = selEv.id;

    let flowHTML = "";
    if (r.flowLanes?.length && r.flowNodes?.length) {
      flowHTML = `
        <section class="flow-block" id="detail-flow-section" data-wire-id="detail.flow" aria-labelledby="detail-flow-heading">
          <div class="flow-block__head">
            <h2 id="detail-flow-heading">작업 흐름</h2>
            <span class="flow-block__hint">확인된 인계만 실선 연결 · 관계 미확인 세션은 아래 분리</span>
          </div>
          <div class="flow-scroll">
            <div class="flow-board" id="flowBoard" data-wire-id="detail.flow.board">
              <svg class="flow-svg" id="flowSvg" aria-hidden="true"></svg>
              ${r.flowLanes
                .map((ln) => {
                  const nodes = r.flowNodes.filter((n) => n.lane === ln.id);
                  const renderNode = (n) => {
                    const isSel = selEv && n.id === selEv.id;
                    const cls = `f-node--${n.status}`;
                    return `
                    <button type="button" class="f-node ${cls} ${isSel ? "is-selected" : ""}" id="flow-node-${escHtml(n.id)}" data-wire-id="detail.flow.node.${escHtml(n.id)}" data-event-id="${escHtml(n.id)}" data-pick-ev="${escHtml(n.id)}" aria-pressed="${Boolean(isSel)}">
                      <span class="f-node__top"><span>${escHtml(n.sub)}</span></span>
                      <span class="f-node__title">${escHtml(n.title)}</span>
                    </button>`;
                  };
                  const trackHTML = ln.detached
                    ? `<div class="f-lane__detached-track">${nodes.map(renderNode).join("")}<span class="f-lane__detached-note">인계·실행 순서 미확인으로 흐름 열에 배치하지 않음</span></div>`
                    : `<div class="f-lane__cols">${[1, 2, 3].map((c) => {
                        const n = nodes.find((x) => x.col === c);
                        return n ? renderNode(n) : `<div></div>`;
                      }).join("")}</div>`;
                  return `
                  <div class="f-lane ${ln.sub ? "f-lane--sub" : ""} ${ln.detached ? "f-lane--detached" : ""}" id="flow-lane-${escHtml(r.id)}-${escHtml(ln.id)}" data-wire-id="detail.flow.lane.${escHtml(ln.id)}">
                    <div class="f-lane__label">
                      <span class="f-lane__name">${escHtml(ln.name)}</span>
                      <span class="f-lane__role" translate="no">${escHtml(ln.role)}</span>
                    </div>
                    ${trackHTML}
                  </div>`;
                })
                .join("")}
            </div>
          </div>
        </section>`;
    } else if (r.seqSteps?.length) {
      flowHTML = `
        <section class="flow-block" id="detail-flow-section" data-wire-id="detail.seq-flow" aria-labelledby="detail-flow-heading">
          <div class="flow-block__head">
            <h2 id="detail-flow-heading">세션 흐름</h2>
            <span class="flow-block__hint">같은 원본 세션 내 후속 대화 순서</span>
          </div>
          <div class="seq-strip" id="detail-seq-strip" data-wire-id="detail.seq-strip">
            ${r.seqSteps
              .map((st) => {
                const isSel = selEv && st.id === selEv.id;
                return `
                <button type="button" class="seq-step ${isSel ? "is-selected" : ""}" id="seq-step-${escHtml(st.id)}" data-wire-id="detail.seq.step.${escHtml(st.id)}" data-event-id="${escHtml(st.id)}" data-pick-ev="${escHtml(st.id)}" aria-pressed="${Boolean(isSel)}">
                  <span class="seq-step__top"><span>${escHtml(st.idx)}</span><span class="${st.status === "running" ? "st-text--running" : ""}">${escHtml(st.kind)}</span></span>
                  <span class="seq-step__title">${escHtml(st.title)}</span>
                  <span class="seq-step__sub" translate="no">${escHtml(st.sub)}</span>
                </button>`;
              })
              .join("")}
          </div>
        </section>`;
    }

    const subtasksHTML = r.subtasks?.length
      ? `
      <section class="subtasks-block" id="detail-subtasks-section" data-wire-id="detail.subtasks" aria-labelledby="detail-subtasks-heading">
        <div class="flow-block__head">
          <h2 id="detail-subtasks-heading">하위 작업</h2>
          <span class="flow-block__hint">출처 확인 또는 사용자 지정 근거가 있는 항목만 표시</span>
        </div>
        <ul class="subtasks-list">
          ${r.subtasks
            .map(
              (sub) => `
            <li class="subtask-row" data-subtask-id="${escHtml(sub.id)}">
              <span class="subtask-row__main">
                ${sub.status ? `<i class="dot dot--${escHtml(sub.status)}" aria-hidden="true"></i>` : ""}
                <span class="subtask-row__title">${escHtml(sub.title)}</span>
              </span>
              <span class="subtask-row__meta">
                ${sub.evidence ? `<span>${escHtml(sub.evidence)}</span>` : ""}
                ${sub.source === "user" ? `<button type="button" class="quiet-meta-link" data-remove-subtask="${escHtml(sub.id)}">삭제</button>` : ""}
              </span>
            </li>`,
            )
            .join("")}
        </ul>
      </section>`
      : "";

    wsScroll.innerHTML = `
      <header class="detail-top" id="detail-header" data-wire-id="detail.header" data-req-id="${escHtml(r.id)}">
        <nav class="detail-crumb" aria-label="현재 위치">
          <button type="button" id="crumb-dashboard">대시보드</button>
          <span aria-hidden="true">/</span>
          <span>${escHtml(r.title)}</span>
        </nav>
        <div class="detail-top__r1">
          <button type="button" class="detail-back-btn" id="btn-back-dashboard" data-wire-id="detail.back-dashboard" aria-label="대시보드로 돌아가기" title="대시보드로 돌아가기">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2L5.2 8l4.8 4.8"/></svg>
          </button>
          <h1 id="detail-title" data-wire-id="detail.title">${escHtml(r.title)}</h1>
        </div>
        <div class="detail-top__meta" id="detail-meta" data-wire-id="detail.meta">
          <code translate="no">${escHtml(r.repo)}</code>
          <span aria-hidden="true">·</span>
          <code translate="no">${escHtml(r.branch)}</code>
          ${r.pr ? `<span aria-hidden="true">·</span><code translate="no">${escHtml(r.pr)}</code>` : ""}
          <span aria-hidden="true">·</span>
          <span>${r.bucket === "active" ? `활성 세션 ${(r.activeSessions ?? []).length}` : "완료됨"}</span>
        </div>
      </header>

      ${flowHTML}
      ${subtasksHTML}

      <section class="tl-section" id="detail-timeline-section" data-wire-id="detail.timeline" aria-labelledby="detail-timeline-heading">
        <div class="tl-head"><h2 id="detail-timeline-heading">세션별 기록</h2></div>
        <ul class="tl-list" id="detail-timeline-list" data-wire-id="detail.timeline.list">
          ${(r.events || [])
            .map((ev) => {
              const isSel = selEv && ev.id === selEv.id;
              const kindCls = `tl-kind--${ev.status}`;
              return `
              <li class="tl-row ${ev.suspected ? "tl-row--suspected" : ""} ${isSel ? "is-selected" : ""}" id="timeline-item-${escHtml(ev.id)}" data-wire-id="detail.timeline.item.${escHtml(ev.id)}">
                <button type="button" class="tl-btn" id="timeline-row-${escHtml(ev.id)}" data-wire-id="detail.timeline.row.${escHtml(ev.id)}" data-event-id="${escHtml(ev.id)}" data-pick-ev="${escHtml(ev.id)}" aria-pressed="${Boolean(isSel)}">
                  <span class="tl-time">${escHtml(ev.time)}</span>
                  <span class="tl-kind ${kindCls}">${escHtml(ev.kindLbl)}</span>
                  <span class="tl-body-col">
                    <span class="tl-who"><strong>${escHtml(ev.actor)}</strong></span>
                    <span class="tl-msg">${escHtml(ev.body)}</span>
                    ${
                      ev.files?.length
                        ? `<span class="tl-files" translate="no">${ev.files
                            .map(
                              (f) =>
                                `<span>${escHtml(f.path)}${f.add !== undefined ? ` <span class="add">+${f.add}</span>` : ""}${f.del !== undefined ? ` <span class="del">-${f.del}</span>` : ""}</span>`,
                            )
                            .join("")}</span>`
                        : ""
                    }
                    <span class="tl-proof"><code translate="no">${escHtml(ev.evidence)}</code></span>
                  </span>
                </button>
              </li>`;
            })
            .join("")}
        </ul>
      </section>
    `;

    wsScroll.querySelector("#btn-back-dashboard")?.addEventListener("click", () => openDashboard());
    wsScroll.querySelector("#crumb-dashboard")?.addEventListener("click", () => openDashboard());

    wsScroll.querySelectorAll("[data-remove-subtask]").forEach((btn) => {
      btn.addEventListener("click", () => {
        void postOverride(
          { action: "remove_subtask", requestId: r.id, subtaskId: btn.dataset.removeSubtask },
          "하위 작업을 삭제했습니다.",
        );
      });
    });

    wsScroll.querySelectorAll("[data-pick-ev]").forEach((b) => {
      b.addEventListener("click", () => {
        state.selectedId = b.dataset.pickEv;
        state.rightOpen = true;
        syncDashboardHash();
        renderAll();
        if (b.closest(".flow-board")) {
          const itemEl = rootEl?.querySelector(`[id="timeline-item-${CSS.escape(state.selectedId)}"]`);
          itemEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    });

    if (selEv) renderSessionInspector(r, selEv, false);
    else renderEmptyInspector("active");

    if (r.flowLanes?.length && r.flowNodes?.length && selEv) {
      requestAnimationFrame(() => drawFlowEdges(r, selEv));
    }
  }

  function drawFlowEdges(r, selEv) {
    if (!rootEl) return;
    const board = rootEl.querySelector("#flowBoard");
    const svg = rootEl.querySelector("#flowSvg");
    if (!board || !svg) return;
    const rect = board.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    svg.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
    svg.innerHTML = `
      <defs>
        <marker id="fa-base" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M1 1.5L7 4L1 6.5" fill="none" stroke="var(--al-d-connector)" stroke-width="1.4" stroke-linecap="round"/></marker>
        <marker id="fa-hi" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto"><path d="M1 1.5L7 4L1 6.5" fill="none" stroke="var(--al-d-accent)" stroke-width="1.5" stroke-linecap="round"/></marker>
        <marker id="fa-dec" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto"><path d="M1 1.5L7 4L1 6.5" fill="none" stroke="var(--al-d-decision-dot)" stroke-width="1.5" stroke-linecap="round"/></marker>
      </defs>`;

    const drawn = [];
    (r.flowNodes || []).forEach((n) => {
      const el1 = board.querySelector(`[data-pick-ev="${CSS.escape(n.id)}"]`);
      if (!el1 || !n.to?.length) return;
      n.to.forEach((tid) => {
        const t = r.flowNodes.find((x) => x.id === tid);
        const el2 = board.querySelector(`[data-pick-ev="${CSS.escape(tid)}"]`);
        if (!t || !el2) return;
        const r1 = el1.getBoundingClientRect();
        const r2 = el2.getBoundingClientRect();
        const x1 = r1.right - rect.left;
        const y1 = r1.top + r1.height / 2 - rect.top;
        const x2 = r2.left - rect.left - 2;
        const y2 = r2.top + r2.height / 2 - rect.top;
        const mx = x1 + (x2 - x1) * 0.5;
        const rad = Math.min(7, Math.abs(y2 - y1) / 2, Math.abs(x2 - x1) / 3);
        let d;
        if (Math.abs(y2 - y1) < 2) {
          d = `M ${x1} ${y1} L ${x2} ${y2}`;
        } else {
          const dir = y2 > y1 ? 1 : -1;
          d = `M ${x1} ${y1} L ${mx - rad} ${y1} Q ${mx} ${y1} ${mx} ${y1 + dir * rad} L ${mx} ${y2 - dir * rad} Q ${mx} ${y2} ${mx + rad} ${y2} L ${x2} ${y2}`;
        }
        const isHi = n.id === selEv.id || tid === selEv.id;
        const isDec = t.status === "needs_decision";
        const isFail = n.status === "failed";
        const prio = isHi ? 3 : isDec ? 2 : isFail ? 1 : 0;
        drawn.push({ d, isHi, isDec, isFail, prio });
      });
    });

    drawn
      .sort((a, b) => a.prio - b.prio)
      .forEach(({ d, isHi, isDec, isFail }) => {
        const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
        p.setAttribute("d", d);
        p.setAttribute("class", `edge-path ${isHi ? "edge-path--hi" : isDec ? "edge-path--dec" : isFail ? "edge-path--fail" : ""}`);
        p.setAttribute("marker-end", isHi ? "url(#fa-hi)" : isDec ? "url(#fa-dec)" : "url(#fa-base)");
        svg.appendChild(p);
      });
  }

  function renderEmptyInspector(kind) {
    if (!rootEl) return;
    const inspBody = rootEl.querySelector("#inspBody");
    if (!inspBody) return;
    inspBody.innerHTML = `
      <section class="insp-empty" id="inspector-empty-state" data-wire-id="inspector.empty" aria-label="선택된 세션 없음">
        <strong>선택된 세션이 없습니다</strong>
        <p>${
          kind === "filter"
            ? "검색어나 상태 필터를 조정하면 세션 상세와 확인 근거를 볼 수 있습니다."
            : "활성 세션이 시작되거나 최근 끝남 세션을 선택하면 상세 내용이 여기에 표시됩니다."
        }</p>
      </section>`;
  }

  function renderSessionInspector(r, item, isFromList) {
    if (!rootEl) return;
    const inspBody = rootEl.querySelector("#inspBody");
    if (!inspBody) return;

    const st = item.status;
    const stCls = `st-text--${st}`;
    const sumCls = `insp-summary--${st}`;
    const sessionKey = item.sessionKey || item.id;
    const otherRequests = getRequests().filter((other) => other.id !== r.id);
    const isSuspected = item.linkConfidence === "suspected" || item.suspected;
    const isManual = item.linkConfidence === "manual";
    const canDetach = (r.activeSessions || []).length > 1;

    inspBody.innerHTML = `
      <section class="insp-sec" id="inspector-sec-summary" data-wire-id="inspector.section.summary" data-session-id="${escHtml(item.id)}" aria-label="세션 요약">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;">
          <span style="font-size:12px;color:var(--al-d-text-2);font-weight:600;">${escHtml(item.role ? `${item.role} · ${item.appLabel || item.app}` : item.actor)}</span>
          <span class="st-text ${stCls}">${escHtml(item.statusLabel || item.kindLbl)}</span>
        </div>
        <div class="insp-title" id="inspector-session-title" data-wire-id="inspector.session.title">${escHtml(item.nowWork || item.title)}</div>
        <div class="insp-summary ${sumCls}" id="inspector-session-summary" data-wire-id="inspector.session.summary">
          <div>${escHtml(item.detailSummary || item.body)}</div>
          ${
            item.questionOptions?.length
              ? `<div class="insp-options">${item.questionOptions.map((o) => `<span class="insp-option-pill">${escHtml(o)}</span>`).join("")}</div>`
              : ""
          }
        </div>
        ${item.limitationNote ? `<p class="insp-note">${escHtml(item.limitationNote)}</p>` : ""}
        ${isFromList ? `<button type="button" class="quiet-meta-link" id="inspector-btn-open-flow" data-wire-id="inspector.action.open-flow">이 요청의 전체 흐름 보기 →</button>` : ""}
      </section>

      ${
        item.result
          ? `
        <section class="insp-sec" id="inspector-sec-result" data-wire-id="inspector.section.result" aria-label="진행 결과">
          <span class="insp-lbl">진행 결과</span>
          <div style="font-size:12.5px;color:var(--al-d-text);line-height:1.5;">${escHtml(item.result)}</div>
        </section>`
          : ""
      }

      ${
        item.files?.length
          ? `
        <section class="insp-sec" id="inspector-sec-files" data-wire-id="inspector.section.files" aria-label="관련 파일">
          <span class="insp-lbl">관련 파일 (${item.files.length})</span>
          <ul class="insp-file-list" translate="no">
            ${item.files
              .map(
                (f, idx) =>
                  `<li class="insp-file-row" id="inspector-file-${idx}" data-wire-id="inspector.file.${idx}"><span>${escHtml(f.path)}</span><span style="flex:none;">${f.add !== undefined ? `<span style="color:var(--al-d-pass-diff)">+${f.add}</span>` : ""} ${f.del !== undefined ? `<span style="color:var(--al-d-fail)">-${f.del}</span>` : ""}</span></li>`,
              )
              .join("")}
          </ul>
        </section>`
          : ""
      }

      <section class="insp-sec" id="inspector-sec-meta" data-wire-id="inspector.section.meta" aria-label="확인 근거 및 세션 메타">
        <span class="insp-lbl">확인 근거 · 세션 메타</span>
        <dl class="insp-kv">
          <dt>요청</dt><dd><strong>${escHtml(r.title)}</strong></dd>
          <dt>저장소</dt><dd><code translate="no">${escHtml(r.repo)} · ${escHtml(r.branch)}</code></dd>
          <dt>확인 근거</dt><dd><code translate="no" style="font-size:11px;">${escHtml(item.evidence)}</code></dd>
          ${
            item.openTarget?.label
              ? `<dt>원본</dt><dd><button type="button" class="quiet-meta-link" id="inspector-link-open-source" data-wire-id="inspector.action.open-source">${escHtml(item.openTarget.label)}</button></dd>`
              : ""
          }
        </dl>
      </section>

      <section class="insp-sec" id="inspector-sec-links" data-wire-id="inspector.section.overrides" aria-label="연결 정리">
        <span class="insp-lbl">연결 · 하위 작업 정리</span>
        <div class="insp-actions-stack">
          ${isSuspected ? `<button type="button" class="quiet-meta-link" id="btn-confirm-merge">이 요청에 확정 연결</button>` : ""}
          ${canDetach ? `<button type="button" class="quiet-meta-link" id="btn-detach-session">별도 요청으로 분리</button>` : ""}
          ${isManual ? `<button type="button" class="quiet-meta-link" id="btn-reset-override">연결 초기화</button>` : ""}
          ${
            otherRequests.length > 0
              ? `
            <div class="insp-inline-form">
              <select id="select-merge-target" aria-label="합칠 대상 요청 선택">
                ${otherRequests.map((o) => `<option value="${escHtml(o.id)}">${escHtml(o.title)}</option>`).join("")}
              </select>
              <button type="button" class="btn--quiet" id="btn-merge-other">합치기</button>
            </div>`
              : ""
          }
          <div class="insp-inline-form">
            <input type="text" id="input-custom-subtask" placeholder="하위 작업 추가…" maxlength="160" aria-label="사용자 지정 하위 작업 이름" />
            <button type="button" class="btn--quiet" id="btn-add-subtask">추가</button>
          </div>
        </div>
      </section>
    `;

    inspBody.querySelector("#inspector-btn-open-flow")?.addEventListener("click", () => openDetail(r.id, item.id));
    inspBody.querySelector("#inspector-link-open-source")?.addEventListener("click", () => void openOriginal(item));
    inspBody.querySelector("#btn-confirm-merge")?.addEventListener("click", () => {
      void postOverride({ action: "merge", sessionKey, targetRequestId: r.id }, "이 요청에 확정 연결했습니다.");
    });
    inspBody.querySelector("#btn-detach-session")?.addEventListener("click", () => {
      void postOverride({ action: "detach", sessionKey }, "세션을 별도 요청으로 분리했습니다.");
    });
    inspBody.querySelector("#btn-reset-override")?.addEventListener("click", () => {
      void postOverride({ action: "reset", sessionKey }, "수동 연결 설정을 초기화했습니다.");
    });
    inspBody.querySelector("#btn-merge-other")?.addEventListener("click", () => {
      const sel = inspBody.querySelector("#select-merge-target");
      if (sel?.value) {
        void postOverride({ action: "merge", sessionKey, targetRequestId: sel.value }, "선택한 요청에 합쳤습니다.");
      }
    });
    inspBody.querySelector("#btn-add-subtask")?.addEventListener("click", () => {
      const inp = inspBody.querySelector("#input-custom-subtask");
      const title = inp?.value?.trim();
      if (!title) return;
      void postOverride({ action: "add_subtask", requestId: r.id, title }, "하위 작업을 추가했습니다.");
    });
  }

  function bindResizer(el, side) {
    if (!el) return;
    const min = side === "left" ? LEFT_MIN : RIGHT_MIN;
    const max = side === "left" ? LEFT_MAX : RIGHT_MAX;
    const apply = (next) => {
      const v = Math.max(min, Math.min(max, next));
      if (side === "left") state.leftW = v;
      else state.rightW = v;
      el.setAttribute("aria-valuenow", String(v));
      rootEl?.style.setProperty(side === "left" ? "--al-d-left-w" : "--al-d-right-w", `${v}px`);
      redrawEdges();
    };
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const x0 = e.clientX;
      const w0 = side === "left" ? state.leftW : state.rightW;
      el.classList.add("is-active");
      rootEl?.classList.add("is-dragging");
      const mv = (m) => apply(side === "left" ? w0 + (m.clientX - x0) : w0 - (m.clientX - x0));
      const up = () => {
        el.classList.remove("is-active");
        rootEl?.classList.remove("is-dragging");
        window.removeEventListener("pointermove", mv);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", mv);
      window.addEventListener("pointerup", up);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const step = e.shiftKey ? 32 : 16;
      const delta = e.key === "ArrowRight" ? step : -step;
      apply((side === "left" ? state.leftW : state.rightW) + (side === "left" ? delta : -delta));
    });
  }

  function redrawEdges() {
    if (!mounted) return;
    if (state.view === "dashboard") {
      drawMiniEdges();
    } else {
      const r = getRequests().find((x) => x.id === state.activeReqId);
      if (r?.flowLanes?.length && r?.flowNodes?.length) {
        const sel = (r.events || []).find((e) => e.id === state.selectedId) || r.events?.[0];
        if (sel) drawFlowEdges(r, sel);
      }
    }
  }

  function renderAll() {
    if (!mounted || !rootEl) return;
    renderChrome();
    renderSidebar();
    if (state.view === "dashboard") renderList();
    else renderDetail();
  }

  function onResize() {
    if (!mounted) return;
    renderChrome();
    redrawEdges();
  }

  function onKeydown(e) {
    if (!mounted) return;
    if (e.key === "Escape") {
      if (window.innerWidth <= 780 && state.leftOpen) {
        state.leftOpen = false;
        renderAll();
      } else if (window.innerWidth <= 1040 && state.rightOpen) {
        state.rightOpen = false;
        renderAll();
      } else if (state.unfoldedPreview.size > 0) {
        state.unfoldedPreview.clear();
        renderAll();
      }
    }
  }

  function startPolling() {
    if (pollTimer) return;
    // P2-9: Decouple alert polling from dashboard mount state and document.hidden so
    // desktop alerts keep working while viewing Case History / Test Targets or in background.
    pollTimer = setInterval(() => {
      if (mounted || notificationsEnabled()) {
        void fetchSnapshot();
      }
    }, POLL_INTERVAL_MS);
  }

  function startBackgroundPolling(hostApi) {
    if (hostApi) host = hostApi;
    startPolling();
    if (!state.snapshot) {
      void fetchSnapshot({ force: true });
    }
  }

  function mount(container, hostApi) {
    host = hostApi;
    parseDashboardHash();

    if (mounted && rootEl && container.contains(rootEl)) {
      renderAll();
      void fetchSnapshot();
      return;
    }

    mounted = true;
    document.documentElement.classList.add("is-dashboard");
    container.innerHTML = buildShellHtml();
    rootEl = container.querySelector("#workbench");

    const searchInput = rootEl.querySelector("#sidebar-search-input");
    if (searchInput) {
      searchInput.value = state.query;
      searchInput.addEventListener("input", (e) => {
        state.query = e.target.value;
        renderSidebar();
        if (state.view === "dashboard") renderList();
      });
    }

    rootEl.querySelector("#nav-item-dashboard")?.addEventListener("click", () => openDashboard());
    rootEl.querySelector("#btn-brand-home")?.addEventListener("click", () => openDashboard());
    rootEl.querySelector("#btn-toggle-sidebar")?.addEventListener("click", () => {
      state.leftOpen = !state.leftOpen;
      renderAll();
    });
    rootEl.querySelector("#btn-toggle-inspector")?.addEventListener("click", () => {
      state.rightOpen = !state.rightOpen;
      renderAll();
    });
    rootEl.querySelector("#btn-close-inspector")?.addEventListener("click", () => {
      state.rightOpen = false;
      renderAll();
    });
    rootEl.querySelector("#btn-toggle-theme")?.addEventListener("click", () => {
      const next = effectiveTheme() === "dark" ? "Light" : "Dark";
      host?.setTheme?.(next);
      renderChrome();
    });
    rootEl.querySelector("#btn-open-settings")?.addEventListener("click", () => {
      host?.openSettings?.("general");
    });
    rootEl.querySelector("#dashDrawerScrim")?.addEventListener("click", () => {
      if (window.innerWidth <= 780) state.leftOpen = false;
      if (window.innerWidth <= 1040) state.rightOpen = false;
      renderAll();
    });

    bindResizer(rootEl.querySelector("#resizer-left"), "left");
    bindResizer(rootEl.querySelector("#resizer-right"), "right");

    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeydown);

    renderAll();
    void fetchSnapshot({ force: true });
    startPolling();
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    // Keep background alert polling alive while navigated away to Cases / Targets (P2-9).
    window.removeEventListener("resize", onResize);
    window.removeEventListener("keydown", onKeydown);
    document.documentElement.classList.remove("is-dashboard");
    rootEl = null;
  }

  window.AlibaiDashboard = {
    mount,
    unmount,
    startBackgroundPolling,
    isMounted: () => mounted,
    refresh: () => void fetchSnapshot({ force: true }),
    syncTheme: () => renderChrome(),
  };
})();
