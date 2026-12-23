(() => {
  "use strict";

  const LOCAL_STORAGE_KEY = "sentinel_sense_v1";
  const THEME_STORAGE_KEY = "sentinel_theme";
  const REPO_URL = "https://github.com/od0/sentinel";

  const DEFAULT_CONNECTION = {
    projectId: "",
    region: "us-central1",
    cloudRunUrl: "",
    serviceAccountEmail: "",
    dwdClientId: "",
    dwdScopes:
      "https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic",
    authMode: "",
    iamPrivate: false,
    adminToken: "",
    gmailConnected: false,
    gmailEmail: "",
    filterActive: false,
    filterId: "",
    watchExpiresAt: "",
    schedulerSchedule: "1s Gmail Push · 2-min watchdog",
  };

  const state = {
    view: "dashboard", // "dashboard" | "examples" | "rules" | "settings"
    clientGuideTab: "superhuman", // "superhuman" | "gmail"
    db: null,
    net: null,
    downloads: null,
    syncMode: "local",
    cloudLive: false,
    saving: false,
    sessionExpired: false,

    runtime: deepClone(window.SENTINEL_SEED.runtime),
    policy: deepClone(window.SENTINEL_SEED.policy),
    connection: deepClone(DEFAULT_CONNECTION),
    examples: [],

    busyAction: null,
    progressText: "",
    actionError: "",
    replayResults: [],
    recentDecisions: [],
    feedbackQueue: [],
    feedbackLoading: false,
    feedbackPicks: {},
    recentPicks: {},
    recentPromoted: {},
    recentMoved: {},
    evalRun: null,
    classifyPreview: null,

    dashFilter: "all",
    exampleBucketFilter: "all",
    searchQuery: "",
    rawPasteMode: false,
    draftBucketId: "secondary",
    selectedExampleId: null,
    confirmDeleteId: null,
    showNewBucketForm: false,
    showConnectForm: false,
    connectError: "",
    draftConnectUrl: "",
    draftConnectToken: "",
    selectedArchNode: "cloudrun",
  };

  let toastTimer = null;
  let initialCloudHydrated = false;
  const writeQueues = new Map();
  const debounceTimers = new Map();

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("visible"), 2600);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Copied ${label}`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        showToast(`Copied ${label}`);
      } catch {
        showToast("Copy failed — select manually");
      }
      document.body.removeChild(ta);
    }
  }

  // =========================================================================
  // MULTI-LABEL BUCKET HELPERS
  // =========================================================================

  function ensureBucketsOnPolicy(policy) {
    if (!Array.isArray(policy.buckets) || policy.buckets.length === 0) {
      policy.buckets = deepClone(window.SENTINEL_SEED.policy.buckets);
    }
    return policy.buckets;
  }

  function getBuckets() {
    return ensureBucketsOnPolicy(state.policy);
  }

  function getBucket(idOrVerdict) {
    const buckets = getBuckets();
    if (!idOrVerdict) return buckets[0];
    const direct = buckets.find((b) => b.id === idOrVerdict);
    if (direct) return direct;
    if (idOrVerdict === "important" || idOrVerdict === "inbox") {
      return buckets.find((b) => b.keepInInbox) || buckets[0];
    }
    if (idOrVerdict === "review" || idOrVerdict === "reading") {
      return buckets.find((b) => b.id === "secondary") || buckets.find((b) => !b.keepInInbox && !b.markRead) || buckets[0];
    }
    if (idOrVerdict === "filtered") {
      return buckets.find((b) => b.id === "spam") || buckets.find((b) => !b.keepInInbox) || buckets[0];
    }
    return buckets[0];
  }

  function decisionBucket(dec) {
    if (!dec) return getBucket("primary");
    if (dec.bucketId) return getBucket(dec.bucketId);
    return getBucket(dec.finalVerdict === "important" ? "primary" : "spam");
  }

  function exampleBucket(ex) {
    if (!ex) return getBucket("primary");
    if (ex.expectedBucketId) return getBucket(ex.expectedBucketId);
    return getBucket(ex.expectedVerdict === "important" ? "primary" : "spam");
  }

  function badgeClass(bucket) {
    const color = bucket?.color || (bucket?.keepInInbox ? "green" : "red");
    return `badge-${color}`;
  }

  function artClass(bucket) {
    const color = bucket?.color || (bucket?.keepInInbox ? "green" : "red");
    return `art-${color}`;
  }

  function dotClass(bucket) {
    const color = bucket?.color || (bucket?.keepInInbox ? "green" : "red");
    return `dot-${color}`;
  }

  function bucketBehaviorSummary(b) {
    if (b.keepInInbox) return "Lands in Inbox + Primary · Notifies";
    const upper = String(b.gmailLabel || "").trim().toUpperCase();
    if (!upper || upper === "ARCHIVE") {
      return `Silent (no alert) · ${b.markRead ? "Auto-read" : "Stays unread"} · Archived (no label)`;
    }
    const readStr = b.markRead ? "Auto-read" : "Stays unread (batch review)";
    const visStr = b.sidebarVisibility === "show" ? "Visible folder" : "Hidden under More";
    return `Silent (no alert) · ${readStr} · ${visStr}`;
  }

  function isBackendConfigured() {
    return Boolean(state.connection.cloudRunUrl && state.connection.adminToken);
  }

  function updateSyncIndicator() {
    const dot = document.getElementById("sync-dot");
    const label = document.getElementById("sync-label");
    if (!dot || !label) return;
    dot.className = "sync-dot";
    if (state.saving) {
      dot.classList.add("saving");
      label.textContent = "Syncing…";
    } else if (state.cloudLive) {
      label.textContent = "Cloud Run Live";
    } else if (isBackendConfigured()) {
      label.textContent = state.syncMode === "clax" ? "Saved" : "Configured";
    } else {
      dot.classList.add("local");
      label.textContent = "Setup Needed";
    }
  }

  function enqueueDocWrite(docPath, payload) {
    saveLocalBackup();
    if (!state.db) return Promise.resolve();
    const prev = writeQueues.get(docPath) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        state.saving = true;
        updateSyncIndicator();
        try {
          await state.db.doc(docPath).set(deepClone(payload));
          if (state.sessionExpired) {
            state.sessionExpired = false;
            render();
          }
        } catch (err) {
          const msg = err?.message || err?.code || "error";
          if (/site session|session_expired/i.test(msg)) {
            state.sessionExpired = true;
            render();
            showToast("Clax tab session expired — press ⌘R to reconnect storage");
          } else {
            showToast("Save failed: " + msg);
          }
        } finally {
          state.saving = false;
          updateSyncIndicator();
        }
      });
    writeQueues.set(docPath, next);
    return next;
  }

  function enqueueDocDelete(docPath) {
    saveLocalBackup();
    if (!state.db) return Promise.resolve();
    const prev = writeQueues.get(docPath) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        state.saving = true;
        updateSyncIndicator();
        try {
          await state.db.doc(docPath).delete();
          if (state.sessionExpired) {
            state.sessionExpired = false;
            render();
          }
        } catch (err) {
          const msg = err?.message || err?.code || "error";
          if (/site session|session_expired/i.test(msg)) {
            state.sessionExpired = true;
            render();
            showToast("Clax tab session expired — press ⌘R to reconnect storage");
          } else {
            showToast("Delete failed: " + msg);
          }
        } finally {
          state.saving = false;
          updateSyncIndicator();
        }
      });
    writeQueues.set(docPath, next);
    return next;
  }

  async function trySyncCloudRuntime() {
    if (!window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) return;
    try {
      await window.SENTINEL_CLOUD.syncRuntime(state.net, state.connection, state.runtime);
      state.cloudLive = true;
      updateSyncIndicator();
    } catch {
      // non-fatal
    }
  }

  async function trySyncCloudPolicy() {
    if (!window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) return;
    try {
      await window.SENTINEL_CLOUD.syncPolicy(state.net, state.connection, state.policy);
      state.cloudLive = true;
      updateSyncIndicator();
    } catch {
      // non-fatal
    }
  }

  function persistRuntime(debounced = false) {
    state.runtime.updatedAt = new Date().toISOString();
    state.policy.llm_policy.min_filter_confidence = state.runtime.minFilterConfidence;
    const run = () => {
      enqueueDocWrite("config/runtime", state.runtime);
      enqueueDocWrite("config/policy", state.policy);
      trySyncCloudRuntime();
      trySyncCloudPolicy();
    };
    if (!debounced) {
      clearTimeout(debounceTimers.get("runtime"));
      run();
      return;
    }
    clearTimeout(debounceTimers.get("runtime"));
    debounceTimers.set("runtime", setTimeout(run, 420));
  }

  function persistPolicy(debounced = false) {
    ensureBucketsOnPolicy(state.policy);
    state.policy.updatedAt = new Date().toISOString();
    const run = () => {
      enqueueDocWrite("config/policy", state.policy);
      trySyncCloudPolicy();
    };
    if (!debounced) {
      clearTimeout(debounceTimers.get("policy"));
      run();
      return;
    }
    clearTimeout(debounceTimers.get("policy"));
    debounceTimers.set("policy", setTimeout(run, 420));
  }

  function syncFewShotFromExamples() {
    state.policy.few_shot_examples = state.examples.slice(0, 25).map((ex) => {
      const b = exampleBucket(ex);
      return {
        fromRaw: String(ex.email?.fromRaw || "").slice(0, 240),
        subject: String(ex.email?.subject || "").slice(0, 240),
        snippet: String(ex.email?.bodyText || ex.email?.snippet || "")
          .replace(/\s+/g, " ")
          .slice(0, 220),
        bucketId: b.id,
        note: ex.description ? String(ex.description).slice(0, 180) : undefined,
      };
    });
    persistPolicy(false);
  }

  function persistExample(example) {
    example.id = example.id.replace(/[^a-zA-Z0-9_.\-~:@+]/g, "-");
    const writePromise = enqueueDocWrite(`examples/${example.id}`, example);
    syncFewShotFromExamples();
    return writePromise;
  }

  function saveLocalBackup() {
    try {
      localStorage.setItem(
        LOCAL_STORAGE_KEY,
        JSON.stringify({ runtime: state.runtime, policy: state.policy, examples: state.examples }),
      );
    } catch {
      // optional
    }
  }

  function loadLocalBackup() {
    try {
      const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed.runtime) state.runtime = { ...state.runtime, ...parsed.runtime };
      if (parsed.policy) {
        state.policy = { ...state.policy, ...parsed.policy };
        ensureBucketsOnPolicy(state.policy);
      }
      if (Array.isArray(parsed.examples)) state.examples = parsed.examples;
    } catch {
      // ignore
    }
  }

  function initTheme() {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      // ignore
    }
    if (saved === "light" || saved === "dark") {
      document.documentElement.setAttribute("data-theme", saved);
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme");
    const prefersDark =
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const isDarkNow = current ? current === "dark" : prefersDark;
    const next = isDarkNow ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }

  function parseAddress(raw) {
    const trimmed = String(raw || "").trim();
    const angle = trimmed.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/);
    if (angle) {
      const email = angle[2].trim().toLowerCase();
      return { name: angle[1].replace(/^["']|["']$/g, "").trim(), email };
    }
    const plain = trimmed.match(/([^\s<>,"']+@[^\s<>,"']+)/);
    return { name: "", email: (plain ? plain[1] : trimmed).trim().toLowerCase() };
  }

  function parseRawEmailBlock(raw) {
    const text = String(raw || "").replace(/\r\n/g, "\n");
    const idx = text.indexOf("\n\n");
    const hdr = idx >= 0 ? text.slice(0, idx) : text;
    const body = idx >= 0 ? text.slice(idx + 2).trim() : "";
    const getHdr = (name) => {
      const m = hdr.match(new RegExp(`^${name}:\\s*(.+)$`, "im"));
      return m ? m[1].trim() : "";
    };
    return {
      fromRaw: getHdr("From"),
      subject: getHdr("Subject"),
      bodyText: body || text.trim(),
      listUnsubscribe: Boolean(getHdr("List-Unsubscribe")),
    };
  }

  const CONSUMER_WEBMAIL_DOMAINS = new Set([
    "gmail.com",
    "googlemail.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "yahoo.com",
    "ymail.com",
    "proton.me",
    "protonmail.com",
    "fastmail.com",
    "hey.com",
    "aol.com",
  ]);

  function extractSenderInfo(emailLike) {
    const raw = emailLike?.fromRaw || "";
    const parsed = parseAddress(raw);
    const email = String(emailLike?.fromEmail || parsed.email || "")
      .trim()
      .toLowerCase();
    const domain = String(
      emailLike?.fromDomain || (email.includes("@") ? email.split("@")[1] : ""),
    )
      .trim()
      .toLowerCase();
    const name = String(emailLike?.fromName || parsed.name || "").trim();
    return {
      name,
      email,
      domain,
      isConsumerDomain: !domain || CONSUMER_WEBMAIL_DOMAINS.has(domain),
    };
  }

  function feedbackTargetBucket(fb) {
    if (!fb) return getBucket("primary");
    if (fb.expectedBucketId) return getBucket(fb.expectedBucketId);
    return getBucket(fb.expectedVerdict === "important" ? "primary" : "spam");
  }

  function feedbackPreviousBucket(fb) {
    if (!fb) return null;
    if (fb.previousBucketId) return getBucket(fb.previousBucketId);
    if (fb.previousVerdict) {
      return getBucket(fb.previousVerdict === "important" ? "primary" : "spam");
    }
    return null;
  }

  function promoteRuleToBucket(kind, rawValue, bucketId) {
    const field = kind === "domain" ? "domains" : "senders";
    const value = String(rawValue || "")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");
    if (!value) {
      showToast("No sender address available to pin");
      return null;
    }

    const buckets = getBuckets();
    const target = getBucket(bucketId);
    for (const b of buckets) {
      if (Array.isArray(b[field])) {
        b[field] = b[field].filter((item) => String(item).toLowerCase() !== value);
      }
    }
    target[field] = target[field] || [];
    target[field].push(value);
    persistPolicy(false);
    const label = kind === "domain" ? `@${value}` : value;
    showToast(`Pinned ${label} → ${target.name} (<1ms rule live)`);
    return { bucket: target, value, field, label };
  }

  function timeGreeting() {
    const h = new Date().getHours();
    if (h < 12) return "Good Morning";
    if (h < 17) return "Good Afternoon";
    return "Good Evening";
  }

  function shortHost(url) {
    try {
      return new URL(url).host;
    } catch {
      return url || "Not deployed";
    }
  }

  // =========================================================================
  // DIRECT 24/7 CLOUD RUN API ACTIONS
  // =========================================================================

  async function ensureDirectCloudReady() {
    if (!state.net && window.claude && typeof window.claude.use === "function") {
      state.net = await window.claude.use("net").catch(() => null);
    }
    if (!window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) {
      state.actionError =
        "Connect your Sentinel Cloud Run backend first — paste your Cloud Run URL & ADMIN_TOKEN in the Connect card on the right (or in Settings).";
      render();
      return false;
    }
    return true;
  }

  async function connectBackendFromForm(rawUrl, rawToken) {
    state.connectError = "";
    state.actionError = "";
    let url = String(rawUrl || "").trim().replace(/\/+$/, "");
    const token = String(rawToken || "").trim();
    if (!url || !token) {
      state.connectError = "Enter both your Cloud Run URL and ADMIN_TOKEN.";
      render();
      return;
    }
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }

    state.draftConnectUrl = url;
    state.draftConnectToken = token;
    state.busyAction = "connect";
    state.progressText = `Verifying ${shortHost(url)}…`;
    render();

    const candidate = {
      ...state.connection,
      cloudRunUrl: url,
      adminToken: token,
      iamPrivate: false,
    };

    try {
      const status = await window.SENTINEL_CLOUD.getStatus(state.net, candidate);
      state.cloudLive = true;
      state.connection = {
        ...candidate,
        projectId: status?.gcp?.projectId || candidate.projectId || "",
        gmailConnected: Boolean(status?.gmail?.connected),
        gmailEmail: status?.gmail?.email || candidate.gmailEmail || "",
        authMode: status?.gmail?.authMode || candidate.authMode || "",
        watchExpiresAt: status?.watch?.expiresAt || candidate.watchExpiresAt || "",
      };
      if (state.connection.gmailEmail && !state.policy.owner.email) {
        state.policy.owner.email = state.connection.gmailEmail;
        const domain = state.connection.gmailEmail.split("@")[1]?.toLowerCase() || "";
        if (domain && !CONSUMER_WEBMAIL_DOMAINS.has(domain) && (state.policy.owner.organization_domains || []).length === 0) {
          state.policy.owner.organization_domains = [domain];
        }
        persistPolicy(false);
      }
      state.showConnectForm = false;
      state.draftConnectUrl = "";
      state.draftConnectToken = "";
      initialCloudHydrated = false;
      await enqueueDocWrite("config/connection", state.connection);
      showToast(`Connected to ${shortHost(url)}`);
      await hydrateFromLiveCloud();
    } catch (err) {
      state.connectError = err?.message || String(err);
    } finally {
      state.busyAction = null;
      state.progressText = "";
      render();
    }
  }

  async function disconnectBackend() {
    state.connection = deepClone(DEFAULT_CONNECTION);
    state.cloudLive = false;
    state.recentDecisions = [];
    state.replayResults = [];
    state.feedbackQueue = [];
    state.showConnectForm = true;
    state.connectError = "";
    initialCloudHydrated = false;
    await enqueueDocWrite("config/connection", state.connection);
    showToast("Disconnected backend & cleared token");
    render();
  }

  async function hydrateFromLiveCloud() {
    if (initialCloudHydrated) return;
    if (!window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) return;
    initialCloudHydrated = true;

    try {
      const [status, decs, fbRes] = await Promise.all([
        window.SENTINEL_CLOUD.getStatus(state.net, state.connection),
        window.SENTINEL_CLOUD.listDecisions(state.net, state.connection, 25).catch(() => null),
        window.SENTINEL_CLOUD.listFeedback(state.net, state.connection, {
          limit: 50,
          onlyUnexported: true,
        }).catch(() => null),
      ]);
      state.cloudLive = true;
      if (status?.gcp?.projectId) {
        state.connection.projectId = status.gcp.projectId;
      }
      if (status?.gmail) {
        state.connection.gmailConnected = Boolean(status.gmail.connected);
        if (status.gmail.email) state.connection.gmailEmail = status.gmail.email;
        if (status.gmail.authMode) state.connection.authMode = status.gmail.authMode;
      }
      if (status?.watch?.expiresAt) {
        state.connection.watchExpiresAt = status.watch.expiresAt;
      }
      if (decs && Array.isArray(decs.decisions)) {
        state.recentDecisions = decs.decisions;
      }
      if (fbRes && Array.isArray(fbRes.feedback)) {
        state.feedbackQueue = fbRes.feedback;
      }
      render();
    } catch {
      initialCloudHydrated = false;
    }
  }

  async function refreshFeedbackQueue(silent = false) {
    if (!silent) state.actionError = "";
    if (!window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) {
      if (!silent) await ensureDirectCloudReady();
      return;
    }
    state.feedbackLoading = true;
    render();
    try {
      const res = await window.SENTINEL_CLOUD.listFeedback(state.net, state.connection, {
        limit: 50,
        onlyUnexported: true,
      });
      state.cloudLive = true;
      state.feedbackQueue = Array.isArray(res?.feedback) ? res.feedback : [];
      if (!silent) {
        showToast(
          state.feedbackQueue.length > 0
            ? `Synced ${state.feedbackQueue.length} Gmail correction${state.feedbackQueue.length === 1 ? "" : "s"}`
            : "Gmail feedback queue is clear",
        );
      }
    } catch (err) {
      if (!silent) state.actionError = err?.message || String(err);
    } finally {
      state.feedbackLoading = false;
      render();
    }
  }

  async function ackFeedbackRecord(id) {
    state.feedbackQueue = state.feedbackQueue.filter((item) => item.id !== id);
    delete state.feedbackPicks[id];
    render();
    if (window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) {
      try {
        await window.SENTINEL_CLOUD.ackFeedback(state.net, state.connection, [id]);
      } catch {
        // non-fatal; item already cleared locally
      }
    }
  }

  async function relabelInGmail(messageId, bucketId) {
    if (!messageId || String(messageId).startsWith("live-test-")) {
      return { ok: false, skipped: true };
    }
    if (!window.SENTINEL_CLOUD?.canCallDirect(state.net, state.connection)) {
      return { ok: false, error: "Cloud Run not connected" };
    }
    try {
      const res = await window.SENTINEL_CLOUD.relabelMessage(
        state.net,
        state.connection,
        messageId,
        bucketId,
      );
      state.cloudLive = true;
      const b = getBucket(bucketId);
      const dec = state.recentDecisions.find((d) => d.messageId === messageId);
      if (dec) {
        dec.bucketId = b.id;
        dec.bucketName = b.name;
        dec.targetGmailLabel = b.gmailLabel;
        dec.finalVerdict = b.keepInInbox ? "important" : "filtered";
        dec.confidence = 1;
        dec.reason = `Moved to ${b.name} (${b.gmailLabel}) in Gmail`;
      }
      return { ok: true, targetGmailLabel: res?.targetGmailLabel || b.gmailLabel };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function promoteFeedbackAsExample(fb, chosenBucketId) {
    const origBucket = feedbackTargetBucket(fb);
    const targetBucket = getBucket(chosenBucketId || origBucket.id);
    const id = `fb-${(fb.messageId || fb.id).replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
    const ex = {
      id,
      description: `Gmail feedback → ${targetBucket.name}: ${String(fb.email?.subject || "").slice(0, 60)}`,
      expectedVerdict: targetBucket.keepInInbox ? "important" : "filtered",
      expectedBucketId: targetBucket.id,
      tags: ["gmail_feedback", `bucket:${targetBucket.id}`],
      email: {
        fromRaw: fb.email?.fromRaw || fb.email?.fromEmail || "",
        subject: fb.email?.subject || "(no subject)",
        bodyText: String(fb.email?.bodyText || "").slice(0, 1500),
        headers: fb.email?.headers,
        hasCalendarInvite: Boolean(fb.email?.hasCalendarInvite),
        userParticipatedInThread: Boolean(fb.email?.userParticipatedInThread),
      },
    };
    const existingIdx = state.examples.findIndex((e) => e.id === ex.id);
    if (existingIdx >= 0) state.examples[existingIdx] = ex;
    else state.examples.unshift(ex);
    state.selectedExampleId = ex.id;
    persistExample(ex);
    let movedMsg = "";
    if (targetBucket.id !== origBucket.id && fb.messageId) {
      const m = await relabelInGmail(fb.messageId, targetBucket.id);
      if (m.ok) movedMsg = ` & moved in Gmail`;
    }
    await ackFeedbackRecord(fb.id);
    showToast(`Saved example → ${targetBucket.name}${movedMsg}`);
  }

  async function runVerifyActivateGmail() {
    state.actionError = "";
    if (!(await ensureDirectCloudReady())) return;

    state.busyAction = "verify_gmail";
    state.progressText = "Provisioning all Gmail labels, 0ms filter & real-time watch…";
    render();
    try {
      await window.SENTINEL_CLOUD.syncPolicy(state.net, state.connection, state.policy);
      const res = await window.SENTINEL_CLOUD.setupGmail(state.net, state.connection);
      state.cloudLive = true;
      state.connection.gmailConnected = true;
      state.connection.gmailEmail = res.email || state.connection.gmailEmail;
      state.connection.filterActive = Boolean(res.filter);
      if (res.watch?.expiresAt) {
        state.connection.watchExpiresAt = res.watch.expiresAt;
      }
      await enqueueDocWrite("config/connection", state.connection);
      showToast(`Synced ${getBuckets().length} labels & real-time watch to Gmail`);
    } catch (err) {
      state.actionError = err?.message || String(err);
    } finally {
      state.busyAction = null;
      state.progressText = "";
      render();
    }
  }

  async function runLiveReplay(count = 20) {
    state.actionError = "";
    setView("dashboard");
    if (!(await ensureDirectCloudReady())) return;

    state.busyAction = "replay";
    state.replayResults = [];
    state.progressText = `Listing last ${count} inbox emails…`;
    render();
    try {
      const listRes = await window.SENTINEL_CLOUD.listInbox(state.net, state.connection, count);
      state.cloudLive = true;
      const ids = Array.isArray(listRes?.ids) ? listRes.ids : [];
      if (ids.length === 0) {
        showToast("No external emails found in Inbox");
        return;
      }

      const batchSize = 4;
      for (let i = 0; i < ids.length; i += batchSize) {
        const batch = ids.slice(i, i + batchSize);
        const end = Math.min(i + batch.length, ids.length);
        state.progressText = `Classifying ${i + 1}–${end} of ${ids.length} with ${state.runtime.llmModel}…`;
        render();

        const res = await window.SENTINEL_CLOUD.runReplay(state.net, state.connection, {
          messageIds: batch,
        });
        const items = (res.results || []).map((r) => ({
          email: r.email,
          decision: r.decision,
          pickedBucketId: decisionBucket(r.decision).id,
          savedExample: false,
          promotedRule: "",
        }));
        state.replayResults.push(...items);
        render();
      }

      enqueueDocWrite("live/replay", {
        count: state.replayResults.length,
        ranAt: new Date().toISOString(),
        results: state.replayResults.map((r) => ({
          email: { ...r.email, bodyText: String(r.email.bodyText || "").slice(0, 900) },
          decision: r.decision,
          savedExample: false,
        })),
      });
      showToast(`Classified ${state.replayResults.length} real inbox emails`);
    } catch (err) {
      state.actionError = err?.message || String(err);
    } finally {
      state.busyAction = null;
      state.progressText = "";
      render();
    }
  }

  async function runLiveEval() {
    if (state.examples.length === 0) {
      state.actionError = "Save at least one real email example first (or pick a label & click Save in Dry-Run).";
      setView("examples");
      return;
    }
    state.actionError = "";
    setView("dashboard");
    if (!(await ensureDirectCloudReady())) return;

    state.busyAction = "eval";
    const total = state.examples.length;
    const batchSize = 5;
    let tp = 0;
    let fn = 0;
    let tn = 0;
    let fp = 0;
    let exactBucketHits = 0;
    let latencySum = 0;
    let latencyCount = 0;
    let modelName = state.runtime.llmModel;

    render();
    try {
      for (let i = 0; i < total; i += batchSize) {
        const batch = state.examples.slice(i, i + batchSize);
        const end = Math.min(i + batch.length, total);
        state.progressText = `Evaluating ${i + 1}–${end} of ${total} (${state.runtime.llmModel})…`;
        render();

        const res = await window.SENTINEL_CLOUD.runEval(state.net, state.connection, batch);
        state.cloudLive = true;
        const m = res?.result?.metrics;
        const outcomes = res?.result?.outcomes || [];
        if (res?.result?.model) modelName = res.result.model;
        for (const o of outcomes) {
          if (o.correct) exactBucketHits++;
        }
        if (m) {
          tp += m.tp ?? 0;
          fn += m.fn ?? 0;
          tn += m.tn ?? 0;
          fp += m.fp ?? 0;
          if (m.avgLatencyMs > 0) {
            latencySum += m.avgLatencyMs * batch.length;
            latencyCount += batch.length;
          }
        }
      }

      const impTotal = tp + fn;
      const fltTotal = tn + fp;
      const summary = {
        model: modelName,
        ranAt: new Date().toISOString(),
        total,
        tp,
        fn,
        tn,
        fp,
        bucketAccuracy: total > 0 ? exactBucketHits / total : 1,
        importantRecall: impTotal > 0 ? tp / impTotal : 1,
        falseNegativeRate: impTotal > 0 ? fn / impTotal : 0,
        spamCatchRate: fltTotal > 0 ? tn / fltTotal : 1,
        avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
      };
      state.evalRun = summary;
      await enqueueDocWrite("eval_runs/latest", summary);
      showToast(`Eval done · ${Math.round(summary.bucketAccuracy * 100)}% label accuracy`);
    } catch (err) {
      state.actionError = err?.message || String(err);
    } finally {
      state.busyAction = null;
      state.progressText = "";
      render();
    }
  }

  async function runSyncToCloud() {
    state.actionError = "";
    if (!(await ensureDirectCloudReady())) return;

    state.busyAction = "sync";
    state.progressText = "Syncing labels, rules & settings to Cloud Run + Gmail…";
    render();
    try {
      const pRes = await window.SENTINEL_CLOUD.syncPolicy(state.net, state.connection, state.policy);
      await window.SENTINEL_CLOUD.syncRuntime(state.net, state.connection, state.runtime);
      state.cloudLive = true;
      showToast(
        pRes?.gmailLabelsSynced
          ? "Labels & rules live on Cloud Run and synced to Gmail"
          : "Live rules & model settings synced to Cloud Run",
      );
    } catch (err) {
      state.actionError = err?.message || String(err);
    } finally {
      state.busyAction = null;
      state.progressText = "";
      render();
    }
  }

  async function runClassifyDraft(emailPayload) {
    state.actionError = "";
    state.classifyPreview = null;
    if (!(await ensureDirectCloudReady())) return;

    state.busyAction = "classify";
    state.progressText = `Classifying with ${state.runtime.llmModel} on Cloud Run…`;
    render();
    try {
      const res = await window.SENTINEL_CLOUD.classifyEmail(
        state.net,
        state.connection,
        emailPayload,
      );
      state.cloudLive = true;
      state.classifyPreview = res.decision || null;
      if (state.classifyPreview) {
        const b = decisionBucket(state.classifyPreview);
        showToast(
          `${b.name} (${Math.round((state.classifyPreview.confidence ?? 0) * 100)}%) · ${state.classifyPreview.latencyMs ?? 0}ms`,
        );
      }
    } catch (err) {
      state.actionError = err?.message || String(err);
    } finally {
      state.busyAction = null;
      state.progressText = "";
      render();
    }
  }

  function setView(view) {
    state.view = view;
    const titles = {
      dashboard: "Dashboard",
      examples: "Examples",
      rules: "Labels & Rules",
      architecture: "Architecture",
      settings: "Settings",
    };
    const titleEl = document.getElementById("stage-title");
    if (titleEl) titleEl.textContent = titles[view] || "Dashboard";
    document.querySelectorAll(".nav-list .nav-btn").forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    render();
  }

  function updateNavCounts() {
    const eEl = document.getElementById("nav-count-examples");
    if (!eEl) return;
    if (state.feedbackQueue.length > 0) {
      eEl.textContent = `+${state.feedbackQueue.length}`;
      eEl.classList.add("nav-badge-alert");
      eEl.title = `${state.feedbackQueue.length} Gmail/Superhuman corrections waiting · ${state.examples.length} examples`;
    } else {
      eEl.textContent = String(state.examples.length);
      eEl.classList.remove("nav-badge-alert");
      eEl.title = `${state.examples.length} examples`;
    }
  }

  function renderFeedbackQueueSection(context) {
    const items = state.feedbackQueue;
    const buckets = getBuckets();

    if (context === "dashboard" && items.length === 0) {
      return "";
    }

    const headerTitle =
      items.length > 0
        ? `Gmail & Superhuman Corrections (${items.length})`
        : "Gmail & Superhuman Feedback";

    return `
      <section class="feedback-queue-panel" aria-label="Gmail and Superhuman feedback queue">
        <div class="feedback-queue-strip">
          <div style="flex:1 1 280px;min-width:0">
            <div style="font-weight:640;font-size:13.5px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span>${escapeHtml(headerTitle)}</span>
              ${items.length > 0 ? `<span class="badge badge-amber">Action needed</span>` : `<span class="badge badge-neutral">0 pending</span>`}
            </div>
            <div class="hint" style="margin-top:2px">
              ${
                items.length > 0
                  ? "Promote corrections into live Gemini Helium examples or <1ms deterministic sender/domain rules."
                  : 'Press <span class="kbd">L</span> in Superhuman or Gmail to move a mistake to <span class="mono">Primary</span> or <span class="mono">Secondary</span> (or <span class="kbd">!</span> for Spam) to pull corrections here.'
              }
            </div>
          </div>
          <button class="btn btn-xs" id="btn-sync-feedback" type="button" ${state.feedbackLoading ? "disabled" : ""}>
            ${state.feedbackLoading ? "Syncing…" : "Sync Gmail Feedback"}
          </button>
        </div>

        ${
          items.length > 0
            ? `
          <div class="feedback-queue-list">
            ${items
              .map((fb) => {
                const defaultB = feedbackTargetBucket(fb);
                const pickedId = state.feedbackPicks[fb.id] || defaultB.id;
                const pickedB = getBucket(pickedId);
                const prevB = feedbackPreviousBucket(fb);
                const sender = extractSenderInfo(fb.email);
                const snippet = String(fb.email?.bodyText || "")
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 150);
                return `
                  <div class="feedback-card">
                    <div class="results-top">
                      <div class="results-meta">
                        <div class="results-subject">${escapeHtml(sender.name || sender.email || "Sender")} — ${escapeHtml(fb.email?.subject || "(no subject)")}</div>
                        <div class="results-sub">${escapeHtml(sender.email)}${snippet ? ` · ${escapeHtml(snippet)}` : ""}</div>
                      </div>
                      <div class="results-right">
                        ${prevB ? `<span class="badge ${badgeClass(prevB)}">${escapeHtml(prevB.name)}</span><span class="feedback-arrow">→</span>` : ""}
                        <span class="badge ${badgeClass(defaultB)}">${escapeHtml(defaultB.name)}</span>
                      </div>
                    </div>
                    <div class="results-actions">
                      <div class="results-action-group">
                        <select class="select-pill" data-fb-bucket="${escapeHtml(fb.id)}" aria-label="Target label for feedback">
                          ${buckets
                            .map(
                              (b) =>
                                `<option value="${escapeHtml(b.id)}" ${pickedId === b.id ? "selected" : ""}>${escapeHtml(b.name)}</option>`,
                            )
                            .join("")}
                        </select>
                        <button class="btn btn-primary btn-xs" data-fb-save-ex="${escapeHtml(fb.id)}" type="button">+ Save Example</button>
                      </div>
                      <div class="results-action-group">
                        ${
                          sender.email
                            ? `<button class="btn btn-rule btn-xs" data-fb-rule-sender="${escapeHtml(fb.id)}" type="button" title="Always route ${escapeHtml(sender.email)} to ${escapeHtml(pickedB.name)} in <1ms">Always Sender → ${escapeHtml(pickedB.name)}</button>`
                            : ""
                        }
                        ${
                          !sender.isConsumerDomain
                            ? `<button class="btn btn-rule btn-xs" data-fb-rule-domain="${escapeHtml(fb.id)}" type="button" title="Always route @${escapeHtml(sender.domain)} to ${escapeHtml(pickedB.name)} in <1ms">Always @${escapeHtml(sender.domain)}</button>`
                            : ""
                        }
                        <button class="btn btn-ghost btn-xs" data-fb-dismiss="${escapeHtml(fb.id)}" type="button">Dismiss</button>
                      </div>
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        `
            : ""
        }
      </section>
    `;
  }

  // =========================================================================
  // CENTER STAGE RENDERERS (SENSE VISUAL LANGUAGE)
  // =========================================================================

  function renderReplayRowInner(row, idx, buckets) {
    const decB = decisionBucket(row.decision);
    const picked = row.pickedBucketId || decB.id;
    const pickedB = getBucket(picked);
    const sender = extractSenderInfo(row.email);
    return `
      <div class="results-top">
        <div class="results-meta">
          <div class="results-subject">${escapeHtml(sender.name || sender.email)} — ${escapeHtml(row.email.subject)}</div>
          <div class="results-sub">${escapeHtml(row.decision.reason)}</div>
        </div>
        <div class="results-right">
          <span class="badge ${badgeClass(decB)}" title="Gmail label: ${escapeHtml(decB.gmailLabel)}">${escapeHtml(decB.name)} ${Math.round((row.decision.confidence ?? 0) * 100)}%</span>
        </div>
      </div>
      <div class="results-actions">
        <div class="results-action-group">
          <select class="select-pill" data-replay-bucket="${idx}" aria-label="Choose destination label">
            ${buckets
              .map(
                (b) =>
                  `<option value="${escapeHtml(b.id)}" ${picked === b.id ? "selected" : ""}>${escapeHtml(b.name)}</option>`,
              )
              .join("")}
          </select>
          <button class="btn btn-primary btn-xs" data-save-replay="${idx}" type="button" ${row.savedExample ? "disabled" : ""}>
            ${row.savedExample ? "Saved & Moved" : "Save & Move"}
          </button>
        </div>
        <div class="results-action-group" data-replay-rule-group="${idx}">
          ${
            row.promotedRule
              ? `<span class="badge badge-imp">${escapeHtml(row.promotedRule)}</span>`
              : `
            ${
              sender.email
                ? `<button class="btn btn-rule btn-xs" data-replay-rule-sender="${idx}" type="button" title="Always route ${escapeHtml(sender.email)} → ${escapeHtml(pickedB.name)} (<1ms rule)">Always Sender</button>`
                : ""
            }
            ${
              !sender.isConsumerDomain
                ? `<button class="btn btn-rule btn-xs" data-replay-rule-domain="${idx}" type="button" title="Always route @${escapeHtml(sender.domain)} → ${escapeHtml(pickedB.name)} (<1ms rule)">Always @${escapeHtml(sender.domain)}</button>`
                : ""
            }
          `
          }
        </div>
      </div>
    `;
  }

  function renderRecentRowInner(dec, buckets) {
    const b = decisionBucket(dec);
    const msgId = dec.messageId || "";
    const pickedId = state.recentPicks[msgId] || b.id;
    const pickedB = getBucket(pickedId);
    const sender = extractSenderInfo(dec.emailSummary || {});
    const subj = dec.emailSummary?.subject || "(no subject)";
    const promoted = state.recentPromoted[msgId];
    return `
      <div class="results-top">
        <div class="results-meta">
          <div class="results-subject">${escapeHtml(sender.name || sender.email || "Sender")} — ${escapeHtml(subj)}</div>
          <div class="results-sub">${escapeHtml(dec.reason)}</div>
        </div>
        <div class="results-right">
          <span class="badge ${badgeClass(b)}" title="Gmail label: ${escapeHtml(b.gmailLabel)}">${escapeHtml(b.name)} ${Math.round((dec.confidence ?? 0) * 100)}%</span>
        </div>
      </div>
      ${
        sender.email
          ? `
        <div class="results-actions">
          <div class="results-action-group">
            <select class="select-pill" data-recent-bucket="${escapeHtml(msgId)}" aria-label="Rule destination">
              ${buckets
                .map(
                  (bk) =>
                    `<option value="${escapeHtml(bk.id)}" ${pickedId === bk.id ? "selected" : ""}>${escapeHtml(bk.name)}</option>`,
                )
                .join("")}
            </select>
            <button class="btn btn-primary btn-xs" data-recent-move="${escapeHtml(msgId)}" type="button" ${state.recentMoved[msgId] === "busy" ? "disabled" : ""}>
              ${state.recentMoved[msgId] === "busy" ? "Moving…" : state.recentMoved[msgId] === "done" ? "Moved ✓" : "Move in Gmail"}
            </button>
          </div>
          <div class="results-action-group" data-recent-rule-group="${escapeHtml(msgId)}">
            ${
              promoted
                ? `<span class="badge badge-imp">${escapeHtml(promoted)}</span>`
                : `
              <button class="btn btn-rule btn-xs" data-recent-rule-sender="${escapeHtml(msgId)}" type="button" title="Always route ${escapeHtml(sender.email)} → ${escapeHtml(pickedB.name)}">Always Sender</button>
              ${
                !sender.isConsumerDomain
                  ? `<button class="btn btn-rule btn-xs" data-recent-rule-domain="${escapeHtml(msgId)}" type="button" title="Always route @${escapeHtml(sender.domain)} → ${escapeHtml(pickedB.name)}">Always @${escapeHtml(sender.domain)}</button>`
                  : ""
              }
            `
            }
          </div>
        </div>
      `
          : ""
      }
    `;
  }

  function renderDashboard() {
    const rt = state.runtime;
    const c = state.connection;
    const buckets = getBuckets();
    const visibleFolders = buckets.filter((b) => !b.keepInInbox && b.sidebarVisibility === "show");

    const matchingExamples = state.examples
      .filter((ex) => (state.dashFilter === "all" ? true : exampleBucket(ex).id === state.dashFilter))
      .filter((ex) => {
        if (!state.searchQuery.trim()) return true;
        const q = state.searchQuery.trim().toLowerCase();
        return `${ex.email.fromRaw} ${ex.email.subject} ${ex.description}`.toLowerCase().includes(q);
      });

    const previewList = matchingExamples.slice(0, 3);
    const evalPct =
      state.evalRun && typeof state.evalRun.bucketAccuracy === "number"
        ? `${Math.round(state.evalRun.bucketAccuracy * 100)}% accuracy`
        : state.evalRun && typeof state.evalRun.importantRecall === "number"
          ? `${Math.round(state.evalRun.importantRecall * 100)}% recall`
          : null;

    let lowerSection = "";
    if (state.replayResults.length > 0) {
      lowerSection = `
        <div class="section-bar">
          <h2 class="section-heading">Live Dry-Run (${state.replayResults.length})</h2>
          <button class="btn btn-xs btn-ghost" id="btn-clear-replay" type="button">Clear</button>
        </div>
        <div class="results-list">
          ${state.replayResults
            .map(
              (row, idx) =>
                `<div class="results-row" data-replay-row="${idx}">${renderReplayRowInner(row, idx, buckets)}</div>`,
            )
            .join("")}
        </div>
      `;
    } else if (state.recentDecisions.length > 0) {
      lowerSection = `
        <div class="section-bar">
          <h2 class="section-heading">Recent Live Triage (${state.recentDecisions.length})</h2>
          <div style="display:flex;gap:6px">
            <button class="btn btn-xs btn-ghost" id="btn-refresh-feedback-dash" type="button" ${state.feedbackLoading ? "disabled" : ""}>Sync Feedback</button>
            <button class="btn btn-xs btn-ghost" id="btn-open-examples" type="button">Examples</button>
          </div>
        </div>
        <div class="results-list">
          ${state.recentDecisions
            .slice(0, 10)
            .map(
              (dec) =>
                `<div class="results-row" data-recent-row="${escapeHtml(dec.messageId || "")}">${renderRecentRowInner(dec, buckets)}</div>`,
            )
            .join("")}
        </div>
      `;
    } else if (state.examples.length > 0) {
      lowerSection = `
        <div class="section-bar">
          <h2 class="section-heading">Your Examples</h2>
          <div class="pill-tabs" role="group" aria-label="Filter examples">
            <button type="button" data-dash-filter="all" class="${state.dashFilter === "all" ? "active" : ""}">All</button>
            ${buckets
              .map(
                (b) =>
                  `<button type="button" data-dash-filter="${escapeHtml(b.id)}" class="${state.dashFilter === b.id ? "active" : ""}">${escapeHtml(b.name)}</button>`,
              )
              .join("")}
          </div>
        </div>

        <div class="example-strip">
          ${
            previewList.length === 0
              ? `<div class="empty-state" style="grid-column:1/-1">No examples match this label.</div>`
              : previewList
                  .map((ex) => {
                    const b = exampleBucket(ex);
                    const sender = parseAddress(ex.email.fromRaw);
                    return `
                      <button class="example-card" data-open-example="${escapeHtml(ex.id)}" type="button">
                        <div class="example-card-art ${artClass(b)}">
                          <span class="badge ${badgeClass(b)}" style="background:rgba(255,255,255,0.86)">${escapeHtml(b.name)}</span>
                        </div>
                        <div class="example-card-title">${escapeHtml(ex.email.subject)}</div>
                        <div class="example-card-sub">${escapeHtml(sender.name || sender.email)}</div>
                      </button>
                    `;
                  })
                  .join("")
          }
        </div>
      `;
    } else if (!isBackendConfigured()) {
      lowerSection = `
        <div class="section-bar">
          <h2 class="section-heading">Self-Hosted Setup</h2>
          <a class="btn btn-xs" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub Repo ↗</a>
        </div>
        <div class="empty-hero-card">
          <div class="empty-hero-copy">
            <div class="empty-hero-title">Bring your own 24/7 Sentinel backend</div>
            <div class="empty-hero-sub">Each user deploys Sentinel into their own GCP project — zero credentials or emails are ever shared across forks.</div>
            <ol class="setup-steps-list">
              <li>Deploy the Cloud Run worker from <span class="mono">github.com/od0/sentinel</span> (<span class="mono">./deploy/setup-gcp.sh &amp;&amp; ./deploy/deploy.sh</span>).</li>
              <li>Fork this dashboard on Clax so your config &amp; examples stay private in your own <span class="mono">admin</span>-only DB.</li>
              <li>Paste your <strong>Cloud Run URL</strong> and <strong>ADMIN_TOKEN</strong> into the Connect card on the right to go live.</li>
            </ol>
          </div>
          <div class="empty-hero-actions">
            <button class="btn btn-sm" id="btn-empty-arch" type="button">Inspect Architecture</button>
            <a class="btn btn-primary btn-sm" href="${REPO_URL}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">Deploy Guide ↗</a>
          </div>
        </div>
      `;
    } else {
      lowerSection = `
        <div class="section-bar">
          <h2 class="section-heading">Real Inbox Feed</h2>
        </div>
        <div class="empty-hero-card">
          <div class="empty-hero-copy">
            <div class="empty-hero-title">Ready for 3-label triage</div>
            <div class="empty-hero-sub">Run a Dry-Run on your last 20 emails to see how Sentinel splits Primary, Secondary, and Spam — and moves or saves corrections live.</div>
          </div>
          <div class="empty-hero-actions">
            <button class="btn btn-sm" id="btn-empty-paste" type="button">Paste an email</button>
            <button class="btn btn-primary btn-sm" id="btn-empty-replay" type="button">Dry-Run Inbox</button>
          </div>
        </div>
      `;
    }

    return `
      <!-- 4-Card Painterly Sense Mosaic -->
      <section class="sense-mosaic" aria-label="Core controls">
        <button class="mosaic-tile tile-meditate featured" id="tile-replay" type="button">
          <span class="tile-top-pill">${c.gmailConnected ? escapeHtml(c.gmailEmail) : rt.triageMode === "quarantine" ? "Quarantine · 0ms" : "Post-Inbox"}</span>
          <div class="tile-footer">
            <div>
              <div class="tile-name">Dry-Run Inbox</div>
              <div class="tile-meta">Test last 20 real emails across ${buckets.length} labels</div>
            </div>
            <span class="tile-arrow" aria-hidden="true">↗</span>
          </div>
        </button>

        <button class="mosaic-tile tile-sleep" id="tile-eval" type="button">
          <span class="tile-top-pill">${evalPct ? evalPct : `${state.examples.length} examples`}</span>
          <div class="tile-footer">
            <div>
              <div class="tile-name">Evals</div>
              <div class="tile-meta">${escapeHtml(rt.llmModel)} · ${escapeHtml(rt.geminiThinkingLevel)}</div>
            </div>
            <span class="tile-arrow" aria-hidden="true">↗</span>
          </div>
        </button>

        <div class="sense-mosaic-bottom">
          <button class="mosaic-tile tile-move" id="tile-labels" type="button">
            <span class="tile-top-pill">${buckets.length} labels</span>
            <div class="tile-footer">
              <div>
                <div class="tile-name">Labels &amp; Folders</div>
                <div class="tile-meta">${visibleFolders.map((b) => b.name).join(", ") || "Customize destinations"}</div>
              </div>
              <span class="tile-arrow" aria-hidden="true">↗</span>
            </div>
          </button>

          <button class="mosaic-tile tile-music" id="tile-clients" type="button">
            <span class="tile-top-pill">Superhuman &amp; Gmail</span>
            <div class="tile-footer">
              <div>
                <div class="tile-name">Client Setup Guide</div>
                <div class="tile-meta">Split Inboxes, sidebar folders &amp; unread batching</div>
              </div>
              <span class="tile-arrow" aria-hidden="true">↗</span>
            </div>
          </button>
        </div>
      </section>

      ${state.progressText ? `<div class="status-banner">${escapeHtml(state.progressText)}</div>` : ""}
      ${state.actionError ? `<div class="status-banner err">${escapeHtml(state.actionError)}</div>` : ""}

      ${
        state.evalRun
          ? `
        <div class="status-banner ${(state.evalRun.falseNegativeRate ?? state.evalRun.fnr ?? 0) === 0 ? "ok" : ""}">
          <span><strong>${escapeHtml(state.evalRun.model || rt.llmModel)}</strong> · ${typeof state.evalRun.bucketAccuracy === "number" ? `Label Accuracy ${(state.evalRun.bucketAccuracy * 100).toFixed(1)}% · ` : ""}Inbox Recall ${((state.evalRun.importantRecall ?? state.evalRun.recall ?? 1) * 100).toFixed(1)}%</span>
          <span class="tabular">${state.evalRun.total ?? state.examples.length} cases</span>
        </div>
      `
          : ""
      }

      ${renderFeedbackQueueSection("dashboard")}

      ${lowerSection}
    `;
  }

  function renderExamples() {
    const buckets = getBuckets();
    const visible = state.examples
      .filter((ex) =>
        state.exampleBucketFilter === "all" ? true : exampleBucket(ex).id === state.exampleBucketFilter,
      )
      .filter((ex) => {
        if (!state.searchQuery.trim()) return true;
        const q = state.searchQuery.trim().toLowerCase();
        return `${ex.email.fromRaw} ${ex.email.subject} ${ex.email.bodyText} ${ex.description}`
          .toLowerCase()
          .includes(q);
      });

    const selected = visible.find((e) => e.id === state.selectedExampleId) || visible[0] || null;
    if (selected && selected.id !== state.selectedExampleId) state.selectedExampleId = selected.id;
    const selBucket = selected ? exampleBucket(selected) : null;
    const selSender = selected ? extractSenderInfo(selected.email) : null;

    return `
      ${renderFeedbackQueueSection("examples")}

      <section class="glass-panel">
        <div class="composer-bar">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap">
            <strong style="font-size:13.5px">Add or Test a Real Email</strong>
            <div class="segmented">
              <button type="button" data-paste-mode="fields" class="${!state.rawPasteMode ? "active" : ""}">Fields</button>
              <button type="button" data-paste-mode="raw" class="${state.rawPasteMode ? "active" : ""}">Paste Raw</button>
            </div>
          </div>

          ${
            state.rawPasteMode
              ? `<div class="field"><textarea class="textarea mono" id="new-raw" rows="4" placeholder="From: sender@domain.com&#10;Subject: Subject&#10;&#10;Paste real email body…"></textarea></div>`
              : `
            <div class="field-row" style="margin-bottom:8px">
              <input class="input mono" id="new-from" type="text" placeholder="From: Name <sender@domain.com>">
              <input class="input" id="new-subject" type="text" placeholder="Subject">
            </div>
            <div class="field" style="margin-bottom:8px">
              <textarea class="textarea" id="new-body" rows="3" placeholder="Paste real email body…"></textarea>
            </div>
          `
          }

          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <input class="input" id="new-note" type="text" placeholder="Optional note…" style="max-width:220px">
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <button class="btn btn-sm" id="btn-test-draft" type="button" ${state.busyAction ? "disabled" : ""}>Test with Helium</button>
              <select class="select-pill" id="new-bucket-select" aria-label="Target label">
                ${buckets
                  .map(
                    (b) =>
                      `<option value="${escapeHtml(b.id)}" ${state.draftBucketId === b.id ? "selected" : ""}>${escapeHtml(b.name)} (${escapeHtml(b.gmailLabel)})</option>`,
                  )
                  .join("")}
              </select>
              <button class="btn btn-primary btn-sm" id="btn-add-example" type="button">+ Save Example</button>
            </div>
          </div>

          ${state.progressText ? `<div class="status-banner" style="margin-top:10px">${escapeHtml(state.progressText)}</div>` : ""}
          ${state.actionError ? `<div class="status-banner err" style="margin-top:10px">${escapeHtml(state.actionError)}</div>` : ""}

          ${
            state.classifyPreview
              ? (() => {
                  const pb = decisionBucket(state.classifyPreview);
                  return `
                    <div class="classify-preview">
                      <div>
                        <span class="badge ${badgeClass(pb)}">
                          ${escapeHtml(pb.name)} (${escapeHtml(pb.gmailLabel)}) · ${Math.round((state.classifyPreview.confidence ?? 0) * 100)}%
                        </span>
                        <span style="margin-left:8px;color:var(--fg-muted)">${escapeHtml(state.classifyPreview.reason || "")}</span>
                      </div>
                      <span class="hint mono">${escapeHtml(state.classifyPreview.source || "")}${state.classifyPreview.latencyMs ? ` · ${state.classifyPreview.latencyMs}ms` : ""}</span>
                    </div>
                  `;
                })()
              : ""
          }
        </div>

        <div class="toolbar">
          <div class="toolbar-left">
            <div class="segmented">
              <button type="button" data-ex-filter="all" class="${state.exampleBucketFilter === "all" ? "active" : ""}">All (${state.examples.length})</button>
              ${buckets
                .map(
                  (b) =>
                    `<button type="button" data-ex-filter="${escapeHtml(b.id)}" class="${state.exampleBucketFilter === b.id ? "active" : ""}">${escapeHtml(b.name)}</button>`,
                )
                .join("")}
            </div>
            <span class="hint">${state.examples.length > 0 ? `Live few-shot calibration active (${Math.min(state.examples.length, 25)} synced to ${escapeHtml(state.runtime.llmModel)})` : "Saved examples automatically calibrate live Gemini Helium triage"}</span>
          </div>
          ${
            state.examples.length > 0
              ? `<button class="btn btn-xs btn-primary" id="btn-ex-run-eval" type="button" ${state.busyAction ? "disabled" : ""}>Run Eval (${state.examples.length})</button>`
              : ""
          }
        </div>

        ${
          state.examples.length === 0
            ? `
          <div class="empty-state" style="padding:44px 20px">
            <div style="font-weight:620;color:var(--fg);margin-bottom:4px">No examples saved yet</div>
            <div>Paste a real email above, or pick a label and click <strong>Save</strong> on any row in your live Dry-Run.</div>
          </div>
        `
            : `
          <div class="master-detail">
            <div class="example-list" role="listbox">
              ${
                visible.length === 0
                  ? `<div class="empty-state">No examples match this label.</div>`
                  : visible
                      .map((ex) => {
                        const isSel = selected && ex.id === selected.id;
                        const b = exampleBucket(ex);
                        const sender = parseAddress(ex.email.fromRaw);
                        return `
                          <button class="example-row ${isSel ? "selected" : ""}" data-select-ex="${escapeHtml(ex.id)}" type="button">
                            <div class="example-row-main">
                              <div class="example-sender">${escapeHtml(sender.name || sender.email)}</div>
                              <div class="example-subject">${escapeHtml(ex.email.subject)}</div>
                            </div>
                            <span class="badge ${badgeClass(b)}">${escapeHtml(b.name)}</span>
                          </button>
                        `;
                      })
                      .join("")
              }
            </div>

            <div class="detail-pane">
              ${
                selected && selBucket
                  ? `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap">
                  <select class="select-pill" id="edit-ex-bucket" aria-label="Expected label">
                    ${buckets
                      .map(
                        (b) =>
                          `<option value="${escapeHtml(b.id)}" ${selBucket.id === b.id ? "selected" : ""}>${escapeHtml(b.name)} (${escapeHtml(b.gmailLabel)})</option>`,
                      )
                      .join("")}
                  </select>
                  <div style="display:flex;gap:6px">
                    ${
                      state.confirmDeleteId === selected.id
                        ? `<button class="btn btn-xs btn-flt" id="btn-confirm-del" type="button">Confirm</button>
                           <button class="btn btn-xs btn-ghost" id="btn-cancel-del" type="button">Cancel</button>`
                        : `<button class="btn btn-xs btn-ghost" id="btn-ask-del" type="button">Delete</button>`
                    }
                  </div>
                </div>
                ${
                  selSender && selSender.email
                    ? `
                  <div class="rule-promote-bar">
                    <span class="hint" style="font-weight:580">&lt;1ms Rule:</span>
                    <button class="btn btn-rule btn-xs" id="btn-ex-rule-sender" type="button">Always ${escapeHtml(selSender.email)} → ${escapeHtml(selBucket.name)}</button>
                    ${
                      !selSender.isConsumerDomain
                        ? `<button class="btn btn-rule btn-xs" id="btn-ex-rule-domain" type="button">Always @${escapeHtml(selSender.domain)} → ${escapeHtml(selBucket.name)}</button>`
                        : ""
                    }
                  </div>
                `
                    : ""
                }
                <div class="field">
                  <label class="field-label" for="edit-from">From</label>
                  <input class="input mono" id="edit-from" type="text" value="${escapeHtml(selected.email.fromRaw)}">
                </div>
                <div class="field">
                  <label class="field-label" for="edit-subject">Subject</label>
                  <input class="input" id="edit-subject" type="text" value="${escapeHtml(selected.email.subject)}">
                </div>
                <div class="field">
                  <label class="field-label" for="edit-body">Body</label>
                  <textarea class="textarea" id="edit-body" rows="6">${escapeHtml(selected.email.bodyText)}</textarea>
                </div>
                <button class="btn btn-primary btn-sm" id="btn-save-ex" type="button">Save Changes</button>
              `
                  : `<div class="empty-state">Select an example to inspect.</div>`
              }
            </div>
          </div>
        `
        }
      </section>
    `;
  }

  function renderRules() {
    const p = state.policy;
    const r = p.rules;
    const buckets = getBuckets();
    const busy = Boolean(state.busyAction);
    const isSuperhuman = state.clientGuideTab === "superhuman";

    return `
      <!-- Interactive Gmail & Superhuman Client Setup Guide -->
      <section class="glass-panel" id="client-guide-panel">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Using Labels in ${isSuperhuman ? "Superhuman" : "Gmail"}</h2>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <div class="segmented" role="tablist">
              <button type="button" data-guide-tab="superhuman" class="${isSuperhuman ? "active" : ""}">Superhuman</button>
              <button type="button" data-guide-tab="gmail" class="${!isSuperhuman ? "active" : ""}">Gmail</button>
            </div>
            <button class="btn btn-primary btn-xs" id="btn-sync-gmail-labels" type="button" ${busy ? "disabled" : ""}>Sync Labels to Gmail</button>
          </div>
        </div>
        <div class="panel-body">
          <div class="client-guide-grid">
            ${buckets
              .map((b) => {
                const upper = String(b.gmailLabel || "").trim().toUpperCase();
                const isArchive = !upper || upper === "ARCHIVE";
                const displayLabel = b.keepInInbox
                  ? `INBOX + ${b.gmailLabel || "Primary"}`
                  : isArchive
                    ? "Archive (no label)"
                    : b.gmailLabel;
                const query = b.keepInInbox
                  ? "in:inbox"
                  : isArchive
                    ? "-in:inbox -label:Primary -label:Secondary"
                    : `label:${b.gmailLabel}`;
                return `
                  <div class="client-guide-row">
                    <div style="display:flex;align-items:center;gap:8px;min-width:0">
                      <span class="bucket-dot ${dotClass(b)}"></span>
                      <div style="min-width:0">
                        <div style="font-weight:620;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(b.name)}</div>
                        <div class="mono" style="font-size:11px;color:var(--fg-muted)">${escapeHtml(displayLabel)}</div>
                      </div>
                    </div>
                    <div style="color:var(--fg-muted)">${escapeHtml(bucketBehaviorSummary(b))}</div>
                    <div style="display:flex;gap:6px;align-items:center">
                      ${
                        b.keepInInbox
                          ? `<span class="badge badge-green">Notifies</span>`
                          : isArchive
                            ? `<span class="badge badge-neutral">All Mail only</span>`
                            : `<button class="btn btn-xs" data-copy-query="${escapeHtml(query)}" type="button" title="Copy Gmail search query">Copy ${escapeHtml(query)}</button>`
                      }
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>

          ${
            isSuperhuman
              ? `
            <ol class="client-steps">
              <li><strong>Zero-noise Primary Inbox:</strong> Only two custom Gmail labels exist: <span class="mono">Primary</span> and <span class="mono">Secondary</span>. Superhuman notifications and your main Inbox only show emails routed to <strong>Primary</strong> (<span class="mono">INBOX + Primary</span>).</li>
              <li><strong>Keep Secondary out of your Inbox:</strong> <span class="mono">Secondary</span> emails skip <span class="mono">INBOX</span> and strip Gmail's <span class="mono">IMPORTANT</span> flag so they stay quiet. Press <span class="kbd">G</span> then <span class="kbd">L</span> → <span class="mono">Secondary</span> to batch-clear 1–2×/day. <em>Note:</em> remove any custom <span class="mono">label:Secondary</span> Split Inbox (<span class="kbd">⌘K</span> → <strong>Split Inbox Settings</strong>) if you don't want archived Secondary mail appearing in your Inbox tab bar.</li>
              <li><strong>Zero-extra-label closed-loop feedback:</strong> Press <span class="kbd">L</span> on any misclassified email and apply <span class="mono">Primary</span> or <span class="mono">Secondary</span> (or <span class="kbd">!</span> for Spam). Cloud Run immediately fixes its Inbox/read state and queues it here for 1-click Example or &lt;1ms Rule promotion.</li>
            </ol>
          `
              : `
            <ol class="client-steps">
              <li><strong>Quiet Inbox notifications:</strong> Gmail desktop and mobile notifications only fire for emails in <strong>Primary</strong> (<span class="mono">INBOX + Primary</span>).</li>
              <li><strong>Batch-review Secondary folder:</strong> <span class="mono">Secondary</span> sits cleanly in Gmail's left sidebar with an <strong>Unread</strong> count and zero push alerts — open 1–2×/day and clear it out.</li>
              <li><strong>Zero-extra-label feedback &amp; safety net:</strong> Apply <span class="mono">Primary</span>, <span class="mono">Secondary</span>, or Spam on any mistake to fix it immediately and pull it into your dashboard queue. Filtered spam is archived silently as read in All Mail (no extra label) — nothing is ever deleted.</li>
            </ol>
          `
          }
        </div>
      </section>

      <!-- Multi-Label Bucket Editor -->
      <div class="section-bar">
        <h2 class="section-heading">Destination Labels (${buckets.length})</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-sm" id="btn-toggle-new-bucket" type="button">${state.showNewBucketForm ? "Cancel" : "+ New Label"}</button>
        </div>
      </div>

      ${
        state.showNewBucketForm
          ? `
        <section class="glass-panel">
          <div class="panel-head"><h2 class="panel-title">Create Custom Destination Label</h2></div>
          <div class="panel-body">
            <div class="field-row">
              <div class="field">
                <label class="field-label" for="nb-name">Label Name</label>
                <input class="input" id="nb-name" type="text" placeholder="e.g. GitHub, Receipts, Investors">
              </div>
              <div class="field">
                <label class="field-label" for="nb-gmail">Gmail Label Path</label>
                <input class="input mono" id="nb-gmail" type="text" placeholder="e.g. GitHub">
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label class="field-label" for="nb-color">Color</label>
                <select class="select" id="nb-color">
                  <option value="blue">Blue (Review / Ops)</option>
                  <option value="violet">Violet (Reading)</option>
                  <option value="amber">Amber (Finance / Receipts)</option>
                  <option value="green">Green (Important)</option>
                  <option value="red">Coral Red (Hidden / Spam)</option>
                </select>
              </div>
              <div class="field">
                <label class="field-label" for="nb-desc">What belongs here?</label>
                <input class="input" id="nb-desc" type="text" placeholder="e.g. All GitHub Actions, PR reviews, and CI logs">
              </div>
            </div>
            <div style="display:flex;gap:16px;flex-wrap:wrap;margin:10px 0 14px">
              <label class="checkbox-label"><input type="checkbox" id="nb-keep"><span>Keep in Primary Inbox (notifies)</span></label>
              <label class="checkbox-label"><input type="checkbox" id="nb-read"><span>Auto-mark as read</span></label>
              <label class="checkbox-label"><input type="checkbox" id="nb-show" checked><span>Show in Gmail sidebar</span></label>
            </div>
            <button class="btn btn-primary btn-sm" id="btn-create-bucket" type="button">Create Label &amp; Sync to Gmail</button>
          </div>
        </section>
      `
          : ""
      }

      <div class="bucket-grid">
        ${buckets
          .map((b, bIdx) => {
            const lockedCore = b.id === "primary" || b.id === "inbox" || b.id === "spam";
            const isPrimary = b.id === "primary" || b.id === "inbox";
            return `
              <section class="glass-panel">
                <div class="panel-head">
                  <div style="display:flex;align-items:center;gap:8px;min-width:0">
                    <span class="bucket-dot ${dotClass(b)}"></span>
                    <h2 class="panel-title">${escapeHtml(b.name)}</h2>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px">
                    <span class="badge ${badgeClass(b)} mono">${escapeHtml(b.gmailLabel)}</span>
                    ${
                      !lockedCore
                        ? `<button class="btn btn-xs btn-ghost" data-del-bucket="${bIdx}" type="button" title="Delete custom label">×</button>`
                        : ""
                    }
                  </div>
                </div>
                <div class="panel-body">
                  <div class="field-row">
                    <div class="field">
                      <label class="field-label">Display Name</label>
                      <input class="input" type="text" data-b-field="${bIdx}:name" value="${escapeHtml(b.name)}">
                    </div>
                    <div class="field">
                      <label class="field-label">Gmail Label</label>
                      <input class="input mono" type="text" data-b-field="${bIdx}:gmailLabel" value="${escapeHtml(b.gmailLabel)}" ${isPrimary ? "disabled" : ""}>
                    </div>
                  </div>

                  ${
                    !isPrimary
                      ? `
                    <div class="toggle-row">
                      <span>Keep in Primary Inbox (notifies)</span>
                      <label class="switch"><input type="checkbox" data-b-bool="${bIdx}:keepInInbox" ${b.keepInInbox ? "checked" : ""}><span class="switch-track"></span></label>
                    </div>
                    <div class="toggle-row">
                      <span>Auto-mark as read</span>
                      <label class="switch"><input type="checkbox" data-b-bool="${bIdx}:markRead" ${b.markRead ? "checked" : ""}><span class="switch-track"></span></label>
                    </div>
                    <div class="toggle-row" style="margin-bottom:12px">
                      <span>Show folder in Gmail sidebar</span>
                      <label class="switch"><input type="checkbox" data-b-vis="${bIdx}" ${b.sidebarVisibility === "show" ? "checked" : ""}><span class="switch-track"></span></label>
                    </div>
                  `
                      : `<div class="hint" style="margin-bottom:12px">Lands in Primary Inbox (<span class="mono">INBOX</span>), stays unread, triggers Gmail &amp; Superhuman alerts, and acts as the fail-open safety net.</div>`
                  }

                  <div class="field">
                    <label class="field-label">LLM Routing Criteria (${(b.criteria || []).length})</label>
                    <div class="policy-list">
                      ${(b.criteria || [])
                        .map(
                          (text, cIdx) => `
                        <div class="policy-item">
                          <textarea class="textarea" data-b-crit="${bIdx}:${cIdx}">${escapeHtml(text)}</textarea>
                          <button class="btn btn-icon btn-ghost" data-b-crit-del="${bIdx}:${cIdx}" type="button" aria-label="Remove">×</button>
                        </div>
                      `,
                        )
                        .join("")}
                      <div class="inline-add">
                        <input class="input" id="add-b-crit-${bIdx}" type="text" placeholder="Add criteria for ${escapeHtml(b.name)}…">
                        <button class="btn btn-sm" data-b-crit-add="${bIdx}" type="button">Add</button>
                      </div>
                    </div>
                  </div>

                  <div class="field">
                    <label class="field-label">Always Route Senders Here (&lt;1ms)</label>
                    ${renderBucketChips(bIdx, "senders", b.senders || [], b.color, "notifications@github.com")}
                  </div>
                  <div class="field">
                    <label class="field-label">Always Route Domains Here (&lt;1ms)</label>
                    ${renderBucketChips(bIdx, "domains", b.domains || [], b.color, "substack.com")}
                  </div>
                </div>
              </section>
            `;
          })
          .join("")}
      </div>

      <!-- Global Safeguards & Inbox Philosophy -->
      <section class="glass-panel">
        <div class="panel-head"><h2 class="panel-title">Global Safeguards &amp; Philosophy</h2></div>
        <div class="panel-body">
          <div class="split-equal">
            <div>
              <div class="toggle-row">
                <span>Always keep threads I replied to</span>
                <label class="switch"><input type="checkbox" data-rule-toggle="allow_participated_threads" ${r.allow_participated_threads ? "checked" : ""}><span class="switch-track"></span></label>
              </div>
              <div class="toggle-row">
                <span>Always keep calendar invites (.ics)</span>
                <label class="switch"><input type="checkbox" data-rule-toggle="allow_calendar_invites" ${r.allow_calendar_invites ? "checked" : ""}><span class="switch-track"></span></label>
              </div>
              <div class="toggle-row">
                <span>Always keep teammates (org domain)</span>
                <label class="switch"><input type="checkbox" data-rule-toggle="allow_organization_domains" ${r.allow_organization_domains ? "checked" : ""}><span class="switch-track"></span></label>
              </div>
            </div>
            <div class="field">
              <label class="field-label" for="owner-context">Inbox Philosophy</label>
              <textarea class="textarea" id="owner-context" rows="4">${escapeHtml(p.owner.context)}</textarea>
            </div>
          </div>
        </div>
      </section>
    `;
  }

  function renderBucketChips(bIdx, field, items, color, placeholder) {
    const cls = color === "green" ? "chip-imp" : color === "red" ? "chip-flt" : "";
    return `
      <div>
        <div class="chip-list">
          ${
            !items || items.length === 0
              ? `<span class="hint">None</span>`
              : items
                  .map(
                    (val, idx) => `
                <span class="chip ${cls}">
                  <span>${escapeHtml(val)}</span>
                  <button type="button" data-b-chip-del="${bIdx}:${field}:${idx}" aria-label="Remove">×</button>
                </span>
              `,
                  )
                  .join("")
          }
        </div>
        <div class="inline-add">
          <input class="input mono" id="b-chip-input-${bIdx}-${field}" type="text" placeholder="${escapeHtml(placeholder)}">
          <button class="btn btn-sm" data-b-chip-add="${bIdx}:${field}" type="button">Add</button>
        </div>
      </div>
    `;
  }

  function renderArchitecture() {
    const rt = state.runtime;
    const c = state.connection;
    const buckets = getBuckets();
    const sel = state.selectedArchNode || "cloudrun";

    const projLabel = c.projectId || "your-gcp-project";
    const regLabel = c.region || "us-central1";
    const mailboxLabel = c.gmailEmail || state.policy.owner.email || "you@yourdomain.com";
    const runHostLabel = c.cloudRunUrl ? shortHost(c.cloudRunUrl) : "sentinel-*.run.app";

    const nodes = {
      filter: {
        title: "1. Native Gmail Quarantine Filter (0 ms)",
        badge: "SMTP Arrival",
        badgeClass: "badge-amber",
        body: "Runs inside Gmail's own mail servers the exact millisecond an external email arrives. It immediately removes INBOX with zero staging labels — before Gmail or Superhuman mobile can fire a push notification. Emails you send yourself (from:me) are excluded.",
        resource: c.filterId ? `Filter ID: ${c.filterId}` : "Auto-created via POST /admin/setup/gmail (label-free Skip Inbox)",
        auth: "Managed by Gmail directly (runs even if Cloud Run is asleep)",
      },
      pubsub: {
        title: "2. Gmail Watch → Cloud Pub/Sub (~1 s)",
        badge: "Real-Time Push",
        badgeClass: "badge-blue",
        body: "Gmail's users.watch() detects the new message and publishes a lightweight historyId event to your Cloud Pub/Sub topic. Pub/Sub immediately delivers an authenticated HTTP POST to Cloud Run's /webhook/gmail endpoint.",
        resource: `Topic: projects/${projLabel}/topics/gmail-triage-events · Sub: gmail-triage-push`,
        auth: "OIDC ID token minted by sentinel-invoker (signature + audience + email verified)",
      },
      scheduler: {
        title: "3. Cloud Scheduler Safety Net & Watch Renewal",
        badge: "Cron Safeguards",
        badgeClass: "badge-blue",
        body: "Two serverless cron jobs keep triage bullet-proof 24/7: a 2-minute watchdog scans recent untriaged quarantined mail and fails open to INBOX + Primary if any email ever sits >120s, while a daily 08:00 UTC job renews Gmail's 7-day users.watch().",
        resource: "sentinel-watchdog (*/2 * * * *) · sentinel-renew-watch (0 8 * * *)",
        auth: "OIDC-signed POST as sentinel-invoker",
      },
      cloudrun: {
        title: "4. Cloud Run Triage Engine (The Brain)",
        badge: "Serverless Node/TS",
        badgeClass: "badge-violet",
        body: `Stateless TypeScript service in ${regLabel} scaling 0→5 instances. On every email: (1) atomically claims the messageId in Firestore so duplicate Pub/Sub deliveries never double-process, (2) checks <1ms deterministic rules (threads you replied to, .ics calendar invites, ${state.policy.owner.organization_domains?.[0] || "org"} teammates, per-label senders/domains), (3) asks ${rt.llmModel} to pick a destination label, and (4) modifies Gmail labels.`,
        resource: runHostLabel,
        auth: "OIDC on /webhook & /cron · 256-bit ADMIN_TOKEN on /admin/*",
      },
      gemini: {
        title: `5. ${rt.llmModel} Decision Classifier (~0.9 s)`,
        badge: `${rt.geminiThinkingLevel} Thinking`,
        badgeClass: "badge-violet",
        body: `Receives your stable multi-label policy as the system prompt (maximizing Gemini's 95% prefix cache discount) and the untrusted email wrapped inside a randomized per-request XML nonce tag to defeat prompt injection. Structured JSON output constrains the model to return one of your ${buckets.length} configured bucket IDs + confidence + evidence.`,
        resource: `Model: ${rt.llmModel} (${rt.llmProvider}) · Confidence gate: ≥${Math.round(rt.minFilterConfidence * 100)}%`,
        auth: "Restricted GEMINI_API_KEY in GCP Secret Manager",
      },
      firestore: {
        title: "6. Firestore Native State Store",
        badge: "Persistent State",
        badgeClass: "badge-neutral",
        body: "Stores your monotonic Gmail historyId cursor, atomic message idempotency claims, every triage decision (verdict, bucket, confidence, reason, cost), user feedback corrections, Gmail watch expiration, and hot-reloaded live policy/runtime overrides edited from this dashboard.",
        resource: `Project: ${projLabel} · Database: (default) in ${regLabel}`,
        auth: "Service Account IAM (roles/datastore.user)",
      },
      iam: {
        title: "7. Gmail Auth (OAuth2 or Keyless DWD) & Secret Manager",
        badge: c.authMode === "keyless_dwd" ? "Keyless DWD" : "Zero Repo Secrets",
        badgeClass: "badge-green",
        body: `Supports both standard OAuth2 (for personal @gmail.com or Workspace Internal apps) and Keyless Domain-Wide Delegation via IAM signJwt (for Workspace admins with zero static JSON keys) protecting ${mailboxLabel}. GCP Secret Manager stores GEMINI_API_KEY, ADMIN_TOKEN, and optional OAuth secrets.`,
        resource: c.serviceAccountEmail || `sentinel-run@${projLabel}.iam.gserviceaccount.com`,
        auth: "GCP Secret Manager + IAM Workload Identity (gmail.modify, gmail.settings.basic)",
      },
      clients: {
        title: "8. Gmail & Superhuman (Only 2 Clean Labels)",
        badge: "Primary & Secondary",
        badgeClass: "badge-green",
        body: "Only two custom Gmail labels exist: Primary and Secondary. Primary emails enter INBOX + Primary (unread, triggering notifications). Secondary emails skip INBOX and strip Gmail's IMPORTANT flag so they stay unread in Secondary with zero push alerts. Spam is archived silently as read (All Mail only, zero custom label) — never deleted.",
        resource: "Primary (INBOX) · Secondary (silent unread) · Spam (silent archive)",
        auth: "Gmail API users.messages.modify (non-destructive labels only)",
      },
      clax: {
        title: "9. Clax Control Plane, Feedback Loop & <1ms Rules",
        badge: `${(state.policy.few_shot_examples || []).length} Live Examples`,
        badgeClass: "badge-amber",
        body: "24/7 triage runs independently in your own Google Cloud project even when your laptop is closed. This forkable Clax page talks directly to your Cloud Run /admin/* for Dry-Runs, Evals, live Gmail relabeling, policy edits, and pulling Gmail/Superhuman relabel corrections (applying Primary, Secondary, or Spam). Credentials live only in your private admin-only Clax DB.",
        resource: "Clax DB (admin-only) → Cloud Run /admin/*",
        auth: "256-bit Bearer ADMIN_TOKEN stored in your own admin-only Clax DB",
      },
    };

    const info = nodes[sel] || nodes.cloudrun;
    const cls = (id) => `arch-node ${sel === id ? "selected" : ""}`;

    return `
      <!-- Interactive Visual Architecture Diagram -->
      <section class="glass-panel">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">System Architecture &amp; Wiring</h2>
          </div>
          <span class="hint">Click any component to inspect its exact GCP resource &amp; auth</span>
        </div>
        <div class="panel-body">
          <div class="arch-diagram-wrap">
            <svg class="arch-svg" viewBox="0 0 1000 548" role="img" aria-label="Sentinel system architecture diagram">
              <defs>
                <marker id="arr-muted" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                  <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--fg-subtle)"/>
                </marker>
                <marker id="arr-accent" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                  <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--accent)"/>
                </marker>
                <marker id="arr-green" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                  <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--imp)"/>
                </marker>
                <marker id="arr-blue" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                  <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--b-blue)"/>
                </marker>
              </defs>

              <!-- Zone 1: Google Workspace / Gmail -->
              <rect class="arch-zone" x="14" y="14" width="222" height="332" rx="18"/>
              <text class="arch-zone-label" x="28" y="36">Google Workspace · Gmail</text>

              <!-- Zone 2: Google Cloud Project -->
              <rect class="arch-zone" x="302" y="14" width="684" height="390" rx="18"/>
              <text class="arch-zone-label" x="318" y="36">Google Cloud · ${escapeHtml(projLabel)} (${escapeHtml(regLabel)})</text>

              <!-- Zone 3: Clax Control Plane -->
              <rect class="arch-zone" x="14" y="370" width="222" height="162" rx="18"/>
              <text class="arch-zone-label" x="28" y="392">Clax App (Browser)</text>

              <!-- ==================== LAYER 1: WIRES ==================== -->
              <!-- Filter -> Pub/Sub (~1s watch push) -->
              <path class="arch-wire arch-wire-blue" d="M 222 102 L 320 102" marker-end="url(#arr-blue)"/>
              <!-- Pub/Sub -> Cloud Run (/webhook/gmail OIDC) -->
              <path class="arch-wire arch-wire-blue" d="M 432 142 L 432 204" marker-end="url(#arr-blue)"/>
              <!-- Scheduler -> Cloud Run (/cron/* OIDC) -->
              <path class="arch-wire arch-wire-dashed" d="M 644 142 L 644 174 L 542 174 L 542 204" marker-end="url(#arr-muted)"/>
              <!-- Cloud Run <-> Gemini Helium -->
              <path class="arch-wire arch-wire-accent" d="M 624 242 L 748 242 L 748 106 L 768 106" marker-end="url(#arr-accent)" marker-start="url(#arr-accent)"/>
              <!-- Cloud Run <-> Firestore -->
              <path class="arch-wire" d="M 624 278 L 768 278" marker-end="url(#arr-muted)" marker-start="url(#arr-muted)"/>
              <!-- Cloud Run -> IAM/Secrets -->
              <path class="arch-wire arch-wire-dashed" d="M 624 316 L 696 316 L 696 352 L 768 352" marker-end="url(#arr-muted)"/>
              <!-- Cloud Run -> Gmail & Superhuman (apply labels) -->
              <path class="arch-wire arch-wire-green" d="M 322 268 L 224 268" marker-end="url(#arr-green)"/>
              <!-- Clax Dashboard <-> Cloud Run (/admin/*) -->
              <path class="arch-wire arch-wire-accent" d="M 222 456 L 474 456 L 474 348" marker-end="url(#arr-accent)" marker-start="url(#arr-accent)"/>

              <!-- ==================== LAYER 2: WIRE LABELS (CLEAN ABOVE WIRES) ==================== -->
              <rect class="arch-wire-label-bg" x="239" y="77" width="60" height="19" rx="6"/>
              <text class="arch-wire-label" x="269" y="90" text-anchor="middle">~1s push</text>

              <rect class="arch-wire-label-bg" x="364" y="162" width="136" height="20" rx="6"/>
              <text class="arch-wire-label" x="432" y="175.5" text-anchor="middle">POST /webhook/gmail</text>

              <rect class="arch-wire-label-bg" x="556" y="163" width="134" height="20" rx="6"/>
              <text class="arch-wire-label" x="623" y="176.5" text-anchor="middle">*/2 watchdog · daily</text>

              <rect class="arch-wire-label-bg" x="634" y="216" width="106" height="19" rx="6"/>
              <text class="arch-wire-label" x="687" y="229" text-anchor="middle">~0.9s JSON enum</text>

              <rect class="arch-wire-label-bg" x="638" y="268" width="114" height="19" rx="6"/>
              <text class="arch-wire-label" x="695" y="281" text-anchor="middle">claims · policy</text>

              <rect class="arch-wire-label-bg" x="636" y="341" width="118" height="19" rx="6"/>
              <text class="arch-wire-label" x="695" y="354" text-anchor="middle">signJwt · secrets</text>

              <rect class="arch-wire-label-bg" x="228" y="241" width="84" height="19" rx="6"/>
              <text class="arch-wire-label" x="270" y="254" text-anchor="middle">apply labels</text>

              <rect class="arch-wire-label-bg" x="276" y="446" width="154" height="20" rx="6"/>
              <text class="arch-wire-label" x="353" y="459.5" text-anchor="middle">HTTPS /admin/* + token</text>

              <!-- ==================== LAYER 3: INTERACTIVE NODES ==================== -->
              <!-- Node 1: Gmail 0ms Filter -->
              <g class="${cls("filter")}" data-arch-node="filter">
                <rect class="node-box" x="28" y="54" width="194" height="96" rx="14"/>
                <rect x="40" y="65" width="60" height="18" rx="9" fill="var(--b-amber-soft)"/>
                <text class="node-tag" x="70" y="77.5" text-anchor="middle" fill="var(--b-amber)">0 ms SMTP</text>
                <text class="node-title" x="40" y="102">Gmail Quarantine Filter</text>
                <text class="node-sub" x="40" y="119">External mail skips INBOX</text>
                <text class="node-sub" x="40" y="135">Label-free (0 staging labels)</text>
              </g>

              <!-- Node 8: Gmail & Superhuman Views -->
              <g class="${cls("clients")}" data-arch-node="clients">
                <rect class="node-box" x="28" y="182" width="194" height="148" rx="14"/>
                <rect x="40" y="193" width="96" height="18" rx="9" fill="var(--imp-soft)"/>
                <text class="node-tag" x="88" y="205.5" text-anchor="middle" fill="var(--imp)">2 Clean Labels</text>
                <text class="node-title" x="40" y="230">Gmail &amp; Superhuman</text>
                <text class="node-sub" x="40" y="250">● Primary: INBOX + Primary</text>
                <text class="node-sub" x="40" y="269">● Secondary: unread, silent</text>
                <text class="node-sub" x="50" y="284">(strips INBOX &amp; IMPORTANT)</text>
                <text class="node-sub" x="40" y="302">● Spam: silent archive</text>
                <text class="node-sub" x="40" y="319">↻ Relabel → feedback loop</text>
              </g>

              <!-- Node 2: Cloud Pub/Sub -->
              <g class="${cls("pubsub")}" data-arch-node="pubsub">
                <rect class="node-box" x="322" y="54" width="218" height="88" rx="14"/>
                <rect x="334" y="65" width="76" height="18" rx="9" fill="var(--b-blue-soft)"/>
                <text class="node-tag" x="372" y="77.5" text-anchor="middle" fill="var(--b-blue)">Event Stream</text>
                <text class="node-title" x="334" y="102">Cloud Pub/Sub</text>
                <text class="node-sub" x="334" y="119">gmail-triage-events</text>
                <text class="node-sub" x="334" y="134">OIDC push → Cloud Run</text>
              </g>

              <!-- Node 3: Cloud Scheduler -->
              <g class="${cls("scheduler")}" data-arch-node="scheduler">
                <rect class="node-box" x="558" y="54" width="180" height="88" rx="14"/>
                <rect x="570" y="65" width="68" height="18" rx="9" fill="var(--b-blue-soft)"/>
                <text class="node-tag" x="604" y="77.5" text-anchor="middle" fill="var(--b-blue)">Safety Net</text>
                <text class="node-title" x="570" y="102">Cloud Scheduler</text>
                <text class="node-sub" x="570" y="119">2-min fail-open watchdog</text>
                <text class="node-sub" x="570" y="134">Daily watch renewal</text>
              </g>

              <!-- Node 4: Cloud Run Brain -->
              <g class="${cls("cloudrun")}" data-arch-node="cloudrun">
                <rect class="node-box" x="322" y="206" width="302" height="140" rx="16"/>
                <rect x="336" y="218" width="84" height="18" rx="9" fill="var(--accent-soft)"/>
                <text class="node-tag" x="378" y="230.5" text-anchor="middle" fill="var(--accent)">Cloud Run API</text>
                <text class="node-title" x="336" y="255">sentinel (TypeScript)</text>
                <text class="node-sub" x="336" y="274">1. Dedupe claim in Firestore (exactly-once)</text>
                <text class="node-sub" x="336" y="291">2. Fast &lt;1ms rules (replied, .ics, org, VIPs)</text>
                <text class="node-sub" x="336" y="308">3. Few-shot + multi-label LLM routing</text>
                <text class="node-sub" x="336" y="325">4. Fail-open gate (&lt;${Math.round(rt.minFilterConfidence * 100)}% conf → INBOX)</text>
              </g>

              <!-- Node 5: Gemini Helium -->
              <g class="${cls("gemini")}" data-arch-node="gemini">
                <rect class="node-box" x="770" y="54" width="202" height="108" rx="14"/>
                <rect x="782" y="65" width="76" height="18" rx="9" fill="var(--b-violet-soft)"/>
                <text class="node-tag" x="820" y="77.5" text-anchor="middle" fill="var(--b-violet)">LLM Router</text>
                <text class="node-title" x="782" y="102">${escapeHtml(rt.llmModel)}</text>
                <text class="node-sub" x="782" y="119">Thinking: ${escapeHtml(rt.geminiThinkingLevel)} · Strict enum</text>
                <text class="node-sub" x="782" y="135">Random XML injection fence</text>
                <text class="node-sub" x="782" y="151">95% implicit prefix caching</text>
              </g>

              <!-- Node 6: Firestore Native -->
              <g class="${cls("firestore")}" data-arch-node="firestore">
                <rect class="node-box" x="770" y="196" width="202" height="100" rx="14"/>
                <rect x="782" y="207" width="66" height="18" rx="9" fill="var(--surface-subtle)"/>
                <text class="node-tag" x="815" y="219.5" text-anchor="middle" fill="var(--fg-muted)">Firestore</text>
                <text class="node-title" x="782" y="244">State &amp; Live Policy</text>
                <text class="node-sub" x="782" y="261">historyId · idempotency claims</text>
                <text class="node-sub" x="782" y="277">decisions · feedback · examples</text>
              </g>

              <!-- Node 7: Gmail Auth & Secret Manager -->
              <g class="${cls("iam")}" data-arch-node="iam">
                <rect class="node-box" x="770" y="314" width="202" height="76" rx="14"/>
                <rect x="782" y="325" width="96" height="18" rx="9" fill="var(--imp-soft)"/>
                <text class="node-tag" x="830" y="337.5" text-anchor="middle" fill="var(--imp)">Secret Manager</text>
                <text class="node-title" x="782" y="362">Gmail Auth + Secrets</text>
                <text class="node-sub" x="782" y="378">OAuth2 or Keyless DWD</text>
              </g>

              <!-- Node 9: Clax Dashboard -->
              <g class="${cls("clax")}" data-arch-node="clax">
                <rect class="node-box" x="28" y="408" width="194" height="108" rx="14"/>
                <rect x="40" y="419" width="86" height="18" rx="9" fill="var(--accent-soft)"/>
                <text class="node-tag" x="83" y="431.5" text-anchor="middle" fill="var(--accent)">Control Plane</text>
                <text class="node-title" x="40" y="456">Clax Dashboard</text>
                <text class="node-sub" x="40" y="473">Dry-Run · Evals · Labels</text>
                <text class="node-sub" x="40" y="489">Syncs few-shot calibration</text>
                <text class="node-sub" x="40" y="505">Not needed for 24/7 triage</text>
              </g>

              <!-- Footer Legend (fits cleanly inside 505..985) -->
              <text class="arch-zone-label" x="512" y="446">Security Boundaries</text>
              <text class="node-sub" x="512" y="466" fill="var(--fg-muted)" font-size="10.8">• Webhooks &amp; crons verify Google OIDC sig + aud + invoker email</text>
              <text class="node-sub" x="512" y="484" fill="var(--fg-muted)" font-size="10.8">• /admin/* enforces 256-bit constant-time ADMIN_TOKEN (401 unauth)</text>
              <text class="node-sub" x="512" y="502" fill="var(--fg-muted)" font-size="10.8">• OAuth2 or Keyless DWD via IAM signJwt — zero credentials in code</text>
            </svg>
          </div>

          <!-- Interactive Component Inspector -->
          <div class="arch-inspector">
            <div>
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
                <h3 class="arch-inspector-title" style="margin:0">${escapeHtml(info.title)}</h3>
                <span class="badge ${info.badgeClass}">${escapeHtml(info.badge)}</span>
              </div>
              <p class="arch-inspector-body">${escapeHtml(info.body)}</p>
            </div>
            <div class="arch-inspector-meta">
              <div><strong style="color:var(--fg)">Live Resource</strong><div class="mono" style="color:var(--fg-muted);word-break:break-all">${escapeHtml(info.resource)}</div></div>
              <div><strong style="color:var(--fg)">Auth &amp; Isolation</strong><div style="color:var(--fg-muted)">${escapeHtml(info.auth)}</div></div>
            </div>
          </div>
        </div>
      </section>

      <!-- Plain-English Explainer -->
      <div class="explainer-grid">
        <article class="explainer-card">
          <h3>Life of an Email (0 ms → ~2 seconds)</h3>
          <ol class="explainer-steps">
            <li><strong>Arrival (0 ms):</strong> Gmail's native filter strips <span class="mono">INBOX</span> cleanly with zero staging labels. Neither Gmail nor Superhuman pings your phone.</li>
            <li><strong>Push (~1 s):</strong> Gmail notifies Pub/Sub, which wakes Cloud Run with an OIDC-signed request containing your mailbox's new <span class="mono">historyId</span>.</li>
            <li><strong>Decision (~0.9 s):</strong> Cloud Run fetches the email, checks fast deterministic rules (replied threads, calendar invites, teammates, pinned senders/domains), and if needed asks <strong>${escapeHtml(rt.llmModel)}</strong> which bucket fits best.</li>
            <li><strong>Delivery:</strong> Primary mail is promoted back to <span class="mono">INBOX + Primary</span> (now your notification fires!). Secondary mail lands unread in <span class="mono">Secondary</span> (stripping <span class="mono">INBOX</span> &amp; <span class="mono">IMPORTANT</span>) with zero notifications. Spam is archived silently as read — zero extra labels.</li>
          </ol>
        </article>

        <article class="explainer-card">
          <h3>Why Spam Never Buzzes Your Phone or Superhuman</h3>
          <p>Most AI email tools poll your inbox <em>after</em> mail arrives — so spam still triggers a notification and flashes in Superhuman before getting archived seconds later.</p>
          <p>Sentinel avoids that race completely with <strong>0 ms Quarantine</strong>: Gmail's own server-side filter holds external mail out of <span class="mono">INBOX</span> at SMTP delivery time. Only mail that passes your rules or ${escapeHtml(rt.llmModel)} ever enters <span class="mono">INBOX</span> — meaning Gmail mobile, desktop, and Superhuman only alert you for genuinely important emails.</p>
        </article>

        <article class="explainer-card">
          <h3>What Happens If Something Breaks (Fail-Open)</h3>
          <p>Missing an important email is 10× worse than letting one borderline email through, so three independent safety nets fail open to <span class="mono">INBOX + Primary</span>:</p>
          <ol class="explainer-steps">
            <li><strong>Confidence Gate:</strong> If the LLM isn't at least <strong>${Math.round(rt.minFilterConfidence * 100)}%</strong> sure an email should skip Inbox, it promotes it to <span class="mono">INBOX + Primary</span>.</li>
            <li><strong>LLM Error Rescue:</strong> Any API timeout or rate limit immediately promotes the email to <span class="mono">INBOX + Primary</span>.</li>
            <li><strong>2-Minute Watchdog Cron:</strong> If a Pub/Sub notification is ever dropped, Cloud Scheduler rescues any recent untriaged email waiting &gt;${rt.watchdogTimeoutSeconds}s directly into <span class="mono">INBOX + Primary</span>. And nothing is ever deleted.</li>
          </ol>
        </article>

        <article class="explainer-card">
          <h3>Closed-Loop Feedback &amp; This Clax Control Plane</h3>
          <p>You can close this browser tab and shut your laptop — <strong>24/7 triage runs entirely in your Google Cloud project</strong> (<span class="mono">${escapeHtml(projLabel)}</span>).</p>
          <p>Relabeling any mistake in Gmail or Superhuman onto <span class="mono">Primary</span> or <span class="mono">Secondary</span> (or marking Spam) fixes its Inbox/read state within ~1 second and stores it in Firestore — with zero extra feedback labels cluttering your sidebar. Opening this dashboard pulls those corrections straight into your Feedback Queue — and relabeling here moves the email on Gmail immediately while saving live examples or &lt;1 ms sender/domain rules.</p>
        </article>
      </div>
    `;
  }

  function renderSettings() {
    const rt = state.runtime;
    const p = state.policy;
    const c = state.connection;
    const orgDomain = (p.owner.organization_domains || [])[0] || "";
    const busy = Boolean(state.busyAction);

    return `
      <div class="split-equal">
        <section class="glass-panel">
          <div class="panel-head"><h2 class="panel-title">Triage &amp; Model</h2></div>
          <div class="panel-body">
            <div class="field">
              <label class="field-label">Interception Mode</label>
              <div class="segmented">
                <button type="button" data-set-mode="quarantine" class="${rt.triageMode === "quarantine" ? "active" : ""}">Quarantine (0ms)</button>
                <button type="button" data-set-mode="post_inbox" class="${rt.triageMode === "post_inbox" ? "active" : ""}">Post-Inbox</button>
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label class="field-label" for="rt-provider">Provider</label>
                <select class="select" id="rt-provider">
                  <option value="gemini" ${rt.llmProvider === "gemini" ? "selected" : ""}>Gemini</option>
                  <option value="anthropic" ${rt.llmProvider === "anthropic" ? "selected" : ""}>Anthropic</option>
                  <option value="openai" ${rt.llmProvider === "openai" ? "selected" : ""}>OpenAI</option>
                </select>
              </div>
              <div class="field">
                <label class="field-label" for="rt-model">Model</label>
                <input class="input mono" id="rt-model" type="text" value="${escapeHtml(rt.llmModel)}">
              </div>
            </div>
            ${
              rt.llmProvider === "gemini"
                ? `
              <div class="field">
                <label class="field-label">Thinking Level</label>
                <div class="segmented">
                  ${["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"]
                    .map((lvl) => `<button type="button" data-thinking="${lvl}" class="${rt.geminiThinkingLevel === lvl ? "active" : ""}">${lvl}</button>`)
                    .join("")}
                </div>
              </div>
            `
                : ""
            }
            <div class="field">
              <label class="field-label" for="rt-confidence">Filter Confidence Gate</label>
              <div class="slider-wrap">
                <input id="rt-confidence" type="range" min="0.50" max="0.99" step="0.01" value="${rt.minFilterConfidence}">
                <span class="tabular" id="rt-confidence-val" style="font-weight:620;min-width:38px;text-align:right">${Math.round(rt.minFilterConfidence * 100)}%</span>
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label class="field-label" for="rt-watchdog">Watchdog Timeout (sec)</label>
                <input class="input tabular" id="rt-watchdog" type="number" min="30" max="900" value="${rt.watchdogTimeoutSeconds}">
              </div>
              <div class="field">
                <label class="field-label" for="rt-domain">Org Domain</label>
                <input class="input mono" id="rt-domain" type="text" value="${escapeHtml(orgDomain)}" placeholder="yourdomain.com">
              </div>
            </div>
            <div class="toggle-row">
              <span>Default mark-read for spam</span>
              <label class="switch"><input type="checkbox" id="rt-mark-read" ${rt.markFilteredAsRead ? "checked" : ""}><span class="switch-track"></span></label>
            </div>
          </div>
        </section>

        <section class="glass-panel">
          <div class="panel-head">
            <h2 class="panel-title">Cloud &amp; Gmail</h2>
            <span class="badge ${c.gmailConnected ? "badge-imp" : isBackendConfigured() ? "badge-amber" : "badge-neutral"}">${c.gmailConnected ? "Gmail Active" : isBackendConfigured() ? "Backend Ready" : "Not Connected"}</span>
          </div>
          <div class="panel-body">
            ${
              !isBackendConfigured() || state.showConnectForm
                ? `
              <form id="settings-connect-form" class="connect-form-box">
                <div class="hint" style="margin-bottom:10px">
                  Connect your own Cloud Run deployment from <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">github.com/od0/sentinel</a>. Your URL and token are saved strictly in your private <span class="mono">admin</span>-only Clax DB.
                </div>
                <div class="field">
                  <label class="field-label" for="set-conn-url">Cloud Run URL</label>
                  <input class="input mono" id="set-conn-url" type="url" value="${escapeHtml(state.draftConnectUrl || c.cloudRunUrl)}" placeholder="https://sentinel-xxxxx-uc.a.run.app" required>
                </div>
                <div class="field">
                  <label class="field-label" for="set-conn-token">Admin Token (from GCP Secret Manager)</label>
                  <input class="input mono" id="set-conn-token" type="password" value="${escapeHtml(state.draftConnectToken || c.adminToken)}" placeholder="Paste 64-char ADMIN_TOKEN…" autocomplete="off" required>
                </div>
                ${state.connectError ? `<div class="status-banner err" style="margin-bottom:10px">${escapeHtml(state.connectError)}</div>` : ""}
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn btn-primary btn-sm" type="submit" ${busy ? "disabled" : ""}>${busy && state.busyAction === "connect" ? "Connecting…" : "Connect & Verify"}</button>
                  ${isBackendConfigured() ? `<button class="btn btn-sm btn-ghost" id="btn-cancel-connect" type="button">Cancel</button>` : ""}
                  ${isBackendConfigured() ? `<button class="btn btn-sm btn-flt" id="btn-disconnect-backend" type="button">Disconnect</button>` : ""}
                </div>
              </form>
            `
                : `
              <div class="cloud-kv-grid">
                <div class="cloud-kv">
                  <div class="cloud-kv-label">GCP Project</div>
                  <div class="cloud-kv-val mono">${escapeHtml(c.projectId || "Connected")}</div>
                </div>
                <div class="cloud-kv">
                  <div class="cloud-kv-label">Cloud Run</div>
                  <div class="cloud-kv-val mono" title="${escapeHtml(c.cloudRunUrl)}">${escapeHtml(shortHost(c.cloudRunUrl))}</div>
                </div>
                <div class="cloud-kv">
                  <div class="cloud-kv-label">Gmail Auth</div>
                  <div class="cloud-kv-val">${c.authMode === "keyless_dwd" ? "Keyless DWD (zero keys)" : c.authMode === "service_account_dwd" ? "Workspace DWD" : "Gmail OAuth2"}</div>
                </div>
                <div class="cloud-kv">
                  <div class="cloud-kv-label">Delivery Pipeline</div>
                  <div class="cloud-kv-val">${escapeHtml(c.schedulerSchedule || "1s Gmail Push · 2-min watchdog")}</div>
                </div>
              </div>
            `
            }

            <div class="field" style="margin-top:12px">
              <label class="field-label" for="setup-name">Your Name</label>
              <input class="input" id="setup-name" type="text" value="${escapeHtml(p.owner.name === "Inbox Owner" ? "" : p.owner.name)}" placeholder="First name (for dashboard greeting)">
            </div>

            <div class="field">
              <label class="field-label" for="setup-email">Protected Mailbox</label>
              <input class="input mono" id="setup-email" type="email" value="${escapeHtml(p.owner.email || c.gmailEmail)}" placeholder="you@yourdomain.com">
            </div>

            <div class="field">
              <label class="field-label">Optional Push Alerts</label>
              <div style="display:flex;gap:14px;flex-wrap:wrap;padding-top:2px">
                <label class="checkbox-label"><input type="checkbox" data-notify-ch="pushover" ${rt.notifyChannels?.pushover ? "checked" : ""}><span>Pushover</span></label>
                <label class="checkbox-label"><input type="checkbox" data-notify-ch="ntfy" ${rt.notifyChannels?.ntfy ? "checked" : ""}><span>ntfy</span></label>
                <label class="checkbox-label"><input type="checkbox" data-notify-ch="slack" ${rt.notifyChannels?.slack ? "checked" : ""}><span>Slack</span></label>
              </div>
            </div>

            ${state.progressText ? `<div class="status-banner" style="margin-top:10px">${escapeHtml(state.progressText)}</div>` : ""}
            ${state.actionError ? `<div class="status-banner err" style="margin-top:10px">${escapeHtml(state.actionError)}</div>` : ""}

            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
              <button class="btn btn-primary btn-sm" id="btn-set-verify" type="button" ${busy || !isBackendConfigured() ? "disabled" : ""}>
                ${c.gmailConnected ? "Sync Labels & Renew Watch" : "Activate Gmail"}
              </button>
              <button class="btn btn-sm" id="btn-set-sync" type="button" ${busy || !isBackendConfigured() ? "disabled" : ""}>Sync Rules to Cloud</button>
              ${isBackendConfigured() && !state.showConnectForm ? `<button class="btn btn-sm btn-ghost" id="btn-edit-connection" type="button">Change Connection</button>` : ""}
            </div>
          </div>
        </section>
      </div>
    `;
  }

  // =========================================================================
  // RIGHT SENSE COMPANION PANEL
  // =========================================================================

  function renderCompanion() {
    const rt = state.runtime;
    const c = state.connection;
    const buckets = getBuckets();
    const rawName = (state.policy.owner.name || "").trim();
    const ownerName = rawName && rawName !== "Inbox Owner" ? rawName : "";
    const busy = Boolean(state.busyAction);
    const configured = isBackendConfigured();

    let statusCard = "";
    if (!configured) {
      statusCard = `
        <form class="dwd-card" id="comp-connect-form">
          <div class="mini-card-head" style="margin-bottom:0">
            <span>Connect Your Backend</span>
            <span class="badge badge-neutral">Private</span>
          </div>
          <div class="hint">Stored only in your own <span class="mono">admin</span>-only Clax DB — never shared on forks.</div>
          <input class="input mono" id="comp-conn-url" type="url" value="${escapeHtml(state.draftConnectUrl)}" placeholder="https://sentinel-xxxx-uc.a.run.app" style="font-size:12px;padding:7px 10px" required>
          <input class="input mono" id="comp-conn-token" type="password" value="${escapeHtml(state.draftConnectToken)}" placeholder="ADMIN_TOKEN" autocomplete="off" style="font-size:12px;padding:7px 10px" required>
          ${state.connectError ? `<div class="hint" style="color:var(--flt)">${escapeHtml(state.connectError)}</div>` : ""}
          <div class="dwd-actions">
            <button class="btn btn-primary btn-xs" type="submit" ${busy ? "disabled" : ""}>${busy && state.busyAction === "connect" ? "Connecting…" : "Connect & Verify"}</button>
            <a class="btn btn-xs" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">Deploy Repo ↗</a>
          </div>
        </form>
      `;
    } else if (c.gmailConnected) {
      statusCard = `
        <div class="mini-card">
          <div class="mini-card-head">
            <span style="display:inline-flex;align-items:center;gap:7px">
              <span class="orb orb-xs" aria-hidden="true"></span>
              <span>Active Protection</span>
            </span>
            <span class="badge badge-imp">Live</span>
          </div>
          <div class="hint" style="margin-bottom:8px">
            Routing <strong>${escapeHtml(c.gmailEmail || state.policy.owner.email || "your inbox")}</strong> across ${buckets.length} labels · ${escapeHtml(c.schedulerSchedule || "1s Gmail Push · 2-min watchdog")}.
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:5px">
            ${buckets
              .map(
                (b) =>
                  `<span class="badge ${badgeClass(b)}" title="${escapeHtml(b.gmailLabel)}">${escapeHtml(b.name)}</span>`,
              )
              .join("")}
          </div>
        </div>
      `;
    } else {
      statusCard = `
        <div class="dwd-card">
          <div class="mini-card-head" style="margin-bottom:0">
            <span>Activate Gmail</span>
            <span class="badge badge-amber">1 click</span>
          </div>
          <div class="hint">Backend connected (<span class="mono">${escapeHtml(shortHost(c.cloudRunUrl))}</span>). Provision your labels, 0 ms filter &amp; real-time watch:</div>
          ${
            c.dwdClientId
              ? `
            <div class="copy-row">
              <div class="copy-row-text">
                <span class="copy-row-label">DWD Client ID</span>
                <span class="copy-row-val">${escapeHtml(c.dwdClientId)}</span>
              </div>
              <button class="btn btn-xs" id="btn-copy-cid" type="button">Copy</button>
            </div>
          `
              : ""
          }
          <div class="dwd-actions">
            <button class="btn btn-primary btn-xs" id="btn-comp-verify" type="button" ${busy ? "disabled" : ""}>Activate Gmail</button>
          </div>
        </div>
      `;
    }

    const feedbackPromptCard =
      state.feedbackQueue.length > 0
        ? `
        <div class="mini-card">
          <div class="mini-card-head">
            <span>Gmail Corrections</span>
            <span class="badge badge-amber">${state.feedbackQueue.length} pending</span>
          </div>
          <div class="hint" style="margin-bottom:8px">Promote tagged Gmail/Superhuman fixes to examples or &lt;1ms rules.</div>
          <button class="btn btn-primary btn-xs" id="btn-comp-feedback" type="button">Review Queue</button>
        </div>
      `
        : "";

    const greetingLine = !configured
      ? `${timeGreeting()}.<br><strong>Connect Sentinel</strong> to begin.`
      : ownerName
        ? `${timeGreeting()}<br><strong>${escapeHtml(ownerName)},</strong> ${c.gmailConnected ? "your inbox is calm." : "Cloud Run is ready."}`
        : `${timeGreeting()}.<br>${c.gmailConnected ? "<strong>Your inbox is calm.</strong>" : "<strong>Cloud Run is ready.</strong>"}`;

    return `
      <div class="companion-hero">
        <span class="orb orb-lg" aria-hidden="true"></span>
        <h2 class="companion-greeting">${greetingLine}</h2>
        <p class="companion-sub">${rt.triageMode === "quarantine" ? "Quarantine · 0ms" : "Post-inbox"} · ${escapeHtml(rt.llmModel)} (${escapeHtml(rt.geminiThinkingLevel)})</p>
      </div>

      <div class="companion-body">
        ${statusCard}
        ${feedbackPromptCard}

        <div class="action-pill-card">
          <div class="action-pill-thumb tile-meditate"></div>
          <div class="action-pill-info">
            <div class="action-pill-title">Dry-Run Last 20 Emails</div>
            <div class="action-pill-sub">${escapeHtml(rt.llmModel)} · Multi-label preview</div>
          </div>
          <button class="play-circle" id="btn-comp-replay" type="button" title="Run dry-run" ${busy ? "disabled" : ""}>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="7 5 19 12 7 19 7 5"/></svg>
          </button>
        </div>

        <div class="action-pill-card">
          <div class="action-pill-thumb tile-sleep"></div>
          <div class="action-pill-info">
            <div class="action-pill-title">Run Eval Suite</div>
            <div class="action-pill-sub">${state.examples.length} examples · Multi-label accuracy</div>
          </div>
          <button class="play-circle" id="btn-comp-eval" type="button" title="Run live eval" ${busy ? "disabled" : ""}>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="7 5 19 12 7 19 7 5"/></svg>
          </button>
        </div>

        <div class="action-pill-card">
          <div class="action-pill-thumb tile-music"></div>
          <div class="action-pill-info">
            <div class="action-pill-title">Sync Labels &amp; Rules</div>
            <div class="action-pill-sub">Push to Cloud Run &amp; Gmail</div>
          </div>
          <button class="play-circle" id="btn-comp-sync" type="button" title="Sync to Cloud Run & Gmail" ${busy ? "disabled" : ""}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
          </button>
        </div>
      </div>

      <div class="companion-input-wrap">
        <form class="companion-input-bar" id="quick-rule-form">
          <input id="quick-rule-input" type="text" placeholder="Quick rule (e.g. secondary: GitHub bots, primary: @partner.com)…">
          <button class="play-circle" type="submit" title="Add rule">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m22 2-7 20-4-9-9-4Z"/>
              <path d="M22 2 11 13"/>
            </svg>
          </button>
        </form>
      </div>
    `;
  }

  function renderSessionBanner() {
    if (!state.sessionExpired) return "";
    return `
      <div class="status-banner err" role="alert">
        <span><strong>Clax page session expired</strong> (common after sleep or a new version). Press <span class="kbd">⌘R</span> to refresh this tab from Clax and reconnect saved storage — live Cloud Run updates still synced.</span>
        <button class="btn btn-xs" id="btn-dismiss-session" type="button">Dismiss</button>
      </div>
    `;
  }

  function renderCompanionOnly() {
    updateNavCounts();
    updateSyncIndicator();
    const comp = document.getElementById("companion-panel");
    if (comp) {
      comp.innerHTML = renderCompanion();
      bindCompanionEvents();
    }
  }

  function render(opts = {}) {
    updateNavCounts();
    updateSyncIndicator();
    const grid = document.querySelector(".stage-grid");
    if (grid) grid.classList.toggle("wide", state.view === "architecture");
    const main = document.getElementById("main-content");
    const comp = document.getElementById("companion-panel");

    // Preserve exact window & inner list scroll positions across DOM replacement
    const preserveScroll = !opts.resetScroll;
    const prevScrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    const prevScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const prevExampleScroll = document.querySelector(".example-list")?.scrollTop ?? 0;

    if (main) {
      const prevHeight = main.offsetHeight;
      if (preserveScroll && prevHeight > 0) {
        main.style.minHeight = `${prevHeight}px`;
      }
      let body = "";
      if (state.view === "dashboard") body = renderDashboard();
      else if (state.view === "examples") body = renderExamples();
      else if (state.view === "rules") body = renderRules();
      else if (state.view === "architecture") body = renderArchitecture();
      else if (state.view === "settings") body = renderSettings();
      main.innerHTML = renderSessionBanner() + body;
      main.style.minHeight = "";
    }
    if (comp) comp.innerHTML = renderCompanion();
    bindEvents();

    if (preserveScroll) {
      const exList = document.querySelector(".example-list");
      if (exList && prevExampleScroll > 0) exList.scrollTop = prevExampleScroll;
      if (prevScrollY > 0 || prevScrollX > 0) {
        window.scrollTo(prevScrollX, prevScrollY);
        requestAnimationFrame(() => {
          if (Math.abs((window.scrollY || 0) - prevScrollY) > 2) {
            window.scrollTo(prevScrollX, prevScrollY);
          }
        });
      }
    }
  }

  function patchReplayRow(idx) {
    const row = state.replayResults[idx];
    const rowEl = document.querySelector(`[data-replay-row="${idx}"]`);
    if (!row || !rowEl) {
      render();
      return;
    }
    rowEl.innerHTML = renderReplayRowInner(row, idx, getBuckets());
    bindReplayRowEvents(rowEl);
    updateNavCounts();
  }

  function patchRecentRow(msgId) {
    const dec = state.recentDecisions.find((d) => d.messageId === msgId);
    const rowEl = Array.from(document.querySelectorAll("[data-recent-row]")).find(
      (el) => el.dataset.recentRow === msgId,
    );
    if (!dec || !rowEl) {
      render();
      return;
    }
    rowEl.innerHTML = renderRecentRowInner(dec, getBuckets());
    bindRecentRowEvents(rowEl);
    updateNavCounts();
  }

  function bindCompanionEvents() {
    document.getElementById("comp-connect-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      connectBackendFromForm(
        document.getElementById("comp-conn-url")?.value,
        document.getElementById("comp-conn-token")?.value,
      );
    });
    document.getElementById("btn-retry-net")?.addEventListener("click", async () => {
      state.actionError = "";
      if (window.claude && typeof window.claude.use === "function") {
        state.net = await window.claude.use("net").catch(() => null);
      }
      if (state.net) {
        showToast("Connected to Cloud Run");
        hydrateFromLiveCloud();
      } else {
        showToast("Still waiting for Clax net permission");
      }
      render();
    });
    document.getElementById("btn-copy-cid")?.addEventListener("click", () =>
      copyText(state.connection.dwdClientId, "Client ID"),
    );
    document.getElementById("btn-copy-scopes")?.addEventListener("click", () =>
      copyText(state.connection.dwdScopes, "OAuth Scopes"),
    );
    document.getElementById("btn-comp-verify")?.addEventListener("click", () => runVerifyActivateGmail());
    document.getElementById("btn-comp-replay")?.addEventListener("click", () => runLiveReplay(20));
    document.getElementById("btn-comp-eval")?.addEventListener("click", () => runLiveEval());
    document.getElementById("btn-comp-sync")?.addEventListener("click", () => runSyncToCloud());
    document.getElementById("btn-comp-feedback")?.addEventListener("click", () => setView("examples"));

    document.getElementById("quick-rule-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = document.getElementById("quick-rule-input");
      const text = (inp?.value || "").trim();
      if (!text) return;
      const buckets = getBuckets();
      const lower = text.toLowerCase();

      let target = buckets.find((b) => b.id === "spam") || buckets[buckets.length - 1];
      let cleaned = text;

      const colonMatch = text.match(/^([a-z0-9_-]+):\s*(.+)$/i);
      if (colonMatch) {
        const key = colonMatch[1].toLowerCase();
        const found = buckets.find(
          (b) => b.id === key || b.name.toLowerCase().startsWith(key),
        );
        if (found) {
          target = found;
          cleaned = colonMatch[2].trim();
        }
      } else if (/^(keep|primary|inbox|important)\s+/i.test(lower)) {
        target = getBucket("primary");
        cleaned = text.replace(/^(keep|primary|inbox|important)\s+/i, "").trim();
      } else if (/^(secondary|review|digest|later|read|reading|newsletter)\s+/i.test(lower)) {
        target = getBucket("secondary");
        cleaned = text.replace(/^(secondary|review|digest|later|read|reading|newsletter)\s+/i, "").trim();
      } else if (/^(hide|spam|block|filter)\s+/i.test(lower)) {
        target = getBucket("spam");
        cleaned = text.replace(/^(hide|spam|block|filter)\s+/i, "").trim();
      }

      target.criteria = target.criteria || [];
      target.criteria.push(cleaned);
      persistPolicy(false);
      showToast(`Added to ${target.name} & synced`);
      if (inp) inp.value = "";
      render();
    });
  }

  function bindReplayRowEvents(root) {
    root.querySelectorAll("[data-replay-bucket]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const idx = Number(sel.dataset.replayBucket);
        const row = state.replayResults[idx];
        if (!row) return;
        const hadPromoted = Boolean(row.promotedRule);
        row.pickedBucketId = sel.value;
        row.savedExample = false;
        row.promotedRule = "";
        if (hadPromoted) {
          patchReplayRow(idx);
          return;
        }
        const pickedB = getBucket(sel.value);
        const sender = extractSenderInfo(row.email);
        const saveBtn = root.querySelector(`[data-save-replay="${idx}"]`);
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = "Save & Move";
        }
        const senderBtn = root.querySelector(`[data-replay-rule-sender="${idx}"]`);
        if (senderBtn) {
          senderBtn.title = `Always route ${sender.email} → ${pickedB.name} (<1ms rule)`;
        }
        const domBtn = root.querySelector(`[data-replay-rule-domain="${idx}"]`);
        if (domBtn) {
          domBtn.title = `Always route @${sender.domain} → ${pickedB.name} (<1ms rule)`;
        }
      });
    });

    root.querySelectorAll("[data-save-replay]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.saveReplay);
        const row = state.replayResults[idx];
        if (!row) return;
        const targetBucket = getBucket(row.pickedBucketId || decisionBucket(row.decision).id);
        btn.disabled = true;
        btn.textContent = "Saving…";
        const ex = {
          id: `live-${row.email.id || Date.now().toString(36)}`,
          description: `Labeled as ${targetBucket.name}: ${row.email.subject.slice(0, 60)}`,
          expectedVerdict: targetBucket.keepInInbox ? "important" : "filtered",
          expectedBucketId: targetBucket.id,
          tags: ["dry_run_label", `bucket:${targetBucket.id}`],
          email: {
            fromRaw: row.email.fromRaw,
            subject: row.email.subject,
            bodyText: row.email.bodyText,
            headers: row.email.headers,
            hasCalendarInvite: row.email.hasCalendarInvite,
            userParticipatedInThread: row.email.userParticipatedInThread,
          },
        };
        const existingIdx = state.examples.findIndex((e) => e.id === ex.id);
        if (existingIdx >= 0) state.examples[existingIdx] = ex;
        else state.examples.unshift(ex);
        row.savedExample = true;
        persistExample(ex);

        const moveRes = await relabelInGmail(row.email.id, targetBucket.id);
        if (moveRes.ok) {
          row.decision.bucketId = targetBucket.id;
          row.decision.bucketName = targetBucket.name;
          row.decision.targetGmailLabel = targetBucket.gmailLabel;
          row.decision.finalVerdict = targetBucket.keepInInbox ? "important" : "filtered";
          row.decision.confidence = 1;
          showToast(`Moved in Gmail → ${targetBucket.gmailLabel} & saved example`);
        } else if (moveRes.error) {
          showToast(`Saved example · Gmail move failed: ${moveRes.error}`);
        } else {
          showToast(`Saved example → ${targetBucket.name}`);
        }
        patchReplayRow(idx);
      });
    });

    root.querySelectorAll("[data-replay-rule-sender]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.replayRuleSender);
        const row = state.replayResults[idx];
        if (!row) return;
        const sender = extractSenderInfo(row.email);
        const targetId = row.pickedBucketId || decisionBucket(row.decision).id;
        const res = promoteRuleToBucket("sender", sender.email, targetId);
        if (res) {
          const moveRes = await relabelInGmail(row.email.id, targetId);
          if (moveRes.ok) {
            row.decision.bucketId = res.bucket.id;
            row.decision.bucketName = res.bucket.name;
            row.decision.targetGmailLabel = res.bucket.gmailLabel;
            row.decision.finalVerdict = res.bucket.keepInInbox ? "important" : "filtered";
            row.decision.confidence = 1;
            row.promotedRule = `Pinned & moved → ${res.bucket.name}`;
            showToast(`Pinned ${res.label} & moved in Gmail → ${res.bucket.gmailLabel}`);
          } else {
            row.promotedRule = `Pinned ${res.label} → ${res.bucket.name}`;
          }
          patchReplayRow(idx);
        }
      });
    });

    root.querySelectorAll("[data-replay-rule-domain]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.replayRuleDomain);
        const row = state.replayResults[idx];
        if (!row) return;
        const sender = extractSenderInfo(row.email);
        const targetId = row.pickedBucketId || decisionBucket(row.decision).id;
        const res = promoteRuleToBucket("domain", sender.domain, targetId);
        if (res) {
          const moveRes = await relabelInGmail(row.email.id, targetId);
          if (moveRes.ok) {
            row.decision.bucketId = res.bucket.id;
            row.decision.bucketName = res.bucket.name;
            row.decision.targetGmailLabel = res.bucket.gmailLabel;
            row.decision.finalVerdict = res.bucket.keepInInbox ? "important" : "filtered";
            row.decision.confidence = 1;
            row.promotedRule = `Pinned & moved → ${res.bucket.name}`;
            showToast(`Pinned ${res.label} & moved in Gmail → ${res.bucket.gmailLabel}`);
          } else {
            row.promotedRule = `Pinned ${res.label} → ${res.bucket.name}`;
          }
          patchReplayRow(idx);
        }
      });
    });
  }

  function bindRecentRowEvents(root) {
    root.querySelectorAll("[data-recent-bucket]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const msgId = sel.dataset.recentBucket;
        const hadPromoted = Boolean(state.recentPromoted[msgId]);
        state.recentPicks[msgId] = sel.value;
        delete state.recentPromoted[msgId];
        delete state.recentMoved[msgId];
        if (hadPromoted) {
          patchRecentRow(msgId);
          return;
        }
        const dec = state.recentDecisions.find((d) => d.messageId === msgId);
        const pickedB = getBucket(sel.value);
        const sender = extractSenderInfo(dec?.emailSummary || {});
        const moveBtn = root.querySelector("[data-recent-move]");
        if (moveBtn) {
          moveBtn.disabled = false;
          moveBtn.textContent = "Move in Gmail";
        }
        const senderBtn = root.querySelector("[data-recent-rule-sender]");
        if (senderBtn) {
          senderBtn.title = `Always route ${sender.email} → ${pickedB.name}`;
        }
        const domBtn = root.querySelector("[data-recent-rule-domain]");
        if (domBtn) {
          domBtn.title = `Always route @${sender.domain} → ${pickedB.name}`;
        }
      });
    });

    root.querySelectorAll("[data-recent-move]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const msgId = btn.dataset.recentMove;
        const dec = state.recentDecisions.find((d) => d.messageId === msgId);
        if (!dec) return;
        const targetId = state.recentPicks[msgId] || decisionBucket(dec).id;
        const targetB = getBucket(targetId);
        state.recentMoved[msgId] = "busy";
        btn.disabled = true;
        btn.textContent = "Moving…";
        const moveRes = await relabelInGmail(msgId, targetId);
        if (moveRes.ok) {
          state.recentMoved[msgId] = "done";
          showToast(`Moved in Gmail → ${targetB.gmailLabel}`);
        } else {
          delete state.recentMoved[msgId];
          showToast(`Gmail move failed: ${moveRes.error || "error"}`);
        }
        patchRecentRow(msgId);
      });
    });

    root.querySelectorAll("[data-recent-rule-sender]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const msgId = btn.dataset.recentRuleSender;
        const dec = state.recentDecisions.find((d) => d.messageId === msgId);
        if (!dec) return;
        const sender = extractSenderInfo(dec.emailSummary || {});
        const targetId = state.recentPicks[msgId] || decisionBucket(dec).id;
        const res = promoteRuleToBucket("sender", sender.email, targetId);
        if (res) {
          const moveRes = await relabelInGmail(msgId, targetId);
          state.recentPromoted[msgId] = moveRes.ok
            ? `Pinned & moved → ${res.bucket.name}`
            : `Pinned ${res.label} → ${res.bucket.name}`;
          if (moveRes.ok) {
            state.recentMoved[msgId] = "done";
            showToast(`Pinned ${res.label} & moved in Gmail → ${res.bucket.gmailLabel}`);
          }
          patchRecentRow(msgId);
        }
      });
    });

    root.querySelectorAll("[data-recent-rule-domain]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const msgId = btn.dataset.recentRuleDomain;
        const dec = state.recentDecisions.find((d) => d.messageId === msgId);
        if (!dec) return;
        const sender = extractSenderInfo(dec.emailSummary || {});
        const targetId = state.recentPicks[msgId] || decisionBucket(dec).id;
        const res = promoteRuleToBucket("domain", sender.domain, targetId);
        if (res) {
          const moveRes = await relabelInGmail(msgId, targetId);
          state.recentPromoted[msgId] = moveRes.ok
            ? `Pinned & moved → ${res.bucket.name}`
            : `Pinned ${res.label} → ${res.bucket.name}`;
          if (moveRes.ok) {
            state.recentMoved[msgId] = "done";
            showToast(`Pinned ${res.label} & moved in Gmail → ${res.bucket.gmailLabel}`);
          }
          patchRecentRow(msgId);
        }
      });
    });
  }

  // =========================================================================
  // EVENTS
  // =========================================================================

  function readDraftEmail() {
    if (state.rawPasteMode) {
      const parsed = parseRawEmailBlock(document.getElementById("new-raw")?.value || "");
      return {
        fromRaw: parsed.fromRaw || "",
        subject: parsed.subject || "",
        bodyText: parsed.bodyText || "",
        headers: parsed.listUnsubscribe ? { listUnsubscribe: "<https://unsub>" } : undefined,
      };
    }
    return {
      fromRaw: (document.getElementById("new-from")?.value || "").trim(),
      subject: (document.getElementById("new-subject")?.value || "").trim(),
      bodyText: (document.getElementById("new-body")?.value || "").trim(),
      headers: undefined,
    };
  }

  function bindEvents() {
    // Session expired banner dismiss
    document.getElementById("btn-dismiss-session")?.addEventListener("click", () => {
      state.sessionExpired = false;
      render();
    });

    // Mosaic tile shortcuts
    document.getElementById("tile-replay")?.addEventListener("click", () => runLiveReplay(20));
    document.getElementById("tile-eval")?.addEventListener("click", () => runLiveEval());
    document.getElementById("tile-labels")?.addEventListener("click", () => setView("rules"));
    document.getElementById("tile-clients")?.addEventListener("click", () => setView("rules"));

    // Empty state shortcuts
    document.getElementById("btn-empty-paste")?.addEventListener("click", () => setView("examples"));
    document.getElementById("btn-empty-replay")?.addEventListener("click", () => runLiveReplay(20));
    document.getElementById("btn-empty-arch")?.addEventListener("click", () => setView("architecture"));
    document.getElementById("btn-open-examples")?.addEventListener("click", () => setView("examples"));

    // Settings backend connection forms
    document.getElementById("settings-connect-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      connectBackendFromForm(
        document.getElementById("set-conn-url")?.value,
        document.getElementById("set-conn-token")?.value,
      );
    });
    document.getElementById("btn-edit-connection")?.addEventListener("click", () => {
      state.showConnectForm = true;
      state.connectError = "";
      render();
    });
    document.getElementById("btn-cancel-connect")?.addEventListener("click", () => {
      state.showConnectForm = false;
      state.connectError = "";
      render();
    });
    document.getElementById("btn-disconnect-backend")?.addEventListener("click", () => disconnectBackend());

    // Companion panel events
    bindCompanionEvents();

    // Closed-loop Gmail / Superhuman Feedback Queue events
    document.getElementById("btn-sync-feedback")?.addEventListener("click", () => refreshFeedbackQueue(false));
    document.getElementById("btn-refresh-feedback-dash")?.addEventListener("click", () => refreshFeedbackQueue(false));

    document.querySelectorAll("[data-fb-bucket]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const fbId = sel.dataset.fbBucket;
        state.feedbackPicks[fbId] = sel.value;
        const card = sel.closest(".feedback-card");
        const pickedB = getBucket(sel.value);
        const fb = state.feedbackQueue.find((item) => item.id === fbId);
        const sender = extractSenderInfo(fb?.email);
        if (card) {
          const sBtn = card.querySelector("[data-fb-rule-sender]");
          if (sBtn) {
            sBtn.textContent = `Always Sender → ${pickedB.name}`;
            sBtn.title = `Always route ${sender.email} to ${pickedB.name} in <1ms`;
          }
          const dBtn = card.querySelector("[data-fb-rule-domain]");
          if (dBtn) {
            dBtn.title = `Always route @${sender.domain} to ${pickedB.name} in <1ms`;
          }
        }
      });
    });

    document.querySelectorAll("[data-fb-save-ex]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.fbSaveEx;
        const fb = state.feedbackQueue.find((item) => item.id === id);
        if (!fb) return;
        promoteFeedbackAsExample(fb, state.feedbackPicks[id]);
      });
    });

    document.querySelectorAll("[data-fb-rule-sender]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.fbRuleSender;
        const fb = state.feedbackQueue.find((item) => item.id === id);
        if (!fb) return;
        const sender = extractSenderInfo(fb.email);
        const origB = feedbackTargetBucket(fb);
        const targetId = state.feedbackPicks[id] || origB.id;
        if (promoteRuleToBucket("sender", sender.email, targetId)) {
          if (targetId !== origB.id && fb.messageId) {
            await relabelInGmail(fb.messageId, targetId);
          }
          await ackFeedbackRecord(id);
        }
      });
    });

    document.querySelectorAll("[data-fb-rule-domain]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.fbRuleDomain;
        const fb = state.feedbackQueue.find((item) => item.id === id);
        if (!fb) return;
        const sender = extractSenderInfo(fb.email);
        const origB = feedbackTargetBucket(fb);
        const targetId = state.feedbackPicks[id] || origB.id;
        if (promoteRuleToBucket("domain", sender.domain, targetId)) {
          if (targetId !== origB.id && fb.messageId) {
            await relabelInGmail(fb.messageId, targetId);
          }
          await ackFeedbackRecord(id);
        }
      });
    });

    document.querySelectorAll("[data-fb-dismiss]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.fbDismiss;
        ackFeedbackRecord(id);
        showToast("Dismissed correction");
      });
    });

    // Dashboard curated strip & live Dry-Run / Recent row bindings
    document.querySelectorAll("[data-dash-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.dashFilter = btn.dataset.dashFilter;
        render();
      });
    });

    document.querySelectorAll("[data-open-example]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedExampleId = btn.dataset.openExample;
        setView("examples");
      });
    });

    document.getElementById("btn-clear-replay")?.addEventListener("click", () => {
      state.replayResults = [];
      render();
    });

    bindReplayRowEvents(document);
    bindRecentRowEvents(document);

    // Examples view
    document.querySelectorAll("[data-paste-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.rawPasteMode = btn.dataset.pasteMode === "raw";
        render();
      });
    });

    document.getElementById("new-bucket-select")?.addEventListener("change", (e) => {
      state.draftBucketId = e.target.value;
    });

    document.getElementById("btn-test-draft")?.addEventListener("click", () => {
      const draft = readDraftEmail();
      if (!draft.fromRaw && !draft.subject && !draft.bodyText) {
        showToast("Paste an email first");
        return;
      }
      runClassifyDraft(draft);
    });

    document.getElementById("btn-add-example")?.addEventListener("click", () => {
      const draft = readDraftEmail();
      if (!draft.fromRaw || !draft.subject) {
        showToast("Enter From and Subject first");
        return;
      }
      const bucketId = document.getElementById("new-bucket-select")?.value || state.draftBucketId;
      const targetBucket = getBucket(bucketId);
      const note = (document.getElementById("new-note")?.value || "").trim() || draft.subject.slice(0, 60);
      const ex = {
        id: `user-${targetBucket.id}-${Date.now().toString(36)}`,
        description: note,
        expectedVerdict: targetBucket.keepInInbox ? "important" : "filtered",
        expectedBucketId: targetBucket.id,
        tags: [`bucket:${targetBucket.id}`],
        email: draft,
      };
      state.examples.unshift(ex);
      state.selectedExampleId = ex.id;
      persistExample(ex);
      showToast(`Added example → ${targetBucket.name}`);
      render();
    });

    document.getElementById("btn-ex-run-eval")?.addEventListener("click", () => runLiveEval());

    document.querySelectorAll("[data-ex-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.exampleBucketFilter = btn.dataset.exFilter;
        render();
      });
    });

    document.querySelectorAll("[data-select-ex]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedExampleId = btn.dataset.selectEx;
        state.confirmDeleteId = null;
        render();
      });
    });

    document.getElementById("edit-ex-bucket")?.addEventListener("change", (e) => {
      const ex = state.examples.find((x) => x.id === state.selectedExampleId);
      if (!ex) return;
      const b = getBucket(e.target.value);
      ex.expectedBucketId = b.id;
      ex.expectedVerdict = b.keepInInbox ? "important" : "filtered";
      persistExample(ex);
      showToast(`Updated label → ${b.name}`);
      render();
    });

    document.getElementById("btn-ask-del")?.addEventListener("click", () => {
      state.confirmDeleteId = state.selectedExampleId;
      render();
    });
    document.getElementById("btn-cancel-del")?.addEventListener("click", () => {
      state.confirmDeleteId = null;
      render();
    });
    document.getElementById("btn-confirm-del")?.addEventListener("click", () => {
      const id = state.selectedExampleId;
      state.examples = state.examples.filter((e) => e.id !== id);
      state.selectedExampleId = null;
      state.confirmDeleteId = null;
      enqueueDocDelete(`examples/${id}`);
      syncFewShotFromExamples();
      showToast("Deleted example");
      render();
    });

    document.getElementById("btn-save-ex")?.addEventListener("click", () => {
      const ex = state.examples.find((e) => e.id === state.selectedExampleId);
      if (!ex) return;
      ex.email.fromRaw = document.getElementById("edit-from")?.value.trim() || ex.email.fromRaw;
      ex.email.subject = document.getElementById("edit-subject")?.value.trim() || ex.email.subject;
      ex.email.bodyText = document.getElementById("edit-body")?.value || "";
      persistExample(ex);
      showToast("Saved changes");
      render();
    });

    document.getElementById("btn-ex-rule-sender")?.addEventListener("click", () => {
      const ex = state.examples.find((e) => e.id === state.selectedExampleId);
      if (!ex) return;
      const sender = extractSenderInfo(ex.email);
      promoteRuleToBucket("sender", sender.email, exampleBucket(ex).id);
      render();
    });

    document.getElementById("btn-ex-rule-domain")?.addEventListener("click", () => {
      const ex = state.examples.find((e) => e.id === state.selectedExampleId);
      if (!ex) return;
      const sender = extractSenderInfo(ex.email);
      promoteRuleToBucket("domain", sender.domain, exampleBucket(ex).id);
      render();
    });

    // Labels & Rules view — Client Guide
    document.querySelectorAll("[data-guide-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.clientGuideTab = btn.dataset.guideTab;
        render();
      });
    });
    document.querySelectorAll("[data-copy-query]").forEach((btn) => {
      btn.addEventListener("click", () => copyText(btn.dataset.copyQuery, btn.dataset.copyQuery));
    });
    document.getElementById("btn-sync-gmail-labels")?.addEventListener("click", () => runVerifyActivateGmail());

    // Custom Bucket creation & editing
    document.getElementById("btn-toggle-new-bucket")?.addEventListener("click", () => {
      state.showNewBucketForm = !state.showNewBucketForm;
      render();
    });

    document.getElementById("btn-create-bucket")?.addEventListener("click", () => {
      const name = (document.getElementById("nb-name")?.value || "").trim();
      if (!name) {
        showToast("Enter a label name");
        return;
      }
      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 32) || `label_${Date.now().toString(36)}`;
      const buckets = getBuckets();
      if (buckets.some((b) => b.id === slug)) {
        showToast("A label with that name already exists");
        return;
      }
      const gmailLabel =
        (document.getElementById("nb-gmail")?.value || "").trim() || name;
      const color = document.getElementById("nb-color")?.value || "blue";
      const desc = (document.getElementById("nb-desc")?.value || "").trim();
      const keepInInbox = Boolean(document.getElementById("nb-keep")?.checked);
      const markRead = Boolean(document.getElementById("nb-read")?.checked);
      const sidebarVisibility = document.getElementById("nb-show")?.checked ? "show" : "hide";

      buckets.push({
        id: slug,
        name,
        gmailLabel,
        keepInInbox,
        markRead,
        sidebarVisibility,
        color,
        description: desc,
        criteria: desc ? [desc] : [],
        senders: [],
        domains: [],
      });
      state.showNewBucketForm = false;
      persistPolicy(false);
      showToast(`Created ${name} (${gmailLabel}) & synced`);
      render();
    });

    document.querySelectorAll("[data-del-bucket]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.delBucket);
        const buckets = getBuckets();
        const removed = buckets.splice(idx, 1)[0];
        persistPolicy(false);
        showToast(`Removed ${removed?.name || "label"}`);
        render();
      });
    });

    document.querySelectorAll("[data-b-field]").forEach((inp) => {
      inp.addEventListener("input", () => {
        const [idxStr, field] = inp.dataset.bField.split(":");
        const b = getBuckets()[Number(idxStr)];
        if (!b) return;
        b[field] = inp.value;
        persistPolicy(true);
      });
    });

    document.querySelectorAll("[data-b-bool]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const [idxStr, field] = chk.dataset.bBool.split(":");
        const b = getBuckets()[Number(idxStr)];
        if (!b) return;
        b[field] = chk.checked;
        persistPolicy(false);
        render();
      });
    });

    document.querySelectorAll("[data-b-vis]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const b = getBuckets()[Number(chk.dataset.bVis)];
        if (!b) return;
        b.sidebarVisibility = chk.checked ? "show" : "hide";
        persistPolicy(false);
        render();
      });
    });

    document.querySelectorAll("[data-b-crit]").forEach((ta) => {
      ta.addEventListener("input", () => {
        const [bIdx, cIdx] = ta.dataset.bCrit.split(":").map(Number);
        const b = getBuckets()[bIdx];
        if (!b) return;
        b.criteria[cIdx] = ta.value;
        persistPolicy(true);
      });
    });

    document.querySelectorAll("[data-b-crit-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [bIdx, cIdx] = btn.dataset.bCritDel.split(":").map(Number);
        const b = getBuckets()[bIdx];
        if (!b) return;
        b.criteria.splice(cIdx, 1);
        persistPolicy(false);
        render();
      });
    });

    document.querySelectorAll("[data-b-crit-add]").forEach((btn) => {
      const add = () => {
        const bIdx = Number(btn.dataset.bCritAdd);
        const inp = document.getElementById(`add-b-crit-${bIdx}`);
        const val = (inp?.value || "").trim();
        if (!val) return;
        const b = getBuckets()[bIdx];
        if (!b) return;
        b.criteria = b.criteria || [];
        b.criteria.push(val);
        persistPolicy(false);
        render();
      };
      btn.addEventListener("click", add);
      document.getElementById(`add-b-crit-${btn.dataset.bCritAdd}`)?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          add();
        }
      });
    });

    document.querySelectorAll("[data-b-chip-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [bIdxStr, field, idxStr] = btn.dataset.bChipDel.split(":");
        const b = getBuckets()[Number(bIdxStr)];
        if (!b || !Array.isArray(b[field])) return;
        b[field].splice(Number(idxStr), 1);
        persistPolicy(false);
        render();
      });
    });

    document.querySelectorAll("[data-b-chip-add]").forEach((btn) => {
      const [bIdxStr, field] = btn.dataset.bChipAdd.split(":");
      const add = () => {
        const inp = document.getElementById(`b-chip-input-${bIdxStr}-${field}`);
        const val = (inp?.value || "").trim().toLowerCase().replace(/^@/, "");
        if (!val) return;
        const b = getBuckets()[Number(bIdxStr)];
        if (!b) return;
        b[field] = b[field] || [];
        if (!b[field].includes(val)) {
          b[field].push(val);
          persistPolicy(false);
          render();
        }
      };
      btn.addEventListener("click", add);
      document.getElementById(`b-chip-input-${bIdxStr}-${field}`)?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          add();
        }
      });
    });

    // Architecture interactive SVG nodes
    document.querySelectorAll("[data-arch-node]").forEach((node) => {
      node.addEventListener("click", () => {
        state.selectedArchNode = node.getAttribute("data-arch-node");
        render();
      });
    });

    // Global safeguards
    document.querySelectorAll("[data-rule-toggle]").forEach((chk) => {
      chk.addEventListener("change", () => {
        state.policy.rules[chk.dataset.ruleToggle] = chk.checked;
        persistPolicy(false);
      });
    });
    document.getElementById("owner-context")?.addEventListener("input", (e) => {
      state.policy.owner.context = e.target.value;
      persistPolicy(true);
    });

    // Settings view
    document.querySelectorAll("[data-set-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.runtime.triageMode = btn.dataset.setMode;
        persistRuntime(false);
        render();
      });
    });
    document.getElementById("rt-provider")?.addEventListener("change", (e) => {
      const prov = e.target.value;
      state.runtime.llmProvider = prov;
      if (prov === "gemini") state.runtime.llmModel = "gemini-helium";
      else if (prov === "anthropic") state.runtime.llmModel = "claude-haiku-4-5";
      else if (prov === "openai") state.runtime.llmModel = "gpt-4.1-mini";
      persistRuntime(false);
      render();
    });
    document.getElementById("rt-model")?.addEventListener("input", (e) => {
      state.runtime.llmModel = e.target.value;
      persistRuntime(true);
    });
    document.querySelectorAll("[data-thinking]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.runtime.geminiThinkingLevel = btn.dataset.thinking;
        persistRuntime(false);
        render();
      });
    });
    document.getElementById("rt-confidence")?.addEventListener("input", (e) => {
      const val = Number(e.target.value);
      state.runtime.minFilterConfidence = val;
      const lbl = document.getElementById("rt-confidence-val");
      if (lbl) lbl.textContent = `${Math.round(val * 100)}%`;
      persistRuntime(true);
    });
    document.getElementById("rt-watchdog")?.addEventListener("input", (e) => {
      state.runtime.watchdogTimeoutSeconds = Math.max(30, Number(e.target.value) || 120);
      persistRuntime(true);
    });
    document.getElementById("rt-domain")?.addEventListener("input", (e) => {
      const val = e.target.value.trim().replace(/^@/, "");
      state.policy.owner.organization_domains = val ? [val] : [];
      persistPolicy(true);
    });
    document.getElementById("rt-mark-read")?.addEventListener("change", (e) => {
      state.runtime.markFilteredAsRead = e.target.checked;
      persistRuntime(false);
    });
    document.getElementById("setup-name")?.addEventListener("input", (e) => {
      state.policy.owner.name = e.target.value.trim();
      persistPolicy(true);
    });
    document.getElementById("setup-email")?.addEventListener("input", (e) => {
      state.policy.owner.email = e.target.value.trim();
      persistPolicy(true);
    });
    document.querySelectorAll("[data-notify-ch]").forEach((chk) => {
      chk.addEventListener("change", () => {
        state.runtime.notifyChannels = state.runtime.notifyChannels || {};
        state.runtime.notifyChannels[chk.dataset.notifyCh] = chk.checked;
        persistRuntime(false);
      });
    });
    document.getElementById("btn-set-verify")?.addEventListener("click", () => runVerifyActivateGmail());
    document.getElementById("btn-set-sync")?.addEventListener("click", () => runSyncToCloud());
  }

  // Static shell listeners
  document.querySelectorAll(".nav-list .nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });
  document.getElementById("btn-theme")?.addEventListener("click", toggleTheme);
  document.getElementById("btn-side-replay")?.addEventListener("click", () => runLiveReplay(20));
  document.getElementById("btn-side-eval")?.addEventListener("click", () => runLiveEval());
  document.getElementById("btn-side-sync")?.addEventListener("click", () => runSyncToCloud());
  document.getElementById("global-search")?.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    render();
  });

  async function connectClax() {
    if (!window.claude || typeof window.claude.use !== "function") {
      loadLocalBackup();
      state.syncMode = "local";
      updateSyncIndicator();
      render();
      return;
    }

    try {
      const [db, net, downloads] = await Promise.all([
        window.claude.use("db").catch(() => null),
        window.claude.use("net").catch(() => null),
        window.claude.use("downloads").catch(() => null),
      ]);

      state.net = net || null;
      state.downloads = downloads || null;

      if (!db) {
        loadLocalBackup();
        state.syncMode = "local";
        updateSyncIndicator();
        render();
        return;
      }

      state.db = db;
      state.syncMode = "clax";
      updateSyncIndicator();

      db.doc("config/connection").onSnapshot(
        (snap) => {
          if (snap.exists && snap.data()) {
            const incoming = { ...DEFAULT_CONNECTION, ...deepClone(snap.data()) };
            if (JSON.stringify(incoming) !== JSON.stringify(state.connection)) {
              state.connection = incoming;
              render();
              hydrateFromLiveCloud();
            }
          }
        },
        (err) => console.warn("connection snapshot:", err),
      );

      db.doc("config/runtime").onSnapshot(
        (snap) => {
          if (snap.exists && snap.data()) {
            const incoming = { ...state.runtime, ...deepClone(snap.data()) };
            if (JSON.stringify(incoming) !== JSON.stringify(state.runtime)) {
              state.runtime = incoming;
              render();
            }
          }
        },
        (err) => console.warn("runtime snapshot:", err),
      );

      db.doc("config/policy").onSnapshot(
        (snap) => {
          if (snap.exists && snap.data()) {
            const incoming = { ...state.policy, ...deepClone(snap.data()) };
            ensureBucketsOnPolicy(incoming);
            if (JSON.stringify(incoming) !== JSON.stringify(state.policy)) {
              const bucketSig = (p) =>
                JSON.stringify(
                  (p.buckets || []).map((b) => [b.id, b.name, b.gmailLabel, b.color, b.keepInInbox]),
                );
              const bucketsChanged = bucketSig(incoming) !== bucketSig(state.policy);
              state.policy = incoming;
              if (
                state.view === "dashboard" &&
                (state.replayResults.length > 0 || state.recentDecisions.length > 0) &&
                !bucketsChanged
              ) {
                renderCompanionOnly();
              } else {
                render();
              }
            }
          }
        },
        (err) => console.warn("policy snapshot:", err),
      );

      db.doc("live/replay").onSnapshot(
        (snap) => {
          if (snap.exists && snap.data() && Array.isArray(snap.data().results)) {
            const incomingIds = snap.data().results.map((r) => r.email?.id).join(",");
            const currentIds = state.replayResults.map((r) => r.email?.id).join(",");
            if (state.replayResults.length > 0 && incomingIds === currentIds) {
              return;
            }
            state.replayResults = deepClone(snap.data().results).map((r) => ({
              email: r.email,
              decision: r.decision,
              pickedBucketId: decisionBucket(r.decision).id,
              savedExample: Boolean(r.savedExample),
            }));
            render();
          }
        },
        (err) => console.warn("replay snapshot:", err),
      );

      db.doc("eval_runs/latest").onSnapshot(
        (snap) => {
          if (snap.exists && snap.data()) {
            state.evalRun = deepClone(snap.data());
            render();
          } else if (!snap.exists && state.evalRun) {
            state.evalRun = null;
            render();
          }
        },
        (err) => console.warn("eval_runs snapshot:", err),
      );

      db.collection("examples").onSnapshot(
        (snap) => {
          const incoming = snap.docs
            .map((d) => ({ id: d.id, ...deepClone(d.data()) }))
            .sort((a, b) => a.id.localeCompare(b.id));
          if (JSON.stringify(incoming) !== JSON.stringify(state.examples)) {
            state.examples = incoming;
            if (
              state.view === "dashboard" &&
              (state.replayResults.length > 0 || state.recentDecisions.length > 0)
            ) {
              renderCompanionOnly();
            } else {
              render();
            }
          }
        },
        (err) => console.warn("examples snapshot:", err),
      );
    } catch {
      loadLocalBackup();
      state.syncMode = "local";
      updateSyncIndicator();
      render();
    }
  }

  initTheme();
  try {
    const tabParam = new URLSearchParams(window.location.search).get("tab");
    if (tabParam && ["dashboard", "examples", "rules", "architecture", "settings"].includes(tabParam)) {
      state.view = tabParam;
    }
  } catch {
    // ignore
  }
  setView(state.view);
  connectClax();
})();
