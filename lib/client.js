window.__ModuleLoader__.load({
	id: "dsh-szg-token-report",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.ts
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  name: () => name
});
module.exports = __toCommonJS(index_exports);
var import_react2 = require("react");
var import_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");

// src/protocol.ts
var REPORT_ROUTE_PREFIX = "/szg-token-report";
var REPORT_ROUTE = `${REPORT_ROUTE_PREFIX}/report`;
var REFRESH_ROUTE = `${REPORT_ROUTE_PREFIX}/refresh`;
var PRICING_ROUTE = `${REPORT_ROUTE_PREFIX}/pricing`;
var PRICING_SYNC_ROUTE = `${PRICING_ROUTE}/sync`;
var REPORT_CSV_ROUTE = `${REPORT_ROUTE}.csv`;
var ACCOUNTS_ROUTE = `${REPORT_ROUTE_PREFIX}/accounts`;
var ACCOUNTS_REFRESH_ROUTE = `${ACCOUNTS_ROUTE}/refresh`;
var ACCOUNTS_LAYOUT_ROUTE = `${ACCOUNTS_ROUTE}/layout`;
function groupOf(mode) {
  return mode === "api" ? "api" : "subscription";
}
function normalizeRange(value) {
  switch (value) {
    case "today":
      return "today";
    case "7d":
      return "7d";
    case "30d":
      return "30d";
    case "all":
      return "all";
    default:
      return "today";
  }
}

// src/text.ts
function stringOf(value, fallback = "") {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : fallback;
  if (typeof value === "boolean") return String(value);
  return fallback;
}
function errorText(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown-error";
}

// src/client/accounts-link.ts
var AUTO_REFRESH_MS = 6e4;
var MOUNT_STALE_MS = 2e4;
var MOUNT_FORCE_GAP_MS = 3e4;
var RETRY_DELAYS_MS = [1500, 4e3, 9e3, 2e4];
function asRecord(value) {
  return typeof value === "object" && value !== null ? value : {};
}
function createAccountsLink() {
  const hasWindow = typeof window !== "undefined" && typeof document !== "undefined";
  const listeners = /* @__PURE__ */ new Set();
  let state = {
    status: "idle",
    data: null,
    error: null,
    refreshing: false,
    layoutBusy: false,
    notice: null,
    lastSuccessAt: null,
    attempt: 0,
    retryAt: null,
    lastRun: null
  };
  let timer = null;
  let retryTimer = null;
  let disposed = false;
  let inflight = null;
  let inflightForce = false;
  let lastForcedAt = 0;
  const publish = (patch) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const readSnapshot = async (signal) => {
    const response = await fetch(ACCOUNTS_ROUTE, { headers: { accept: "application/json" }, cache: "no-store", signal });
    const body = await response.json();
    const record = asRecord(body);
    if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
    publish({ status: "ready", data: record["data"], error: null });
  };
  const clearRetry = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
  const scheduleRetry = () => {
    if (!hasWindow || disposed) return;
    if (listeners.size === 0) return;
    const delay = RETRY_DELAYS_MS[state.attempt - 1];
    if (delay === void 0) return;
    clearRetry();
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (disposed || listeners.size === 0) return;
      if (document.hidden) {
        publish({ retryAt: null });
        return;
      }
      void run(false);
    }, delay);
    publish({ retryAt: Date.now() + delay });
  };
  const run = async (force) => {
    if (disposed) return;
    if (inflight !== null) {
      if (!force || inflightForce) return;
      inflight.abort();
    }
    const controller = new AbortController();
    inflight = controller;
    inflightForce = force;
    if (force) lastForcedAt = Date.now();
    clearRetry();
    publish({ refreshing: true, error: null, retryAt: null });
    try {
      await readSnapshot(controller.signal);
      const response = await fetch(ACCOUNTS_REFRESH_ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(force ? { force: true } : {}),
        signal: controller.signal
      });
      const body = await response.json();
      const record = asRecord(body);
      if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
      const outcome = record["data"];
      const at = Date.now();
      publish({
        status: "ready",
        data: outcome.data,
        error: null,
        lastSuccessAt: at,
        attempt: 0,
        retryAt: null,
        lastRun: {
          at,
          refreshed: outcome.refreshed ?? [],
          skipped: outcome.skipped ?? [],
          force
        }
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      publish({
        status: state.data === null ? "error" : "ready",
        error: errorText(error),
        attempt: state.attempt + 1
      });
      scheduleRetry();
    } finally {
      if (inflight === controller) {
        inflight = null;
        inflightForce = false;
        publish({ refreshing: false });
      }
    }
  };
  const runLayout = async (op) => {
    if (disposed) return;
    publish({ layoutBusy: true, notice: null });
    try {
      const response = await fetch(ACCOUNTS_LAYOUT_ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(op)
      });
      const body = await response.json();
      const record = asRecord(body);
      if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
      const result = record["data"];
      publish({ status: "ready", data: result.data, error: null, layoutBusy: false, notice: result.notice });
    } catch (error) {
      publish({ layoutBusy: false, notice: `\u64CD\u4F5C\u672A\u751F\u6548\uFF1A${errorText(error)}` });
      try {
        const controller = new AbortController();
        await readSnapshot(controller.signal);
      } catch {
      }
    }
  };
  const startTimer = () => {
    if (!hasWindow || timer !== null) return;
    timer = window.setInterval(() => {
      if (disposed || listeners.size === 0 || document.hidden) return;
      void run(false);
    }, AUTO_REFRESH_MS);
  };
  const stopTimer = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
  const visibility = () => {
    if (!hasWindow || disposed) return;
    if (document.hidden || listeners.size === 0) return;
    void run(false);
  };
  if (hasWindow) document.addEventListener("visibilitychange", visibility);
  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        if (listeners.size === 1) {
          const now = Date.now();
          const fresh = state.lastSuccessAt !== null && now - state.lastSuccessAt < MOUNT_STALE_MS;
          const force = !fresh && state.data !== null && now - lastForcedAt >= MOUNT_FORCE_GAP_MS;
          void run(force);
          startTimer();
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) {
            stopTimer();
            clearRetry();
            publish({ retryAt: null });
          }
        };
      }
    },
    refresh: (force = false) => {
      void run(force);
    },
    layout: (op) => {
      void runLayout(op);
    },
    dispose: () => {
      disposed = true;
      inflight?.abort();
      stopTimer();
      clearRetry();
      if (hasWindow) document.removeEventListener("visibilitychange", visibility);
      listeners.clear();
    }
  };
}

// src/client/link.ts
var AUTO_REFRESH_MS2 = 6e4;
function asRecord2(value) {
  return typeof value === "object" && value !== null ? value : {};
}
function createReportLink() {
  const hasWindow = typeof window !== "undefined" && typeof document !== "undefined";
  const listeners = /* @__PURE__ */ new Set();
  let state = {
    status: "idle",
    data: null,
    error: null,
    range: "today",
    refreshing: false,
    syncing: false,
    notice: null
  };
  let timer = null;
  let disposed = false;
  let inflight = null;
  const publish = (patch) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const load = async (options = {}) => {
    if (disposed) return;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    publish({ status: state.data === null ? "loading" : state.status, error: null });
    try {
      const url = `${REPORT_ROUTE}?range=${state.range}${options.force === true ? "&refresh=1" : ""}`;
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: controller.signal
      });
      const body = await response.json();
      const record = asRecord2(body);
      if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
      publish({ status: "ready", data: record["data"], error: null });
    } catch (error) {
      if (controller.signal.aborted) return;
      publish({
        status: state.data === null ? "error" : "ready",
        error: errorText(error)
      });
    } finally {
      if (inflight === controller) inflight = null;
      publish({ refreshing: false });
    }
  };
  const schedule = () => {
    if (!hasWindow) return;
    if (timer !== null) window.clearInterval(timer);
    timer = window.setInterval(() => {
      if (!disposed && !document.hidden) void load();
    }, AUTO_REFRESH_MS2);
  };
  const visibility = () => {
    if (!hasWindow || disposed) return;
    if (!document.hidden) void load();
  };
  if (hasWindow) document.addEventListener("visibilitychange", visibility);
  schedule();
  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        if (state.status === "idle") void load();
        return () => {
          listeners.delete(listener);
        };
      }
    },
    selectRange: (range) => {
      const next = normalizeRange(range);
      if (next === state.range) return;
      publish({ range: next });
      void load();
    },
    refresh: () => {
      publish({ refreshing: true });
      void load({ force: true });
    },
    syncPricing: () => {
      if (state.syncing) return;
      publish({ syncing: true, notice: null });
      void (async () => {
        try {
          const response = await fetch(PRICING_SYNC_ROUTE, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}"
          });
          const body = await response.json();
          const record = asRecord2(body);
          if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
          const result = record["data"];
          publish({
            syncing: false,
            notice: result.applied ? `\u4EF7\u683C\u540C\u6B65\u5B8C\u6210\uFF1A\u66F4\u65B0 ${result.changed} \u9879` : result.messages[0] ?? "\u65E0\u9700\u66F4\u65B0"
          });
          await load();
        } catch (error) {
          publish({ syncing: false, notice: `\u4EF7\u683C\u540C\u6B65\u5931\u8D25\uFF1A${errorText(error)}` });
        }
      })();
    },
    dispose: () => {
      disposed = true;
      inflight?.abort();
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      if (hasWindow) document.removeEventListener("visibilitychange", visibility);
      listeners.clear();
    }
  };
}

// src/format.ts
function formatTokens(value) {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}
function formatInt(value) {
  if (!Number.isFinite(value)) return "\u2014";
  return Math.round(value).toLocaleString("en-US");
}
function formatMoney(value) {
  if (value === null || value === void 0 || !Number.isFinite(value)) return "\u2014";
  if (value === 0) return "\xA50";
  const abs = Math.abs(value);
  if (abs < 0.01) return `\xA5${value.toFixed(4)}`;
  if (abs < 1) return `\xA5${value.toFixed(3)}`;
  return `\xA5${value.toFixed(2)}`;
}
function formatRate(value) {
  return value === null || value === void 0 || !Number.isFinite(value) ? "\u2014" : `${value.toFixed(1)}%`;
}
function formatDelta(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return "";
  const delta = Math.round((current - previous) / previous * 100);
  if (delta === 0) return "\uFF1D0%";
  return `${delta > 0 ? "\u25B2" : "\u25BC"}${Math.abs(delta)}%`;
}
function formatDateTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "\u2014";
  const at = new Date(ts);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}
function formatAgo(ts, now) {
  if (!Number.isFinite(ts) || ts <= 0) return "\u2014";
  const gap = Math.max(0, now - ts);
  if (gap < 6e4) return "\u521A\u521A";
  if (gap < 36e5) return `${Math.floor(gap / 6e4)} \u5206\u949F\u524D`;
  if (gap < 864e5) return `${Math.floor(gap / 36e5)} \u5C0F\u65F6\u524D`;
  return `${Math.floor(gap / 864e5)} \u5929\u524D`;
}
function formatShortDate(date) {
  return date.length >= 10 ? date.slice(5) : date;
}
function formatRemaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0 \u5206\u949F";
  if (ms < 6e4) return "\u4E0D\u5230 1 \u5206\u949F";
  const minutes = Math.floor(ms / 6e4);
  if (minutes < 60) return `${minutes} \u5206\u949F`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes === 0 ? `${hours} \u5C0F\u65F6` : `${hours} \u5C0F\u65F6 ${restMinutes} \u5206`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `${days} \u5929` : `${days} \u5929 ${restHours} \u5C0F\u65F6`;
}
function formatResetClock(ts, now) {
  if (!Number.isFinite(ts) || ts <= 0) return "\u2014";
  const at = new Date(ts);
  const base = new Date(now);
  const pad = (value) => String(value).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = at.getFullYear() === base.getFullYear() && at.getMonth() === base.getMonth() && at.getDate() === base.getDate();
  if (sameDay) return time;
  const tomorrow = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1);
  const isTomorrow = at.getFullYear() === tomorrow.getFullYear() && at.getMonth() === tomorrow.getMonth() && at.getDate() === tomorrow.getDate();
  if (isTomorrow) return `\u660E\u5929 ${time}`;
  if (at.getFullYear() === base.getFullYear()) return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}
function windowResetInfo(window2, now, fetchedAt = null) {
  if (window2.awaitingUpdate) {
    return { state: "awaiting", at: window2.resetsAt, clock: null, remaining: null, derived: false };
  }
  if (window2.resetsAt !== null && Number.isFinite(window2.resetsAt)) {
    const at = window2.resetsAt;
    if (at <= now) return { state: "overdue", at, clock: formatResetClock(at, now), remaining: null, derived: false };
    return { state: "future", at, clock: formatResetClock(at, now), remaining: formatRemaining(at - now), derived: false };
  }
  if (window2.resetInSec !== null && Number.isFinite(window2.resetInSec)) {
    const base = fetchedAt !== null && Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : now;
    const at = base + Math.max(0, window2.resetInSec) * 1e3;
    if (at <= now) return { state: "overdue", at, clock: formatResetClock(at, now), remaining: null, derived: true };
    return { state: "future", at, clock: formatResetClock(at, now), remaining: formatRemaining(at - now), derived: true };
  }
  return { state: "unknown", at: null, clock: null, remaining: null, derived: false };
}
var WINDOW_LENGTH_MS = {
  rolling: 5 * 36e5,
  daily: 24 * 36e5,
  weekly: 7 * 24 * 36e5
};
function minusOneMonth(ts) {
  const at = new Date(ts);
  const targetMonth = at.getMonth() - 1;
  const hours = at.getHours();
  const minutes = at.getMinutes();
  const seconds = at.getSeconds();
  const millis = at.getMilliseconds();
  const candidate = new Date(at.getFullYear(), targetMonth, at.getDate(), hours, minutes, seconds, millis);
  if (candidate.getDate() === at.getDate()) return candidate.getTime();
  const lastDay = new Date(at.getFullYear(), at.getMonth(), 0, hours, minutes, seconds, millis);
  return lastDay.getTime();
}
function deriveWindowStart(kind, resetsAt) {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return { startsAt: null, startsAtApproximate: false };
  const length = WINDOW_LENGTH_MS[kind];
  if (length !== void 0) return { startsAt: resetsAt - length, startsAtApproximate: false };
  return { startsAt: minusOneMonth(resetsAt), startsAtApproximate: true };
}
function formatPeriodRange(start, end, now) {
  const pad = (value) => String(value).padStart(2, "0");
  const startAt = new Date(start);
  const endAt = new Date(end);
  const baseAt = new Date(now);
  const clock = (at) => `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = startAt.getFullYear() === endAt.getFullYear() && startAt.getMonth() === endAt.getMonth() && startAt.getDate() === endAt.getDate();
  if (sameDay) return `${clock(startAt)} \u2192 ${clock(endAt)}`;
  const withYear = startAt.getFullYear() !== endAt.getFullYear() || endAt.getFullYear() !== baseAt.getFullYear();
  const stamp = (at) => {
    const date = `${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    return `${withYear ? `${at.getFullYear()}-` : ""}${date} ${clock(at)}`;
  };
  return `${stamp(startAt)} \u2192 ${stamp(endAt)}`;
}
function windowCycleInfo(window2, now, fetchedAt = null) {
  const info = windowResetInfo(window2, now, fetchedAt);
  if (info.state !== "future" || info.at === null) {
    return { state: info.state, period: null, end: null, remaining: null, approximate: false, title: null };
  }
  const end = info.at;
  const exactStart = window2.startsAt !== null && Number.isFinite(window2.startsAt) && window2.startsAt < end ? window2.startsAt : null;
  const derived = exactStart === null ? deriveWindowStart(window2.kind, end) : { startsAt: exactStart, startsAtApproximate: window2.startsAtApproximate === true };
  const period = derived.startsAt === null ? null : formatPeriodRange(derived.startsAt, end, now);
  const notes = [];
  if (derived.startsAtApproximate) {
    notes.push("\u5468\u671F\u8D77\u70B9\u662F\u63A8\u7B97\u503C\uFF1A\u4F9B\u5E94\u5546\u672A\u4E0B\u53D1\u6708\u5EA6\u5468\u671F\u8D77\u70B9\uFF0C\u6309\u300C\u91CD\u7F6E\u65F6\u523B\u5F80\u524D\u4E00\u4E2A\u6708\u300D\u5F97\u51FA\uFF0C\u53EF\u80FD\u6709 1 \u5929\u5DE6\u53F3\u504F\u5DEE\uFF1B\u7EC8\u70B9\u662F\u4F9B\u5E94\u5546\u4E0B\u53D1\u7684\u91CD\u7F6E\u65F6\u95F4\u3002");
  }
  if (info.derived) {
    notes.push("\u7EC8\u70B9\u7531\u4F9B\u5E94\u5546\u7ED9\u51FA\u7684\u5269\u4F59\u79D2\u6570\u6362\u7B97\uFF08\u53D6\u6570\u65F6\u95F4 + \u5269\u4F59\u79D2\u6570\uFF09\uFF0C\u4E0D\u662F\u4F9B\u5E94\u5546\u4E0B\u53D1\u7684\u7EDD\u5BF9\u65F6\u95F4\u3002");
  }
  return {
    state: info.state,
    period,
    end: info.clock,
    remaining: info.remaining,
    approximate: derived.startsAtApproximate,
    title: notes.length === 0 ? null : notes.join(" ")
  };
}
function windowExhausted(window2) {
  if (window2.awaitingUpdate) return false;
  if (window2.status === "rate-limited") return true;
  if (window2.percentRemaining !== null && window2.percentRemaining <= 0) return true;
  if (window2.remainingAmount !== null && window2.remainingAmount <= 0) return true;
  return false;
}
var WINDOW_RANK = { rolling: 1, daily: 2, weekly: 3, monthly: 4 };
function windowKindRank(kind) {
  return WINDOW_RANK[kind];
}
function windowQuotaName(window2) {
  const label = window2.label;
  if (label.includes("5 \u5C0F\u65F6")) return "5 \u5C0F\u65F6";
  if (label.includes("\u5468")) return "\u5468";
  if (label.includes("\u6708")) return "\u6708";
  if (label.includes("\u65E5")) return "\u6BCF\u65E5";
  return label;
}
function quotaBlock(windows) {
  let blocking = null;
  for (const window2 of windows) {
    if (!windowExhausted(window2)) continue;
    if (blocking === null || WINDOW_RANK[window2.kind] > WINDOW_RANK[blocking.kind]) blocking = window2;
  }
  if (blocking === null) return null;
  const name2 = windowQuotaName(blocking);
  return { window: blocking, name: name2, text: `${name2}\u989D\u5EA6\u5DF2\u7528\u5B8C`, long: WINDOW_RANK[blocking.kind] >= WINDOW_RANK.weekly };
}
function cardQuotaVerdict(windows, exhaustion, cardMode) {
  const block = cardMode === "api" ? null : quotaBlock(windows);
  if (exhaustion !== null && exhaustion !== void 0 && exhaustion.exhausted === true) {
    const where = exhaustion.detail === null ? "" : `\uFF08\u5B9E\u6D4B\u6A21\u578B ${exhaustion.detail}\uFF09`;
    return {
      name: null,
      text: "\u989D\u5EA6\u5DF2\u7528\u5B8C",
      // 实测 = 上游真的不让调了。不论哪个周期耗尽，此刻整条通道都不可用。
      whole: true,
      source: exhaustion.source,
      title: `\u5B9E\u6D4B\u786E\u8BA4\u65E0\u6CD5\u8C03\u7528${where}\uFF1A\u4E0A\u6E38\u62D2\u7EDD\u4E86\u6700\u5C0F\u6D4B\u8BD5\u8BF7\u6C42\uFF08\u989D\u5EA6\u8017\u5C3D\uFF09\u3002\u8FD9\u4E2A\u7ED3\u8BBA\u6765\u81EA\u771F\u5B9E\u8C03\u7528\uFF0C\u4E0D\u662F\u4ECE\u989D\u5EA6\u767E\u5206\u6BD4\u63A8\u7B97\u7684\u2014\u2014\u6709\u4E9B\u4F9B\u5E94\u5546\u7684\u989D\u5EA6\u63A5\u53E3\u4E0D\u7ED9\u4E0A\u9650\uFF0C\u8BFB\u6570\u4F1A\u4E00\u76F4\u663E\u793A\u300C\u8FD8\u5269\u4E00\u70B9\u300D\u3002`
    };
  }
  if (block === null) return null;
  return { name: block.name, text: block.text, whole: block.long, source: "reading", title: null };
}
function billingCycleInfo(cycle, now) {
  const period = formatPeriodRange(cycle.start, cycle.end, now);
  const expired = cycle.end <= now;
  const remaining = expired ? null : formatRemaining(cycle.end - now);
  const label = cycle.label;
  const cancelAtPeriodEnd = cycle.cancelAtPeriodEnd ?? null;
  const renewal = cancelAtPeriodEnd === true ? "\uFF0C\u5230\u671F\u4E0D\u7EED\uFF08\u4E4B\u540E\u4E0D\u80FD\u518D\u8C03\u7528\uFF09" : cancelAtPeriodEnd === false ? "\uFF0C\u5230\u671F\u81EA\u52A8\u7EED\u8D39" : "";
  return {
    period,
    remaining,
    expired,
    label,
    cancelAtPeriodEnd,
    title: `${label ?? "\u5957\u9910"}\u8BA1\u8D39\u5468\u671F\uFF08\u4F9B\u5E94\u5546\u4E0B\u53D1\uFF09\uFF1A${period}${remaining === null ? "\uFF0C\u5DF2\u5230\u671F" : `\uFF0C\u5269 ${remaining}`}${renewal}`
  };
}

