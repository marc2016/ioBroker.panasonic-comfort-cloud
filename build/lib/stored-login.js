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
var stored_login_exports = {};
__export(stored_login_exports, {
  parseStoredLogin: () => parseStoredLogin,
  serializeStoredLogin: () => serializeStoredLogin
});
module.exports = __toCommonJS(stored_login_exports);
function serializeStoredLogin(username, refreshToken) {
  return JSON.stringify({ username, refreshToken });
}
function parseStoredLogin(value, username) {
  const stored = JSON.parse(value);
  return stored.username === username && typeof stored.refreshToken === "string" ? stored.refreshToken : void 0;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  parseStoredLogin,
  serializeStoredLogin
});
//# sourceMappingURL=stored-login.js.map
