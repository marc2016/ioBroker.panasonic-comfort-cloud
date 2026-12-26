const { EventEmitter } = require('node:events');
const proxyquire = require('proxyquire');
const sinon = require('sinon');

class AdapterMock extends EventEmitter {
    config = { historyEnabled: true };
    log = { info: sinon.stub(), debug: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    getStateAsync = sinon.stub().resolves(null);
    setStateAsync = sinon.stub().resolves();
    setStateChangedAsync = sinon.stub().resolves();
    setObjectNotExistsAsync = sinon.stub().resolves();
    setTimeout = sinon.stub().callsFake(() => ({}));
    clearTimeout = sinon.stub();
}

function createAdapter() {
    const create = proxyquire.noCallThru()('../../build/main.js', {
        '@iobroker/adapter-core': { Adapter: AdapterMock },
    });
    const adapter = create();
    const client = adapter.comfortCloudClient;
    sinon.stub(client, 'getGroups').resolves([]);
    sinon.stub(client, 'getDevice');
    sinon.stub(client, 'getDeviceHistoryData');
    return { adapter, client };
}

module.exports = { createAdapter };