// src/client/AccountCards.tsx
var import_react = require("react");
var import_jsx_runtime = require("react/jsx-runtime");
var SUBSCRIPTION_CLASS = "szgtr-acct-sub";
var API_CLASS = "szgtr-acct-api";
var STATUS_TEXT = {
  pending: { label: "\u52A0\u8F7D\u4E2D", hint: "\u6B63\u5728\u67E5\u8BE2\u4F9B\u5E94\u5546\u63A5\u53E3" },
  live: { label: "\u5DF2\u66F4\u65B0", hint: "" },
  stale: { label: "\u4E0A\u6B21\u6570\u636E", hint: "\u6700\u8FD1\u4E00\u6B21\u5237\u65B0\u5931\u8D25\uFF0C\u4E0B\u9762\u4FDD\u7559\u7684\u662F\u4E0A\u4E00\u6B21\u6210\u529F\u53D6\u5230\u7684\u503C" },
  unconfigured: { label: "\u672A\u914D\u7F6E", hint: "\u5C1A\u672A\u914D\u7F6E\u67E5\u8BE2\u51ED\u636E" },
  unsupported: { label: "\u6682\u4E0D\u652F\u6301", hint: "\u8BE5\u8D26\u6237\u6CA1\u6709\u53EF\u7528\u7684\u67E5\u8BE2\u63A5\u53E3" },
  forbidden: { label: "\u65E0\u67E5\u8BE2\u6743\u9650", hint: "\u5F53\u524D\u51ED\u636E\u6CA1\u6709\u67E5\u8BE2\u6743\u9650" },
  throttled: { label: "\u88AB\u9650\u6D41", hint: "\u4F9B\u5E94\u5546\u9650\u6D41\uFF0C\u8BF7\u7A0D\u540E\u5237\u65B0" },
  error: { label: "\u67E5\u8BE2\u5931\u8D25", hint: "\u67E5\u8BE2\u5931\u8D25" }
};
var MODE_TEXT = {
  subscription: "\u8BA2\u9605\u989D\u5EA6",
  api: "API \u4F59\u989D",
  mixed: "\u8BA2\u9605 + API"
};
function currencySymbol(currency) {
  if (currency === "CNY") return "\xA5";
  if (currency === "USD") return "$";
  return "";
}
function formatAmount(value, currency) {
  if (!Number.isFinite(value)) return "\u2014";
  const abs = Math.abs(value);
  const symbol = currencySymbol(currency);
  if (value !== 0 && abs < 1e-6) return `${symbol} < 0.000001`;
  const decimals = value === 0 || abs >= 1 ? 2 : abs >= 0.01 ? 3 : abs >= 1e-4 ? 5 : 6;
  const text = `${symbol} ${value.toFixed(decimals)}`.trim();
  return symbol.length > 0 ? text : `${text} ${currency}`;
}
function currencyTag(currency) {
  if (currency === "CNY") return "CNY";
  if (currency === "USD") return "USD";
  return currency;
}
function groupThousands(text) {
  const dot = text.indexOf(".");
  const integer = dot < 0 ? text : text.slice(0, dot);
  const rest = dot < 0 ? "" : text.slice(dot);
  return `${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${rest}`;
}
function formatQuota(value, unit) {
  if (!Number.isFinite(value)) return "\u2014";
  if (unit === "CNY" || unit === "USD") return formatAmount(value, unit);
  const abs = Math.abs(value);
  let text;
  if (value === 0) text = "0";
  else if (abs >= 100) text = value.toFixed(1);
  else if (abs >= 1) text = value.toFixed(2);
  else if (abs >= 0.01) text = value.toFixed(3);
  else if (abs >= 1e-4) text = value.toFixed(5);
  else text = value.toFixed(6);
  if (text.includes(".")) text = text.replace(/\.?0+$/u, "");
  const grouped = groupThousands(text);
  return unit === null || unit.length === 0 ? grouped : `${grouped} ${unit}`;
}
function amountText(window2) {
  const unit = window2.unit;
  if (window2.usedAmount !== null && window2.totalAmount !== null) {
    return `\u5DF2\u7528 ${formatQuota(window2.usedAmount, unit)} / ${formatQuota(window2.totalAmount, unit)}`;
  }
  if (window2.remainingAmount !== null) return `\u5269\u4F59 ${formatQuota(window2.remainingAmount, unit)}`;
  if (window2.usedAmount !== null) return `\u5DF2\u7528 ${formatQuota(window2.usedAmount, unit)}`;
  if (window2.percentUsed !== null) return `\u5DF2\u7528 ${window2.percentUsed}%`;
  return null;
}
function windowTone(window2, thresholds) {
  if (window2.awaitingUpdate) return { tone: "warn", text: "\u7B49\u5F85\u4F9B\u5E94\u5546\u66F4\u65B0" };
  if (windowExhausted(window2)) return { tone: "exhausted", text: "" };
  const remaining = window2.percentRemaining;
  if (remaining === null) return { tone: "ok", text: "" };
  if (remaining <= thresholds.critical) return { tone: "critical", text: `\u5269\u4F59\u4E0D\u8DB3 ${thresholds.critical}%` };
  if (remaining <= thresholds.warn) return { tone: "warn", text: `\u5269\u4F59\u4E0D\u8DB3 ${thresholds.warn}%` };
  return { tone: "ok", text: "" };
}
function WindowRow({ window: window2, thresholds, now, fetchedAt, periodPrefix, unusable }) {
  const { tone, text } = windowTone(window2, thresholds);
  const remaining = window2.percentRemaining;
  const exhausted = tone === "exhausted";
  const amount = amountText(window2);
  const cycle = windowCycleInfo(window2, now, fetchedAt);
  const unusableWhy = unusable === void 0 ? "" : unusable.length === 0 ? "\u8D26\u6237\u989D\u5EA6\u5DF2\u7528\u5B8C\uFF0C\u672C\u5468\u671F\u4F59\u91CF\u5728\u91CD\u7F6E\u524D\u7528\u4E0D\u4E0A" : `${unusable}\u989D\u5EA6\u5DF2\u7528\u5B8C\uFF0C\u5B83\u662F\u6574\u5468\u671F\u7684\u603B\u91CF\u4E0A\u9650\u2014\u2014\u672C\u5468\u671F\u4F59\u91CF\u5728\u91CD\u7F6E\u524D\u7528\u4E0D\u4E0A`;
  const unusableShort = unusable === void 0 ? "" : unusable.length === 0 ? "\u8D26\u6237\u989D\u5EA6\u5DF2\u7528\u5B8C" : `\u56E0\u4E3A${unusable}\u989D\u5EA6\u5DF2\u7528\u5B8C`;
  const label = `${window2.label} \u5269\u4F59 ${remaining === null ? "\u2014" : `${remaining}%`}${amount === null ? "" : ` \xB7 ${amount}`}${text.length > 0 ? ` \xB7 ${text}` : ""}${unusable === void 0 ? "" : ` \xB7 \u8BE5\u989D\u5EA6\u7528\u4E0D\u4E0A`}${cycle.period === null ? "" : ` \xB7 ${periodPrefix} ${cycle.approximate ? "\u7EA6 " : ""}${cycle.period}`}${cycle.remaining === null ? "" : ` \xB7 \u5269 ${cycle.remaining}`}`;
  const className = [
    "szgtr-window",
    exhausted ? "szgtr-window-spent" : "",
    // 被更长的用尽周期卡住：整行压暗（余量是死额度），但数字照旧如实显示。
    unusable === void 0 ? "" : "szgtr-window-unusable"
  ].filter((part) => part.length > 0).join(" ");
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-window-head", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-name", children: window2.label }),
      exhausted && remaining === null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-value szgtr-window-exhausted", children: "\u5DF2\u7528\u5B8C" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: `szgtr-window-value szgtr-window-${unusable === void 0 ? tone : "ok"}`, children: remaining === null ? "\u2014" : `\u5269\u4F59 ${remaining}%` }),
      exhausted && remaining !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-pill-spent", children: "\u5DF2\u7528\u5B8C" }) : null,
      unusable !== void 0 && !exhausted ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-pill-unusable", title: unusableWhy, children: "\u7528\u4E0D\u4E0A" }) : null
    ] }),
    remaining === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "div",
      {
        className: `szgtr-bar szgtr-bar-${exhausted ? "exhausted" : unusable === void 0 ? tone : "unusable"}`,
        role: "progressbar",
        "aria-label": label,
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": remaining,
        children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("i", { style: { width: `${exhausted ? 0 : Math.max(remaining === 0 ? 0 : 2, remaining)}%` } })
      }
    ),
    cycle.period === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-window-period", title: cycle.title ?? void 0, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: periodPrefix }),
      cycle.approximate ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-period-approx", title: cycle.title ?? void 0, children: "\u7EA6" }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: cycle.period })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-window-foot", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: amount ?? "\u2014" }),
      text.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: `szgtr-window-note szgtr-window-${tone}`, children: text }) : null,
      unusable !== void 0 && !exhausted ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-cycle", title: unusableWhy, children: unusableShort }) : null,
      cycle.state === "overdue" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-cycle", children: "\u5DF2\u8FC7\u91CD\u7F6E\u65F6\u95F4 \xB7 \u7B49\u5F85\u5237\u65B0" }) : cycle.remaining === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-window-cycle", children: [
        "\u5269 ",
        cycle.remaining
      ] })
    ] })
  ] });
}
function BillingCycleRow({ cycle, now }) {
  const info = billingCycleInfo(cycle, now);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-billing", title: info.title, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-acct-billing-label", children: "\u8BA1\u8D39\u5468\u671F" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-acct-billing-range", children: info.period }),
    info.expired ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-critical", children: "\u5DF2\u5230\u671F" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-acct-billing-remain", children: [
      "\u5269 ",
      info.remaining
    ] }),
    info.cancelAtPeriodEnd === true ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-acct-billing-cancel", title: "\u8BE5\u8BA2\u9605\u5DF2\u6392\u5B9A\u5230\u671F\u4E0D\u7EED\uFF1A\u5230\u671F\u540E\u8FD9\u6761\u901A\u9053\u5F7B\u5E95\u4E0D\u80FD\u8C03\u7528\uFF0C\u989D\u5EA6\u4E0D\u4F1A\u50CF\u5468\u7A97\u53E3\u90A3\u6837\u91CD\u7F6E", children: "\u5230\u671F\u4E0D\u7EED" }) : null,
    info.label === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-muted", children: [
      "\xB7 ",
      info.label
    ] })
  ] });
}
var CYCLE_RANK = { rolling: 0, daily: 1, weekly: 2, monthly: 3 };
var CYCLE_SHORT = {
  rolling: "5 \u5C0F\u65F6\u7A97",
  daily: "\u6BCF\u65E5",
  weekly: "\u6BCF\u5468",
  monthly: "\u6BCF\u6708"
};
function cardCycleBadge(card, now, spoiled) {
  if (card.mode === "api") return null;
  if (card.billingCycle !== null) {
    const billing = billingCycleInfo(card.billingCycle, now);
    const renewal = billing.cancelAtPeriodEnd === true ? "\uFF08\u4E0D\u7EED\uFF09" : "";
    return billing.expired ? { text: `\u5957\u9910\u5DF2\u5230\u671F${renewal}`, title: billing.title } : { text: `\u5957\u9910\u5269 ${billing.remaining}${renewal}`, title: billing.title };
  }
  const ranked = [...card.windows].sort((left, right) => CYCLE_RANK[right.kind] - CYCLE_RANK[left.kind]);
  for (const window2 of ranked) {
    const cycle = windowCycleInfo(window2, now, card.fetchedAt);
    if (cycle.state === "future" && cycle.remaining !== null) {
      const period = cycle.period === null ? "" : `\uFF08${cycle.approximate ? "\u7EA6 " : ""}${cycle.period}\uFF09`;
      return {
        text: spoiled ? `${CYCLE_SHORT[window2.kind]} ${cycle.remaining}\u540E\u91CD\u7F6E` : `${CYCLE_SHORT[window2.kind]}\u5269 ${cycle.remaining}`,
        title: `${window2.label}${period} \xB7 \u8FD9\u662F\u8BE5\u989D\u5EA6\u7A97\u53E3\u7684\u5269\u4F59\u65F6\u95F4\uFF08\u591A\u4E45\u540E\u91CD\u7F6E\uFF09\uFF0C\u4E0D\u662F\u5957\u9910\u8D26\u5355\u5468\u671F\uFF0C\u4E5F\u4E0D\u662F\u5269\u4F59\u989D\u5EA6`
      };
    }
    if (cycle.state === "awaiting" || cycle.state === "overdue") {
      return {
        text: "\u7B49\u5F85\u66F4\u65B0",
        title: `${window2.label}\u5468\u671F\u5DF2\u5230\u91CD\u7F6E\u65F6\u95F4\uFF0C\u4F9B\u5E94\u5546\u5C1A\u672A\u4E0B\u53D1\u65B0\u6570\u636E\uFF1B\u5361\u7247\u4FDD\u7559\u4E0A\u6B21\u8BFB\u6570\uFF0C\u4E0D\u81EA\u884C\u6062\u590D\u6EE1\u989D`
      };
    }
  }
  return null;
}
function BalanceRow({ balance }) {
  const detail = [];
  if (balance.toppedUp !== null) detail.push({ label: "\u5145\u503C\u4F59\u989D", value: formatAmount(balance.toppedUp, balance.currency) });
  if (balance.granted !== null) detail.push({ label: "\u8D60\u9001\u4F59\u989D", value: formatAmount(balance.granted, balance.currency) });
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-balance", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-balance-main", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-balance-value", children: balance.available === null ? "\u2014" : formatAmount(balance.available, balance.currency) }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-balance-currency", children: currencyTag(balance.currency) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-balance-label", children: [
      "\u53EF\u7528\u4F59\u989D",
      balance.negative ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-critical", children: " \xB7 \u4F59\u989D\u4E3A\u8D1F\uFF08\u6B20\u8D39\uFF09" }) : null,
      balance.usable === false && !balance.negative ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-window-critical", children: " \xB7 \u4F59\u989D\u4E0D\u8DB3\uFF0C\u65E0\u6CD5\u8C03\u7528" }) : null
    ] }),
    detail.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-balance-detail", children: detail.map((item) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
      item.label,
      " ",
      item.value
    ] }, item.label)) }) : null,
    balance.keyLimitRemaining !== null || balance.keyLimit !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-balance-keylimit", children: [
      "Key \u9650\u989D\uFF1A\u5269\u4F59 ",
      balance.keyLimitRemaining === null ? "\u2014" : formatAmount(balance.keyLimitRemaining, balance.currency),
      balance.keyLimit === null ? "" : ` / \u603B\u989D ${formatAmount(balance.keyLimit, balance.currency)}`,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-muted", children: "\uFF08Key \u9650\u989D \u2260 \u8D26\u6237\u4F59\u989D\uFF09" })
    ] }) : null
  ] });
}
function CredentialHint({ card }) {
  if (card.recordKey !== null) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-hint", children: [
      "\u4EE4\u724C\u6765\u81EA\u6388\u6743\u8BB0\u5F55 ",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: card.recordKey }),
      "\uFF1A\u5B8C\u6210\u8BE5\u4F9B\u5E94\u5546\u7684\u767B\u5F55\u540E\u81EA\u52A8\u751F\u6548\uFF0C\u65E0\u9700\u624B\u52A8\u586B\u5199 Key\u3002"
    ] });
  }
  const names = [...card.credentialRefs, ...card.secretRefs];
  if (names.length === 0) return null;
  if (card.secretRefs.length > 0) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-hint", children: [
      "\u8BE5\u8D26\u6237\u9700\u8981\u6210\u5BF9\u7684\u4E24\u4E2A\u51ED\u636E\uFF1A",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: [...card.credentialRefs, ...card.secretRefs].join(" \u4E0E ") }),
      "\uFF08\u5728\u8BBE\u7F6E \u2192 \u6A21\u578B\u4E0E\u5BC6\u94A5\u91CC\u586B\u5199\uFF0C\u7F3A\u4E00\u4E2A\u5C31\u65E0\u6CD5\u67E5\u8BE2\uFF09"
    ] });
  }
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-hint", children: [
    "\u914D\u7F6E\u51ED\u636E\uFF1A",
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: card.credentialRefs.join(" \u6216 ") }),
    "\uFF08\u5728\u8BBE\u7F6E \u2192 \u6A21\u578B\u4E0E\u5BC6\u94A5\u91CC\u586B\u5199\uFF09"
  ] });
}
function CardToolbar({ card, manage }) {
  const [draft, setDraft] = (0, import_react.useState)(null);
  const locked = card.pinned;
  const lockedHint = locked ? "\u8BE5\u5361\u7247\u7684\u540D\u79F0\u4E0E\u7C7B\u578B\u7531 accounts.json \u5B9A\uFF1A\u8981\u6539\u8BF7\u6539\u90A3\u4EFD\u914D\u7F6E\uFF08\u5728\u8FD9\u91CC\u6539\u4E86\u4E5F\u4E0D\u4F1A\u751F\u6548\uFF09" : "";
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-tools", role: "toolbar", "aria-label": `${card.name} \u7684\u5361\u7247\u64CD\u4F5C`, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        className: "szgtr-acct-drag",
        draggable: true,
        onDragStart: (event) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", card.id);
          manage.onDragStart();
        },
        onDragEnd: manage.onDragEnd,
        "aria-label": `\u62D6\u52A8 ${card.name} \u8C03\u6574\u987A\u5E8F\uFF08\u4E5F\u53EF\u7528\u65C1\u8FB9\u7684\u4E0A\u4E0B\u6309\u94AE\uFF09`,
        title: "\u62D6\u52A8\u6392\u5E8F\uFF08\u952E\u76D8\u53EF\u7528 \u2191 \u2193\uFF09",
        children: "\u283F"
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        className: "szgtr-tool",
        onClick: () => {
          manage.onMove(-1);
        },
        disabled: manage.first || manage.busy,
        "aria-label": `\u4E0A\u79FB ${card.name}`,
        title: manage.first ? "\u5DF2\u7ECF\u662F\u7B2C\u4E00\u5F20" : "\u4E0A\u79FB",
        children: "\u2191"
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        className: "szgtr-tool",
        onClick: () => {
          manage.onMove(1);
        },
        disabled: manage.last || manage.busy,
        "aria-label": `\u4E0B\u79FB ${card.name}`,
        title: manage.last ? "\u5DF2\u7ECF\u662F\u6700\u540E\u4E00\u5F20" : "\u4E0B\u79FB",
        children: "\u2193"
      }
    ),
    draft === null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        className: "szgtr-tool",
        onClick: () => {
          setDraft(card.name);
        },
        disabled: locked || manage.busy,
        "aria-label": `\u91CD\u547D\u540D ${card.name}`,
        title: locked ? lockedHint : "\u91CD\u547D\u540D\uFF08\u56DE\u8F66\u4FDD\u5B58\uFF0CEsc \u53D6\u6D88\uFF09",
        children: "\u270E \u6539\u540D"
      }
    ) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "input",
      {
        className: "szgtr-tool-input",
        value: draft,
        autoFocus: true,
        "aria-label": `${card.name} \u7684\u65B0\u540D\u79F0`,
        onChange: (event) => {
          setDraft(event.target.value);
        },
        onKeyDown: (event) => {
          if (event.key === "Enter") {
            const next = draft.trim();
            setDraft(null);
            if (next.length > 0 && next !== card.name) manage.onRename(next);
          } else if (event.key === "Escape") {
            setDraft(null);
          }
        },
        onBlur: () => {
          setDraft(null);
        }
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
      "select",
      {
        className: "szgtr-tool",
        value: card.mode,
        disabled: locked || manage.busy,
        "aria-label": `${card.name} \u7684\u5361\u7247\u7C7B\u578B`,
        title: locked ? lockedHint : "\u6539\u5361\u7247\u7C7B\u578B\uFF08\u53EA\u5F71\u54CD\u5F52\u5230\u54EA\u4E2A\u5206\u7EC4\u4E0E\u6807\u7B7E\uFF0C\u4E0D\u6539\u53D8\u6570\u636E\u53E3\u5F84\uFF09",
        onChange: (event) => {
          manage.onRetype(event.target.value);
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "subscription", children: MODE_TEXT.subscription }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "api", children: MODE_TEXT.api }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "mixed", children: MODE_TEXT.mixed })
        ]
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        className: "szgtr-tool szgtr-tool-danger",
        onClick: manage.onHide,
        disabled: manage.busy,
        "aria-label": `\u5220\u9664 ${card.name}`,
        title: "\u4ECE\u62A5\u8868\u91CC\u5220\u9664\uFF08\u53EF\u5728\u300C\u5DF2\u5220\u9664\u300D\u91CC\u6062\u590D\uFF09",
        children: "\u2715 \u5220\u9664"
      }
    ),
    card.source === "custom" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
      "button",
      {
        type: "button",
        className: "szgtr-tool",
        onClick: manage.onRemove,
        disabled: manage.busy,
        "aria-label": `\u5F7B\u5E95\u5220\u9664 ${card.name}`,
        title: "\u4ECE\u5E03\u5C40\u6587\u4EF6\u91CC\u5F7B\u5E95\u79FB\u9664\uFF08\u4E0D\u53EF\u6062\u590D\uFF09",
        children: "\u5F7B\u5E95\u5220\u9664"
      }
    ) : null
  ] });
}
function cardSpentState(card) {
  const windows = card.mode === "api" ? [] : card.windows;
  return {
    verdict: cardQuotaVerdict(card.windows, card.exhaustion, card.mode),
    block: card.mode === "api" ? null : quotaBlock(card.windows),
    spent: windows.filter((window2) => windowExhausted(window2))
  };
}
function cardSpentBadge(verdict, spent, now, fetchedAt) {
  if (verdict === null) return null;
  const detail = spent.map((window2) => {
    const cycle = windowCycleInfo(window2, now, fetchedAt);
    const when = cycle.remaining === null ? cycle.state === "overdue" ? "\u5DF2\u8FC7\u91CD\u7F6E\u65F6\u95F4\uFF0C\u7B49\u5F85\u5237\u65B0" : "\u91CD\u7F6E\u65F6\u95F4\u672A\u77E5" : `\u5269 ${cycle.remaining}\u540E\u91CD\u7F6E`;
    return `${windowQuotaName(window2)}\uFF1A${when}`;
  }).join("\uFF1B");
  if (verdict.source === "probe" || verdict.source === "reported") {
    return {
      text: verdict.text,
      title: verdict.title ?? verdict.text
    };
  }
  if (!verdict.whole) {
    return {
      text: verdict.text,
      title: `${verdict.text}\uFF08${detail}\uFF09\u3002\u8FD9\u662F\u77ED\u5468\u671F\u989D\u5EA6\uFF0C\u91CD\u7F6E\u540E\u81EA\u52A8\u6062\u590D\uFF1B\u6708 / \u5468\u989D\u5EA6\u82E5\u4ECD\u6709\u4F59\u91CF\uFF0C\u8FD9\u6B21\u7684"\u7528\u4E0D\u5B8C"\u53EA\u662F\u6682\u65F6\u7684\u3002`
    };
  }
  return {
    text: verdict.text,
    // 长周期用尽 = 整卡不可用：必须写清「其它周期的余量也用不上」，否则用户会盯着
    // 「5 小时还剩 94%」以为还能调，反复重试才发现在被上游拒绝。
    title: `${verdict.text}\uFF1A${verdict.name ?? ""}\u989D\u5EA6\u662F\u6574\u5468\u671F\u7684\u603B\u91CF\u4E0A\u9650\uFF0C\u7528\u5B8C\u4E4B\u540E\u540C\u671F\u7684\u5176\u5B83\u989D\u5EA6\u5373\u4F7F\u6709\u4F59\u91CF\u4E5F\u65E0\u6CD5\u8C03\u7528\uFF08${detail}\uFF09\u3002\u672C\u673A\u7528\u91CF\u662F\u4F30\u7B97\uFF0C\u6700\u7EC8\u4EE5\u4F9B\u5E94\u5546\u8D26\u5355\u4E3A\u51C6\u3002`
  };
}
function AccountCardView({ card, now, refreshing, manage }) {
  const subscription = card.mode !== "api";
  const status = STATUS_TEXT[card.status];
  const hasData = card.windows.length > 0 || card.balances.length > 0 || card.billingCycle !== null;
  const spent = cardSpentState(card);
  const spentBadge = cardSpentBadge(spent.verdict, spent.spent, now, card.fetchedAt);
  const cycle = cardCycleBadge(card, now, spent.verdict !== null);
  const className = [
    "szgtr-acct",
    subscription ? SUBSCRIPTION_CLASS : API_CLASS,
    card.status === "stale" ? "szgtr-acct-stale" : "",
    // 卡片本体**不因「已用完」改配色**（2026-11-03 用户口径）：额度用尽只由头部徽标与
    // 各周期的标签/斜纹表达。整卡转红会把「这张卡是什么类型」（紫=订阅/蓝=API）这条
    // 稳定信息盖掉，一屏多张卡时反而更难扫——配色是身份，标签才是状态。
    manage === null ? "" : "szgtr-acct-managed",
    manage?.dragging === true ? "szgtr-acct-dragging" : "",
    manage?.dropping === true ? "szgtr-acct-dropping" : ""
  ].filter((part) => part.length > 0).join(" ");
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
    "article",
    {
      className,
      "aria-label": `${card.name} ${subscription ? "\u8BA2\u9605\u989D\u5EA6" : "API \u4F59\u989D"}`,
      onDragOver: manage === null ? void 0 : (event) => {
        if (manage.dragging) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        manage.onDragOver();
      },
      onDrop: manage === null ? void 0 : (event) => {
        event.preventDefault();
        manage.onDrop();
      },
      children: [
        manage === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(CardToolbar, { card, manage }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", { className: "szgtr-acct-head", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-title", children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-acct-name", children: card.name }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: `szgtr-acct-mode ${subscription ? "szgtr-acct-mode-sub" : "szgtr-acct-mode-api"}`, children: card.mode === "mixed" ? "\u8BA2\u9605 + API" : subscription ? "\u8BA2\u9605" : "API" }),
            card.pinned ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-badge", title: "\u7531 accounts.json \u5B9A\u540D\uFF0C\u754C\u9762\u4E0D\u80FD\u6539\u540D/\u6362\u7C7B\u578B", children: "\u914D\u7F6E" }) : null,
            card.source === "custom" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-badge szgtr-badge-custom", title: "\u5728\u672C\u9875\u65B0\u589E\u7684\u81EA\u5B9A\u4E49\u5361\u7247", children: "\u81EA\u5EFA" }) : null
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-head-right", children: [
            spentBadge === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "span",
              {
                className: `szgtr-acct-spent-badge${spent.verdict?.whole === true ? " szgtr-acct-spent-badge-all" : ""}`,
                title: spentBadge.title,
                children: spentBadge.text
              }
            ),
            cycle === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-acct-cycle", title: cycle.title, children: cycle.text }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "span",
              {
                className: `szgtr-acct-status szgtr-acct-status-${card.status}`,
                title: card.fetchedAt === null ? "\u8FD8\u6CA1\u6709\u6210\u529F\u53D6\u8FC7\u6570" : `\u53D6\u6570\u4E8E ${formatDateTime(card.fetchedAt)}\uFF08${formatAgo(card.fetchedAt, now)}\uFF09`,
                children: refreshing ? "\u5237\u65B0\u4E2D\u2026" : status.label
              }
            ),
            card.consoleUrl !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("a", { className: "szgtr-acct-console", href: card.consoleUrl, target: "_blank", rel: "noreferrer noopener", children: "\u63A7\u5236\u53F0 \u2197" }) : null
          ] })
        ] }),
        card.status === "pending" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-skeleton", "aria-busy": "true", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-skeleton-line" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-skeleton-line szgtr-skeleton-short" })
        ] }) : null,
        card.status === "unconfigured" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-body", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-acct-note", children: card.message ?? status.hint }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(CredentialHint, { card })
        ] }) : null,
        card.status === "unsupported" || card.status === "forbidden" || card.status === "throttled" || card.status === "error" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-body", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: `szgtr-acct-note${card.status === "error" || card.status === "forbidden" ? " szgtr-warn-text" : ""}`, children: card.message ?? status.hint }),
          card.status === "unsupported" && card.note !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-hint", children: card.note }) : null
        ] }) : null,
        hasData ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-body", children: [
          card.status === "stale" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-stale-badge", role: "status", children: [
            "\u4E0A\u6B21\u6570\u636E \xB7 ",
            card.message ?? "\u6700\u8FD1\u4E00\u6B21\u5237\u65B0\u5931\u8D25"
          ] }) : null,
          subscription && card.billingCycle !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(BillingCycleRow, { cycle: card.billingCycle, now }) : null,
          card.windows.map((window2) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            WindowRow,
            {
              window: window2,
              thresholds: card.thresholds,
              now,
              fetchedAt: card.fetchedAt,
              periodPrefix: card.billingCycle === null ? "\u672C\u5468\u671F" : "\u989D\u5EA6\u7A97\u53E3",
              unusable: spent.verdict?.source === "probe" && spent.verdict.whole ? windowExhausted(window2) ? void 0 : "" : spent.block !== null && window2 !== spent.block.window && !windowExhausted(window2) && windowKindRank(window2.kind) < windowKindRank(spent.block.window.kind) ? spent.block.name : void 0
            },
            window2.kind
          )),
          card.balances.map((balance) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(BalanceRow, { balance }, balance.currency)),
          card.note !== null && card.note.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-acct-note szgtr-acct-note-muted", children: card.note }) : null
        ] }) : null,
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("footer", { className: "szgtr-acct-foot", children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-muted", children: [
            card.fetchedAt === null ? card.status === "pending" ? "\u5C1A\u672A\u53D6\u5230\u6570\u636E" : "\u65E0\u6570\u636E" : `\u66F4\u65B0\u4E8E ${formatDateTime(card.fetchedAt)}\uFF08${formatAgo(card.fetchedAt, now)}\uFF09`,
            card.tookMs === null ? "" : ` \xB7 \u8017\u65F6 ${card.tookMs}ms`
          ] }),
          card.channels.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-muted", title: card.channelLabels.join(" / "), children: [
            card.channels.length,
            " \u6761\u901A\u9053"
          ] }) : null
        ] })
      ]
    }
  );
}
function CandidateRow({ candidate, busy, onAdd, onRestore }) {
  const [mode, setMode] = (0, import_react.useState)(candidate.mode);
  const tag = candidate.kind === "locked" ? "\u914D\u7F6E\u505C\u7528" : candidate.kind === "hidden" ? "\u5DF2\u5220\u9664" : "\u53EF\u6DFB\u52A0";
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-candidate", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-candidate-main", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-candidate-title", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-candidate-name", children: candidate.name }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: `szgtr-badge szgtr-badge-${candidate.kind}`, children: tag }),
        candidate.queryable ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-badge", title: "\u6CA1\u6709\u53EF\u7528\u7684\u67E5\u8BE2\u63A5\u53E3\uFF1A\u5361\u7247\u53EA\u4F1A\u663E\u793A\u540D\u79F0\u4E0E\u63A7\u5236\u53F0\u5165\u53E3", children: "\u53EA\u80FD\u5C55\u793A" }),
        candidate.relatedId !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-badge", title: `\u4E0E\u5DF2\u663E\u793A\u7684\u5361\u7247\u300C${candidate.relatedId}\u300D\u540C\u65CF`, children: "\u540C\u65CF" }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-candidate-meta", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: candidate.channels.join(" / ") || candidate.id }),
        candidate.credentialRefs.length + candidate.secretRefs.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
          "\xB7 \u51ED\u636E ",
          [...candidate.credentialRefs, ...candidate.secretRefs].join(" + ")
        ] }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-candidate-reason", children: candidate.reason })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-candidate-actions", children: [
      candidate.kind === "provider" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
        "select",
        {
          className: "szgtr-tool",
          value: mode,
          disabled: busy,
          "aria-label": `${candidate.name} \u7684\u5361\u7247\u7C7B\u578B`,
          onChange: (event) => {
            setMode(event.target.value);
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "subscription", children: MODE_TEXT.subscription }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "api", children: MODE_TEXT.api }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "mixed", children: MODE_TEXT.mixed })
          ]
        }
      ) : null,
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: "szgtr-btn szgtr-btn-small",
          disabled: !candidate.addable || busy,
          title: candidate.addable ? void 0 : "\u8BE5\u9879\u5728 accounts.json \u91CC\u88AB\u505C\u7528\uFF1A\u754C\u9762\u4E0D\u8D8A\u6743\u6539\u90A3\u4EFD\u914D\u7F6E",
          onClick: () => {
            if (candidate.kind === "provider") onAdd(candidate, mode);
            else onRestore(candidate);
          },
          children: candidate.kind === "provider" ? "\uFF0B \u6DFB\u52A0" : candidate.addable ? "\u6062\u590D" : "\u4E0D\u53EF\u6062\u590D"
        }
      )
    ] })
  ] });
}
function ManualAddForm({ adapters, busy, onAdd }) {
  const [id, setId] = (0, import_react.useState)("");
  const [name2, setName] = (0, import_react.useState)("");
  const [mode, setMode] = (0, import_react.useState)("subscription");
  const [adapter, setAdapter] = (0, import_react.useState)("none");
  const [credential, setCredential] = (0, import_react.useState)("");
  const [consoleUrl, setConsoleUrl] = (0, import_react.useState)("");
  const route = id.trim();
  const submit = () => {
    if (route.length === 0) return;
    const refs = credential.split(/[\s,;，；]+/u).map((item) => item.trim()).filter((item) => item.length > 0);
    onAdd({
      id: route,
      name: name2.trim().length > 0 ? name2.trim() : route,
      mode,
      adapter,
      channels: [route],
      credentialRefs: refs,
      consoleUrl: consoleUrl.trim().length > 0 ? consoleUrl.trim() : null
    });
  };
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("details", { className: "szgtr-manual", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("summary", { children: "\u624B\u52A8\u6DFB\u52A0\uFF08\u5019\u9009\u91CC\u6CA1\u6709\u7684\u4F9B\u5E94\u5546\uFF09" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-manual-form", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "szgtr-field", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u8DEF\u7531 id *" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            value: id,
            placeholder: "\u4E0E\u6A21\u578B\u5217\u8868\u91CC\u7684\u4F9B\u5E94\u5546\u6807\u8BC6\u4E00\u81F4\uFF0C\u5982 deepseek-account",
            onChange: (event) => {
              setId(event.target.value);
            }
          }
        )
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "szgtr-field", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u663E\u793A\u540D" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { value: name2, placeholder: "\u7559\u7A7A\u5C31\u7528\u8DEF\u7531 id", onChange: (event) => {
          setName(event.target.value);
        } })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "szgtr-field", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u5361\u7247\u7C7B\u578B" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", { value: mode, onChange: (event) => {
          setMode(event.target.value);
        }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "subscription", children: MODE_TEXT.subscription }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "api", children: MODE_TEXT.api }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "mixed", children: MODE_TEXT.mixed })
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "szgtr-field", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u67E5\u8BE2\u65B9\u5F0F" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("select", { value: adapter, onChange: (event) => {
          setAdapter(event.target.value);
        }, children: adapters.map((option) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: option.id, children: option.label }, option.id)) })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "szgtr-field", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u51ED\u636E\u5F15\u7528" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            value: credential,
            placeholder: "\u5982 DEEPSEEK_API_KEY\uFF1BAK/SK \u578B\u586B\u4E24\u4E2A\uFF0C\u7528\u7A7A\u683C\u5206\u9694",
            onChange: (event) => {
              setCredential(event.target.value);
            }
          }
        )
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { className: "szgtr-field", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u63A7\u5236\u53F0\u5730\u5740" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", { value: consoleUrl, placeholder: "https://\u2026\uFF08\u53EF\u9009\uFF09", onChange: (event) => {
          setConsoleUrl(event.target.value);
        } })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-manual-foot", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "szgtr-btn", disabled: route.length === 0 || busy, onClick: submit, children: "\uFF0B \u6DFB\u52A0\u5361\u7247" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "szgtr-muted", children: "\u4E00\u4E2A\u901A\u9053\u53EA\u80FD\u6302\u4E00\u5F20\u5361\u7247\uFF1B\u67E5\u8BE2\u65B9\u5F0F\u9009\u4E86\u4E4B\u540E\uFF0C\u51ED\u636E\u5F15\u7528\u8981\u5148\u5728\u300C\u8BBE\u7F6E \u2192 \u6A21\u578B\u4E0E\u5BC6\u94A5\u300D\u91CC\u914D\u597D\u624D\u6709\u6570\u3002" })
      ] })
    ] })
  ] });
}
function AccountSection({
  data,
  error,
  refreshing,
  onRefresh,
  now,
  onLayout,
  layoutBusy,
  notice,
  updatedAt,
  retryAt,
  lastRun
}) {
  const [managing, setManaging] = (0, import_react.useState)(false);
  const [adding, setAdding] = (0, import_react.useState)(false);
  const [query, setQuery] = (0, import_react.useState)("");
  const [dragging, setDragging] = (0, import_react.useState)(null);
  const [dropping, setDropping] = (0, import_react.useState)(null);
  const [confirmReset, setConfirmReset] = (0, import_react.useState)(false);
  const cards = data?.accounts ?? [];
  const candidates = data?.candidates ?? [];
  const layout = data?.layout ?? null;
  const writable = layout?.writable ?? false;
  const waiting = candidates.filter((candidate) => candidate.kind === "hidden" || candidate.kind === "locked");
  const addable = candidates.filter((candidate) => candidate.kind === "provider");
  const keyword = query.trim().toLowerCase();
  const match = (candidate) => keyword.length === 0 || `${candidate.name} ${candidate.id} ${candidate.channelLabels.join(" ")}`.toLowerCase().includes(keyword);
  const idsOf = (group) => cards.filter((card) => groupOf(card.mode) === group).map((card) => card.id);
  const move = (card, delta) => {
    const group = groupOf(card.mode);
    const ids = idsOf(group);
    const from = ids.indexOf(card.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onLayout({ op: "reorder", group, ids: next });
  };
  const dropOn = (target) => {
    const source = dragging;
    setDragging(null);
    setDropping(null);
    if (source === null || source === target.id) return;
    const sourceCard = cards.find((card) => card.id === source);
    if (sourceCard === void 0 || groupOf(sourceCard.mode) !== groupOf(target.mode)) return;
    const group = groupOf(target.mode);
    const ids = idsOf(group);
    const from = ids.indexOf(source);
    const to = ids.indexOf(target.id);
    if (from < 0 || to < 0) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onLayout({ op: "reorder", group, ids: next });
  };
  const renderCard = (card, index, total) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    AccountCardView,
    {
      card,
      now,
      refreshing: refreshing || (data?.refreshing.includes(card.id) ?? false),
      manage: managing ? {
        first: index === 0,
        last: index === total - 1,
        busy: layoutBusy,
        dragging: dragging === card.id,
        dropping: dropping === card.id && dragging !== null && dragging !== card.id,
        onMove: (delta) => {
          move(card, delta);
        },
        onHide: () => {
          onLayout({ op: "hide", id: card.id });
        },
        onRemove: () => {
          onLayout({ op: "remove", id: card.id });
        },
        onRename: (name2) => {
          onLayout({ op: "update", id: card.id, patch: { name: name2 } });
        },
        onRetype: (mode) => {
          onLayout({ op: "update", id: card.id, patch: { mode } });
        },
        onDragStart: () => {
          setDragging(card.id);
        },
        onDragEnd: () => {
          setDragging(null);
          setDropping(null);
        },
        onDragOver: () => {
          setDropping(card.id);
        },
        onDrop: () => {
          dropOn(card);
        }
      } : null
    },
    card.id
  );
  const groups = [
    { id: "subscription", title: "\u8BA2\u9605\u989D\u5EA6", cards: cards.filter((card) => groupOf(card.mode) === "subscription") },
    { id: "api", title: "API \u4F59\u989D", cards: cards.filter((card) => groupOf(card.mode) === "api") }
  ];
  const layoutUpdatedAt = layout?.updatedAt ?? null;
  const refreshedCount = lastRun?.refreshed.length ?? 0;
  const skippedCount = lastRun?.skipped.length ?? 0;
  const retryInSec = retryAt === null ? null : Math.max(1, Math.ceil((retryAt - now) / 1e3));
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { className: "szgtr-accounts", "aria-label": "\u8D26\u6237\u989D\u5EA6\u4E0E\u4F59\u989D", children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", { className: "szgtr-accounts-head", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-accounts-title", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { children: "\u8D26\u6237\u4E0E\u7528\u91CF" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-accounts-sub", children: [
          "\u8D26\u6237\u6570\u636E\u6765\u81EA\u4F9B\u5E94\u5546\u63A5\u53E3\uFF0C\u4E0D\u53D7\u4E0B\u65B9\u65F6\u95F4\u8303\u56F4\u7B5B\u9009\u5F71\u54CD\uFF1B\u672C\u673A\u7528\u91CF\u662F\u53E6\u4E00\u5957\u53E3\u5F84\u3002",
          managing ? " \u7BA1\u7406\u6A21\u5F0F\u4E0B\u53EF\u5220\u9664\u3001\u4E0A\u4E0B\u79FB\u52A8\u3001\u6539\u540D\uFF0C\u6216\u4ECE\u73B0\u6709\u4F9B\u5E94\u5546\u6DFB\u52A0\u5361\u7247\u3002" : ""
        ] })
      ] }),
      data === null || managing ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: "szgtr-btn",
          onClick: () => {
            setManaging(true);
            setAdding(true);
          },
          disabled: !writable,
          title: writable ? "\u65B0\u589E API \u4F59\u989D\u5361\u6216\u8BA2\u9605\u989D\u5EA6\u5361" : `\u5E03\u5C40\u6587\u4EF6\u4E0D\u53EF\u5199\uFF1A${layout?.path ?? ""}`,
          children: "\uFF0B \u65B0\u589E\u5361\u7247"
        }
      ),
      data === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: `szgtr-btn${managing ? " szgtr-btn-active" : ""}`,
          onClick: () => {
            setManaging((value) => !value);
          },
          "aria-pressed": managing,
          disabled: !writable && !managing,
          title: writable ? "\u5220\u9664 / \u4E0A\u4E0B\u79FB\u52A8 / \u6DFB\u52A0\u5361\u7247" : `\u5E03\u5C40\u6587\u4EF6\u4E0D\u53EF\u5199\uFF1A${layout?.path ?? ""}`,
          children: managing ? "\u2713 \u5B8C\u6210\u7BA1\u7406" : "\u2699 \u7BA1\u7406\u5361\u7247"
        }
      ),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          className: "szgtr-btn",
          onClick: onRefresh,
          disabled: refreshing,
          "aria-busy": refreshing,
          children: refreshing ? "\u27F3 \u5237\u65B0\u4E2D\u2026" : "\u27F3 \u5237\u65B0\u8D26\u6237"
        }
      )
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-live", role: "status", "aria-live": "polite", children: [
      notice !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-acct-notice", children: notice }) : null,
      (data?.notices ?? []).map((text) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-acct-notice szgtr-acct-notice-muted", children: text }, text))
    ] }),
    data === null ? null : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-accounts-meta", title: updatedAt === null ? "" : `\u4E0A\u6B21\u6210\u529F\u53D6\u6570\uFF1A${formatDateTime(updatedAt)}`, children: [
      "\u4E0A\u6B21\u53D6\u6570 ",
      updatedAt === null ? "\u2014" : formatAgo(updatedAt, now),
      refreshedCount + skippedCount === 0 ? "" : ` \xB7 \u6700\u8FD1\u4E00\u6B21${lastRun?.force === true ? "\u624B\u52A8" : "\u81EA\u52A8"}\u5237\u65B0\uFF1A\u67E5 ${refreshedCount} \u5F20 / \u8DF3\u8FC7 ${skippedCount} \u5F20`,
      skippedCount > 0 ? "\uFF08\u5728\u5BBF\u4E3B\u5237\u65B0\u95F4\u9694\u5185\uFF0C\u6216\u8BE5\u5361\u6CA1\u6709\u67E5\u8BE2\u9002\u914D\u5668\uFF09" : ""
    ] }),
    data === null ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: `szgtr-state${error === null ? "" : " szgtr-state-error"}`, role: "status", "aria-live": "polite", children: error === null ? "\u6B63\u5728\u67E5\u8BE2\u4F9B\u5E94\u5546\u63A5\u53E3\u2026\uFF08\u9996\u6B21\u6253\u5F00\u901A\u5E38\u9700\u8981\u51E0\u79D2\uFF1B\u5931\u8D25\u4F1A\u81EA\u52A8\u91CD\u8BD5\uFF09" : retryInSec === null ? "\u8FD8\u6CA1\u53D6\u5230\u8D26\u6237\u6570\u636E\uFF1A\u81EA\u52A8\u91CD\u8BD5\u7528\u5C3D\u4E86\uFF0C\u70B9\u53F3\u4E0A\u89D2\u300C\u5237\u65B0\u8D26\u6237\u300D\u7ACB\u523B\u91CD\u67E5\u3002" : `\u8FD8\u6CA1\u53D6\u5230\u8D26\u6237\u6570\u636E\uFF1A${retryInSec} \u79D2\u540E\u81EA\u52A8\u91CD\u8BD5\uFF08\u4E5F\u53EF\u4EE5\u70B9\u53F3\u4E0A\u89D2\u300C\u5237\u65B0\u8D26\u6237\u300D\u7ACB\u523B\u91CD\u67E5\uFF09\u3002` }) : null,
    error !== null ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-notice szgtr-notice-error", children: [
      "\u8D26\u6237\u6570\u636E\u8BFB\u53D6\u5931\u8D25\uFF1A",
      error
    ] }) : null,
    data !== null && !writable ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-hint", children: [
      "\u5E03\u5C40\u6587\u4EF6\u4E0D\u53EF\u5199\uFF0C\u5361\u7247\u7BA1\u7406\u5DF2\u505C\u7528\uFF1A",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: layout?.path ?? "\uFF08\u672A\u914D\u7F6E\uFF09" })
    ] }) : null,
    managing && writable ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-manage-bar", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-manage-hint", children: [
        "\u6539\u52A8\u5373\u65F6\u4FDD\u5B58\u5230 ",
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: layout?.path ?? "" }),
        layoutUpdatedAt !== null ? `\uFF08\u4E0A\u6B21\u5199\u5165 ${formatDateTime(Date.parse(layoutUpdatedAt))}\uFF09` : "",
        "\uFF0C\u6BCF\u6B21\u5199\u5165\u524D\u7559\u4E00\u4EFD ",
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: ".bak" }),
        " \u5907\u4EFD\u3002"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-manage-actions", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "button",
          {
            type: "button",
            className: `szgtr-btn${adding ? " szgtr-btn-active" : ""}`,
            onClick: () => {
              setAdding((value) => !value);
            },
            "aria-expanded": adding,
            children: [
              "\uFF0B \u6DFB\u52A0\u5361\u7247",
              addable.length > 0 ? `\uFF08${addable.length} \u4E2A\u53EF\u9009\uFF09` : ""
            ]
          }
        ),
        confirmReset ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "button",
            {
              type: "button",
              className: "szgtr-btn szgtr-btn-danger",
              disabled: layoutBusy,
              onClick: () => {
                setConfirmReset(false);
                onLayout({ op: "reset" });
              },
              children: "\u786E\u8BA4\u6062\u590D\u9ED8\u8BA4"
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", className: "szgtr-btn", onClick: () => {
            setConfirmReset(false);
          }, children: "\u53D6\u6D88" })
        ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "button",
          {
            type: "button",
            className: "szgtr-btn",
            disabled: layoutBusy,
            onClick: () => {
              setConfirmReset(true);
            },
            title: "\u6E05\u6389\u5E03\u5C40\u6587\u4EF6\uFF1A\u987A\u5E8F\u3001\u9690\u85CF\u4E0E\u81EA\u5B9A\u4E49\u5361\u7247\u5168\u90E8\u56DE\u5230\u51FA\u5382\u72B6\u6001",
            children: "\u21BA \u6062\u590D\u9ED8\u8BA4"
          }
        )
      ] })
    ] }) : null,
    managing && adding ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-add-panel", id: "szgtr-add-panel", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-add-head", children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: "\u4ECE\u73B0\u6709\u4F9B\u5E94\u5546\u6DFB\u52A0\u5361\u7247" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            className: "szgtr-add-search",
            type: "search",
            value: query,
            placeholder: "\u641C\u7D22\u8DEF\u7531\u540D / \u4F9B\u5E94\u5546",
            "aria-label": "\u641C\u7D22\u53EF\u6DFB\u52A0\u7684\u4F9B\u5E94\u5546",
            onChange: (event) => {
              setQuery(event.target.value);
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "szgtr-muted", children: [
          addable.length,
          " \u4E2A\u672A\u5EFA\u5361 \xB7 ",
          waiting.length,
          " \u4E2A\u5DF2\u5220\u9664/\u505C\u7528"
        ] })
      ] }),
      addable.filter(match).length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-state", children: addable.length === 0 ? "\u6240\u6709\u5DF2\u914D\u7F6E\u7684\u4F9B\u5E94\u5546\u90FD\u5DF2\u7ECF\u6709\u5361\u7247\u4E86\uFF1B\u65B0\u589E\u4F9B\u5E94\u5546\uFF08\u4F8B\u5982\u591A\u8D26\u53F7\u8BA2\u9605\uFF09\u4E4B\u540E\u8FD9\u91CC\u4F1A\u81EA\u52A8\u51FA\u73B0\u3002" : "\u6CA1\u6709\u5339\u914D\u7684\u4F9B\u5E94\u5546\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-candidates", children: addable.filter(match).map((candidate) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        CandidateRow,
        {
          candidate,
          busy: layoutBusy,
          onAdd: (target, mode) => {
            onLayout({
              op: "add",
              card: {
                id: target.id,
                name: target.name,
                mode,
                adapter: target.adapter,
                channels: target.channels,
                credentialRefs: target.credentialRefs,
                secretRefs: target.secretRefs,
                consoleUrl: target.consoleUrl,
                note: target.note,
                unsupportedReason: target.unsupportedReason
              }
            });
          },
          onRestore: (target) => {
            onLayout({ op: "restore", id: target.id });
          }
        },
        candidate.id
      )) }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        ManualAddForm,
        {
          adapters: data?.adapters ?? [],
          busy: layoutBusy,
          onAdd: (draft) => {
            onLayout({ op: "add", card: draft });
          }
        }
      )
    ] }) : null,
    managing && waiting.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-hidden-shelf", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-group-title", children: [
        "\u5DF2\u5220\u9664 / \u5DF2\u505C\u7528\uFF08",
        waiting.length,
        "\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-candidates", children: waiting.filter(match).map((candidate) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        CandidateRow,
        {
          candidate,
          busy: layoutBusy,
          onAdd: () => void 0,
          onRestore: (target) => {
            onLayout({ op: "restore", id: target.id });
          }
        },
        candidate.id
      )) })
    ] }) : null,
    groups.map((group) => group.cards.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-group", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { className: "szgtr-acct-group-title", children: [
        group.title,
        "\uFF08",
        group.cards.length,
        "\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-acct-grid", role: "list", children: group.cards.map((card, index) => renderCard(card, index, group.cards.length)) })
    ] }, group.id) : null),
    data !== null && cards.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-state", children: data.accounts.length === 0 && candidates.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      "\u8D26\u6237\u76EE\u5F55\u4E3A\u7A7A\uFF1A\u68C0\u67E5 ",
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: data.configPath })
    ] }) : "\u5361\u7247\u90FD\u5DF2\u88AB\u5220\u9664\uFF1A\u70B9\u300C\u7BA1\u7406\u5361\u7247 \u2192 \u6DFB\u52A0\u5361\u7247\u300D\u628A\u9700\u8981\u7684\u52A0\u56DE\u6765\u3002" }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "szgtr-hint szgtr-accounts-foot", children: "\u8BA2\u9605\u8D39\u4E0E\u8D85\u989D\u8D39\u7528\u4EE5\u4F9B\u5E94\u5546\u8D26\u5355\u4E3A\u51C6\uFF1B\u8BA2\u9605\u5468\u671F\u4E4B\u95F4\u4E0D\u53EF\u76F8\u52A0\uFF0C\u672C\u673A\u7528\u91CF\u4E5F\u4E0D\u80FD\u53CD\u63A8\u8D26\u6237\u4F59\u989D\u3002" })
  ] });
}

