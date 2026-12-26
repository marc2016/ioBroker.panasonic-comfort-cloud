const { expect } = require('chai');
const { ServiceError } = require('panasonic-comfort-cloud-client');
const { createAdapter } = require('./refresh_fixture');

describe('objects exist before states are written (#156)', () => {
    let adapter, client, objects, missing;
    const attic = { name: 'Klima DG', guid: 'g1' };
    const historyDataList = Array.from({ length: 24 }, (_, hour) => ({
        dataTime: `20261225 ${String(hour).padStart(2, '0')}`,
        averageSettingTemp: 21,
        averageInsideTemp: 20,
        averageOutsideTemp: 5,
        consumption: 1,
        cost: 1,
        heatConsumptionRate: 1,
        coolConsumptionRate: 0,
    }));

    beforeEach(() => {
        ({ adapter, client } = createAdapter());
        objects = new Map();
        missing = [];
        adapter.setObjectNotExistsAsync.callsFake(async (id, obj) => {
            if (!objects.has(id)) {
                objects.set(id, obj);
            }
        });
        adapter.setStateChangedAsync.callsFake(async id => {
            if (!objects.has(id)) {
                missing.push(id);
            }
        });
        client.getGroups.resolves([{ devices: [attic] }]);
        client.getDevice.callsFake(async (guid, name) => ({ guid, name, operate: 1, temperatureSet: 21 }));
        client.getDeviceHistoryData.resolves({ historyDataList });
    });

    it('creates all objects if the device cannot be read on start', async () => {
        client.getDevice.onFirstCall().rejects(new ServiceError('Adapter Communication error', 5005, 500));
        const groups = await client.getGroups();

        await adapter.createDevices(groups);
        await adapter.refreshHistory(groups);
        await adapter.refreshDevices();

        expect(missing).to.deep.equal([]);
        expect(objects.get('Klima DG').type).to.equal('device');
        expect(objects.get('Klima DG.guid').common.def).to.equal('g1');
        expect(objects.get('Klima DG.history.day.10').type).to.equal('channel');
        expect(objects.get('Klima DG.history.day.10.averageOutsideTemp').type).to.equal('state');
        expect(adapter.setStateChangedAsync.calledWith('Klima DG.history.day.10.averageOutsideTemp', 5, true)).to.equal(
            true,
        );
    });

    it('creates all objects for a device added while the adapter is running', async () => {
        await adapter.refreshDevices();
        await adapter.refreshHistory();
        expect(missing).to.deep.equal([]);
    });

    it('creates history objects on a manual history refresh while the history is disabled', async () => {
        adapter.config.historyEnabled = false;
        await adapter.createDevices(await client.getGroups());
        expect(objects.has('Klima DG.history')).to.equal(false);

        await adapter.listeners('stateChange')[0]('panasonic-comfort-cloud.0.commands.refreshHistory', {
            val: true,
            ack: false,
        });
        expect(missing).to.deep.equal([]);
        expect(objects.has('Klima DG.history.current.consumption')).to.equal(true);
    });

    it('creates the objects only once per run', async () => {
        await adapter.refreshDevices();
        await adapter.refreshHistory();
        const count = adapter.setObjectNotExistsAsync.callCount;
        await adapter.refreshDevices();
        await adapter.refreshHistory();
        expect(adapter.setObjectNotExistsAsync.callCount).to.equal(count);
    });

    it('uses the device data for the initial values', async () => {
        await adapter.createDevices(await client.getGroups());
        expect(objects.get('Klima DG.temperatureSet').common.def).to.equal(21);
    });
});
