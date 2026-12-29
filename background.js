// Registers the Figma Plugin API and starts the local bridge when the user clicks Connect.
const sessions = new Map();
let guideWindowId = null;
const GUIDE_WINDOW_WIDTH = 410;
const GUIDE_WINDOW_HEIGHT = 600;
const GUIDE_WINDOW_GAP = 10;
const extensionName = chrome.runtime.getManifest().name;
const FIRST_PORT = 38570;
const PORT_COUNT = 10;
const EDITOR_READY_TIMEOUT_MS = 15_000;
const CLOSED_PLUGIN_RE = /plugin has already been closed|Figma Plugin API đã bị đóng/i;
const FIGMA_TAB_URLS = [
  "https://www.figma.com/design/*",
  "https://www.figma.com/file/*",
  "https://figma.com/design/*",
  "https://figma.com/file/*",
];

function designKey(url) {
  try {
    const parsed = new URL(url);
    if (!["https://www.figma.com", "https://figma.com"].includes(parsed.origin)) return null;
    return /^\/(?:design|file)\/([^/]+)/.exec(parsed.pathname)?.[1] ?? null;
  } catch { return null; }
}

function updateAction(tabId, state, title) {
  const variant = state === "connected" ? "favicon" : "favicon-off";
  const path = {
    16: `icons/${variant}-16.png`,
    24: `icons/${variant}-24.png`,
    32: `icons/${variant}-32.png`,
  };
  const text = state === "connecting" ? "…" : state === "error" ? "!" : "";
  const background = state === "error" ? "#b91c1c" : "#475569";
  void chrome.action.setIcon({ tabId, path }).catch(() => {});
  void chrome.action.setBadgeBackgroundColor({ tabId, color: background }).catch(() => {});
  void chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  void chrome.action.setTitle({ tabId, title: `${extensionName} – ${title}` }).catch(() => {});
}

function isClosedPluginError(error) {
  if (!error) return false;
  if (error.pluginClosed) return true;
  return CLOSED_PLUGIN_RE.test(error.message || String(error));
}

function current(session) { return sessions.get(session.tabId) === session; }

async function invoke(session, method, args = []) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: session.tabId, documentIds: [session.documentId] },
    world: "MAIN",
    func: async (name, parameters) => {
      // Chrome versions that omit InjectionResult.error still return this
      // envelope. Keep errors from the editor distinct from injection errors.
      try {
        if (name === "start") {
          const start = globalThis.__baFigmaWebBridgeStart;
          if (typeof start !== "function") throw new Error("BA Figma engine did not initialize in this tab.");
          let detectedFigma;
          try {
            detectedFigma = typeof figma !== "undefined" ? figma : globalThis.figma;
            if (detectedFigma && typeof globalThis.baFigmaRegister === "function") {
              globalThis.baFigmaRegister(detectedFigma);
            }
          } catch { /* fall through to start() which clears stale registrations */ }
          return { ok: true, value: start(parameters[0], detectedFigma) };
        }
        const engine = globalThis.__baFigmaWebBridge;
        if (name === "stop") {
          engine?.stop();
          return { ok: true, value: null };
        }
        if (!engine) throw new Error("BA Figma engine is no longer available.");
        if (name === "state") return { ok: true, value: engine.state() };
        if (name === "run") return { ok: true, value: await engine.run(parameters[0]) };
        throw new Error("Unknown engine method.");
      } catch (error) {
        const message = error?.message || String(error);
        const pluginClosed = Boolean(error?.pluginClosed) || /plugin has already been closed|Figma Plugin API đã bị đóng/i.test(message);
        return { ok: false, pluginClosed, message };
      }
    },
    args: [method, args],
  });
  const reply = result?.result;
  if (!reply) throw new Error(result?.error?.message || result?.error || "Chrome did not return a response from the Figma tab.");
  if (!reply.ok) {
    const error = new Error(reply.message);
    if (reply.pluginClosed) error.pluginClosed = true;
    throw error;
  }
  return reply.value;
}