// dsh-css:./report.css
var css = "/*\n * \u65F6\u4E4B\u5149 Token \u7528\u91CF\u62A5\u8868 \xB7 \u6837\u5F0F\uFF08\u6D4F\u89C8\u5668\u534A\u8FB9\uFF09\u3002\n *\n * \u8FC1\u79FB\u81EA szg `gui/static/report.css` \u7684\u4FE1\u606F\u5C42\u7EA7\uFF08KPI \u2192 \u6458\u8981 \u2192 \u9884\u8B66 \u2192 \u660E\u7EC6 \u2192 \u56FE\u8868\uFF09\uFF0C\n * \u914D\u8272\u6539\u7528 dsh \u4E3B\u9898 token\uFF08--dsw-*\uFF0C\u5E26 fallback \u4EE5\u9632\u8001\u5BBF\u4E3B\u7F3A token\uFF09\uFF0C\n * \u660E\u6697\u4E3B\u9898\u90FD\u8DDF\u968F\uFF1B\u53EA\u6709\u91D1\u989D/\u8282\u7701/\u9AD8\u5CF0\u8FD9\u7C7B\u8BED\u4E49\u8272\u4FDD\u7559\u5B57\u9762\u503C\uFF08\u5B83\u4EEC\u662F\u6570\u636E\u8BED\u4E49\uFF0C\u4E0D\u662F\u4E3B\u9898\u9762\uFF09\u3002\n *\n * \u5E03\u5C40\u7EA6\u675F\uFF1A\u672C\u9875\u662F**\u4E3B\u754C\u9762\u6574\u5E45\u9875\u9762**\uFF08`main` \u69FD\uFF0Ckey = szg-token-report-panel\uFF09\u2014\u2014\n * \u4E3B\u533A\u53EA\u7ED9\u683C\u5B50\u3001\u4E0D\u7ED9\u5185\u8FB9\u8DDD\u4E5F\u4E0D\u7ED9\u6EDA\u52A8\uFF0C\u6240\u4EE5\u6839\u5143\u7D20\u81EA\u5DF1\u62E5\u6709\u8FD9\u4E24\u6837\uFF08\u4E0E\u300C\u6A21\u578B\u7BA1\u7406\u300D\u540C\u6B3E\u5951\u7EA6\uFF09\uFF1B\n * \u5185\u90E8\u53EA\u505A\u300C\u5361\u7247 + \u81EA\u9002\u5E94\u7F51\u683C\u300D\uFF0C\u8868\u683C\u5728\u7A84\u5C4F\u6A2A\u5411\u6EDA\u52A8\u800C\u4E0D\u662F\u6491\u7834\u5BB9\u5668\u3002\n */\n\n.szgtr-root {\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n  /* \u4E3B\u533A\u6574\u5E45\u9875\u9762\uFF1A\u5185\u8FB9\u8DDD + \u81EA\u5DF1\u7684\u6EDA\u52A8\u5BB9\u5668\uFF08\u4E3B\u533A\u4E0D\u7ED9\uFF09\u3002 */\n  padding: 24px;\n  height: 100%;\n  overflow: auto;\n  box-sizing: border-box;\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 12.5px;\n}\n\n/* \u2500\u2500 \u5934\u90E8 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-head {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 10px;\n}\n\n.szgtr-head-title {\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n  margin-right: auto;\n}\n\n.szgtr-head-title h2 {\n  margin: 0;\n  font-size: 15px;\n  font-weight: 600;\n}\n\n.szgtr-head-sub {\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n}\n\n.szgtr-ranges {\n  display: flex;\n  gap: 2px;\n  padding: 2px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 8px;\n}\n\n.szgtr-range {\n  padding: 4px 10px;\n  border: 0;\n  border-radius: 6px;\n  background: transparent;\n  color: var(--dsw-alias-label-secondary, inherit);\n  font-size: 12px;\n  cursor: pointer;\n}\n\n.szgtr-range:hover {\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 6%));\n}\n\n.szgtr-range-active {\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 10%));\n  color: var(--dsw-alias-label-primary, inherit);\n  font-weight: 600;\n}\n\n.szgtr-actions {\n  display: flex;\n  gap: 6px;\n}\n\n.szgtr-btn {\n  padding: 5px 10px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 8px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 12px;\n  cursor: pointer;\n  text-decoration: none;\n}\n\n.szgtr-btn:hover:not(:disabled) {\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 6%));\n}\n\n.szgtr-btn:disabled {\n  opacity: 0.55;\n  cursor: default;\n}\n\n.szgtr-btn-link {\n  display: inline-flex;\n  align-items: center;\n}\n\n/* \u2500\u2500 \u72B6\u6001\u4E0E\u63D0\u793A \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-state {\n  padding: 28px 12px;\n  border: 1px dashed var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 10px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  text-align: center;\n}\n\n.szgtr-state-error {\n  border-color: rgb(239 68 68 / 45%);\n  color: #ef4444;\n}\n\n.szgtr-notice {\n  padding: 6px 10px;\n  border: 1px solid rgb(79 140 255 / 35%);\n  border-radius: 8px;\n  background: rgb(79 140 255 / 8%);\n  font-size: 11.5px;\n}\n\n.szgtr-notice-error {\n  border-color: rgb(239 68 68 / 35%);\n  background: rgb(239 68 68 / 8%);\n}\n\n/* \u2500\u2500 KPI \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-kpis {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));\n  gap: 8px;\n}\n\n.szgtr-kpi {\n  padding: 10px 12px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 10%));\n  border-radius: 10px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n}\n\n.szgtr-kpi-value {\n  font-size: 18px;\n  font-weight: 650;\n  line-height: 1.25;\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-kpi-label {\n  margin-top: 2px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n}\n\n.szgtr-kpi-hint {\n  margin-top: 2px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 10.5px;\n}\n\n.szgtr-kpi-accent .szgtr-kpi-value { color: #4f8cff; }\n.szgtr-kpi-saved .szgtr-kpi-value { color: #22c55e; }\n\n/* \u2500\u2500 \u5361\u7247 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-card {\n  padding: 10px 12px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 10%));\n  border-radius: 10px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n}\n\n.szgtr-card-title {\n  margin-bottom: 8px;\n  font-size: 12.5px;\n  font-weight: 600;\n}\n\n.szgtr-warn {\n  border-color: rgb(245 158 11 / 40%);\n  background: rgb(245 158 11 / 6%);\n}\n\n.szgtr-ok {\n  border-color: rgb(34 197 94 / 35%);\n  background: rgb(34 197 94 / 5%);\n}\n\n.szgtr-bucket-line {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 12px;\n  padding: 3px 0;\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-bucket-label {\n  min-width: 32px;\n  color: var(--dsw-alias-label-secondary, inherit);\n}\n\n.szgtr-bucket-item {\n  color: var(--dsw-alias-label-secondary, inherit);\n}\n\n.szgtr-delta {\n  margin-left: 4px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n}\n\n.szgtr-saved { color: #22c55e; }\n.szgtr-muted { color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%)); }\n.szgtr-warn-text { color: #f59e0b; }\n.szgtr-money { font-variant-numeric: tabular-nums; white-space: nowrap; }\n\n.szgtr-hint {\n  margin-top: 6px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n  line-height: 1.5;\n}\n\n.szgtr-hint code,\n.szgtr-foot code,\n.szgtr-unpriced-list code {\n  padding: 0 3px;\n  border-radius: 4px;\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 6%));\n  font-size: 11px;\n}\n\n.szgtr-unpriced-list {\n  margin: 4px 0 0;\n  padding-left: 16px;\n  line-height: 1.7;\n}\n\n.szgtr-pre {\n  margin: 6px 0 0;\n  padding: 8px 10px;\n  overflow-x: auto;\n  border-radius: 8px;\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 5%));\n  font-size: 11px;\n  line-height: 1.5;\n}\n\n/* \u2500\u2500 \u901A\u9053 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-provider-list,\n.szgtr-sources {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n}\n\n.szgtr-provider-row,\n.szgtr-source {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n  padding: 4px 0;\n  border-bottom: 1px dashed var(--dsw-alias-border-l1, rgb(0 0 0 / 8%));\n}\n\n.szgtr-provider-row:last-child,\n.szgtr-source:last-child { border-bottom: 0; }\n\n.szgtr-provider-name,\n.szgtr-source-name {\n  min-width: 190px;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.szgtr-tag {\n  padding: 1px 6px;\n  border-radius: 6px;\n  font-size: 10.5px;\n  white-space: nowrap;\n}\n\n.szgtr-tag-metered { background: rgb(79 140 255 / 14%); color: #4f8cff; }\n.szgtr-tag-subscription { background: rgb(168 85 247 / 14%); color: #a855f7; }\n.szgtr-tag-unpriced { background: rgb(245 158 11 / 16%); color: #f59e0b; }\n\n/* \u2500\u2500 \u660E\u7EC6\u8868 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-table-wrap {\n  overflow-x: auto;\n}\n\n.szgtr-table {\n  width: 100%;\n  border-collapse: collapse;\n  font-size: 11.5px;\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-table th {\n  padding: 4px 8px;\n  border-bottom: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-weight: 500;\n  text-align: right;\n  white-space: nowrap;\n}\n\n.szgtr-table th:first-child,\n.szgtr-table th:nth-child(2) { text-align: left; }\n\n.szgtr-table td {\n  padding: 4px 8px;\n  border-bottom: 1px solid var(--dsw-alias-border-l1, rgb(0 0 0 / 6%));\n  text-align: right;\n  white-space: nowrap;\n}\n\n.szgtr-table td:first-child,\n.szgtr-table td:nth-child(2) { text-align: left; }\n\n.szgtr-cell-model {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  max-width: 260px;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n\n.szgtr-dot {\n  width: 7px;\n  height: 7px;\n  flex: none;\n  border-radius: 50%;\n}\n\n.szgtr-unpriced {\n  padding: 0 4px;\n  border-radius: 4px;\n  background: rgb(245 158 11 / 18%);\n  color: #f59e0b;\n  cursor: help;\n}\n\n.szgtr-price {\n  max-width: 260px;\n  overflow: hidden;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  text-overflow: ellipsis;\n}\n\n/* \u2500\u2500 \u56FE\u8868 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-chart {\n  display: block;\n  width: 100%;\n  height: 150px;\n}\n\n.szgtr-bar { fill: rgb(79 140 255 / 42%); }\n.szgtr-bar:hover { fill: rgb(79 140 255 / 65%); }\n.szgtr-cost-line {\n  fill: none;\n  stroke: #f59e0b;\n  stroke-width: 1.4;\n  stroke-linejoin: round;\n}\n.szgtr-cost-dot { fill: #f59e0b; }\n\n.szgtr-hours,\n.szgtr-weeks {\n  display: flex;\n  align-items: flex-end;\n  gap: 3px;\n  height: 110px;\n}\n\n.szgtr-hour,\n.szgtr-week {\n  display: flex;\n  flex: 1;\n  flex-direction: column;\n  align-items: center;\n  gap: 3px;\n  height: 100%;\n  justify-content: flex-end;\n}\n\n.szgtr-hour-bar {\n  width: 100%;\n  max-width: 22px;\n  border-radius: 3px 3px 0 0;\n  background: rgb(79 140 255 / 45%);\n}\n\n.szgtr-hour-peak .szgtr-hour-bar { background: rgb(239 68 68 / 55%); }\n.szgtr-hour-label,\n.szgtr-week-label {\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 9.5px;\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-week-bar {\n  width: 100%;\n  max-width: 30px;\n  border-radius: 3px 3px 0 0;\n  background: rgb(168 85 247 / 45%);\n}\n\n/* \u2500\u2500 \u4F1A\u8BDD \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-sessions {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n}\n\n.szgtr-session {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-session-id {\n  min-width: 72px;\n  font-family: var(--dsw-font-mono, Consolas, monospace);\n  font-size: 11px;\n}\n\n.szgtr-session-bar,\n.szgtr-session-bar i {\n  display: block;\n  height: 6px;\n  border-radius: 3px;\n}\n\n.szgtr-session-bar {\n  flex: 1;\n  min-width: 60px;\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 8%));\n}\n\n.szgtr-session-bar i {\n  background: linear-gradient(90deg, rgb(79 140 255 / 85%), rgb(168 85 247 / 75%));\n}\n\n.szgtr-session-time { min-width: 62px; text-align: right; }\n\n/* \u2500\u2500 \u9875\u811A \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgtr-foot {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 6px;\n  padding-top: 4px;\n  border-top: 1px solid var(--dsw-alias-border-l1, rgb(0 0 0 / 6%));\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 10.5px;\n  word-break: break-all;\n}\n\n/* \u2500\u2500 \u8D26\u6237\u4E0E\u7528\u91CF\uFF08\u8BA2\u9605\u989D\u5EA6 / API \u4F59\u989D\uFF09 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n/*\n * \u8D26\u6237\u533A\u4E0E\u4E0B\u65B9\u672C\u673A\u5206\u6790\u662F\u4E24\u4E2A\u6570\u636E\u9762\uFF0C\u89C6\u89C9\u4E0A\u540C\u65CF\u3001\u53E3\u5F84\u4E0A\u5206\u5F00\uFF1A\n * \u8BA2\u9605\u7528\u7D2B\u8272\u70B9\u7F00\u3001API \u7528\u84DD\u8272\u70B9\u7F00\uFF0C\u5361\u7247\u5706\u89D2\u4E0E\u7559\u767D\u4E0E\u5176\u4ED6\u5361\u7247\u4E00\u81F4\uFF0C\n * \u4E0D\u505A\u7B2C\u4E8C\u5957\u76AE\u80A4\u3002\u6570\u5B57\u7528\u7B49\u5BBD\u6570\u5B57\u6392\u7248\uFF0C\u5237\u65B0\u65F6\u4E0D\u4F1A\u5DE6\u53F3\u8DF3\u52A8\u3002\n */\n.szgtr-accounts {\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n  padding: 12px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 16px;\n  background: var(--dsw-alias-bg-layer-2, transparent);\n}\n\n.szgtr-accounts-head {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: flex-start;\n  gap: 10px;\n}\n\n.szgtr-accounts-title {\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n  margin-right: auto;\n}\n\n.szgtr-accounts-title h3 {\n  margin: 0;\n  font-size: 14px;\n  font-weight: 600;\n}\n\n.szgtr-accounts-sub {\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n}\n\n/* \u53D6\u6570\u8D26\u76EE\uFF1A\u4E0A\u6B21\u6210\u529F\u53D6\u6570\u7684\u76F8\u5BF9\u65F6\u95F4 + \u6700\u8FD1\u4E00\u6B21\u5237\u65B0\u771F\u67E5/\u8DF3\u8FC7\u591A\u5C11\u5F20\u3002\n   \u628A\u300C\u6CA1\u5237\u65B0\u300D\u4E0E\u300C\u5237\u65B0\u4E86\u4F46\u88AB\u8282\u6D41\u300D\u5206\u5F00\uFF0C\u4E00\u5C4F\u4E4B\u5185\u80FD\u81EA\u8BC1\u3002 */\n.szgtr-accounts-meta {\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-accounts-foot { margin-top: 2px; }\n\n.szgtr-acct-group {\n  display: flex;\n  flex-direction: column;\n  gap: 6px;\n}\n\n.szgtr-acct-group-title {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 11.5px;\n  font-weight: 600;\n  letter-spacing: 0.02em;\n}\n\n.szgtr-acct-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(282px, 1fr));\n  gap: 10px;\n}\n\n.szgtr-acct {\n  --szgtr-acct-accent: #4f8cff;\n  display: flex;\n  flex-direction: column;\n  gap: 8px;\n  padding: 12px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-top: 3px solid var(--szgtr-acct-accent);\n  border-radius: 14px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-acct-sub { --szgtr-acct-accent: #a855f7; }\n.szgtr-acct-api { --szgtr-acct-accent: #4f8cff; }\n\n.szgtr-acct-stale {\n  border-color: rgb(245 158 11 / 45%);\n  border-top-color: #f59e0b;\n}\n\n/* \u300C\u989D\u5EA6\u5DF2\u7528\u5B8C\u300D\u53EA\u505A**\u6807\u7B7E\u7EA7**\u8868\u8FBE\uFF0C\u5361\u7247\u672C\u4F53\u4FDD\u6301\u539F\u6709\u914D\u8272\uFF08\u7D2B=\u8BA2\u9605 / \u84DD=API\uFF09\u3002\n   \u523B\u610F\u4E0D\u7ED9\u6574\u5361\u52A0\u7EA2\u8FB9\u6216\u964D\u9971\u548C\uFF1A\u5361\u7247\u9876\u90E8\u90A3\u9053\u8272\u5E26\u662F\u300C\u8FD9\u662F\u54EA\u7C7B\u8D26\u6237\u300D\u7684\u7A33\u5B9A\u6807\u8BC6\uFF0C\n   \u4E00\u5C4F\u516D\u5F20\u5361\u65F6\u5B83\u662F\u626B\u8BFB\u7684\u951A\u70B9\uFF1B\u628A\u5B83\u67D3\u7EA2\u7B49\u4E8E\u7528\u72B6\u6001\u8986\u76D6\u8EAB\u4EFD\uFF0C\u53CD\u800C\u66F4\u96BE\u5206\u8FA8\u3002\n   \u7528\u5C3D\u7684\u7ED3\u8BBA\u7531\u5934\u90E8\u7684\u5FBD\u6807\uFF08\u5B9E\u5FC3\u7EA2\u5E95\u767D\u5B57\uFF09\u4E0E\u5404\u5468\u671F\u7684\u659C\u7EB9\u7A7A\u8F68\u627F\u62C5\u2014\u2014\u90A3\u4E24\u5904\u7684\n   \u5BF9\u6BD4\u5EA6\u8DB3\u591F\u88AB\u4E00\u773C\u770B\u5230\uFF0C\u4E0D\u9700\u8981\u518D\u501F\u6574\u5361\u7684\u5E95\u8272\u6765\u5F3A\u8C03\u3002 */\n\n/* \u5FBD\u6807\uFF1A\u5B9E\u5FC3\u7EA2\u5E95\u767D\u5B57\u3002\u5B83\u662F\u5168\u5361\u552F\u4E00\u7684\u5B9E\u5FC3\u5757\u2014\u2014\u300C\u5DF2\u7528\u5B8C\u300D\u5FC5\u987B\u6BD4\u4EFB\u4F55\u767E\u5206\u6BD4\u6570\u5B57\u66F4\u5148\u88AB\u770B\u5230\uFF0C\n   \u800C\u6D45\u8272\u5E95 + \u7EA2\u5B57\u5728\u300C\u5269\u4F59 0%\u300D\u65C1\u8FB9\u4F1A\u88AB\u8BFB\u6210\u540C\u4E00\u5C42\u7EA7\u7684\u63D0\u793A\u3002 */\n.szgtr-acct-spent-badge {\n  padding: 1px 7px;\n  border-radius: 999px;\n  background: rgb(239 68 68 / 12%);\n  color: #dc2626;\n  font-size: 10px;\n  font-weight: 700;\n  letter-spacing: 0.02em;\n  white-space: nowrap;\n}\n\n.szgtr-acct-spent-badge-all {\n  background: #ef4444;\n  color: #fff;\n  box-shadow: 0 1px 3px rgb(239 68 68 / 35%);\n}\n\n.szgtr-acct-head {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: flex-start;\n  gap: 8px;\n}\n\n.szgtr-acct-title {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  margin-right: auto;\n  min-width: 0;\n}\n\n.szgtr-acct-name {\n  font-size: 13px;\n  font-weight: 600;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.szgtr-acct-mode {\n  padding: 1px 6px;\n  border-radius: 999px;\n  font-size: 10px;\n  font-weight: 600;\n  white-space: nowrap;\n}\n\n.szgtr-acct-mode-sub {\n  background: rgb(168 85 247 / 14%);\n  color: #a855f7;\n}\n\n.szgtr-acct-mode-api {\n  background: rgb(79 140 255 / 14%);\n  color: #3b82f6;\n}\n\n.szgtr-acct-head-right {\n  display: flex;\n  flex-wrap: wrap;\n  justify-content: flex-end;\n  align-items: center;\n  gap: 6px;\n  margin-left: auto;\n  flex-shrink: 0;\n}\n\n.szgtr-acct-status {\n  padding: 1px 6px;\n  border-radius: 6px;\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 6%));\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 10px;\n  white-space: nowrap;\n}\n\n.szgtr-acct-status-live { background: rgb(34 197 94 / 14%); color: #16a34a; }\n.szgtr-acct-status-stale { background: rgb(245 158 11 / 18%); color: #b45309; font-weight: 600; }\n.szgtr-acct-status-error,\n.szgtr-acct-status-forbidden { background: rgb(239 68 68 / 14%); color: #dc2626; }\n.szgtr-acct-status-throttled { background: rgb(245 158 11 / 16%); color: #b45309; }\n.szgtr-acct-status-pending { background: rgb(79 140 255 / 12%); color: #3b82f6; }\n\n/* \u8BA1\u8D39\u5468\u671F\u5FBD\u6807\uFF1A\u56DE\u7B54\u300C\u8FD9\u5957\u9910\u8FD8\u80FD\u7528\u591A\u4E45\u300D\uFF0C\u4E0E\u300C\u989D\u5EA6\u5269\u591A\u5C11\u300D\u5206\u5F00\u5448\u73B0 */\n.szgtr-acct-cycle {\n  padding: 1px 6px;\n  border-radius: 6px;\n  background: rgb(168 85 247 / 12%);\n  color: #9333ea;\n  font-size: 10px;\n  font-weight: 600;\n  white-space: nowrap;\n  max-width: 100%;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n\n.szgtr-acct-console {\n  color: var(--dsw-alias-brand-primary, #4d6bfe);\n  font-size: 11px;\n  text-decoration: none;\n  white-space: nowrap;\n}\n\n.szgtr-acct-console:hover { text-decoration: underline; }\n\n.szgtr-acct-body {\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n}\n\n.szgtr-acct-note { font-size: 11.5px; }\n\n/* \u8BA1\u8D39\u5468\u671F\uFF08\u5957\u9910\u4E70\u5230\u54EA\u5929\uFF09\uFF1A\u72EC\u7ACB\u6210\u884C\uFF0C\u4E0E\u4E0B\u65B9\u300C\u989D\u5EA6\u7A97\u53E3\u300D\u660E\u786E\u533A\u5206 */\n.szgtr-acct-billing {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: baseline;\n  gap: 6px;\n  padding: 6px 8px;\n  border-radius: 8px;\n  background: rgb(168 85 247 / 8%);\n  font-size: 11px;\n}\n\n.szgtr-acct-billing-label {\n  font-weight: 650;\n  color: #9333ea;\n  white-space: nowrap;\n}\n\n.szgtr-acct-billing-range {\n  font-variant-numeric: tabular-nums;\n}\n\n.szgtr-acct-billing-remain {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n}\n\n/* \u300C\u5230\u671F\u4E0D\u7EED\u300D\uFF1A\u4E0E\u300C\u8FD8\u5269 N \u5929\u300D\u5E76\u5217\u7684\u4E00\u6761\u72EC\u7ACB\u4E8B\u5B9E\u2014\u2014\u5468\u989D\u5EA6\u4F1A\u91CD\u7F6E\u3001\u5957\u9910\u4E0D\u4F1A\u3002\n   \u7528\u6A59\u8272\u5C0F\u5FBD\u6807\u800C\u4E0D\u662F\u7EAF\u7070\u5B57\uFF0C\u907F\u514D\u88AB\u8BFB\u6210\u4E00\u53E5\u65E0\u5173\u7684\u6807\u7B7E\u3002 */\n.szgtr-acct-billing-cancel {\n  padding: 0 6px;\n  border: 1px solid #fdba74;\n  border-radius: 999px;\n  color: #c2410c;\n  font-size: 0.92em;\n  line-height: 1.5;\n  white-space: nowrap;\n}\n\n/* \u6709\u6570\u636E\u65F6\u7684\u53E3\u5F84\u8BF4\u660E\uFF1A\u5B57\u53F7\u964D\u4E00\u7EA7\u3001\u989C\u8272\u6DE1\u5316\uFF0C\u907F\u514D\u4E0E\u6570\u5B57\u62A2\u89C6\u7EBF */\n.szgtr-acct-note-muted {\n  color: var(--dsw-alias-text-tertiary, #8a8f98);\n  font-size: 11px;\n  line-height: 1.5;\n  border-top: 1px dashed rgb(127 127 127 / 18%);\n  padding-top: 8px;\n}\n\n.szgtr-acct-stale-badge {\n  padding: 3px 8px;\n  border-radius: 6px;\n  background: rgb(245 158 11 / 14%);\n  color: #b45309;\n  font-size: 11px;\n}\n\n/* \u9AA8\u67B6\uFF1A\u9996\u5C4F\u6CA1\u6709\u6570\u5B57\u65F6\u753B\u5360\u4F4D\u7EBF\uFF0C\u7EDD\u4E0D\u663E\u793A 0 */\n.szgtr-acct-skeleton {\n  display: flex;\n  flex-direction: column;\n  gap: 6px;\n}\n\n.szgtr-skeleton-line {\n  height: 12px;\n  border-radius: 6px;\n  background: linear-gradient(90deg, rgb(127 127 127 / 12%), rgb(127 127 127 / 22%), rgb(127 127 127 / 12%));\n  background-size: 200% 100%;\n  animation: szgtr-skeleton 1.4s ease-in-out infinite;\n}\n\n.szgtr-skeleton-short { width: 55%; }\n\n@keyframes szgtr-skeleton {\n  from { background-position: 200% 0; }\n  to { background-position: -200% 0; }\n}\n\n@media (prefers-reduced-motion: reduce) {\n  .szgtr-skeleton-line { animation: none; }\n}\n\n/* \u5468\u671F\u884C\uFF1A\u6A2A\u5411\u8FDB\u5EA6\u6761\u663E\u793A\u5269\u4F59\u91CF\uFF0C\u5BBD\u5C4F\u4E0B\u6BD4\u73AF\u5F62\u56FE\u7701\u7A7A\u95F4\u4E5F\u66F4\u597D\u6BD4\u8F83 */\n.szgtr-window {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n}\n\n.szgtr-window-head {\n  display: flex;\n  align-items: baseline;\n  gap: 8px;\n}\n\n.szgtr-window-name {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 11.5px;\n  margin-right: auto;\n}\n\n.szgtr-window-value {\n  font-size: 13px;\n  font-weight: 650;\n}\n\n.szgtr-window-ok { color: inherit; }\n.szgtr-window-warn { color: #b45309; }\n.szgtr-window-critical { color: #dc2626; }\n/* \u7528\u5C3D\u7684\u6570\u503C\u4F4D\uFF1A\u6BD4\u300C\u4E34\u754C\u300D\u66F4\u91CD\uFF08700 + \u7070\u8272\u7CFB\uFF09\u2014\u20140% \u662F\u65E2\u6210\u4E8B\u5B9E\uFF0C\u7EA2\u8272\u7559\u7ED9\u300C\u8FD8\u4F1A\u53D8\u5316\u300D\u7684\u9884\u8B66\uFF0C\n   \u4E24\u8005\u540C\u8272\u4F1A\u8BA9\u4EBA\u4EE5\u4E3A\u300C\u5DF2\u7528\u5C3D\u300D\u4E5F\u53EA\u662F\u63D0\u9192\u3002 */\n.szgtr-window-exhausted { color: #dc2626; font-weight: 700; }\n\n/* \u5DF2\u7528\u5B8C\u7684\u5468\u671F\u884C\uFF1A\u6574\u884C\u8F7B\u5FAE\u538B\u6697\uFF0C\u8BA9\u540C\u4E00\u5F20\u5361\u91CC\u300C\u8FD8\u80FD\u7528\u300D\u7684\u5468\u671F\u88AB\u773C\u775B\u5148\u6311\u51FA\u6765\u3002 */\n.szgtr-window-spent .szgtr-window-name,\n.szgtr-window-spent .szgtr-window-foot { opacity: 0.72; }\n\n/* \u300C\u4F59\u91CF\u7528\u4E0D\u4E0A\u300D\u7684\u5468\u671F\u884C\uFF1A\u6708\u989D\u5EA6\u7A7A\u4E86\uFF0C\u672C\u5468\u8FD8\u5199\u7740\u300C\u5269\u4F59 97%\u300D\u2014\u2014\u90A3 97% \u8C03\u4E0D\u52A8\u3002\n   \u5904\u7406\u65B9\u5F0F\u4E0E\u300C\u5DF2\u7528\u5B8C\u300D\u5FC5\u987B\u4E0D\u540C\uFF1A\u6570\u5B57\u4ECD\u6309\u4F9B\u5E94\u5546\u539F\u503C\u663E\u793A\uFF08\u5B83\u662F\u771F\u7684\uFF09\uFF0C\u4F46\u6574\u884C\u8F6C\u7070\u3001\n   \u6570\u503C\u53BB\u8272\u3001\u8FDB\u5EA6\u6761\u8F6C\u7070\u84DD\uFF0C\u89C6\u89C9\u4E0A\u660E\u786E\u300C\u8FD9\u662F\u6B7B\u989D\u5EA6\u300D\u3002\n   \u7EDD\u4E0D\u7528\u7EA2\u8272\uFF1A\u7EA2\u5728\u8FD9\u91CC\u4F1A\u88AB\u8BFB\u6210\u300C\u4E5F\u5FEB\u7528\u5B8C\u4E86\u300D\uFF0C\u800C\u4E8B\u5B9E\u662F\u300C\u5B83\u6709\u7684\u662F\uFF0C\u53EA\u662F\u8F6E\u4E0D\u5230\u5B83\u300D\u3002 */\n.szgtr-window-unusable .szgtr-window-name { color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%)); }\n.szgtr-window-unusable .szgtr-window-value { color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%)); font-weight: 500; }\n.szgtr-window-unusable .szgtr-window-foot { opacity: 0.8; }\n\n.szgtr-bar-unusable i {\n  background: repeating-linear-gradient(\n    90deg,\n    var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%)) 0 3px,\n    transparent 3px 6px\n  );\n  opacity: 0.55;\n}\n\n/* \u300C\u7528\u4E0D\u4E0A\u300D\u80F6\u56CA\uFF1A\u4E0E\u300C\u5DF2\u7528\u5B8C\u300D\u540C\u5F62\u4E0D\u540C\u8272\uFF08\u7070\u800C\u975E\u7EA2\uFF09\uFF0C\u8BF4\u660E\u7684\u662F\u300C\u6709\u4F59\u91CF\u4F46\u7528\u4E0D\u5230\u300D\u3002 */\n.szgtr-pill-unusable {\n  padding: 0 6px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 20%));\n  border-radius: 999px;\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 6%));\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 9.5px;\n  font-weight: 700;\n  line-height: 1.6;\n  white-space: nowrap;\n}\n\n/* \u5468\u671F\u884C\u7684\u300C\u5DF2\u7528\u5B8C\u300D\u6807\u7B7E\uFF1A\u4E0E\u5361\u7247\u5934\u5FBD\u6807\u540C\u4E00\u5957\u8BED\u8A00\uFF08\u6D45\u7EA2\u5E95\u7EA2\u5B57\uFF0C\u5706\u89D2\u80F6\u56CA\uFF09\uFF0C\n   \u4F46\u5B57\u53F7\u66F4\u5C0F\u2014\u2014\u5B83\u53EA\u89E3\u91CA\u8FD9\u4E00\u884C\uFF0C\u4E0D\u627F\u62C5\u300C\u4E00\u773C\u626B\u5230\u300D\u7684\u804C\u8D23\u3002 */\n.szgtr-pill-spent {\n  padding: 0 6px;\n  border: 1px solid rgb(239 68 68 / 38%);\n  border-radius: 999px;\n  background: rgb(239 68 68 / 10%);\n  color: #dc2626;\n  font-size: 9.5px;\n  font-weight: 700;\n  line-height: 1.6;\n  white-space: nowrap;\n}\n\n.szgtr-bar {\n  display: block;\n  height: 6px;\n  border-radius: 999px;\n  background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 8%));\n  overflow: hidden;\n}\n\n.szgtr-bar i {\n  display: block;\n  height: 100%;\n  border-radius: 999px;\n  background: linear-gradient(90deg, rgb(79 140 255 / 85%), rgb(168 85 247 / 85%));\n  transition: width 0.25s ease;\n}\n\n.szgtr-bar-warn i { background: #f59e0b; }\n.szgtr-bar-critical i { background: #ef4444; }\n/* \u7528\u5C3D\uFF1A\u8F68\u9053\u6539\u4E3A\u7EC6\u5BC6\u659C\u7EB9\uFF08\u300C\u8FD9\u91CC\u5DF2\u7ECF\u7A7A\u4E86\u300D\u7684\u901A\u7528\u89C6\u89C9\u8BED\u6C47\uFF09\uFF0C\u800C\u4E0D\u662F\u4E00\u6761\u7A7A\u7684\u7070\u6761\u2014\u2014\n   \u7A7A\u7070\u6761\u4E0E\u300C\u8FDB\u5EA6\u6761\u6CA1\u6E32\u67D3\u51FA\u6765\u300D\u957F\u5F97\u4E00\u6837\u3002 */\n.szgtr-bar-exhausted {\n  background: repeating-linear-gradient(\n    -45deg,\n    rgb(239 68 68 / 10%) 0 4px,\n    rgb(239 68 68 / 18%) 4px 8px\n  );\n}\n.szgtr-bar-exhausted i { background: transparent; }\n\n@media (prefers-reduced-motion: reduce) {\n  .szgtr-bar i { transition: none; }\n}\n\n.szgtr-window-foot {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 10.5px;\n}\n\n.szgtr-window-note { font-weight: 600; }\n\n/* \u8BA1\u8D39\u5468\u671F\u884C\uFF1A\u6BD4\u300C\u5DF2\u7528\u591A\u5C11\u300D\u66F4\u91CD\u8981\u7684\u4E00\u70B9\u4FE1\u606F\uFF0C\u5B57\u53F7\u540C foot\u3001\u989C\u8272\u4E0D\u538B\u5230\u6700\u6DE1 */\n.szgtr-window-cycle {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n}\n\n/* \u672C\u5468\u671F\u8D77\u6B62\uFF1A\u8FDB\u5EA6\u6761\u4E0B\u65B9\u4E00\u884C\u6D45\u5B57\uFF0C\u56DE\u7B54\u300C\u8FD9\u4E00\u671F\u4ECE\u54EA\u5929\u5230\u54EA\u5929\u300D */\n.szgtr-window-period {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: baseline;\n  gap: 4px;\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 10.5px;\n}\n\n/* \u300C\u7EA6\u300D\u6807\u8BB0\uFF1A\u8D77\u70B9\u662F\u6708\u5EA6\u5012\u63A8\uFF0C\u5FC5\u987B\u6BD4\u5176\u5B83\u6587\u5B57\u66F4\u663E\u773C\u4E00\u70B9\uFF0C\u907F\u514D\u88AB\u5F53\u6210\u4E8B\u5B9E */\n.szgtr-window-period-approx {\n  padding: 0 4px;\n  border-radius: 999px;\n  background: rgb(245 158 11 / 14%);\n  color: #b45309;\n  font-size: 9.5px;\n  font-weight: 600;\n}\n\n/* \u4F59\u989D\uFF1A\u53EF\u7528\u4F59\u989D\u662F\u89C6\u89C9\u4E2D\u5FC3\uFF0C\u6765\u6E90\u4E0E\u5206\u9879\u964D\u4E00\u7EA7 */\n.szgtr-balance {\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n}\n\n.szgtr-balance-main {\n  display: flex;\n  align-items: baseline;\n  gap: 6px;\n}\n\n.szgtr-balance-value {\n  font-size: 24px;\n  font-weight: 700;\n  line-height: 1.15;\n  letter-spacing: -0.01em;\n}\n\n.szgtr-balance-currency {\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n  font-weight: 600;\n}\n\n.szgtr-balance-label {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 11px;\n}\n\n.szgtr-balance-detail {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 10px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 10.5px;\n}\n\n.szgtr-balance-keylimit {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 10.5px;\n}\n\n.szgtr-acct-foot {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  justify-content: space-between;\n  padding-top: 6px;\n  border-top: 1px solid var(--dsw-alias-border-l1, rgb(0 0 0 / 6%));\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 10.5px;\n}\n\n.szgtr-billing-hint { line-height: 1.55; }\n\n/* \u2500\u2500 \u5361\u7247\u7BA1\u7406\uFF08\u7BA1\u7406\u6A21\u5F0F\uFF09 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n * \u7BA1\u7406\u6A21\u5F0F\u4E0B\u624D\u51FA\u73B0\u7684\u63A7\u4EF6\uFF1A\u64CD\u4F5C\u6761 / \u7BA1\u7406\u6761 / \u5019\u9009\u884C / \u5DF2\u5220\u9664\u533A\u3002\n * \u4E09\u6761\u7EAA\u5F8B\uFF1A\u2460 \u5E73\u65F6\u7684\u5361\u7247\u4E0D\u5E26\u4EFB\u4F55\u6309\u94AE\uFF1B\u2461 \u64CD\u4F5C\u6761\u4E0E\u5361\u7247\u540C\u5BBD\uFF0C\u4E0D\u7528\u6D6E\u5C42\uFF08\u6D6E\u5C42\u8981\u5904\u7406\n * \u906E\u6321\u3001\u6EDA\u52A8\u8DDF\u968F\u4E0E\u7126\u70B9\u9677\u9631\uFF09\uFF1B\u2462 \u5371\u9669\u52A8\u4F5C\uFF08\u5220\u9664\uFF09\u7528\u7EA2\u5B57\u800C\u975E\u7EA2\u5E95\uFF0C\u907F\u514D\u6574\u5C4F\u90FD\u662F\u8B66\u793A\u8272\u3002\n */\n.szgtr-btn-active {\n  border-color: rgb(79 140 255 / 55%);\n  background: rgb(79 140 255 / 12%);\n  font-weight: 600;\n}\n\n.szgtr-btn-small {\n  padding: 3px 8px;\n  font-size: 11.5px;\n}\n\n.szgtr-btn-danger {\n  border-color: rgb(239 68 68 / 45%);\n  color: #dc2626;\n}\n\n.szgtr-manage-bar {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  align-items: center;\n  padding: 8px 10px;\n  border: 1px dashed rgb(79 140 255 / 40%);\n  border-radius: 10px;\n  background: rgb(79 140 255 / 6%);\n}\n\n.szgtr-manage-hint {\n  flex: 1;\n  min-width: 220px;\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 11px;\n  line-height: 1.5;\n  word-break: break-all;\n}\n\n.szgtr-manage-actions {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 6px;\n}\n\n.szgtr-acct-live:empty { display: none; }\n\n.szgtr-acct-notice {\n  padding: 5px 9px;\n  border: 1px solid rgb(79 140 255 / 30%);\n  border-radius: 8px;\n  background: rgb(79 140 255 / 7%);\n  font-size: 11.5px;\n}\n\n.szgtr-acct-notice-muted {\n  border-color: var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  background: transparent;\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n}\n\n/* \u5361\u7247\u64CD\u4F5C\u6761 */\n.szgtr-acct-tools {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 4px;\n  align-items: center;\n  padding-bottom: 6px;\n  border-bottom: 1px dashed var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n}\n\n.szgtr-tool {\n  padding: 2px 7px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 6px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 11px;\n  line-height: 1.7;\n  cursor: pointer;\n}\n\n.szgtr-tool:hover:not(:disabled) { background: var(--dsw-alias-bg-module-platform, rgb(0 0 0 / 6%)); }\n.szgtr-tool:disabled { opacity: 0.5; cursor: default; }\n.szgtr-tool-danger { color: #dc2626; }\n\n.szgtr-tool-input {\n  width: 110px;\n  padding: 2px 6px;\n  border: 1px solid rgb(79 140 255 / 55%);\n  border-radius: 6px;\n  background: var(--dsw-alias-bg-layer-1, #fff);\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 11px;\n}\n\n.szgtr-acct-drag {\n  padding: 2px 6px;\n  border: 1px dashed var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 6px;\n  background: transparent;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 11px;\n  cursor: grab;\n}\n\n.szgtr-acct-drag:active { cursor: grabbing; }\n\n.szgtr-acct-managed { outline: 1px dashed rgb(79 140 255 / 28%); outline-offset: 2px; }\n.szgtr-acct-dragging { opacity: 0.55; }\n.szgtr-acct-dropping { box-shadow: 0 0 0 2px rgb(79 140 255 / 55%); }\n\n.szgtr-badge {\n  padding: 1px 5px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 5px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 9.5px;\n  font-weight: 500;\n  letter-spacing: 0.02em;\n}\n\n.szgtr-badge-custom { border-color: rgb(34 197 94 / 45%); color: #16a34a; }\n.szgtr-badge-hidden { border-color: rgb(245 158 11 / 45%); color: #b45309; }\n.szgtr-badge-locked { border-color: rgb(148 163 184 / 55%); }\n.szgtr-badge-provider { border-color: rgb(79 140 255 / 45%); color: #3b82f6; }\n\n/* \u6DFB\u52A0\u9762\u677F\u4E0E\u5019\u9009\u884C */\n.szgtr-add-panel,\n.szgtr-hidden-shelf {\n  display: flex;\n  flex-direction: column;\n  gap: 8px;\n  padding: 10px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 12px;\n  background: var(--dsw-alias-bg-layer-2, transparent);\n}\n\n.szgtr-add-head {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  align-items: center;\n}\n\n.szgtr-add-search {\n  flex: 1;\n  min-width: 160px;\n  padding: 4px 8px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 8px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 12px;\n}\n\n.szgtr-candidates {\n  display: flex;\n  flex-direction: column;\n  gap: 6px;\n  max-height: 340px;\n  overflow-y: auto;\n}\n\n.szgtr-candidate {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  align-items: flex-start;\n  justify-content: space-between;\n  padding: 7px 9px;\n  border: 1px solid var(--dsw-alias-border-l1, rgb(0 0 0 / 6%));\n  border-radius: 9px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n}\n\n.szgtr-candidate-main {\n  display: flex;\n  flex: 1;\n  min-width: 200px;\n  flex-direction: column;\n  gap: 2px;\n}\n\n.szgtr-candidate-title {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 5px;\n  align-items: center;\n}\n\n.szgtr-candidate-name {\n  font-size: 12.5px;\n  font-weight: 600;\n}\n\n.szgtr-candidate-meta {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 5px;\n  color: var(--dsw-alias-label-tertiary, rgb(0 0 0 / 45%));\n  font-size: 10.5px;\n  word-break: break-all;\n}\n\n.szgtr-candidate-reason {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 10.5px;\n  line-height: 1.5;\n}\n\n.szgtr-candidate-actions {\n  display: flex;\n  gap: 6px;\n  align-items: center;\n}\n\n/* \u624B\u52A8\u6DFB\u52A0\u8868\u5355\uFF1A\u6536\u5728 <details> \u91CC\uFF0C\u5C55\u5F00\u540E\u4E24\u5217\u6392\u5E03 */\n.szgtr-manual {\n  border-top: 1px dashed var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  padding-top: 8px;\n}\n\n.szgtr-manual > summary {\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 11.5px;\n  cursor: pointer;\n}\n\n.szgtr-manual-form {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));\n  gap: 8px;\n  margin-top: 8px;\n}\n\n.szgtr-field {\n  display: flex;\n  flex-direction: column;\n  gap: 3px;\n  color: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));\n  font-size: 11px;\n}\n\n.szgtr-field input,\n.szgtr-field select {\n  padding: 4px 7px;\n  border: 1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%));\n  border-radius: 7px;\n  background: var(--dsw-alias-bg-layer-3, #fff);\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 12px;\n}\n\n.szgtr-manual-foot {\n  grid-column: 1 / -1;\n  display: flex;\n  flex-wrap: wrap;\n  gap: 8px;\n  align-items: center;\n}\n\n/* \u952E\u76D8\u7126\u70B9\u4E0E\u6309\u94AE\u72B6\u6001\uFF1A\u53EF\u8BBF\u95EE\u6027\u8981\u6C42\u300C\u770B\u5F97\u89C1\u7126\u70B9\u300D\uFF0C\u4E0D\u80FD\u53EA\u9760 hover */\n.szgtr-btn:focus-visible,\n.szgtr-tool:focus-visible,\n.szgtr-acct-drag:focus-visible,\n.szgtr-tool-input:focus-visible,\n.szgtr-add-search:focus-visible,\n.szgtr-range:focus-visible,\n.szgtr-acct-console:focus-visible {\n  outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe);\n  outline-offset: 2px;\n}\n\n.szgtr-bar:focus-visible {\n  outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe);\n  outline-offset: 3px;\n}\n\n/* \u7A84\u5C4F\uFF1A\u5355\u5217\uFF0C\u4EC5\u660E\u7EC6\u8868\u5185\u90E8\u6A2A\u5411\u6EDA\u52A8 */\n@media (max-width: 720px) {\n  .szgtr-root { padding: 14px; }\n  .szgtr-acct-grid { grid-template-columns: 1fr; }\n  .szgtr-balance-value { font-size: 21px; }\n  /* \u7BA1\u7406\u6A21\u5F0F\u4E0B\u7A84\u5C4F\u6539\u4E3A\u7EB5\u5411\u6392\u5217\uFF1A\u5019\u9009\u884C\u7684\u300C\u7C7B\u578B + \u6DFB\u52A0\u300D\u5728\u53F3\u4FA7\u4F1A\u88AB\u6324\u6210\u4E24\u884C\u3002 */\n  .szgtr-candidate { flex-direction: column; }\n  .szgtr-candidate-actions { width: 100%; justify-content: flex-end; }\n  .szgtr-manage-hint { min-width: 0; }\n}\n";
var tagId = "dsh-szg-token-report/report.css";
if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
  const tag = document.createElement("style");
  tag.dataset.plugin = "dsh-szg-token-report";
  tag.dataset.pluginCss = tagId;
  tag.textContent = css;
  document.head.appendChild(tag);
}

