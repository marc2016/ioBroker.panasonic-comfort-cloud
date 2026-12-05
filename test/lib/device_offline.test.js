const proxyquire = require('proxyquire');
const sinon = require('sinon');
const { expect } = require('chai');

proxyquire.noCallThru();

const client = require('panasonic-comfort-cloud-client');

const adapterMock = {
    on: sinon.stub(),
    setStateAsync: sinon.stub().resolves(),
    setStateChangedAsync: sinon.stub().resolves(),
    getStateAsync: sinon.stub().resolves(null),
    setObjectNotExistsAsync: sinon.stub().resolves(),
    log: {
        info: sinon.stub(),
        debug: sinon.stub(),
        error: sinon.stub(),
        warn: sinon.stub(),
    },
    config: {},
};

const AdapterClassMock = class {
    constructor(_options) {
        Object.assign(this, adapterMock);
        return this;
    }
};

describe('Offline device logging (#133)', () => {
    let adapter;

    before(() => {
        const mainConstructor = proxyquire('../../build/main.js', {
            '@iobroker/adapter-core': { Adapter: AdapterClassMock },
            'panasonic-comfort-cloud-client': client,
        });
        adapter = mainConstructor();
    });

    beforeEach(() => {
        Object.values(adapterMock.log).forEach(stub => stub.resetHistory());
        adapterMock.setStateChangedAsync.resetHistory();
    });

    it('warns only once while the device stays unreachable', async () => {
        const offline = new client.ServiceError('Adapter Communication error', 5005, 500);

        await adapter.handleDeviceError('Klima', offline);
        await adapter.handleDeviceError('Klima', offline);
        await adapter.handleDeviceError('Klima', offline);

        expect(adapterMock.log.warn.callCount).to.equal(1);
        expect(adapterMock.log.error.called).to.be.false;
        expect(adapterMock.setStateChangedAsync.calledWith('Klima.connected', false, true)).to.be.true;
    });

    it('logs again once the device was reachable in between', async () => {
        const offline = new client.ServiceError('Adapter Communication error', 5005, 500);
        await adapter.handleDeviceError('Other', offline);

        await adapter.refreshDeviceStates({ name: 'Other', guid: 'g1' });
        expect(adapterMock.log.info.calledWithMatch('Other is reachable again')).to.be.true;

        await adapter.handleDeviceError('Other', offline);
        expect(adapterMock.log.warn.callCount).to.equal(2);
    });

    it('still logs other service errors as errors, without stack trace', async () => {
        await adapter.handleDeviceError('Klima', new client.ServiceError('boom', 1234, 500));

        expect(adapterMock.log.error.callCount).to.equal(1);
        expect(adapterMock.log.error.firstCall.args[0]).to.not.contain('Stack');
    });
});
