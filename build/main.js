"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var utils = __toESM(require("@iobroker/adapter-core"));
var import_panasonic_comfort_cloud_client = require("panasonic-comfort-cloud-client");
var import_state_definitions = require("./lib/state-definitions");
var import_token_retry = require("./lib/token-retry");
var import_app_version = require("./lib/app-version");
var import_stored_login = require("./lib/stored-login");
var import_refresh_diagnostics = require("./lib/refresh-diagnostics");
const REFRESH_INTERVAL_IN_MINUTES_DEFAULT = 5;
const ADAPTER_COMMUNICATION_ERROR_CODE = 5005;
const REFRESH_TOKEN_STATE = "info.refreshToken";
class PanasonicComfortCloud extends utils.Adapter {
  comfortCloudClient = new import_panasonic_comfort_cloud_client.ComfortCloudClient();
  refreshTimeout;
  refreshHistoryTimeout;
  stopping = false;
  activeRefreshes = {};
  refreshIntervalInMinutes = REFRESH_INTERVAL_IN_MINUTES_DEFAULT;
  historyRefreshIntervalInMinutes = 15;
  loggedInOnce = false;
  restartRequested = false;
  /** set only after a login in the browser; rotates with every use */
  refreshToken;
  pendingBrowserLogin;
  browserLoginRequired = false;
  unreachableDevices = /* @__PURE__ */ new Set();
  diagnostics = new import_refresh_diagnostics.RefreshDiagnostics(async (id, value) => {
    try {
      await this.setStateAsync(id, value, true);
    } catch {
      this.log.warn(`Could not update diagnostic state ${id}.`);
    }
  });
  constructor(options = {}) {
    super({
      ...options,
      name: "panasonic-comfort-cloud"
    });
    this.on("ready", this.onReady.bind(this));
    this.on("objectChange", this.onObjectChange.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("message", this.onMessage.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }
  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    var _a, _b, _c, _d, _e, _f, _g, _h, _i, _j, _k, _l, _m, _n;
    const legacyInterval = (_a = this.config) == null ? void 0 : _a.pollinterval;
    if (typeof legacyInterval === "number" && legacyInterval > 0) {
      this.log.info(
        `Migrating refresh interval of ${legacyInterval} minutes to the new setting. Restarting the adapter.`
      );
      await this.updateConfig({ refreshInterval: legacyInterval, pollinterval: null });
      return;
    }
    const configuredInterval = Number((_b = this.config) == null ? void 0 : _b.refreshInterval);
    this.refreshIntervalInMinutes = Number.isFinite(configuredInterval) && configuredInterval > 0 ? configuredInterval : REFRESH_INTERVAL_IN_MINUTES_DEFAULT;
    await this.diagnostics.start();
    this.subscribeStates("*");
    await this.setStateAsync("info.connection", false, true);
    const automatic = !!((_c = this.config) == null ? void 0 : _c.useAppVersionFromAppStore);
    let playStoreVersion;
    let appStoreVersion;
    if (automatic) {
      [playStoreVersion, appStoreVersion] = await Promise.all([(0, import_app_version.getPlayStoreVersion)(), (0, import_app_version.getAppStoreVersion)()]);
      this.log.info(
        `Loaded app versions: Google Play ${playStoreVersion != null ? playStoreVersion : "n/a"}, App Store ${appStoreVersion != null ? appStoreVersion : "n/a"}.`
      );
      if (!playStoreVersion || !appStoreVersion) {
        this.log.warn("Could not load the app version from every store. Trying the remaining versions.");
      }
      const changes = {};
      if (appStoreVersion && appStoreVersion !== this.trimAll((_e = (_d = this.config) == null ? void 0 : _d.appVersionFromAppStore) != null ? _e : "")) {
        changes.appVersionFromAppStore = appStoreVersion;
      }
      if (playStoreVersion && playStoreVersion !== this.trimAll((_g = (_f = this.config) == null ? void 0 : _f.appVersionFromPlayStore) != null ? _g : "")) {
        changes.appVersionFromPlayStore = playStoreVersion;
      }
      if (Object.keys(changes).length > 0) {
        this.log.info("App versions changed. Saving them and restarting the adapter.");
        await this.updateConfig(changes);
        return;
      }
    }
    if (!((_h = this.config) == null ? void 0 : _h.username) || !((_i = this.config) == null ? void 0 : _i.password)) {
      this.log.error("Can not start without username or password. Please open config.");
    } else {
      const candidates = (0, import_app_version.buildCandidates)({
        automatic,
        manualVersion: (_j = this.config) == null ? void 0 : _j.appVersion,
        manualAppType: ((_k = this.config) == null ? void 0 : _k.appType) === "ios" ? import_panasonic_comfort_cloud_client.AppType.IOS : import_panasonic_comfort_cloud_client.AppType.ANDROID,
        playStoreVersion,
        appStoreVersion
      });
      await this.loadRefreshToken();
      try {
        this.log.debug(`Try to login with username ${this.config.username}.`);
        const client = await this.loginWithCandidates(candidates);
        if (!client) {
          return;
        }
        if (this.stopping) {
          client.dispose();
          return;
        }
        this.comfortCloudClient = client;
        this.loggedInOnce = true;
        await this.setStateAsync("info.connection", true, true);
        this.log.debug("Create devices.");
        const groups = await this.comfortCloudClient.getGroups();
        if (this.stopping) {
          return;
        }
        await this.createDevices(groups);
        this.log.debug(`Automativ refresh is set to ${(_l = this.config) == null ? void 0 : _l.automaticRefreshEnabled}.`);
        if ((_m = this.config) == null ? void 0 : _m.automaticRefreshEnabled) {
          this.setupRefreshTimeout();
        }
        if ((_n = this.config) == null ? void 0 : _n.historyEnabled) {
          this.log.debug(`History enabled. Refreshing history.`);
          await this.refreshHistory(groups);
          this.setupHistoryRefreshTimeout();
        }
      } catch (error) {
        await this.handleClientError(error);
      }
    }
  }
  runRefresh(kind, refresh) {
    var _a, _b;
    if (this.stopping) {
      return Promise.resolve();
    }
    (_b = (_a = this.activeRefreshes)[kind]) != null ? _b : _a[kind] = refresh().finally(() => {
      delete this.activeRefreshes[kind];
    });
    return this.activeRefreshes[kind];
  }
  refreshHistory(groups) {
    return this.runRefresh("history", () => this.pollHistory(groups));
  }
  requestDeviceRefresh() {
    return this.runRefresh("devices", () => this.refreshDevices());
  }
  async pollHistory(groups) {
    this.log.debug("Refresh history.");
    await this.diagnostics.track("history", async () => {
      const currentGroups = groups != null ? groups : await this.comfortCloudClient.getGroups();
      return this.updateHistory(currentGroups);
    });
  }
  async updateHistory(groups) {
    let failure;
    const devicesFromService = groups.flatMap((g) => g.devices);
    const deviceInfos = devicesFromService.map((d) => {
      return { guid: d.guid, name: d.name };
    });
    for (const deviceInfo of deviceInfos) {
      const modes = {
        day: import_panasonic_comfort_cloud_client.DataMode.Day,
        month: import_panasonic_comfort_cloud_client.DataMode.Month
      };
      for (const [modeName, dataMode] of Object.entries(modes)) {
        if (this.stopping) {
          return;
        }
        try {
          this.log.debug(`Fetching ${modeName} history for ${deviceInfo.name}`);
          const history = await this.comfortCloudClient.getDeviceHistoryData(
            deviceInfo.guid,
            /* @__PURE__ */ new Date(),
            dataMode
          );
          if (this.stopping) {
            return;
          }
          if (Array.isArray(history == null ? void 0 : history.historyDataList)) {
            let latestData = null;
            for (let i = 0; i < history.historyDataList.length; i++) {
              const data = history.historyDataList[i];
              const index = i.toString().padStart(2, "0");
              const prefix = `${deviceInfo.name}.history.${modeName}.${index}`;
              await this.setStateChangedIfDefinedAsync(
                `${prefix}.dataTime`,
                this.formatHistoryDate(data.dataTime),
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${prefix}.averageSettingTemp`,
                data.averageSettingTemp,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${prefix}.averageInsideTemp`,
                data.averageInsideTemp,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${prefix}.averageOutsideTemp`,
                data.averageOutsideTemp,
                true
              );
              await this.setStateChangedIfDefinedAsync(`${prefix}.consumption`, data.consumption, true);
              await this.setStateChangedIfDefinedAsync(`${prefix}.cost`, data.cost, true);
              await this.setStateChangedIfDefinedAsync(
                `${prefix}.heatConsumptionRate`,
                data.heatConsumptionRate,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${prefix}.coolConsumptionRate`,
                data.coolConsumptionRate,
                true
              );
              if (modeName === "day") {
                if (data.consumption !== -255) {
                  if (!latestData || data.dataTime > latestData.dataTime) {
                    latestData = data;
                  }
                }
                const currentHour = (/* @__PURE__ */ new Date()).getHours();
                const previousHour = currentHour === 0 ? 23 : currentHour - 1;
                if (currentHour > 0) {
                  let hourStr = "";
                  if (data.dataTime.length === 10) {
                    hourStr = data.dataTime.substring(8, 10);
                  } else if (data.dataTime.length === 11) {
                    hourStr = data.dataTime.substring(9, 11);
                  }
                  const dataHour = parseInt(hourStr, 10);
                  if (dataHour === previousHour) {
                    const lastHourPrefix = `${deviceInfo.name}.history.lastHour`;
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.dataTime`,
                      this.formatHistoryDate(data.dataTime),
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.averageSettingTemp`,
                      data.averageSettingTemp,
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.averageInsideTemp`,
                      data.averageInsideTemp,
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.averageOutsideTemp`,
                      data.averageOutsideTemp,
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.consumption`,
                      data.consumption,
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.cost`,
                      data.cost,
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.heatConsumptionRate`,
                      data.heatConsumptionRate,
                      true
                    );
                    await this.setStateChangedIfDefinedAsync(
                      `${lastHourPrefix}.coolConsumptionRate`,
                      data.coolConsumptionRate,
                      true
                    );
                  }
                }
              }
            }
            if (modeName === "day" && latestData) {
              this.log.debug(
                `Updating history.current using latest available data: ${latestData.dataTime}`
              );
              const currentPrefix = `${deviceInfo.name}.history.current`;
              const now = /* @__PURE__ */ new Date();
              const formattedTime = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
              await this.setStateChangedIfDefinedAsync(`${currentPrefix}.dataTime`, formattedTime, true);
              await this.setStateChangedIfDefinedAsync(
                `${currentPrefix}.averageSettingTemp`,
                latestData.averageSettingTemp,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${currentPrefix}.averageInsideTemp`,
                latestData.averageInsideTemp,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${currentPrefix}.averageOutsideTemp`,
                latestData.averageOutsideTemp,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${currentPrefix}.consumption`,
                latestData.consumption,
                true
              );
              await this.setStateChangedIfDefinedAsync(`${currentPrefix}.cost`, latestData.cost, true);
              await this.setStateChangedIfDefinedAsync(
                `${currentPrefix}.heatConsumptionRate`,
                latestData.heatConsumptionRate,
                true
              );
              await this.setStateChangedIfDefinedAsync(
                `${currentPrefix}.coolConsumptionRate`,
                latestData.coolConsumptionRate,
                true
              );
            }
          } else {
            failure != null ? failure : failure = `Missing ${modeName} history for ${deviceInfo.name}`;
          }
        } catch (e) {
          failure != null ? failure : failure = `Could not refresh ${modeName} history for ${deviceInfo.name}`;
          this.log.warn(`Failed to fetch history ${modeName} for ${deviceInfo.name}: ${String(e)}`);
          if (e instanceof import_panasonic_comfort_cloud_client.AppVersionRejectedError) {
            await this.handleClientError(e);
          }
        }
      }
    }
    return failure;
  }
  async setStateChangedIfDefinedAsync(id, val, ack) {
    if (val !== void 0 && val !== null) {
      await this.setStateChangedAsync(id, val, ack);
    }
  }
  isCurrentHour(dataTime) {
    let hourStr = "";
    if (dataTime.length === 10) {
      hourStr = dataTime.substring(8, 10);
    } else if (dataTime.length === 11) {
      hourStr = dataTime.substring(9, 11);
    } else {
      return false;
    }
    const hour = parseInt(hourStr, 10);
    return hour === (/* @__PURE__ */ new Date()).getHours();
  }
  formatHistoryDate(dataTime) {
    if (dataTime.length === 10) {
      const year = dataTime.substring(0, 4);
      const month = dataTime.substring(4, 6);
      const day = dataTime.substring(6, 8);
      const hour = dataTime.substring(8, 10);
      return `${year}-${month}-${day} ${hour}:00:00`;
    } else if (dataTime.length === 11) {
      const year = dataTime.substring(0, 4);
      const month = dataTime.substring(4, 6);
      const day = dataTime.substring(6, 8);
      const hour = dataTime.substring(9, 11);
      return `${year}-${month}-${day} ${hour}:00:00`;
    } else if (dataTime.length === 8) {
      const year = dataTime.substring(0, 4);
      const month = dataTime.substring(4, 6);
      const day = dataTime.substring(6, 8);
      return `${year}-${month}-${day}`;
    }
    return dataTime;
  }
  async refreshDeviceStates(device) {
    this.log.debug(`Refresh device ${device.name} (${device.guid}).`);
    this.log.debug(`${device.name}: guid => ${device.guid}.`);
    for (const stateDef of import_state_definitions.deviceStates) {
      if (stateDef.id === "guid") {
        continue;
      }
      const value = device[stateDef.id];
      this.log.debug(`${device.name}: ${stateDef.id} => ${value}.`);
      if (value !== void 0) {
        await this.setStateChangedAsync(`${device.name}.${stateDef.id}`, value, true);
      } else if (stateDef.id === "connected") {
        await this.setStateChangedAsync(`${device.name}.connected`, true, true);
      }
    }
    if (device.name && this.unreachableDevices.delete(device.name)) {
      this.log.info(`Device ${device.name} is reachable again.`);
    }
    this.log.debug(`Refresh device ${device.name} finished.`);
  }
  async refreshDevice(guid, deviceName) {
    try {
      const encodedGuid = this.encodeGuidForPath(guid);
      const device = await this.comfortCloudClient.getDevice(encodedGuid, deviceName);
      if (!device) {
        return `Missing device data for ${deviceName}`;
      }
      device.name = deviceName;
      device.guid = guid;
      await this.refreshDeviceStates(device);
    } catch (error) {
      await this.handleDeviceError(deviceName, error);
      return (0, import_refresh_diagnostics.describeRefreshError)(`Could not refresh ${deviceName}`, error);
    }
  }
  async refreshDevices() {
    await this.diagnostics.track("devices", () => this.updateDevices());
  }
  async updateDevices() {
    try {
      this.log.debug("Refresh all devices.");
      const groups = await this.comfortCloudClient.getGroups();
      if (this.stopping) {
        return;
      }
      await this.setStateAsync("info.connection", true, true);
      const devices = groups.flatMap((g) => g.devices);
      const results = await Promise.allSettled(
        devices.map((device) => this.refreshDevice(device.guid, device.name))
      );
      let failure;
      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason;
        }
        failure != null ? failure : failure = result.value;
      }
      return failure;
    } catch (error) {
      await this.handleClientError(error);
      return (0, import_refresh_diagnostics.describeRefreshError)("Device refresh failed", error);
    }
  }
  async createDevices(groups) {
    const devicesFromService = groups.flatMap((g) => g.devices);
    const deviceInfos = devicesFromService.map((d) => {
      return { guid: d.guid, name: d.name };
    });
    await Promise.all(
      deviceInfos.map(async (deviceInfo) => {
        var _a;
        this.log.debug(`Device info from group ${deviceInfo.guid}, ${deviceInfo.name}.`);
        let device = null;
        try {
          const encodedGuid = this.encodeGuidForPath(deviceInfo.guid);
          device = await this.comfortCloudClient.getDevice(encodedGuid, deviceInfo.name);
        } catch (error) {
          await this.handleDeviceError(deviceInfo.name, error);
          return;
        }
        if (device != null) {
          await this.setObjectNotExistsAsync(deviceInfo.name, {
            type: "device",
            common: {
              name: deviceInfo.name
            },
            native: {}
          });
          for (const stateDef of import_state_definitions.deviceStates) {
            const common = {
              name: stateDef.id,
              role: stateDef.role,
              write: stateDef.write,
              type: stateDef.type,
              read: stateDef.read !== void 0 ? stateDef.read : true,
              // default read to true
              def: stateDef.id === "guid" ? deviceInfo.guid : stateDef.def !== void 0 ? stateDef.def : device[stateDef.id]
            };
            if (stateDef.states) {
              common.states = stateDef.states;
            }
            await this.setObjectNotExistsAsync(`${deviceInfo.name}.${stateDef.id}`, {
              type: "state",
              common,
              native: {}
            });
          }
          await this.migrateAirSwingStates(`${deviceInfo.name}.airSwingLR`);
          this.log.info(`Device ${deviceInfo.name} created.`);
          if ((_a = this.config) == null ? void 0 : _a.historyEnabled) {
            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history`, {
              type: "channel",
              common: { name: "History Data", role: "info" },
              native: {}
            });
            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.current`, {
              type: "channel",
              common: { name: "Current Hourly History", role: "info" },
              native: {}
            });
            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.lastHour`, {
              type: "channel",
              common: { name: "Last Completed Hour History", role: "info" },
              native: {}
            });
            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.day`, {
              type: "channel",
              common: { name: "Daily History", role: "info" },
              native: {}
            });
            for (let i = 0; i <= 24; i++) {
              const index = i.toString().padStart(2, "0");
              await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.day.${index}`, {
                type: "channel",
                common: { name: `Hour ${index}`, role: "info" },
                native: {}
              });
            }
            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.month`, {
              type: "channel",
              common: { name: "Monthly History", role: "info" },
              native: {}
            });
            for (let i = 0; i <= 31; i++) {
              const index = i.toString().padStart(2, "0");
              await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.month.${index}`, {
                type: "channel",
                common: { name: `Day ${index}`, role: "info" },
                native: {}
              });
            }
            const historyStates = (0, import_state_definitions.getHistoryStates)();
            for (const [id, def] of Object.entries(historyStates)) {
              await this.setObjectNotExistsAsync(`${deviceInfo.name}.${id}`, {
                type: "state",
                common: def,
                native: {}
              });
            }
          }
        }
      })
    );
    this.log.debug("Device creation completed.");
  }
  /**
   * RightMid was listed as 3, but the cloud uses 5. extendObject() cannot remove the old key.
   *
   * @param id state of the horizontal air swing
   */
  async migrateAirSwingStates(id) {
    var _a;
    const obj = await this.getObjectAsync(id);
    const states = (_a = obj == null ? void 0 : obj.common) == null ? void 0 : _a.states;
    if (obj && (states == null ? void 0 : states[3]) === "RightMid") {
      delete states[3];
      states[5] = "RightMid";
      await this.setObjectAsync(id, obj);
    }
  }
  async updateDevice(deviceName, stateName, state) {
    if (import_state_definitions.readonlyStateNames.includes(stateName)) {
      return;
    }
    if (!state.ack) {
      const stateObj = await this.getObjectAsync(`${deviceName}.${stateName}`);
      const stateCommon = stateObj == null ? void 0 : stateObj.common;
      if ((stateCommon == null ? void 0 : stateCommon.write) == false) {
        return;
      }
      const guidState = await this.getStateAsync(`${deviceName}.guid`);
      this.log.debug(`Update device guid=${guidState == null ? void 0 : guidState.val} state=${stateName}`);
      const parameters = {};
      parameters[stateName] = state.val;
      if (!(guidState == null ? void 0 : guidState.val)) {
        return;
      }
      try {
        this.log.debug(`Set device parameter ${JSON.stringify(parameters)} for device ${guidState == null ? void 0 : guidState.val}`);
        await this.comfortCloudClient.setParameters(guidState == null ? void 0 : guidState.val, parameters);
        this.log.debug(`Refresh device ${deviceName}`);
        await this.refreshDevice(guidState == null ? void 0 : guidState.val, deviceName);
      } catch (error) {
        await this.handleClientError(error);
      }
    }
  }
  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback
   */
  onUnload(callback) {
    this.stopping = true;
    try {
      if (this.refreshTimeout) {
        this.clearTimeout(this.refreshTimeout);
      }
      if (this.refreshHistoryTimeout) {
        this.clearTimeout(this.refreshHistoryTimeout);
      }
      this.comfortCloudClient.dispose();
      this.log.info("cleaned everything up...");
    } catch {
      this.log.warn("Could not finish adapter cleanup.");
    } finally {
      void this.diagnostics.stop().finally(callback);
    }
  }
  /**
   * Is called if a subscribed object changes
   *
   * @param id
   * @param obj
   */
  onObjectChange(id, obj) {
    if (obj) {
      this.log.info(`object ${id} changed: ${JSON.stringify(obj)}`);
    } else {
      this.log.info(`object ${id} deleted`);
    }
  }
  /**
   * Is called if a subscribed state changes
   *
   * @param id
   * @param state
   */
  async onStateChange(id, state) {
    if (!state || state.ack) {
      return;
    }
    if (id.includes(".commands.")) {
      const elements = id.split(".");
      const stateName = elements[elements.length - 1];
      if (stateName == "manualRefresh" && state.val) {
        try {
          await this.requestDeviceRefresh();
          await this.setStateAsync(id, state, true);
        } catch (error) {
          await this.handleClientError(error);
        }
        await this.setStateAsync(id, false, true);
      } else if (stateName == "refreshHistory" && state.val) {
        try {
          await this.refreshHistory();
          await this.setStateAsync(id, state, true);
        } catch (error) {
          await this.handleClientError(error);
        }
        await this.setStateAsync(id, false, true);
      }
    } else if (!id.includes(".info.")) {
      const elements = id.split(".");
      const deviceName = elements[elements.length - 2];
      const stateName = elements[elements.length - 1];
      try {
        await this.updateDevice(deviceName, stateName, state);
      } catch (error) {
        await this.handleClientError(error);
      }
      this.log.info(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
    }
  }
  /**
   * Handles the buttons of the browser login in the adapter settings.
   *
   * @param obj message from the admin UI
   */
  async onMessage(obj) {
    var _a;
    let response;
    try {
      if (obj.command === "startBrowserLogin") {
        this.pendingBrowserLogin = new import_panasonic_comfort_cloud_client.ComfortCloudClient().startBrowserLogin();
        response = { openUrl: this.pendingBrowserLogin.url };
      } else if (obj.command === "completeBrowserLogin") {
        await this.completeBrowserLogin((_a = obj.message) == null ? void 0 : _a.callbackUrl);
        response = { result: "Login successful. The adapter restarts now." };
      } else {
        response = { error: `Unknown command ${obj.command}` };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn(`Browser login failed: ${message}`);
      response = { error: message };
    }
    if (obj.callback) {
      this.sendTo(obj.from, obj.command, response, obj.callback);
    }
    if (response.result) {
      this.restart();
    }
  }
  async completeBrowserLogin(callbackUrl) {
    if (!this.config.username || !this.config.password) {
      throw new Error("Please save username and password first.");
    }
    if (!this.pendingBrowserLogin) {
      throw new Error("Please open the Panasonic login first.");
    }
    if (!callbackUrl) {
      throw new Error("Please enter the callback address.");
    }
    const client = new import_panasonic_comfort_cloud_client.ComfortCloudClient();
    try {
      const refreshToken = await client.completeBrowserLogin(this.pendingBrowserLogin, callbackUrl);
      if (!refreshToken) {
        throw new Error("Panasonic did not return a refresh token.");
      }
      this.pendingBrowserLogin = void 0;
      this.comfortCloudClient.dispose();
      this.refreshToken = refreshToken;
      await this.saveRefreshToken();
    } finally {
      client.dispose();
    }
  }
  async loadRefreshToken() {
    const state = await this.getStateAsync(REFRESH_TOKEN_STATE);
    if (typeof (state == null ? void 0 : state.val) !== "string" || !state.val) {
      return;
    }
    try {
      this.refreshToken = (0, import_stored_login.parseStoredLogin)(this.decrypt(state.val), this.config.username);
    } catch {
      this.log.warn("The saved browser login is unreadable and is ignored.");
    }
  }
  /** Stored as a state because writing the instance config restarts the adapter on every rotation (#127). */
  async saveRefreshToken() {
    const value = this.refreshToken ? this.encrypt((0, import_stored_login.serializeStoredLogin)(this.config.username, this.refreshToken)) : "";
    await this.setStateAsync(REFRESH_TOKEN_STATE, value, true);
  }
  onTokenChange(refreshToken) {
    this.log.debug("Comfort Cloud token was refreshed.");
    if (this.refreshToken) {
      this.refreshToken = refreshToken;
      this.saveRefreshToken().catch((error) => this.log.error(`Could not save the login: ${String(error)}`));
    }
  }
  async login(client) {
    var _a;
    if (this.refreshToken) {
      try {
        await client.login(this.config.username, this.config.password, this.refreshToken);
        return;
      } catch (error) {
        if (!(error instanceof import_panasonic_comfort_cloud_client.AuthenticationError) || ((_a = error.details) == null ? void 0 : _a.error) !== "invalid_grant") {
          throw error;
        }
        this.log.warn("The saved browser login is no longer valid. Trying username and password.");
        this.refreshToken = void 0;
        await this.saveRefreshToken();
      }
    }
    if (this.browserLoginRequired) {
      throw new import_panasonic_comfort_cloud_client.InteractiveLoginRequiredError();
    }
    await client.login(this.config.username, this.config.password);
  }
  /**
   * Tries the candidates in order and returns the first client the Comfort Cloud API accepts.
   * Only a rejected app version (4106) moves on to the next candidate; any other error is thrown.
   *
   * @param candidates ordered (version, platform) pairs
   */
  async loginWithCandidates(candidates) {
    const rejected = [];
    for (const candidate of candidates) {
      const client = new import_panasonic_comfort_cloud_client.ComfortCloudClient(candidate.version, candidate.appType, {
        onTokenChange: ({ refreshToken }) => this.onTokenChange(refreshToken)
      });
      const pair = `${client.appVersion} (${(0, import_app_version.platformName)(client.appType)})`;
      try {
        await this.login(client);
        this.log.info(`Login successful with app version ${pair}.`);
        return (0, import_token_retry.withTokenRetry)(
          client,
          () => {
            this.log.info("Comfort Cloud token expired. Logging in again.");
            return this.login(client);
          },
          (connected) => this.setStateAsync("info.connection", connected, true)
        );
      } catch (error) {
        client.dispose();
        if (error instanceof import_panasonic_comfort_cloud_client.AppVersionRejectedError) {
          this.log.warn(`App version ${pair} was rejected by Comfort Cloud. Code=${error.code}.`);
          rejected.push(pair);
          continue;
        }
        throw error;
      }
    }
    this.log.error(
      `Comfort Cloud rejected all app versions: ${rejected.join(", ")}. Code=4106. Set a current app version and platform manually in the adapter settings.`
    );
    return void 0;
  }
  restartOnRejectedAppVersion(error) {
    this.log.warn(
      `App version ${error.appVersion} (${(0, import_app_version.platformName)(error.appType)}) is no longer accepted. Code=${error.code}. Restarting the adapter to load the current app version.`
    );
    if (this.restartRequested) {
      return;
    }
    this.restartRequested = true;
    this.restart();
  }
  async handleDeviceError(deviceName, error) {
    this.log.debug(`Try to handle device error for ${deviceName}.`);
    await this.setStateChangedAsync(`${deviceName}.connected`, false, true);
    if (error instanceof import_panasonic_comfort_cloud_client.AppVersionRejectedError && this.loggedInOnce) {
      await this.setStateAsync("info.connection", false, true);
      this.restartOnRejectedAppVersion(error);
    } else if (error instanceof import_panasonic_comfort_cloud_client.ServiceError && error.code === ADAPTER_COMMUNICATION_ERROR_CODE) {
      if (!this.unreachableDevices.has(deviceName)) {
        this.unreachableDevices.add(deviceName);
        this.log.warn(
          `Device ${deviceName} is not reachable by the Comfort Cloud (Code=${error.code}). Is it offline? Further errors are logged at debug level until it is reachable again.`
        );
      } else {
        this.log.debug(`Device ${deviceName} is still not reachable. Code=${error.code}.`);
      }
    } else if (error instanceof import_panasonic_comfort_cloud_client.ServiceError) {
      this.log.error(
        `Service error when connecting to device ${deviceName}: ${error.message}. Code=${error.code}.`
      );
      this.log.debug(`Stack: ${error.stack}`);
    } else if (error instanceof Error) {
      this.log.error(`Unknown error when connecting to device ${deviceName}: ${error}.`);
      this.log.debug(`Stack: ${error.stack}`);
    }
  }
  async handleClientError(error) {
    this.log.debug("Try to handle error.");
    if (error instanceof import_panasonic_comfort_cloud_client.AppVersionRejectedError) {
      await this.setStateAsync("info.connection", false, true);
      if (this.loggedInOnce) {
        this.restartOnRejectedAppVersion(error);
      } else {
        this.log.error(
          `App version ${error.appVersion} (${(0, import_app_version.platformName)(error.appType)}) was rejected. Code=${error.code}.`
        );
      }
    } else if (error instanceof import_panasonic_comfort_cloud_client.InteractiveLoginRequiredError) {
      await this.setStateAsync("info.connection", false, true);
      const message = 'Panasonic requires an additional login step (e.g. SMS verification). Please log in with the browser once, see "Login with SMS verification" in the adapter settings.';
      if (this.browserLoginRequired) {
        this.log.debug(message);
      } else {
        this.browserLoginRequired = true;
        this.log.error(message);
      }
    } else if (error instanceof import_panasonic_comfort_cloud_client.AuthenticationError) {
      await this.setStateAsync("info.connection", false, true);
      this.log.error(`Login failed, please check username and password: ${error.message}`);
    } else if (error instanceof import_panasonic_comfort_cloud_client.ServiceError) {
      await this.setStateAsync("info.connection", false, true);
      this.log.error(`Service error: ${error.message}. Code=${error.code}. Stack: ${error.stack}`);
    } else if (error instanceof Error) {
      this.log.error(`Unknown error: ${error}. Stack: ${error.stack}`);
    }
  }
  setupRefreshTimeout() {
    if (this.stopping) {
      return;
    }
    if (this.refreshTimeout) {
      this.clearTimeout(this.refreshTimeout);
    }
    this.log.debug("setupRefreshTimeout");
    const refreshIntervalInMilliseconds = this.refreshIntervalInMinutes * 60 * 1e3;
    this.log.debug(`refreshIntervalInMilliseconds=${refreshIntervalInMilliseconds}`);
    this.refreshTimeout = this.setTimeout(this.refreshTimeoutFunc.bind(this), refreshIntervalInMilliseconds);
  }
  async refreshTimeoutFunc() {
    this.refreshTimeout = void 0;
    this.log.debug(`refreshTimeoutFunc started.`);
    try {
      await this.requestDeviceRefresh();
    } catch (error) {
      await this.handleClientError(error);
    } finally {
      this.setupRefreshTimeout();
    }
  }
  setupHistoryRefreshTimeout() {
    if (this.stopping) {
      return;
    }
    if (this.refreshHistoryTimeout) {
      this.clearTimeout(this.refreshHistoryTimeout);
    }
    this.log.debug("setupHistoryRefreshTimeout");
    const refreshIntervalInMilliseconds = this.historyRefreshIntervalInMinutes * 60 * 1e3;
    this.refreshHistoryTimeout = this.setTimeout(
      this.refreshHistoryTimeoutFunc.bind(this),
      refreshIntervalInMilliseconds
    );
  }
  async refreshHistoryTimeoutFunc() {
    var _a;
    this.refreshHistoryTimeout = void 0;
    this.log.debug(`refreshHistoryTimeoutFunc started.`);
    try {
      if ((_a = this.config) == null ? void 0 : _a.historyEnabled) {
        await this.refreshHistory();
      }
    } catch (error) {
      this.log.warn(`Failed to refresh history: ${String(error)}`);
    } finally {
      this.setupHistoryRefreshTimeout();
    }
  }
  trimAll(text) {
    const newText = text.trim().replace(/(\r\n|\n|\r)/gm, "");
    return newText;
  }
  encodeGuidForPath(guid) {
    try {
      return encodeURIComponent(decodeURIComponent(guid));
    } catch {
      return encodeURIComponent(guid);
    }
  }
}
if (module.parent) {
  module.exports = (options) => new PanasonicComfortCloud(options);
} else {
  (() => new PanasonicComfortCloud())();
}
//# sourceMappingURL=main.js.map