async function waitForEditor(session) {
  const deadline = Date.now() + EDITOR_READY_TIMEOUT_MS;
  while (current(session)) {
    const startup = await invoke(session, "start", [session.fileKey]);
    if (startup.ready) return startup.state;
    if (startup.closed || startup.wrongFile) {
      const error = new Error(startup.message);
      if (startup.closed) error.pluginClosed = true;
      if (startup.wrongFile) error.wrongFile = true;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(startup.message);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

function send(session, message) {
  if (session.socket?.readyState === WebSocket.OPEN) session.socket.send(JSON.stringify(message));
}

async function disconnect(session, reason = "Disconnected. Click to connect.") {
  if (!current(session)) return;
  sessions.delete(session.tabId);
  clearTimeout(session.retry);
  clearInterval(session.poll);
  session.socket?.close();
  updateAction(session.tabId, "disconnected", reason);
  if (session.documentId) await invoke(session, "stop").catch(() => {});
}

async function poll(session) {
  if (!current(session) || session.polling) return;
  session.polling = true;
  try {
    const state = await invoke(session, "state");
    if (!current(session) || !state || state.hello.fileKey !== session.fileKey) throw new Error("Figma file changed.");
    for (const progress of state.progress) send(session, { type: "response", payload: progress });
    const prior = session.state;
    session.state = state;
    if (prior.hello.pageName !== state.hello.pageName || prior.hello.fileName !== state.hello.fileName) {
      send(session, { ...state.hello, channel: session.channel, resumeToken: session.resumeToken });
    }
    if (!session.running && !state.busy && (prior.hello.pageName !== state.hello.pageName || prior.selection.join() !== state.selection.join())) {
      send(session, { type: "context", reason: prior.hello.pageName !== state.hello.pageName ? "page" : "selection", fileName: state.hello.fileName, pageName: state.hello.pageName, at: Date.now() });
    }
  } catch (error) {
    if (current(session)) {
      await connectionFailed(session, connectionErrorMessage(error));
    }
  } finally { session.polling = false; }
}

function connect(session) {
  if (!current(session)) return;
  const port = FIRST_PORT + session.portIndex;
  updateAction(session.tabId, "connecting", `Connecting on port ${port}`);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  session.socket = socket;
  const openTimeout = setTimeout(() => socket.close(), 6000);
  socket.onopen = () => {
    send(session, { ...session.state.hello, channel: session.channel, resumeToken: session.resumeToken });
  };
  socket.onmessage = async (event) => {
    if (!current(session) || session.socket !== socket) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === "assigned") {
      clearTimeout(openTimeout);
      session.channel = message.channel;
      session.resumeToken = message.resumeToken;
      session.attempts = 0;
      session.connected = true;
      updateAction(session.tabId, "connected", `Connected to ${session.state.hello.fileName}.`);
    } else if (message.type === "ping") {
      send(session, { type: "pong", at: Date.now() });
    } else if (message.type === "request" && message.payload) {
      const request = message.payload;
      session.running = true;
      let response;
      let closedDuringRun = false;
      try {
        response = await invoke(session, "run", [request]);
        if (!response || response.id !== request.id) throw new Error("Missing Figma response.");
      } catch (error) {
        closedDuringRun = isClosedPluginError(error);
        response = {
          id: request.id,
          ok: false,
          error: {
            code: "INTERNAL",
            message: error.message,
            hint: closedDuringRun
              ? "Reload the Figma tab and click Connect in FigBA."
              : "Check the canvas before retrying a write.",
          },
        };
      } finally { session.running = false; }
      if (current(session) && session.socket === socket) send(session, { type: "response", payload: response });
      if (closedDuringRun && current(session)) {
        await connectionFailed(session, `${response.error.message} ${response.error.hint}`);
      }
    }
  };
  socket.onerror = () => {};
  socket.onclose = (event) => {
    clearTimeout(openTimeout);
    if (!current(session) || session.socket !== socket) return;
    session.connected = false;
    if (event.reason === "replaced") {
      session.channel = null;
      session.resumeToken = null;
    }
    session.portIndex = (session.portIndex + 1) % PORT_COUNT;
    if (++session.attempts >= PORT_COUNT * 3) {
      void connectionFailed(session, "Local MCP server unavailable. Start the agent and reconnect.");
      return;
    }
    updateAction(session.tabId, "connecting", "Reconnecting to the local MCP server.");
    session.retry = setTimeout(() => connect(session), 800);
  };
}

async function connectionFailed(session, message) {
  await disconnect(session, message);
  if (!sessions.has(session.tabId)) updateAction(session.tabId, "error", message);
  console.error(`${extensionName} connection: ${message}`);
}

function connectionErrorMessage(error) {
  if (/could not load file.*web-engine\.js/i.test(error.message)) {
    return `Missing web-engine.js. Run npm run build, then reload ${extensionName} in chrome://extensions.`;
  }
  if (isClosedPluginError(error) || error.wrongFile) {
    return `${error.message} Reload the Figma tab and click Connect in FigBA.`;
  }
  return error.message;
}

async function connectTab(tabId, fileKey) {
  const session = { tabId, fileKey, portIndex: 0, attempts: 0, channel: null, resumeToken: null, connected: false };
  sessions.set(tabId, session);
  updateAction(tabId, "connecting", "Loading Figma Plugin API");
  try {
    const [injected] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["web-engine.js"] });
    session.documentId = injected?.documentId;
    if (!session.documentId) throw new Error("Could not initialize the Figma editor.");
    if (!current(session)) return;
    const state = await waitForEditor(session);
    if (!current(session)) {
      if (!sessions.has(tabId)) await invoke(session, "stop").catch(() => {});
      return;
    }
    session.state = state;
    session.poll = setInterval(() => void poll(session), 1000);
    connect(session);
  } catch (error) {
    if (!current(session)) return;
    await connectionFailed(session, connectionErrorMessage(error));
  }
}

