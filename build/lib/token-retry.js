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
var token_retry_exports = {};
__export(token_retry_exports, {
  withTokenRetry: () => withTokenRetry
});
module.exports = __toCommonJS(token_retry_exports);
var import_panasonic_comfort_cloud_client = require("panasonic-comfort-cloud-client");
function withTokenRetry(client, login, setConnected) {
  let session = {};
  let disposed = false;
  function checkActive() {
    if (disposed) {
      throw new Error("Comfort Cloud client was disposed.");
    }
  }
  async function renewSession() {
    try {
      await setConnected(false);
      checkActive();
      await login();
      checkActive();
      await setConnected(true);
    } catch (error) {
      client.dispose();
      throw error;
    } finally {
      session = {};
    }
  }
  async function run(request, canRetry = true) {
    var _a;
    if (session.login) {
      await session.login;
    }
    checkActive();
    const startedWith = session;
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof import_panasonic_comfort_cloud_client.TokenExpiredError) || disposed) {
        throw error;
      }
      if (!canRetry) {
        if (startedWith === session) {
          await setConnected(false);
        }
        throw error;
      }
      (_a = startedWith.login) != null ? _a : startedWith.login = renewSession();
      await startedWith.login;
      return run(request, false);
    }
  }
  return {
    getGroups: () => run(() => client.getGroups()),
    getDevice: (...args) => run(() => client.getDevice(...args)),
    getDeviceHistoryData: (...args) => run(() => client.getDeviceHistoryData(...args)),
    setParameters: (...args) => run(() => client.setParameters(...args)),
    dispose: () => {
      disposed = true;
      client.dispose();
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  withTokenRetry
});
//# sourceMappingURL=token-retry.js.map