// src/client/TokenReport.tsx
var import_jsx_runtime2 = require("react/jsx-runtime");
var RANGES = [
  { id: "today", label: "\u4ECA\u65E5" },
  { id: "7d", label: "\u8FD1 7 \u5929" },
  { id: "30d", label: "\u8FD1 30 \u5929" },
  { id: "all", label: "\u5168\u90E8" }
];
var MODEL_COLORS = ["#4f8cff", "#22c55e", "#f59e0b", "#ef4444", "#a855f7", "#06b6d4", "#ec4899", "#84cc16"];
function Kpi({ value, label, tone, hint }) {
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: `szgtr-kpi${tone === void 0 ? "" : ` szgtr-kpi-${tone}`}`, children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-kpi-value", children: value }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-kpi-label", children: label }),
    hint !== void 0 && hint.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-kpi-hint", children: hint }) : null
  ] });
}
function BucketLine({ label, bucket, previous }) {
  const costDelta = previous == null ? "" : formatDelta(bucket.cost, previous.cost);
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-bucket-line", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-bucket-label", children: label }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-bucket-item", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("b", { children: formatMoney(bucket.cost) }),
      " \u652F\u51FA",
      costDelta.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-delta", children: costDelta }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-bucket-item", children: [
      formatTokens(bucket.total),
      " token"
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-bucket-item", children: [
      formatInt(bucket.calls),
      " \u6B21\u8C03\u7528"
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-bucket-item", children: [
      "\u547D\u4E2D ",
      formatRate(bucket.hitRate)
    ] }),
    bucket.saved > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-bucket-item szgtr-saved", children: [
      "\u7701 ",
      formatMoney(bucket.saved)
    ] }) : null
  ] });
}
function DayChart({ days }) {
  if (days.length < 2) return null;
  const maxTokens = Math.max(1, ...days.map((day) => day.total));
  const maxCost = Math.max(1e-6, ...days.map((day) => day.cost));
  const width = 720;
  const height = 150;
  const padX = 6;
  const step = (width - padX * 2) / days.length;
  const barWidth = Math.max(2, step * 0.62);
  const points = days.map((day, index) => {
    const x = padX + step * index + step / 2;
    const y = height - 24 - day.cost / maxCost * (height - 44);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("svg", { className: "szgtr-chart", viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", role: "img", "aria-label": "\u6BCF\u65E5 token \u4E0E\u652F\u51FA\u8D8B\u52BF", children: [
    days.map((day, index) => {
      const barHeight = Math.max(2, day.total / maxTokens * (height - 44));
      const x = padX + step * index + (step - barWidth) / 2;
      return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
        "rect",
        {
          className: "szgtr-bar",
          x: x.toFixed(1),
          y: (height - 24 - barHeight).toFixed(1),
          width: barWidth.toFixed(1),
          height: barHeight.toFixed(1),
          rx: "2",
          children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("title", { children: `${day.date} \xB7 ${formatTokens(day.total)} token \xB7 ${formatMoney(day.cost)} \xB7 ${day.calls} \u6B21` })
        },
        day.date
      );
    }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("polyline", { className: "szgtr-cost-line", points: points.join(" ") }),
    days.map((day, index) => {
      const x = padX + step * index + step / 2;
      const y = height - 24 - day.cost / maxCost * (height - 44);
      return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("circle", { className: "szgtr-cost-dot", cx: x.toFixed(1), cy: y.toFixed(1), r: "2.4", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("title", { children: `${day.date} \xB7 ${formatMoney(day.cost)}` }) }, `dot-${day.date}`);
    })
  ] });
}
function HourBars({ hours }) {
  const buckets = hours;
  if (buckets.length === 0) return null;
  const max = Math.max(1, ...buckets.map((bucket) => bucket.total));
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-hours", children: buckets.map((bucket) => {
    const peak = bucket.hour >= 9 && bucket.hour < 12 || bucket.hour >= 14 && bucket.hour < 18;
    const height = Math.max(2, Math.round(bucket.total / max * 100));
    return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: `szgtr-hour${peak ? " szgtr-hour-peak" : ""}`, children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-hour-bar", style: { height: `${height}%` } }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-hour-label", children: String(bucket.hour).padStart(2, "0") }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("title", { children: `${bucket.hour}:00 \xB7 ${formatTokens(bucket.total)} token \xB7 ${bucket.calls} \u6B21` })
    ] }, bucket.hour);
  }) });
}
function ModelTable({ models }) {
  if (models.length === 0) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-table-wrap", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("table", { className: "szgtr-table", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("thead", { children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("tr", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u6A21\u578B" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u901A\u9053" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u8C03\u7528" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u8F93\u5165" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u8F93\u51FA" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u7F13\u5B58\u547D\u4E2D" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u547D\u4E2D\u7387" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u4F30\u7B97\u6309\u91CF\u8D39\u7528" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u8BA2\u9605\u7528\u91CF\u53C2\u8003\u4EF7\u503C" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u8282\u7701" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u5355\u4EF7" })
    ] }) }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("tbody", { children: models.map((model, index) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("tr", { children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("td", { className: "szgtr-cell-model", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-dot", style: { background: MODEL_COLORS[index % MODEL_COLORS.length] } }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { title: model.model, children: model.model }),
        model.billingMode === "unpriced" ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-unpriced", title: "\u672A\u767B\u8BB0\u4EF7\u683C", children: "?" }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-provider", title: model.providerLabel, children: model.providerLabel }) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: formatInt(model.calls) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: formatInt(model.input) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: formatInt(model.output) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: formatInt(model.cacheHit) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: formatRate(model.hitRate) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgtr-money", children: formatMoney(model.cost) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgtr-money szgtr-muted", children: formatMoney(model.listCost) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgtr-money szgtr-saved", children: model.saved > 0 ? formatMoney(model.saved) : "\u2014" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgtr-price", title: model.note ?? "", children: model.priceText })
    ] }, `${model.provider}::${model.model}`)) })
  ] }) });
}
function TokenReport({
  useReportState,
  useAccountsState,
  reportRange,
  reportRefresh,
  reportSyncPricing,
  accountsRefresh,
  accountsLayout
}) {
  const state = useReportState((value) => value);
  const accountsState = useAccountsState((value) => value);
  const { data, status, error, range, refreshing, syncing, notice } = state;
  const accountsSection = /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
    AccountSection,
    {
      data: accountsState.data,
      error: accountsState.error,
      refreshing: accountsState.refreshing,
      onRefresh: () => {
        accountsRefresh(true);
      },
      now: Date.now(),
      onLayout: accountsLayout,
      layoutBusy: accountsState.layoutBusy,
      notice: accountsState.notice,
      updatedAt: accountsState.lastSuccessAt,
      retryAt: accountsState.retryAt,
      lastRun: accountsState.lastRun
    }
  );
  const header = /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("header", { className: "szgtr-head", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-head-title", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("h2", { children: "\u672C\u673A\u7528\u91CF\u5206\u6790" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-head-sub", children: data === null ? "\u6570\u636E\u6765\u81EA dsh \u4F1A\u8BDD\u65E5\u5FD7" : `\u7D22\u5F15\uFF1A${data.index.logs} \u4E2A\u65E5\u5FD7 / ${data.index.events} \u4E8B\u4EF6 / ${data.index.rows} \u6761\u7528\u91CF \xB7 ${data.index.cached ? "\u7F13\u5B58\u547D\u4E2D" : `\u626B\u63CF ${data.index.tookMs}ms`} \xB7 ${formatAgo(data.index.generatedAt, Date.now())}` })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-ranges", children: RANGES.map((item) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
      "button",
      {
        type: "button",
        className: `szgtr-range${item.id === range ? " szgtr-range-active" : ""}`,
        "aria-pressed": item.id === range,
        onClick: () => {
          reportRange(item.id);
        },
        children: item.label
      },
      item.id
    )) }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-actions", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgtr-btn", onClick: reportSyncPricing, disabled: syncing, children: syncing ? "\u27F3 \u540C\u6B65\u4E2D\u2026" : "\u27F3 \u540C\u6B65\u4EF7\u683C" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgtr-btn", onClick: reportRefresh, disabled: refreshing, children: refreshing ? "\u91CD\u5EFA\u4E2D\u2026" : "\u91CD\u5EFA\u7D22\u5F15" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("a", { className: "szgtr-btn szgtr-btn-link", href: `${REPORT_CSV_ROUTE}?range=${range}`, download: true, children: "\u5BFC\u51FA CSV" })
    ] })
  ] });
  if (data === null) {
    return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-root", children: [
      accountsSection,
      header,
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: `szgtr-state${status === "error" ? " szgtr-state-error" : ""}`, "aria-live": "polite", children: status === "error" ? `\u52A0\u8F7D\u5931\u8D25\uFF1A${error ?? "\u672A\u77E5\u9519\u8BEF"}` : "\u6B63\u5728\u8BFB\u53D6\u4F1A\u8BDD\u65E5\u5FD7\u2026" })
    ] });
  }
  const toolSources = data.sources.filter((source) => source.source !== "llm");
  const unpricedTotal = data.unpriced.reduce((sum, row) => sum + row.calls, 0);
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-root", children: [
    accountsSection,
    header,
    notice !== null ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-notice", children: notice }) : null,
    error !== null ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-notice szgtr-notice-error", children: [
      "\u5237\u65B0\u5931\u8D25\uFF08\u663E\u793A\u4E0A\u6B21\u7ED3\u679C\uFF09\uFF1A",
      error
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-kpis", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Kpi, { value: formatMoney(data.window.cost), label: `${RANGES.find((item) => item.id === range)?.label ?? ""}\u4F30\u7B97\u6309\u91CF\u8D39\u7528`, tone: "accent" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Kpi, { value: formatTokens(data.window.total), label: "Token", hint: `\u8F93\u5165 ${formatTokens(data.window.input)} / \u8F93\u51FA ${formatTokens(data.window.output)}` }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Kpi, { value: formatInt(data.window.calls), label: "\u6A21\u578B\u8C03\u7528" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Kpi, { value: formatRate(data.window.hitRate), label: "\u7F13\u5B58\u547D\u4E2D\u7387" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Kpi, { value: formatMoney(data.window.listCost), label: "\u8BA2\u9605\u7528\u91CF\u53C2\u8003\u4EF7\u503C", hint: "\u6309\u6807\u4EF7\u6298\u7B97\uFF0C\u4E0D\u662F\u5B9E\u9645\u652F\u51FA" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Kpi, { value: formatMoney(data.window.saved), label: "\u7F13\u5B58\u8282\u7701", tone: "saved" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-hint szgtr-billing-hint", children: "\u53E3\u5F84\u8BF4\u660E\uFF1A\u672C\u673A\u7EDF\u8BA1\u53EA\u53CD\u6620\u8FD9\u53F0\u673A\u5668\u4E0A\u7684\u8C03\u7528\u2014\u2014\u300C\u4F30\u7B97\u6309\u91CF\u8D39\u7528\u300D\u6309\u6309\u91CF\u901A\u9053\u4E0E\u4EBA\u5DE5\u8986\u76D6\u4EF7\u8BA1\u7B97\uFF0C \u300C\u8BA2\u9605\u7528\u91CF\u53C2\u8003\u4EF7\u503C\u300D\u662F\u8BA2\u9605\u901A\u9053\u6309\u6807\u4EF7\u6298\u7B97\u7684\u89C4\u6A21\u53C2\u8003\uFF1B\u8BA2\u9605\u8D39\u4E0E\u8D85\u989D\u8D39\u7528\u4EE5\u4F9B\u5E94\u5546\u8D26\u5355\u4E3A\u51C6\u3002" }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(BucketLine, { label: "\u4ECA\u65E5", bucket: data.today, previous: data.yesterday }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(BucketLine, { label: "\u672C\u6708", bucket: data.month }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(BucketLine, { label: "\u7D2F\u8BA1", bucket: data.totals }),
      data.today.peakTokens > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-hint", children: [
        "\u26A1 \u4ECA\u65E5\u9AD8\u5CF0\u6BB5\uFF08\u5DE5\u4F5C\u65E5 9-12 / 14-18\uFF0CDeepSeek \u4EF7 \xD72\uFF09\uFF1A",
        formatTokens(data.today.peakTokens),
        " token"
      ] }) : null
    ] }),
    unpricedTotal > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card szgtr-warn", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-card-title", children: [
        "\u26A0 \u672A\u767B\u8BB0\u4EF7\u683C\uFF08",
        data.unpriced.length,
        " \u4E2A\u7EC4\u5408 / ",
        formatInt(unpricedTotal),
        " \u6B21\u8C03\u7528\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("ul", { className: "szgtr-unpriced-list", children: data.unpriced.slice(0, 8).map((row) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("li", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("code", { children: [
          row.providerLabel,
          " :: ",
          row.model
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-muted", children: [
          formatInt(row.calls),
          " \u6B21 \xB7 ",
          formatTokens(row.tokens),
          " token"
        ] })
      ] }, `${row.provider}::${row.model}`)) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-hint", children: [
        "\u70B9\u300C\u27F3 \u540C\u6B65\u4EF7\u683C\u300D\u81EA\u52A8\u8865\u4EF7\uFF08OpenRouter \u516C\u5F00\u4EF7\u6298\u7B97\uFF09\uFF0C\u6216\u628A\u4E0B\u9762\u7684\u7247\u6BB5\u5199\u8FDB ",
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("code", { children: data.pricing.path }),
        "\uFF1A"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("pre", { className: "szgtr-pre", children: `{
  "pricing": {
${data.unpriced.slice(0, 3).map((row) => `    ${row.suggestion}`).join(",\n")}
  }
}` })
    ] }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card szgtr-ok", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-card-title", children: "\u2714 \u4F7F\u7528\u4E2D\u7684\u6A21\u578B\u90FD\u5DF2\u767B\u8BB0\u4EF7\u683C" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-hint", children: [
        "\u8986\u76D6\u8868\uFF1A",
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("code", { children: data.pricing.path }),
        data.pricing.updatedAt === null ? "\uFF08\u6682\u65E0\u8986\u76D6\u6761\u76EE\uFF09" : `\uFF08\u66F4\u65B0\u4E8E ${formatDateTime(Date.parse(data.pricing.updatedAt))}\uFF09`,
        " ",
        "\xB7 \u51FA\u5382\u8868 ",
        data.pricing.builtinEntries,
        " \u6761 / \u8986\u76D6 ",
        data.pricing.entries,
        " \u6761"
      ] })
    ] }),
    data.providers.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-card-title", children: "\u6309\u901A\u9053" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-provider-list", children: data.providers.map((provider) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-provider-row", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: `szgtr-tag szgtr-tag-${provider.billingMode}`, children: provider.billingMode === "subscription" ? "\u8BA2\u9605\u5185" : provider.billingMode === "unpriced" ? "\u672A\u767B\u8BB0" : "\u6309\u91CF" }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-provider-name", title: provider.provider, children: provider.providerLabel }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-muted", children: [
          formatInt(provider.calls),
          " \u6B21 \xB7 ",
          formatTokens(provider.total),
          " token"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-money", children: formatMoney(provider.cost) }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-money szgtr-muted", children: [
          "\u53C2\u8003\u4EF7\u503C ",
          formatMoney(provider.listCost)
        ] })
      ] }, provider.provider)) })
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-card-title", children: [
        "\u6309\u6A21\u578B\uFF08",
        data.models.length,
        "\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(ModelTable, { models: data.models })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-card-title", children: "\u6BCF\u65E5\u8D8B\u52BF\uFF08\u67F1 = token\uFF0C\u7EBF = \u652F\u51FA\uFF09" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(DayChart, { days: data.days }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-hint", children: data.days.length > 0 ? `${data.days[0]?.date ?? ""} ~ ${data.days[data.days.length - 1]?.date ?? ""}` : "\u6682\u65E0\u6570\u636E" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-card-title", children: "24 \u5C0F\u65F6\u5206\u5E03\uFF08\u9AD8\u5CF0\u6BB5\u6807\u7EA2\uFF09" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(HourBars, { hours: data.hours })
    ] }),
    data.weeks.length > 1 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-card-title", children: "\u5468\u8D8B\u52BF" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-weeks", children: data.weeks.map((week) => {
        const max = Math.max(1, ...data.weeks.map((item) => item.total));
        return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-week", children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-week-bar", style: { height: `${Math.max(2, Math.round(week.total / max * 100))}%` } }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-week-label", children: formatShortDate(week.week) }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("title", { children: `${week.week} \u8D77 \xB7 ${formatTokens(week.total)} token \xB7 ${formatMoney(week.cost)}` })
        ] }, week.week);
      }) })
    ] }) : null,
    toolSources.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-card-title", children: "\u5DE5\u5177\u7C7B\u8C03\u7528\uFF08\u4E3B\u5BF9\u8BDD\u4E4B\u5916\uFF09" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-sources", children: toolSources.map((source) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-source", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-source-name", children: source.label }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-muted", children: [
          formatInt(source.calls),
          " \u6B21",
          source.units > 0 ? ` \xB7 ${source.units} ${source.unitKind || "\u5355\u5143"}` : ""
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-money", children: formatMoney(source.cost) })
      ] }, source.source)) })
    ] }) : null,
    data.sessions.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("section", { className: "szgtr-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-card-title", children: [
        "\u4F1A\u8BDD\u5206\u5E03\uFF08Top ",
        data.sessions.length,
        "\uFF09"
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgtr-sessions", children: data.sessions.map((session) => {
        const max = Math.max(1, ...data.sessions.map((item) => item.total));
        return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgtr-session", children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-session-id", title: session.sessionId, children: session.sessionId.slice(0, 8) }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-session-bar", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("i", { style: { width: `${Math.max(2, Math.round(session.total / max * 100))}%` } }) }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-muted", children: [
            formatTokens(session.total),
            " \xB7 ",
            formatInt(session.calls),
            " \u6B21"
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-money", children: formatMoney(session.cost) }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-muted szgtr-session-time", title: `${formatDateTime(session.firstTs)} ~ ${formatDateTime(session.lastTs)}`, children: formatAgo(session.lastTs, Date.now()) })
        ] }, session.sessionId);
      }) })
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("footer", { className: "szgtr-foot", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { children: [
        "\u4F1A\u8BDD\u65E5\u5FD7\uFF1A",
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("code", { children: data.index.sessionsRoot })
      ] }),
      data.index.badLines > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-muted", children: [
        "\xB7 \u8DF3\u8FC7\u574F\u884C ",
        data.index.badLines
      ] }) : null,
      data.index.failed.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("span", { className: "szgtr-warn-text", children: [
        "\xB7 ",
        data.index.failed.length,
        " \u4E2A\u4F1A\u8BDD\u8BFB\u53D6\u5931\u8D25"
      ] }) : null,
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgtr-muted", children: "\xB7 \u6570\u636E\u6BCF\u5206\u949F\u81EA\u52A8\u5237\u65B0" })
    ] })
  ] });
}

