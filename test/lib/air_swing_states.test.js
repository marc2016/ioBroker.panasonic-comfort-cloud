const { expect } = require('chai');
const sinon = require('sinon');
const { createAdapter } = require('./refresh_fixture');
const { deviceStates } = require('../../build/lib/state-definitions');

const current = { 0: 'Left', 1: 'Right', 2: 'Mid', 4: 'LeftMid', 5: 'RightMid' };

describe('airSwingLR values', () => {
    async function createDevice(states) {
        const { adapter, client } = createAdapter();
        const obj = states && { type: 'state', common: { name: 'my name', states: { ...states } }, native: {} };
        adapter.config.historyEnabled = false;
        adapter.setObjectNotExistsAsync = sinon.stub().resolves();
        adapter.getObjectAsync = sinon.stub().resolves(obj);
        adapter.setObjectAsync = sinon.stub().resolves();
        client.getDevice.resolves({});
        await adapter.createDevices([{ devices: [{ guid: 'k1', name: 'Kitchen' }] }]);
        return adapter.setObjectAsync;
    }

    it('uses 5 for RightMid', () => {
        expect(deviceStates.find(s => s.id === 'airSwingLR').states).to.deep.equal(current);
    });

    it('replaces the old value 3 in existing objects and keeps everything else', async () => {
        const setObject = await createDevice({ 0: 'Left', 1: 'Right', 2: 'Mid', 3: 'RightMid', 4: 'LeftMid' });
        expect(setObject.args).to.deep.equal([
            ['Kitchen.airSwingLR', { type: 'state', common: { name: 'my name', states: current }, native: {} }],
        ]);
    });

    it('leaves current and missing objects alone', async () => {
        expect((await createDevice(current)).called).to.equal(false);
        expect((await createDevice(undefined)).called).to.equal(false);
    });
});