async function toggleConnection(tab) {
  const tabId = tab.id;
  const fileKey = designKey(tab.url);
  if (!fileKey) {
    updateAction(tabId, "error", "Open a Figma Design file first.");
    return;
  }
  const existing = sessions.get(tabId);
  if (existing) {
    await disconnect(existing);
    return;
  }
  await connectTab(tabId, fileKey);
}

async function resolveTargetTab(preferredTabId) {
  if (Number.isInteger(preferredTabId)) {
    try {
      const tab = await chrome.tabs.get(preferredTabId);
      if (designKey(tab.url)) return { tab, isActiveTab: true };
    } catch { /* fall through */ }
  }
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab && designKey(activeTab.url)) {
    return { tab: activeTab, isActiveTab: true };
  }
  const figmaTabs = await chrome.tabs.query({ url: FIGMA_TAB_URLS });
  const designTabs = figmaTabs.filter(t => t.id !== undefined && designKey(t.url));
  if (designTabs.length === 0) {
    return { tab: activeTab ?? null, isActiveTab: true };
  }
  // Prefer an already-connected tab, then one in the current window, then most recently accessed.
  const currentWindowId = activeTab?.windowId;
  designTabs.sort((a, b) => {
    const aConn = sessions.get(a.id)?.connected ? 2 : sessions.has(a.id) ? 1 : 0;
    const bConn = sessions.get(b.id)?.connected ? 2 : sessions.has(b.id) ? 1 : 0;
    if (aConn !== bConn) return bConn - aConn;
    const aWin = a.windowId === currentWindowId ? 1 : 0;
    const bWin = b.windowId === currentWindowId ? 1 : 0;
    if (aWin !== bWin) return bWin - aWin;
    return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
  });
  return { tab: designTabs[0], isActiveTab: designTabs[0].id === activeTab?.id };
}

async function isGuideDialogOpen() {
  if (guideWindowId === null) return false;
  try {
    await chrome.windows.get(guideWindowId);
    return true;
  } catch {
    guideWindowId = null;
    return false;
  }
}

async function toggleGuideDialog(anchor) {
  if (await isGuideDialogOpen()) {
    const id = guideWindowId;
    guideWindowId = null;
    await chrome.windows.remove(id).catch(() => {});
    return false;
  }
  let left;
  let top;
  if (Number.isFinite(anchor?.left) && anchor.left > 0) {
    left = Math.max(0, Math.round(anchor.left - GUIDE_WINDOW_WIDTH - GUIDE_WINDOW_GAP));
    top = Math.max(0, Math.round(Number.isFinite(anchor?.top) ? anchor.top : 80));
  } else {
    try {
      const win = await chrome.windows.getLastFocused();
      left = Math.max(0, Math.round((win.left ?? 0) + (win.width ?? 1200) - 352 - GUIDE_WINDOW_WIDTH - 24));
      top = Math.max(0, Math.round((win.top ?? 0) + 84));
    } catch {
      left = 100;
      top = 80;
    }
  }
  const created = await chrome.windows.create({
    url: chrome.runtime.getURL("guide-dialog.html"),
    type: "popup",
    width: GUIDE_WINDOW_WIDTH,
    height: GUIDE_WINDOW_HEIGHT,
    left,
    top,
    focused: true,
  });
  guideWindowId = created?.id ?? null;
  return guideWindowId !== null;
}

chrome.windows.onRemoved.addListener(windowId => {
  if (windowId === guideWindowId) guideWindowId = null;
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL("popup.html")) return;
  if (message?.type === "guide-dialog-status") {
    isGuideDialogOpen()
      .then(open => reply({ ok: true, open }), error => reply({ ok: false, message: error.message }));
    return true;
  }
  if (message?.type === "toggle-guide-dialog") {
    toggleGuideDialog(message.anchor)
      .then(open => reply({ ok: true, open }), error => reply({ ok: false, message: error.message }));
    return true;
  }
  if (message?.type === "resolve-tab") {
    resolveTargetTab(message.tabId)
      .then(({ tab, isActiveTab }) => reply({
        ok: true,
        tabId: tab?.id ?? null,
        isFigmaTab: Boolean(tab?.url && designKey(tab.url)),
        isActiveTab,
        title: tab?.title ?? "",
      }), error => reply({ ok: false, message: error.message }));
    return true;
  }
  if (message?.type === "toggle-connection") {
    resolveTargetTab(message.tabId)
      .then(({ tab }) => {
        if (!tab || tab.id === undefined) throw new Error("Chưa mở tab Figma Design nào.");
        return toggleConnection(tab);
      })
      .then(() => reply({ ok: true }), error => reply({ ok: false, message: error.message }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  const session = sessions.get(tabId);
  if (session) void disconnect(session);
});

chrome.tabs.onUpdated.addListener((tabId, changes) => {
  const session = sessions.get(tabId);
  if (session && (changes.status === "loading" || (changes.url && designKey(changes.url) !== session.fileKey))) {
    void disconnect(session, "Page changed. Click to connect again.");
  }
});