// src/client/index.ts
var name = "szg-token-report";
var PANEL_ID = "szg-token-report-panel";
var PANEL_ORDER = 29;
function apply(ctx) {
  const slots = ctx.get("slots");
  if (slots === void 0) return;
  const link = createReportLink();
  const accountsLink = createAccountsLink();
  ctx.effect(() => () => {
    link.dispose();
    accountsLink.dispose();
  }, "szg-token-report:host link");
  const injected = () => ({
    hooks: { reportState: link.state, accountsState: accountsLink.state },
    reportRange: (range) => {
      link.selectRange(range);
    },
    reportRefresh: () => {
      link.refresh();
    },
    reportSyncPricing: () => {
      link.syncPricing();
    },
    accountsRefresh: (force) => {
      accountsLink.refresh(force);
    },
    accountsLayout: (op) => {
      accountsLink.layout(op);
    }
  });
  ctx.effect(() => slots.inject("main", () => slots.register({
    name: "main",
    key: PANEL_ID,
    inject: injected
  }, TokenReport)), "szg-token-report:main page");
  ctx.effect(() => slots.inject("sidebar.panellist", () => slots.register({
    name: "sidebar.panellist",
    id: PANEL_ID,
    order: PANEL_ORDER,
    label: "\u7528\u91CF\u62A5\u8868"
  }, SidebarIcon)), "szg-token-report:sidebar entry");
}
function SidebarIcon(props) {
  return (0, import_react2.createElement)(import_dsh_client_ui_primitives.IconDataOutlineRegular, { size: props.size });
}
		return module.exports;
	}
});
//# sourceMappingURL=client.js.map
