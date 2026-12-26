/*
 * Created with @iobroker/create-adapter v1.16.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import * as utils from '@iobroker/adapter-core';

import type { BrowserLogin, Device, Group, Parameters } from 'panasonic-comfort-cloud-client';
import {
    AppType,
    AppVersionRejectedError,
    AuthenticationError,
    ComfortCloudClient,
    InteractiveLoginRequiredError,
    ServiceError,
    DataMode,
} from 'panasonic-comfort-cloud-client';

import { deviceStates, readonlyStateNames, getHistoryStates } from './lib/state-definitions';
import { type CloudRequests, withTokenRetry } from './lib/token-retry';
import {
    buildCandidates,
    getAppStoreVersion,
    getPlayStoreVersion,
    platformName,
    type AppVersionCandidate,
} from './lib/app-version';
import { parseStoredLogin, serializeStoredLogin } from './lib/stored-login';
import { describeRefreshError, RefreshDiagnostics } from './lib/refresh-diagnostics';

const REFRESH_INTERVAL_IN_MINUTES_DEFAULT = 5;
// returned by the Comfort Cloud API when the cloud cannot reach the device (e.g. powered off)
const ADAPTER_COMMUNICATION_ERROR_CODE = 5005;

const REFRESH_TOKEN_STATE = 'info.refreshToken';

class PanasonicComfortCloud extends utils.Adapter {
    private comfortCloudClient: CloudRequests = new ComfortCloudClient();

    private refreshTimeout: ioBroker.Timeout | undefined;
    private refreshHistoryTimeout: ioBroker.Timeout | undefined;
    private stopping = false;
    private readonly activeRefreshes: Partial<Record<'devices' | 'history', Promise<void>>> = {};
    private refreshIntervalInMinutes = REFRESH_INTERVAL_IN_MINUTES_DEFAULT;
    private readonly historyRefreshIntervalInMinutes = 15;
    private loggedInOnce = false;
    private restartRequested = false;
    /** set only after a login in the browser; rotates with every use */
    private refreshToken: string | undefined;
    private pendingBrowserLogin: BrowserLogin | undefined;
    private browserLoginRequired = false;
    private readonly unreachableDevices = new Set<string>();
    private readonly diagnostics = new RefreshDiagnostics(async (id, value) => {
        try {
            await this.setStateAsync(id, value, true);
        } catch {
            this.log.warn(`Could not update diagnostic state ${id}.`);
        }
    });
    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'panasonic-comfort-cloud',
        });

        this.on('ready', this.onReady.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {
        // the admin UI stored the interval as "pollinterval" by mistake, so it was never used: migrate it once
        const legacyInterval = this.config?.pollinterval;
        if (typeof legacyInterval === 'number' && legacyInterval > 0) {
            this.log.info(
                `Migrating refresh interval of ${legacyInterval} minutes to the new setting. Restarting the adapter.`,
            );
            await this.updateConfig({ refreshInterval: legacyInterval, pollinterval: null });
            return;
        }
        const configuredInterval = Number(this.config?.refreshInterval);
        this.refreshIntervalInMinutes =
            Number.isFinite(configuredInterval) && configuredInterval > 0
                ? configuredInterval
                : REFRESH_INTERVAL_IN_MINUTES_DEFAULT;
        await this.diagnostics.start();
        this.subscribeStates('*');

        await this.setStateAsync('info.connection', false, true);

        const automatic = !!this.config?.useAppVersionFromAppStore;
        let playStoreVersion: string | undefined;
        let appStoreVersion: string | undefined;
        if (automatic) {
            [playStoreVersion, appStoreVersion] = await Promise.all([getPlayStoreVersion(), getAppStoreVersion()]);
            this.log.info(
                `Loaded app versions: Google Play ${playStoreVersion ?? 'n/a'}, App Store ${appStoreVersion ?? 'n/a'}.`,
            );
            if (!playStoreVersion || !appStoreVersion) {
                this.log.warn('Could not load the app version from every store. Trying the remaining versions.');
            }

            // only write changed, non-secret fields: updateConfig() encrypts encryptedNative fields itself (#140)
            const changes: Partial<ioBroker.AdapterConfig> = {};
            if (appStoreVersion && appStoreVersion !== this.trimAll(this.config?.appVersionFromAppStore ?? '')) {
                changes.appVersionFromAppStore = appStoreVersion;
            }
            if (playStoreVersion && playStoreVersion !== this.trimAll(this.config?.appVersionFromPlayStore ?? '')) {
                changes.appVersionFromPlayStore = playStoreVersion;
            }
            if (Object.keys(changes).length > 0) {
                this.log.info('App versions changed. Saving them and restarting the adapter.');
                await this.updateConfig(changes);
                return;
            }
        }

        if (!this.config?.username || !this.config?.password) {
            this.log.error('Can not start without username or password. Please open config.');
        } else {
            const candidates = buildCandidates({
                automatic,
                manualVersion: this.config?.appVersion,
                manualAppType: this.config?.appType === 'ios' ? AppType.IOS : AppType.ANDROID,
                playStoreVersion,
                appStoreVersion,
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
                await this.setStateAsync('info.connection', true, true);
                this.log.debug('Create devices.');
                const groups = await this.comfortCloudClient.getGroups();
                if (this.stopping) {
                    return;
                }
                await this.createDevices(groups);

                this.log.debug(`Automativ refresh is set to ${this.config?.automaticRefreshEnabled}.`);
                if (this.config?.automaticRefreshEnabled) {
                    this.setupRefreshTimeout();
                }

                if (this.config?.historyEnabled) {
                    this.log.debug(`History enabled. Refreshing history.`);
                    await this.refreshHistory(groups);
                    this.setupHistoryRefreshTimeout();
                }
            } catch (error) {
                await this.handleClientError(error);
            }
        }
    }

    private runRefresh(kind: 'devices' | 'history', refresh: () => Promise<void>): Promise<void> {
        if (this.stopping) {
            return Promise.resolve();
        }
        this.activeRefreshes[kind] ??= refresh().finally(() => {
            delete this.activeRefreshes[kind];
        });
        return this.activeRefreshes[kind];
    }

    private refreshHistory(groups?: Group[]): Promise<void> {
        return this.runRefresh('history', () => this.pollHistory(groups));
    }

    private requestDeviceRefresh(): Promise<void> {
        return this.runRefresh('devices', () => this.refreshDevices());
    }

    private async pollHistory(groups?: Group[]): Promise<void> {
        this.log.debug('Refresh history.');
        await this.diagnostics.track('history', async () => {
            const currentGroups = groups ?? (await this.comfortCloudClient.getGroups());
            return this.updateHistory(currentGroups);
        });
    }

    private async updateHistory(groups: Group[]): Promise<string | undefined> {
        let failure: string | undefined;
        const devicesFromService = groups.flatMap(g => g.devices);
        const deviceInfos = devicesFromService.map(d => {
            return { guid: d.guid, name: d.name };
        });

        for (const deviceInfo of deviceInfos) {
            const modes: Record<string, DataMode> = {
                day: DataMode.Day,
                month: DataMode.Month,
            };

            for (const [modeName, dataMode] of Object.entries(modes)) {
                if (this.stopping) {
                    return;
                }
                try {
                    this.log.debug(`Fetching ${modeName} history for ${deviceInfo.name}`);
                    const history = await this.comfortCloudClient.getDeviceHistoryData(
                        deviceInfo.guid,
                        new Date(),
                        dataMode,
                    );
                    if (this.stopping) {
                        return;
                    }

                    if (Array.isArray(history?.historyDataList)) {
                        let latestData: any = null;
                        for (let i = 0; i < history.historyDataList.length; i++) {
                            const data = history.historyDataList[i];
                            const index = i.toString().padStart(2, '0');
                            const prefix = `${deviceInfo.name}.history.${modeName}.${index}`;

                            await this.setStateChangedIfDefinedAsync(
                                `${prefix}.dataTime`,
                                this.formatHistoryDate(data.dataTime),
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${prefix}.averageSettingTemp`,
                                data.averageSettingTemp,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${prefix}.averageInsideTemp`,
                                data.averageInsideTemp,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${prefix}.averageOutsideTemp`,
                                data.averageOutsideTemp,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(`${prefix}.consumption`, data.consumption, true);
                            await this.setStateChangedIfDefinedAsync(`${prefix}.cost`, data.cost, true);
                            await this.setStateChangedIfDefinedAsync(
                                `${prefix}.heatConsumptionRate`,
                                data.heatConsumptionRate,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${prefix}.coolConsumptionRate`,
                                data.coolConsumptionRate,
                                true,
                            );

                            // Update current hour
                            // We use the latest available data for "current" to handle API lag
                            // The API returns -255 for future/invalid values, so we must filter those out
                            if (modeName === 'day') {
                                if (data.consumption !== -255) {
                                    if (!latestData || data.dataTime > latestData.dataTime) {
                                        latestData = data;
                                    }
                                }

                                // Update lastHour
                                // We check if the data entry corresponds to the previous hour
                                const currentHour = new Date().getHours();
                                const previousHour = currentHour === 0 ? 23 : currentHour - 1;
                                // Only check for same day previous hour (0-23 if same day, or 23 if we had yesterday's data but we don't here)
                                // Since we only requested TODAY's data, we can only fill lastHour if previousHour >= 0 AND it is same day.
                                // Limitation: At 00:xx we probably won't find data for 23:xx of yesterday because we only fetched today.
                                if (currentHour > 0) {
                                    let hourStr = '';
                                    if (data.dataTime.length === 10) {
                                        // YYYYMMDDHH
                                        hourStr = data.dataTime.substring(8, 10);
                                    } else if (data.dataTime.length === 11) {
                                        // YYYYMMDD HH
                                        hourStr = data.dataTime.substring(9, 11);
                                    }

                                    const dataHour = parseInt(hourStr, 10);
                                    if (dataHour === previousHour) {
                                        const lastHourPrefix = `${deviceInfo.name}.history.lastHour`;
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.dataTime`,
                                            this.formatHistoryDate(data.dataTime),
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.averageSettingTemp`,
                                            data.averageSettingTemp,
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.averageInsideTemp`,
                                            data.averageInsideTemp,
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.averageOutsideTemp`,
                                            data.averageOutsideTemp,
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.consumption`,
                                            data.consumption,
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.cost`,
                                            data.cost,
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.heatConsumptionRate`,
                                            data.heatConsumptionRate,
                                            true,
                                        );
                                        await this.setStateChangedIfDefinedAsync(
                                            `${lastHourPrefix}.coolConsumptionRate`,
                                            data.coolConsumptionRate,
                                            true,
                                        );
                                    }
                                }
                            }
                        }

                        if (modeName === 'day' && latestData) {
                            this.log.debug(
                                `Updating history.current using latest available data: ${latestData.dataTime}`,
                            );
                            const currentPrefix = `${deviceInfo.name}.history.current`;
                            // User requested minute precision for the timestamp to track updates
                            // We use current system time to indicate WHEN we fetched this value
                            const now = new Date();
                            const formattedTime = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

                            await this.setStateChangedIfDefinedAsync(`${currentPrefix}.dataTime`, formattedTime, true);
                            await this.setStateChangedIfDefinedAsync(
                                `${currentPrefix}.averageSettingTemp`,
                                latestData.averageSettingTemp,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${currentPrefix}.averageInsideTemp`,
                                latestData.averageInsideTemp,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${currentPrefix}.averageOutsideTemp`,
                                latestData.averageOutsideTemp,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${currentPrefix}.consumption`,
                                latestData.consumption,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(`${currentPrefix}.cost`, latestData.cost, true);
                            await this.setStateChangedIfDefinedAsync(
                                `${currentPrefix}.heatConsumptionRate`,
                                latestData.heatConsumptionRate,
                                true,
                            );
                            await this.setStateChangedIfDefinedAsync(
                                `${currentPrefix}.coolConsumptionRate`,
                                latestData.coolConsumptionRate,
                                true,
                            );
                        }
                    } else {
                        failure ??= `Missing ${modeName} history for ${deviceInfo.name}`;
                    }
                } catch (e) {
                    failure ??= `Could not refresh ${modeName} history for ${deviceInfo.name}`;
                    this.log.warn(`Failed to fetch history ${modeName} for ${deviceInfo.name}: ${String(e)}`);
                    if (e instanceof AppVersionRejectedError) {
                        await this.handleClientError(e);
                    }
                }
            }
        }
        return failure;
    }

    private async setStateChangedIfDefinedAsync(
        id: string,
        val: string | number | boolean | null | undefined,
        ack: boolean,
    ): Promise<void> {
        if (val !== undefined && val !== null) {
            await this.setStateChangedAsync(id, val, ack);
        }
    }

    private isCurrentHour(dataTime: string): boolean {
        let hourStr = '';
        if (dataTime.length === 10) {
            // YYYYMMDDHH
            hourStr = dataTime.substring(8, 10);
        } else if (dataTime.length === 11) {
            // YYYYMMDD HH
            hourStr = dataTime.substring(9, 11);
        } else {
            return false;
        }

        const hour = parseInt(hourStr, 10);
        return hour === new Date().getHours();
    }

    private formatHistoryDate(dataTime: string): string {
        // Format YYYYMMDDHH to YYYY-MM-DD HH:mm:ss
        // or YYYYMMDD to YYYY-MM-DD
        // or YYYYMMDD HH to YYYY-MM-DD HH:mm:ss
        if (dataTime.length === 10) {
            // YYYYMMDDHH
            const year = dataTime.substring(0, 4);
            const month = dataTime.substring(4, 6);
            const day = dataTime.substring(6, 8);
            const hour = dataTime.substring(8, 10);
            return `${year}-${month}-${day} ${hour}:00:00`;
        } else if (dataTime.length === 11) {
            // YYYYMMDD HH
            const year = dataTime.substring(0, 4);
            const month = dataTime.substring(4, 6);
            const day = dataTime.substring(6, 8);
            const hour = dataTime.substring(9, 11);
            return `${year}-${month}-${day} ${hour}:00:00`;
        } else if (dataTime.length === 8) {
            // YYYYMMDD
            const year = dataTime.substring(0, 4);
            const month = dataTime.substring(4, 6);
            const day = dataTime.substring(6, 8);
            return `${year}-${month}-${day}`;
        }
        return dataTime;
    }

    private async refreshDeviceStates(device: Device): Promise<void> {
        this.log.debug(`Refresh device ${device.name} (${device.guid}).`);
        this.log.debug(`${device.name}: guid => ${device.guid}.`);

        for (const stateDef of deviceStates) {
            if (stateDef.id === 'guid') {
                continue;
            } // guid is special, not a state on the device object in the same way

            const value = (device as any)[stateDef.id];
            this.log.debug(`${device.name}: ${stateDef.id} => ${value}.`);

            if (value !== undefined) {
                await this.setStateChangedAsync(`${device.name}.${stateDef.id}`, value, true);
            } else if (stateDef.id === 'connected') {
                // Connected is always true when we reached this point
                await this.setStateChangedAsync(`${device.name}.connected`, true, true);
            }
        }
        if (device.name && this.unreachableDevices.delete(device.name)) {
            this.log.info(`Device ${device.name} is reachable again.`);
        }
        this.log.debug(`Refresh device ${device.name} finished.`);
    }

    private async refreshDevice(guid: string, deviceName: string): Promise<string | undefined> {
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
            return describeRefreshError(`Could not refresh ${deviceName}`, error);
        }
    }

    private async refreshDevices(): Promise<void> {
        await this.diagnostics.track('devices', () => this.updateDevices());
    }

    private async updateDevices(): Promise<string | undefined> {
        try {
            this.log.debug('Refresh all devices.');
            const groups = await this.comfortCloudClient.getGroups();
            if (this.stopping) {
                return;
            }
            await this.setStateAsync('info.connection', true, true);
            const devices = groups.flatMap(g => g.devices);
            const results = await Promise.allSettled(
                devices.map(device => this.refreshDevice(device.guid, device.name)),
            );
            let failure: string | undefined;
            for (const result of results) {
                if (result.status === 'rejected') {
                    throw result.reason;
                }
                failure ??= result.value;
            }
            return failure;
        } catch (error) {
            await this.handleClientError(error);
            return describeRefreshError('Device refresh failed', error);
        }
    }

    private async createDevices(groups: Array<Group>): Promise<void> {
        const devicesFromService = groups.flatMap(g => g.devices);
        const deviceInfos = devicesFromService.map(d => {
            return { guid: d.guid, name: d.name };
        });
        await Promise.all(
            deviceInfos.map(async deviceInfo => {
                this.log.debug(`Device info from group ${deviceInfo.guid}, ${deviceInfo.name}.`);
                let device: Device | null = null;
                try {
                    const encodedGuid = this.encodeGuidForPath(deviceInfo.guid);
                    device = await this.comfortCloudClient.getDevice(encodedGuid, deviceInfo.name);
                } catch (error) {
                    await this.handleDeviceError(deviceInfo.name, error);
                    return;
                }

                if (device != null) {
                    await this.setObjectNotExistsAsync(deviceInfo.name, {
                        type: 'device',
                        common: {
                            name: deviceInfo.name,
                        },
                        native: {},
                    });

                    for (const stateDef of deviceStates) {
                        const common: ioBroker.StateCommon = {
                            name: stateDef.id,
                            role: stateDef.role,
                            write: stateDef.write,
                            type: stateDef.type as ioBroker.CommonType,
                            read: stateDef.read !== undefined ? stateDef.read : true, // default read to true
                            def:
                                stateDef.id === 'guid'
                                    ? deviceInfo.guid
                                    : stateDef.def !== undefined
                                      ? stateDef.def
                                      : (device as any)[stateDef.id],
                        };

                        if (stateDef.states) {
                            common.states = stateDef.states;
                        }

                        await this.setObjectNotExistsAsync(`${deviceInfo.name}.${stateDef.id}`, {
                            type: 'state',
                            common: common,
                            native: {},
                        });
                    }
                    await this.migrateAirSwingStates(`${deviceInfo.name}.airSwingLR`);

                    this.log.info(`Device ${deviceInfo.name} created.`);

                    if (this.config?.historyEnabled) {
                        await this.setObjectNotExistsAsync(`${deviceInfo.name}.history`, {
                            type: 'channel',
                            common: { name: 'History Data', role: 'info' },
                            native: {},
                        });

                        // Create sub-channels
                        await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.current`, {
                            type: 'channel',
                            common: { name: 'Current Hourly History', role: 'info' },
                            native: {},
                        });

                        await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.lastHour`, {
                            type: 'channel',
                            common: { name: 'Last Completed Hour History', role: 'info' },
                            native: {},
                        });

                        await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.day`, {
                            type: 'channel',
                            common: { name: 'Daily History', role: 'info' },
                            native: {},
                        });
                        for (let i = 0; i <= 24; i++) {
                            const index = i.toString().padStart(2, '0');
                            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.day.${index}`, {
                                type: 'channel',
                                common: { name: `Hour ${index}`, role: 'info' },
                                native: {},
                            });
                        }

                        await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.month`, {
                            type: 'channel',
                            common: { name: 'Monthly History', role: 'info' },
                            native: {},
                        });
                        for (let i = 0; i <= 31; i++) {
                            const index = i.toString().padStart(2, '0');
                            await this.setObjectNotExistsAsync(`${deviceInfo.name}.history.month.${index}`, {
                                type: 'channel',
                                common: { name: `Day ${index}`, role: 'info' },
                                native: {},
                            });
                        }

                        const historyStates = getHistoryStates();
                        for (const [id, def] of Object.entries(historyStates)) {
                            await this.setObjectNotExistsAsync(`${deviceInfo.name}.${id}`, {
                                type: 'state',
                                common: def,
                                native: {},
                            });
                        }
                    }
                }
            }),
        );
        this.log.debug('Device creation completed.');
    }

    /**
     * RightMid was listed as 3, but the cloud uses 5. extendObject() cannot remove the old key.
     *
     * @param id state of the horizontal air swing
     */
    private async migrateAirSwingStates(id: string): Promise<void> {
        const obj = await this.getObjectAsync(id);
        const states = obj?.common?.states as Record<string, string> | undefined;
        if (obj && states?.[3] === 'RightMid') {
            delete states[3];
            states[5] = 'RightMid';
            await this.setObjectAsync(id, obj);
        }
    }

    private async updateDevice(deviceName: string, stateName: string, state: ioBroker.State): Promise<void> {
        if (readonlyStateNames.includes(stateName)) {
            return;
        }
        if (!state.ack) {
            const stateObj = await this.getObjectAsync(`${deviceName}.${stateName}`);
            const stateCommon = stateObj?.common as ioBroker.StateCommon;
            if (stateCommon?.write == false) {
                return;
            }

            const guidState = await this.getStateAsync(`${deviceName}.guid`);

            this.log.debug(`Update device guid=${guidState?.val} state=${stateName}`);
            const parameters: Parameters = {};
            parameters[stateName] = state.val;
            if (!guidState?.val) {
                return;
            }
            try {
                this.log.debug(`Set device parameter ${JSON.stringify(parameters)} for device ${guidState?.val}`);
                await this.comfortCloudClient.setParameters(guidState?.val as string, parameters);
                this.log.debug(`Refresh device ${deviceName}`);
                await this.refreshDevice(guidState?.val as string, deviceName);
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
    private onUnload(callback: () => void): void {
        this.stopping = true;
        try {
            if (this.refreshTimeout) {
                this.clearTimeout(this.refreshTimeout);
            }
            if (this.refreshHistoryTimeout) {
                this.clearTimeout(this.refreshHistoryTimeout);
            }
            this.comfortCloudClient.dispose();

            this.log.info('cleaned everything up...');
        } catch {
            this.log.warn('Could not finish adapter cleanup.');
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
    private onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (obj) {
            // The object was changed
            this.log.info(`object ${id} changed: ${JSON.stringify(obj)}`);
        } else {
            // The object was deleted
            this.log.info(`object ${id} deleted`);
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param id
     * @param state
     */
    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack) {
            return;
        }

        if (id.includes('.commands.')) {
            const elements = id.split('.');
            const stateName = elements[elements.length - 1];
            if (stateName == 'manualRefresh' && state.val) {
                try {
                    await this.requestDeviceRefresh();
                    await this.setStateAsync(id, state, true);
                } catch (error) {
                    await this.handleClientError(error);
                }
                await this.setStateAsync(id, false, true);
            } else if (stateName == 'refreshHistory' && state.val) {
                try {
                    await this.refreshHistory();
                    await this.setStateAsync(id, state, true);
                } catch (error) {
                    await this.handleClientError(error);
                }
                await this.setStateAsync(id, false, true);
            }
        } else if (!id.includes('.info.')) {
            const elements = id.split('.');
            const deviceName = elements[elements.length - 2];
            const stateName = elements[elements.length - 1];
            try {
                await this.updateDevice(deviceName, stateName, state);
            } catch (error) {
                await this.handleClientError(error);
            }

            // The state was changed
            this.log.info(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
        }
    }

    /**
     * Handles the buttons of the browser login in the adapter settings.
     *
     * @param obj message from the admin UI
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        let response: { openUrl?: string; result?: string; error?: string };
        try {
            if (obj.command === 'startBrowserLogin') {
                this.pendingBrowserLogin = new ComfortCloudClient().startBrowserLogin();
                response = { openUrl: this.pendingBrowserLogin.url };
            } else if (obj.command === 'completeBrowserLogin') {
                await this.completeBrowserLogin((obj.message as { callbackUrl?: string } | null)?.callbackUrl);
                response = { result: 'Login successful. The adapter restarts now.' };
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

    private async completeBrowserLogin(callbackUrl: string | undefined): Promise<void> {
        if (!this.config.username || !this.config.password) {
            throw new Error('Please save username and password first.');
        }
        if (!this.pendingBrowserLogin) {
            throw new Error('Please open the Panasonic login first.');
        }
        if (!callbackUrl) {
            throw new Error('Please enter the callback address.');
        }
        const client = new ComfortCloudClient();
        try {
            const refreshToken = await client.completeBrowserLogin(this.pendingBrowserLogin, callbackUrl);
            if (!refreshToken) {
                throw new Error('Panasonic did not return a refresh token.');
            }
            this.pendingBrowserLogin = undefined;
            // the previous session must not overwrite the new token
            this.comfortCloudClient.dispose();
            this.refreshToken = refreshToken;
            await this.saveRefreshToken();
        } finally {
            client.dispose();
        }
    }

    private async loadRefreshToken(): Promise<void> {
        const state = await this.getStateAsync(REFRESH_TOKEN_STATE);
        if (typeof state?.val !== 'string' || !state.val) {
            return;
        }
        try {
            this.refreshToken = parseStoredLogin(this.decrypt(state.val), this.config.username);
        } catch {
            this.log.warn('The saved browser login is unreadable and is ignored.');
        }
    }

    /** Stored as a state because writing the instance config restarts the adapter on every rotation (#127). */
    private async saveRefreshToken(): Promise<void> {
        const value = this.refreshToken
            ? this.encrypt(serializeStoredLogin(this.config.username, this.refreshToken))
            : '';
        await this.setStateAsync(REFRESH_TOKEN_STATE, value, true);
    }

    private onTokenChange(refreshToken: string): void {
        this.log.debug('Comfort Cloud token was refreshed.');
        // accounts without a browser login keep using the password
        if (this.refreshToken) {
            this.refreshToken = refreshToken;
            this.saveRefreshToken().catch(error => this.log.error(`Could not save the login: ${String(error)}`));
        }
    }

    private async login(client: ComfortCloudClient): Promise<void> {
        if (this.refreshToken) {
            try {
                await client.login(this.config.username, this.config.password, this.refreshToken);
                return;
            } catch (error) {
                // only this answer means the token is unusable; keep it on outages and rejected app versions
                if (!(error instanceof AuthenticationError) || error.details?.error !== 'invalid_grant') {
                    throw error;
                }
                this.log.warn('The saved browser login is no longer valid. Trying username and password.');
                this.refreshToken = undefined;
                await this.saveRefreshToken();
            }
        }
        if (this.browserLoginRequired) {
            // do not repeat a password login that cannot succeed, it may send an SMS every time
            throw new InteractiveLoginRequiredError();
        }
        await client.login(this.config.username, this.config.password);
    }

    /**
     * Tries the candidates in order and returns the first client the Comfort Cloud API accepts.
     * Only a rejected app version (4106) moves on to the next candidate; any other error is thrown.
     *
     * @param candidates ordered (version, platform) pairs
     */
    private async loginWithCandidates(candidates: AppVersionCandidate[]): Promise<CloudRequests | undefined> {
        const rejected: string[] = [];
        for (const candidate of candidates) {
            const client = new ComfortCloudClient(candidate.version, candidate.appType, {
                onTokenChange: ({ refreshToken }) => this.onTokenChange(refreshToken),
            });
            const pair = `${client.appVersion} (${platformName(client.appType)})`;
            try {
                await this.login(client);
                this.log.info(`Login successful with app version ${pair}.`);
                return withTokenRetry(
                    client,
                    () => {
                        this.log.info('Comfort Cloud token expired. Logging in again.');
                        return this.login(client);
                    },
                    connected => this.setStateAsync('info.connection', connected, true),
                );
            } catch (error) {
                // the OAuth login succeeded before the version check, so stop its refresh timer
                client.dispose();
                if (error instanceof AppVersionRejectedError) {
                    this.log.warn(`App version ${pair} was rejected by Comfort Cloud. Code=${error.code}.`);
                    rejected.push(pair);
                    continue;
                }
                throw error;
            }
        }
        this.log.error(
            `Comfort Cloud rejected all app versions: ${rejected.join(', ')}. Code=4106. ` +
                'Set a current app version and platform manually in the adapter settings.',
        );
        return undefined;
    }

    private restartOnRejectedAppVersion(error: AppVersionRejectedError): void {
        this.log.warn(
            `App version ${error.appVersion} (${platformName(error.appType)}) is no longer accepted. Code=${error.code}. ` +
                'Restarting the adapter to load the current app version.',
        );
        if (this.restartRequested) {
            return;
        }
        this.restartRequested = true;
        this.restart();
    }

    private async handleDeviceError(deviceName: string, error: unknown): Promise<void> {
        this.log.debug(`Try to handle device error for ${deviceName}.`);

        await this.setStateChangedAsync(`${deviceName}.connected`, false, true);

        if (error instanceof AppVersionRejectedError && this.loggedInOnce) {
            await this.setStateAsync('info.connection', false, true);
            this.restartOnRejectedAppVersion(error);
        } else if (error instanceof ServiceError && error.code === ADAPTER_COMMUNICATION_ERROR_CODE) {
            // device is offline (e.g. powered off): log once instead of on every refresh (#133)
            if (!this.unreachableDevices.has(deviceName)) {
                this.unreachableDevices.add(deviceName);
                this.log.warn(
                    `Device ${deviceName} is not reachable by the Comfort Cloud (Code=${error.code}). Is it offline? ` +
                        'Further errors are logged at debug level until it is reachable again.',
                );
            } else {
                this.log.debug(`Device ${deviceName} is still not reachable. Code=${error.code}.`);
            }
        } else if (error instanceof ServiceError) {
            this.log.error(
                `Service error when connecting to device ${deviceName}: ${error.message}. Code=${error.code}.`,
            );
            this.log.debug(`Stack: ${error.stack}`);
        } else if (error instanceof Error) {
            this.log.error(`Unknown error when connecting to device ${deviceName}: ${error}.`);
            this.log.debug(`Stack: ${error.stack}`);
        }
    }

    private async handleClientError(error: unknown): Promise<void> {
        this.log.debug('Try to handle error.');

        if (error instanceof AppVersionRejectedError) {
            await this.setStateAsync('info.connection', false, true);
            if (this.loggedInOnce) {
                this.restartOnRejectedAppVersion(error);
            } else {
                this.log.error(
                    `App version ${error.appVersion} (${platformName(error.appType)}) was rejected. Code=${error.code}.`,
                );
            }
        } else if (error instanceof InteractiveLoginRequiredError) {
            await this.setStateAsync('info.connection', false, true);
            const message =
                'Panasonic requires an additional login step (e.g. SMS verification). ' +
                'Please log in with the browser once, see "Login with SMS verification" in the adapter settings.';
            if (this.browserLoginRequired) {
                this.log.debug(message);
            } else {
                this.browserLoginRequired = true;
                this.log.error(message);
            }
        } else if (error instanceof AuthenticationError) {
            await this.setStateAsync('info.connection', false, true);
            this.log.error(`Login failed, please check username and password: ${error.message}`);
        } else if (error instanceof ServiceError) {
            await this.setStateAsync('info.connection', false, true);
            this.log.error(`Service error: ${error.message}. Code=${error.code}. Stack: ${error.stack}`);
        } else if (error instanceof Error) {
            this.log.error(`Unknown error: ${error}. Stack: ${error.stack}`);
        }
    }

    private setupRefreshTimeout(): void {
        if (this.stopping) {
            return;
        }
        if (this.refreshTimeout) {
            this.clearTimeout(this.refreshTimeout);
        }
        this.log.debug('setupRefreshTimeout');
        const refreshIntervalInMilliseconds = this.refreshIntervalInMinutes * 60 * 1000;
        this.log.debug(`refreshIntervalInMilliseconds=${refreshIntervalInMilliseconds}`);
        this.refreshTimeout = this.setTimeout(this.refreshTimeoutFunc.bind(this), refreshIntervalInMilliseconds);
    }

    private async refreshTimeoutFunc(): Promise<void> {
        this.refreshTimeout = undefined;
        this.log.debug(`refreshTimeoutFunc started.`);
        try {
            await this.requestDeviceRefresh();
        } catch (error) {
            await this.handleClientError(error);
        } finally {
            this.setupRefreshTimeout();
        }
    }

    private setupHistoryRefreshTimeout(): void {
        if (this.stopping) {
            return;
        }
        if (this.refreshHistoryTimeout) {
            this.clearTimeout(this.refreshHistoryTimeout);
        }
        this.log.debug('setupHistoryRefreshTimeout');
        const refreshIntervalInMilliseconds = this.historyRefreshIntervalInMinutes * 60 * 1000;
        this.refreshHistoryTimeout = this.setTimeout(
            this.refreshHistoryTimeoutFunc.bind(this),
            refreshIntervalInMilliseconds,
        );
    }

    private async refreshHistoryTimeoutFunc(): Promise<void> {
        this.refreshHistoryTimeout = undefined;
        this.log.debug(`refreshHistoryTimeoutFunc started.`);
        try {
            if (this.config?.historyEnabled) {
                await this.refreshHistory();
            }
        } catch (error) {
            this.log.warn(`Failed to refresh history: ${String(error)}`);
        } finally {
            this.setupHistoryRefreshTimeout();
        }
    }

    private trimAll(text: string): string {
        const newText = text.trim().replace(/(\r\n|\n|\r)/gm, '');
        return newText;
    }

    private encodeGuidForPath(guid: string): string {
        try {
            return encodeURIComponent(decodeURIComponent(guid));
        } catch {
            return encodeURIComponent(guid);
        }
    }
}

if (module.parent) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new PanasonicComfortCloud(options);
} else {
    // otherwise start the instance directly
    (() => new PanasonicComfortCloud())();
}
