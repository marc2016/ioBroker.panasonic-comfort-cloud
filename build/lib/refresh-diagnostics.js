"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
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
var refresh_diagnostics_exports = {};
__export(refresh_diagnostics_exports, {
  RefreshDiagnostics: () => RefreshDiagnostics,
  describeRefreshError: () => describeRefreshError
});
module.exports = __toCommonJS(refresh_diagnostics_exports);
var import_panasonic_comfort_cloud_client = require("panasonic-comfort-cloud-client");
const states = {
  devices: {
    active: "refreshInProgress",
    attempt: "lastRefreshAttempt",
    success: "lastSuccessfulRefresh"
  },
  history: {
    active: "historyRefreshInProgress",
    attempt: "lastHistoryRefreshAttempt",
    success: "lastSuccessfulHistoryRefresh"
  }
};
function describeRefreshError(context, error) {
  if (error instanceof import_panasonic_comfort_cloud_client.ServiceError) {
    return `${context} (HTTP ${error.httpCode}, code ${error.code})`;
  }
  return context;
}
class RefreshDiagnostics {
  /** @param write publishes a state and handles write failures */
  constructor(write) {
    this.write = write;
  }
  active = { devices: 0, history: 0 };
  consecutiveErrors = 0;
  stopped = false;
  writes = Promise.resolve();
  /** Reset per-run counters and activity while retaining timestamps from previous runs. */
  start() {
    return this.publish({
      refreshInProgress: false,
      historyRefreshInProgress: false,
      consecutiveErrors: 0,
      lastError: ""
    });
  }
  /** Finish pending writes and clear activity flags before the adapter stops. */
  stop() {
    this.stopped = true;
    return this.publish({ refreshInProgress: false, historyRefreshInProgress: false });
  }
  /**
   * Record an attempt and its outcome, including failures handled within a cycle.
   *
   * @param kind devices or history
   * @param refresh returns the first partial failure, or undefined for a complete refresh
   */
  async track(kind, refresh) {
    if (this.stopped) {
      return;
    }
    const ids = states[kind];
    this.active[kind]++;
    let failure;
    try {
      await this.publish({ [ids.attempt]: (/* @__PURE__ */ new Date()).toISOString(), [ids.active]: true });
      if (!this.stopped) {
        failure = await refresh();
      }
    } catch (error) {
      failure = describeRefreshError("Refresh failed", error);
      throw error;
    } finally {
      this.active[kind]--;
      if (!this.stopped) {
        const values = { [ids.active]: this.active[kind] > 0 };
        if (!failure) {
          values[ids.success] = (/* @__PURE__ */ new Date()).toISOString();
        }
        if (kind === "devices") {
          this.consecutiveErrors = failure ? this.consecutiveErrors + 1 : 0;
          values.consecutiveErrors = this.consecutiveErrors;
          values.lastError = failure != null ? failure : "";
        }
        await this.publish(values);
      }
    }
  }
  // Keep start, completion and unload notifications in order when calls race.
  publish(values) {
    this.writes = this.writes.then(async () => {
      await Promise.all(Object.entries(values).map(([id, value]) => this.write(`info.${id}`, value)));
    });
    return this.writes;
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  RefreshDiagnostics,
  describeRefreshError
});
//# sourceMappingURL=refresh-diagnostics.js.map
