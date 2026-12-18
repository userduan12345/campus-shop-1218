(() => {
  "use strict";

  const REQUEST_TIMEOUT_MS = 15000;
  const MAX_PENDING = 8;

  const $ = (id) => document.getElementById(id);
  const els = {
    siteUrl: $("siteUrl"),
    manageBtn: $("manageBtn"),
    manageBtnLabel: $("manageBtnLabel"),
    launchStatus: $("launchStatus"),
    launchError: $("launchError")
  };

  const state = {
    ready: false,
    closed: false,
    launching: false,
    adminUrl: "",
    siteUrl: "",
    hostCapabilities: {},
    displayMode: null,
    resizeObserver: null
  };

  const pending = new Map();
  let nextRequestId = 0;

  function send(message) {
    if (state.closed) return;
    try {
      window.parent.postMessage(message, "*");
    } catch {
      /* The host may have navigated away. */
    }
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      if (state.closed) {
        reject(new Error("This view is closed."));
        return;
      }
      if (pending.size >= MAX_PENDING) {
        reject(new Error("Too many requests are waiting. Try again."));
        return;
      }
      const id = `csm-${++nextRequestId}`;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error("The plugin did not respond in time."));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: "2.0", id, method, params });
    });
  }

  function isAllowedUrl(raw) {
    if (typeof raw !== "string" || !raw || raw.length > 600) return false;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return false;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (url.username || url.password) return false;
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname)) {
      return false;
    }
    return true;
  }

  function contentText(result) {
    if (!result || !Array.isArray(result.content)) return "";
    const entry = result.content.find(
      (item) => item && item.type === "text" && typeof item.text === "string"
    );
    return entry ? entry.text.trim() : "";
  }

  function setStatus(text) {
    els.launchStatus.textContent = text || "";
  }

  function showError(message) {
    els.launchError.textContent = message || "Something went wrong.";
    els.launchError.hidden = false;
    setStatus("");
  }

  function hideError() {
    els.launchError.textContent = "";
    els.launchError.hidden = true;
  }

  function syncControls() {
    const hasLink = Boolean(state.adminUrl && isAllowedUrl(state.adminUrl));
    els.manageBtn.disabled = !state.ready || state.launching || !hasLink;
    els.manageBtn.setAttribute("aria-busy", state.launching ? "true" : "false");
    els.manageBtnLabel.textContent = state.launching ? "Opening admin…" : "Manage Inventory";
  }

  function updateSize() {
    if (state.closed || state.displayMode !== "inline") return;
    const page = document.querySelector(".page");
    if (!page) return;
    const rect = page.getBoundingClientRect();
    const height = Math.ceil(rect.height + 12);
    if (height > 0) {
      send({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { width: Math.ceil(window.innerWidth), height }
      });
    }
  }

  function applyHostContext(value) {
    if (!value || typeof value !== "object") return;
    const theme = value.theme === "dark" ? "dark" : value.theme === "light" ? "light" : null;
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    if (typeof value.displayMode === "string") state.displayMode = value.displayMode;
    updateSize();
  }

  function applyToolResult(result) {
    if (!result || typeof result !== "object") return;
    if (result.isError) {
      showError(contentText(result) || "Campus Store Manager could not prepare the admin link.");
      return;
    }
    const structured = result.structuredContent;
    if (!structured || typeof structured !== "object") return;
    const adminUrl = typeof structured.adminUrl === "string" ? structured.adminUrl : "";
    if (!adminUrl) return;
    if (!isAllowedUrl(adminUrl)) {
      showError("The plugin returned an admin link that is not a valid site URL.");
      return;
    }
    state.adminUrl = adminUrl;
    state.siteUrl =
      typeof structured.siteUrl === "string" && structured.siteUrl
        ? structured.siteUrl
        : new URL(adminUrl).origin;
    els.siteUrl.textContent = state.siteUrl;
    els.siteUrl.title = state.siteUrl;
    hideError();
    syncControls();
    if (state.ready && !state.launching) {
      setStatus("Ready. Opens the private admin page in your default browser.");
    }
  }

  async function ensureAdminUrl() {
    if (state.adminUrl) return true;
    if (!state.hostCapabilities || !state.hostCapabilities.serverTools) return false;
    try {
      const result = await request("tools/call", {
        name: "open_store_manager",
        arguments: {}
      });
      applyToolResult(result);
    } catch (error) {
      if (!state.closed) {
        showError(error && error.message ? error.message : "Could not prepare the admin link.");
      }
    }
    return Boolean(state.adminUrl);
  }

  async function launch() {
    if (state.closed || state.launching) return;
    if (!state.ready) {
      showError("Open Campus Store Manager inside Qoder to launch the admin page.");
      return;
    }
    if (!state.adminUrl && !(await ensureAdminUrl())) {
      if (!state.adminUrl && els.launchError.hidden) {
        showError("The admin link isn't ready yet. Close and reopen Campus Store Manager, then try again.");
      }
      return;
    }
    if (!isAllowedUrl(state.adminUrl)) {
      showError("The admin link is not a valid site URL.");
      return;
    }

    state.launching = true;
    hideError();
    syncControls();
    setStatus("Opening the inventory admin in your default browser…");

    let opened = false;
    let lastError = "";
    try {
      if (state.hostCapabilities && state.hostCapabilities.openLinks) {
        try {
          const result = await request("ui/open-link", { url: state.adminUrl });
          if (result && typeof result === "object" && result.isError) {
            lastError = contentText(result) || "The host could not open the admin page.";
          } else {
            opened = true;
          }
        } catch (error) {
          lastError = error && error.message ? error.message : "The host could not open the admin page.";
        }
      }

      if (!opened && !state.closed) {
        try {
          const link = document.createElement("a");
          link.href = state.adminUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.style.display = "none";
          document.body.appendChild(link);
          link.click();
          link.remove();
          opened = true;
        } catch (error) {
          lastError = lastError || (error && error.message) || "Could not open a browser tab.";
        }
      }
    } finally {
      state.launching = false;
      if (!state.closed) {
        syncControls();
        if (opened) {
          setStatus(
            "Admin opened in your default browser. Sign in with Qoder, then enter the staff token on the page."
          );
        } else {
          showError(
            lastError || "Could not open the admin page. Open the site's /admin.html page manually in your browser."
          );
        }
      }
    }
  }

  function wireUi() {
    window.addEventListener("message", onMessage);
    window.addEventListener("resize", updateSize);
    window.addEventListener("pagehide", dispose);
    els.manageBtn.addEventListener("click", () => {
      void launch();
    });
  }

  function dispose() {
    if (state.closed) return;
    state.closed = true;
    if (state.resizeObserver) state.resizeObserver.disconnect();
    state.resizeObserver = null;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error("This view is closed."));
    }
  }

  function onMessage(event) {
    if (state.closed) return;
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return;

    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        if (message.method === "ui/resource-teardown") {
          send({ jsonrpc: "2.0", id: message.id, result: {} });
          dispose();
        } else if (message.method === "ping") {
          send({ jsonrpc: "2.0", id: message.id, result: {} });
        } else {
          send({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not supported" }
          });
        }
        return;
      }
      switch (message.method) {
        case "ui/notifications/tool-result":
          applyToolResult(message.params);
          break;
        case "ui/notifications/host-context-changed":
          applyHostContext(message.params);
          break;
        case "ui/notifications/tool-cancelled":
          setStatus("The request was cancelled.");
          break;
        default:
          break;
      }
      return;
    }

    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        const reason =
          typeof message.error.message === "string"
            ? message.error.message
            : "The host rejected the request.";
        entry.reject(new Error(reason));
      } else {
        entry.resolve(message.result);
      }
    }
  }

  function showStandalone() {
    els.siteUrl.textContent = "Open inside Qoder";
    els.manageBtn.disabled = true;
    setStatus("Open Campus Store Manager inside Qoder to launch the private admin page in your default browser.");
  }

  async function start() {
    if (window.parent === window) {
      showStandalone();
      return;
    }
    wireUi();
    if (typeof ResizeObserver === "function") {
      const page = document.querySelector(".page");
      if (page) {
        state.resizeObserver = new ResizeObserver(() => updateSize());
        state.resizeObserver.observe(page);
      }
    }
    syncControls();

    try {
      const result = await request("ui/initialize", {
        protocolVersion: "2026-01-26",
        appInfo: { name: "campus-store-manager", version: "0.2.0" },
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }
      });
      if (state.closed) return;
      if (!result || typeof result !== "object") {
        throw new Error("The Qoder host returned an invalid initialization response.");
      }
      if (result.protocolVersion !== "2026-01-26") {
        throw new Error("Host protocol version mismatch. Please update Qoder.");
      }
      state.hostCapabilities =
        result.hostCapabilities && typeof result.hostCapabilities === "object"
          ? result.hostCapabilities
          : {};
      state.ready = true;
      applyHostContext(result.hostContext || {});
      send({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      syncControls();
      updateSize();
      if (!state.adminUrl && state.hostCapabilities.serverTools) {
        void ensureAdminUrl();
      } else if (state.adminUrl) {
        setStatus("Ready. Opens the private admin page in your default browser.");
      }
    } catch (error) {
      if (state.closed) return;
      state.ready = false;
      syncControls();
      showError(
        error && error.message
          ? error.message
          : "This plugin view could not reach the Qoder host. Close and reopen it."
      );
    }
  }

  void start();
})();
