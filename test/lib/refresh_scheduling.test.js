const { expect } = require('chai');
const sinon = require('sinon');
const { createAdapter } = require('./refresh_fixture');

describe('refresh scheduling (#121)', () => {
    for (const [command, schedule, delay] of [
        ['manualRefresh', 'setupRefreshTimeout', 5 * 60_000],
        ['refreshHistory', 'setupHistoryRefreshTimeout', 15 * 60_000],
    ]) {
        describe(command, () => {
            const id = `panasonic-comfort-cloud.0.commands.${command}`;
            const trigger = adapter => adapter.listeners('stateChange')[0](id, { val: true, ack: false });

            it('joins the scheduled run from group lookup to completion', async () => {
                const { adapter, client } = createAdapter();
                const groups = Promise.withResolvers();
                client.getGroups.returns(groups.promise);

                adapter[schedule]();
                const scheduled = adapter.setTimeout.firstCall.args[0]();
                const manual = trigger(adapter);
                await new Promise(resolve => setImmediate(resolve));

                expect(client.getGroups.calledOnce).to.equal(true);
                expect(adapter.setStateAsync.calledWith(id, false, true)).to.equal(false);
                groups.resolve([]);
                await Promise.all([scheduled, manual]);

                expect(adapter.setStateAsync.calledWith(id, false, true)).to.equal(true);
                expect(adapter.setTimeout.callCount).to.equal(2);
                expect(adapter.setTimeout.lastCall.args[1]).to.equal(delay);
            });

            it('schedules another run after a failed lookup', async () => {
                const { adapter, client } = createAdapter();
                client.getGroups.onFirstCall().rejects(new Error('unavailable'));
                adapter[schedule]();

                await adapter.setTimeout.firstCall.args[0]();
                await adapter.setTimeout.secondCall.args[0]();

                expect(client.getGroups.calledTwice).to.equal(true);
                expect(adapter.setTimeout.callCount).to.equal(3);
            });

            it('clears replaced timers and stops scheduling if unloaded during a poll', async () => {
                const { adapter, client } = createAdapter();
                const groups = Promise.withResolvers();
                client.getGroups.returns(groups.promise);
                adapter[schedule]();
                adapter[schedule]();
                expect(adapter.clearTimeout.firstCall.args[0]).to.equal(adapter.setTimeout.firstCall.returnValue);

                const scheduled = adapter.setTimeout.secondCall.args[0]();
                const done = sinon.spy();
                adapter.emit('unload', done);
                groups.resolve([{ devices: [{ name: 'Kitchen', guid: 'k1' }] }]);
                await scheduled;
                expect(done.calledOnce).to.equal(true);
                expect(adapter.setTimeout.callCount).to.equal(2);
                expect(client.getDevice.called).to.equal(false);
                expect(client.getDeviceHistoryData.called).to.equal(false);
            });
        });
    }

    it('clears both pending timers on unload', () => {
        const { adapter } = createAdapter();
        adapter.setupRefreshTimeout();
        adapter.setupHistoryRefreshTimeout();

        adapter.emit('unload', () => {});

        expect(adapter.clearTimeout.args.map(([timer]) => timer)).to.deep.equal(adapter.setTimeout.returnValues);
    });
});
