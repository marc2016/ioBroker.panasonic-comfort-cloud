const { expect } = require('chai');
const { ServiceError } = require('panasonic-comfort-cloud-client');
const { createAdapter } = require('./refresh_fixture');

describe('refresh diagnostics (#121)', () => {
    let adapter, client;
    const kitchen = { name: 'Kitchen', guid: 'k1' };
    const office = { name: 'Office', guid: 'o1' };
    const calls = id => adapter.setStateAsync.withArgs(`info.${id}`);
    const value = id => calls(id).lastCall?.args[1];
    const timestamp = id => expect(new Date(value(id)).toISOString()).to.equal(value(id));

    beforeEach(() => {
        ({ adapter, client } = createAdapter());
        client.getGroups.resolves([{ devices: [kitchen, office] }]);
        client.getDevice.callsFake(async (guid, name) => ({ guid, name }));
        client.getDeviceHistoryData.resolves({ historyDataList: [] });
    });

    it('reports a partial failure once per run and resets on recovery', async () => {
        await adapter.refreshDevices();
        timestamp('lastRefreshAttempt');
        timestamp('lastSuccessfulRefresh');
        adapter.setStateAsync.resetHistory();
        client.getDevice.withArgs('o1').rejects(new ServiceError('raw response', 5005, 500));

        await adapter.refreshDevices();
        await adapter.refreshDevices();

        expect(value('consecutiveErrors')).to.equal(2);
        expect(value('lastError')).to.contain('Office').and.contain('5005').and.not.contain('raw response');
        expect(calls('lastSuccessfulRefresh').called).to.equal(false);
        expect(calls('refreshInProgress').firstCall.args).to.deep.equal(['info.refreshInProgress', true, true]);
        expect(value('refreshInProgress')).to.equal(false);
        expect(adapter.log.warn.calledOnce).to.equal(true);
        expect(adapter.setStateChangedAsync.calledWith('Kitchen.connected', true, true)).to.equal(true);

        client.getDevice.withArgs('o1').resolves({ ...office });
        await adapter.refreshDevices();
        expect(value('consecutiveErrors')).to.equal(0);
        expect(value('lastError')).to.equal('');
        timestamp('lastSuccessfulRefresh');
    });

    it('records failures from group lookup and missing device data', async () => {
        client.getGroups.onFirstCall().rejects(new Error('unavailable'));
        await adapter.refreshDevices();
        expect(value('consecutiveErrors')).to.equal(1);
        expect(value('refreshInProgress')).to.equal(false);

        client.getDevice.resolves(null);
        await adapter.refreshDevices();
        expect(value('consecutiveErrors')).to.equal(2);
        expect(calls('lastSuccessfulRefresh').called).to.equal(false);
    });

    it('counts history attempts from the group lookup, including rejected lookups', async () => {
        client.getGroups.rejects(new Error('unavailable'));
        const id = 'panasonic-comfort-cloud.0.commands.refreshHistory';
        await adapter.listeners('stateChange')[0](id, { val: true, ack: false });

        timestamp('lastHistoryRefreshAttempt');
        expect(value('historyRefreshInProgress')).to.equal(false);
        expect(calls('lastSuccessfulHistoryRefresh').called).to.equal(false);
        expect(adapter.setStateAsync.calledWith(id, false, true)).to.equal(true);
    });

    it('requires valid responses from every device and history mode before recording success', async () => {
        client.getDeviceHistoryData.onFirstCall().rejects(new Error('unavailable'));
        client.getDeviceHistoryData.onCall(7).resolves(null);
        await adapter.refreshHistory();
        await adapter.refreshHistory();
        expect(client.getDeviceHistoryData.callCount).to.equal(8);
        expect(calls('lastSuccessfulHistoryRefresh').called).to.equal(false);
        expect(value('historyRefreshInProgress')).to.equal(false);

        await adapter.refreshHistory();
        timestamp('lastSuccessfulHistoryRefresh');
        expect(calls('consecutiveErrors').called).to.equal(false);
    });

    it('keeps polling if a diagnostic state write fails', async () => {
        calls('lastRefreshAttempt').rejects(new Error('write failed'));
        await adapter.refreshDevices();
        expect(client.getDevice.calledTwice).to.equal(true);
        timestamp('lastSuccessfulRefresh');
        expect(value('refreshInProgress')).to.equal(false);
    });

    it('clears activity during unload and ignores late results', async () => {
        const groups = Promise.withResolvers();
        client.getGroups.returns(groups.promise);
        const device = adapter.refreshDevices();
        const history = adapter.refreshHistory();
        await new Promise(resolve => setImmediate(resolve));
        expect(value('refreshInProgress')).to.equal(true);
        expect(value('historyRefreshInProgress')).to.equal(true);

        await new Promise(resolve => adapter.emit('unload', resolve));
        groups.resolve([]);
        await Promise.all([device, history]);
        expect(value('refreshInProgress')).to.equal(false);
        expect(value('historyRefreshInProgress')).to.equal(false);
        expect(calls('lastSuccessfulRefresh').called).to.equal(false);
        expect(calls('lastSuccessfulHistoryRefresh').called).to.equal(false);
    });
});
