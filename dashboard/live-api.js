// Cloud Run Admin API client for Sentinel.
// Supports both Clax's `net` capability (when declared for a pinned host) and
// direct browser CORS fetch() (used by forked templates on clax.dev with
// unrestricted CSP talking to each user's own Sentinel Cloud Run backend).

(() => {
  "use strict";

  async function doFetch(net, url, init) {
    if (net && typeof net.fetch === "function") {
      try {
        return await net.fetch(url, init);
      } catch (netErr) {
        // If net rejects because a forked user entered their own Cloud Run host
        // not pinned in clax.json, fall back seamlessly to direct CORS fetch().
        try {
          return await window.fetch(url, init);
        } catch {
          throw netErr;
        }
      }
    }
    try {
      return await window.fetch(url, init);
    } catch (err) {
      throw new Error(
        `Could not reach ${url} — check the Cloud Run URL and confirm CORS_ALLOWED_ORIGINS includes ${window.location.origin}. (${err?.message || "network error"})`,
      );
    }
  }

  async function adminRequest(net, conn, path, opts = {}) {
    if (!conn || !conn.cloudRunUrl || conn.iamPrivate || !conn.adminToken) {
      const err = new Error("NOT_CONFIGURED");
      err.code = "NOT_CONFIGURED";
      throw err;
    }

    const base = String(conn.cloudRunUrl).trim().replace(/\/+$/, "");
    const res = await doFetch(net, `${base}${path}`, {
      method: opts.method || "GET",
      headers: {
        authorization: `Bearer ${conn.adminToken}`,
        "x-admin-token": conn.adminToken,
        ...(opts.body ? { "content-type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });

    if (res.status === 403 || res.status === 401) {
      const err = new Error("Unauthorized — check your ADMIN_TOKEN from GCP Secret Manager.");
      err.code = "UNAUTHORIZED";
      throw err;
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { error: text.slice(0, 200) };
    }

    if (!res.ok) {
      throw new Error(json?.error || `Cloud Run ${path} (${res.status})`);
    }
    return json;
  }

  window.SENTINEL_CLOUD = {
    canCallDirect(_net, conn) {
      return Boolean(conn && conn.cloudRunUrl && !conn.iamPrivate && conn.adminToken);
    },
    getStatus(net, conn) {
      return adminRequest(net, conn, "/admin/status");
    },
    setupGmail(net, conn) {
      return adminRequest(net, conn, "/admin/setup/gmail", { method: "POST" });
    },
    listInbox(net, conn, limit = 20) {
      return adminRequest(net, conn, "/admin/inbox/list", {
        method: "POST",
        body: { limit },
      });
    },
    runReplay(net, conn, opts = 20) {
      const body =
        typeof opts === "number"
          ? { limit: opts }
          : Array.isArray(opts)
            ? { messageIds: opts }
            : opts;
      return adminRequest(net, conn, "/admin/replay", {
        method: "POST",
        body,
      });
    },
    runEval(net, conn, cases) {
      return adminRequest(net, conn, "/admin/eval", {
        method: "POST",
        body: { cases },
      });
    },
    classifyEmail(net, conn, email) {
      return adminRequest(net, conn, "/admin/classify", {
        method: "POST",
        body: email,
      });
    },
    syncPolicy(net, conn, policy) {
      return adminRequest(net, conn, "/admin/policy", {
        method: "PUT",
        body: policy,
      });
    },
    syncRuntime(net, conn, runtime) {
      return adminRequest(net, conn, "/admin/runtime", {
        method: "PUT",
        body: {
          triageMode: runtime.triageMode,
          llmModel: runtime.llmModel,
          geminiThinkingLevel: runtime.geminiThinkingLevel,
          minFilterConfidence: runtime.minFilterConfidence,
          markFilteredAsRead: runtime.markFilteredAsRead,
          watchdogTimeoutSeconds: runtime.watchdogTimeoutSeconds,
        },
      });
    },
    listDecisions(net, conn, limit = 30) {
      return adminRequest(net, conn, `/admin/decisions?limit=${limit}`);
    },
    listFeedback(net, conn, opts = {}) {
      const limit = Math.min(200, Math.max(1, Number(opts.limit ?? 50)));
      const onlyUnexported = opts.onlyUnexported !== false;
      return adminRequest(
        net,
        conn,
        `/admin/feedback?limit=${limit}${onlyUnexported ? "&unexported=true" : ""}`,
      );
    },
    ackFeedback(net, conn, ids) {
      return adminRequest(net, conn, "/admin/feedback/ack", {
        method: "POST",
        body: { ids: Array.isArray(ids) ? ids : [ids] },
      });
    },
    relabelMessage(net, conn, messageId, bucketId) {
      return adminRequest(net, conn, "/admin/relabel", {
        method: "POST",
        body: { messageId, bucketId },
      });
    },
  };
})();
