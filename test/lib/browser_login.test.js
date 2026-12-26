const proxyquire = require('proxyquire');
const sinon = require('sinon');
const { expect } = require('chai');
const lib = require('panasonic-comfort-cloud-client');
const appVersion = require('../../build/lib/app-version.js');

const { AppType, AppVersionRejectedError, AuthenticationError, InteractiveLoginRequiredError, TokenExpiredError } = lib;

const STATE = 'info.refreshToken';
const encrypt = value => `enc:${Buffer.from(value).toString('base64')}`;
const decrypt = value => Buffer.from(value.replace('enc:', ''), 'base64').toString();
const stored = (refreshToken, username = 'user') => encrypt(JSON.stringify({ username, refreshToken }));
const invalidToken = () => new AuthenticationError('HTTP 403: Unknown refresh token', 403, { error: 'invalid_grant' });

// `login` simulates the server: it gets the client and the refresh token the adapter used
function setup({ token, login = () => {}, config = {} } = {}) {
    const states = { [STATE]: token };
    const clients = [];
    class ClientMock {
        constructor(version, appType = AppType.ANDROID, options) {
            this.appVersion = version ?? '5.1.0';
            this.appType = appType;
            this.rotate = refreshToken => options?.onTokenChange({ token: 'access', refreshToken });
            this.login = sinon.stub().callsFake(async (_user, _password, refreshToken) => login(this, refreshToken));
            this.getGroups = sinon.stub().resolves([]);
            this.dispose = sinon.spy();
            this.startBrowserLogin = sinon.stub().returns({ url: 'https://login', codeVerifier: 'v', state: 's' });
            this.completeBrowserLogin = sinon.stub().resolves('from-browser');
            clients.push(this);
        }
    }
    class AdapterMock {
        constructor() {
            Object.assign(this, {
                handlers: {},
                on: (event, handler) => (this.handlers[event] = handler),
                subscribeStates: sinon.stub(),
                getStateAsync: async id => (states[id] === undefined ? null : { val: states[id] }),
                setStateAsync: sinon.stub().callsFake(async (id, val) => void (states[id] = val)),
                encrypt,
                decrypt,
                sendTo: sinon.stub(),
                restart: sinon.stub(),
                updateConfig: sinon.stub().resolves(),
                setTimeout: sinon.stub(),
                clearTimeout: sinon.stub(),
                log: { info: sinon.stub(), debug: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
                config: { username: 'user', password: 'secret', useAppVersionFromAppStore: true, ...config },
            });
            this.config.appVersionFromAppStore = '5.1.1';
            this.config.appVersionFromPlayStore = '5.1.0';
        }
    }
    const adapter = proxyquire.noCallThru().noPreserveCache()('../../build/main.js', {
        '@iobroker/adapter-core': { Adapter: AdapterMock },
        'panasonic-comfort-cloud-client': { ...lib, ComfortCloudClient: ClientMock },
        './lib/app-version': {
            ...appVersion,
            getPlayStoreVersion: async () => '5.1.0',
            getAppStoreVersion: async () => '5.1.1',
        },
    })();
    clients.length = 0;
    const send = async (command, message) => {
        await adapter.handlers.message({ command, message, from: 'system.adapter.admin.0', callback: {} });
        return adapter.sendTo.lastCall.args[2];
    };
    return { adapter, states, clients, send, ready: () => adapter.handlers.ready() };
}

describe('login with SMS verification (#127)', () => {
    it('uses the stored token and saves the rotated one encrypted', async () => {
        const t = setup({ token: stored('old'), login: client => client.rotate('new') });
        await t.ready();

        expect(t.clients[0].login.args).to.deep.equal([['user', 'secret', 'old']]);
        expect(t.states[STATE]).to.equal(stored('new'));
        expect(t.states['info.connection']).to.equal(true);
        expect(t.adapter.updateConfig.called).to.equal(false);
    });

    it('uses the rotated token for the next app version', async () => {
        const used = [];
        const t = setup({
            token: stored('t0'),
            login: (client, refreshToken) => {
                used.push(refreshToken);
                client.rotate(`t${used.length}`);
                if (used.length === 1) {
                    throw new AppVersionRejectedError('rejected', 4106, 401, client.appVersion, client.appType);
                }
            },
        });
        await t.ready();

        expect(used).to.deep.equal(['t0', 't1']);
        expect(t.states[STATE]).to.equal(stored('t2'));
    });

    it('does not store tokens of accounts that log in with the password', async () => {
        const t = setup({ login: client => client.rotate('new') });
        await t.ready();

        expect(t.states[STATE]).to.equal(undefined);
        expect(t.states['info.connection']).to.equal(true);
    });

    for (const [name, token] of [
        ['of another account', stored('old', 'someone else')],
        ['that is unreadable', 'garbage'],
    ]) {
        it(`ignores a token ${name}`, async () => {
            const t = setup({ token });
            await t.ready();
            expect(t.clients[0].login.args).to.deep.equal([['user', 'secret']]);
        });
    }

    it('drops an invalid token and falls back to the password', async () => {
        const t = setup({
            token: stored('old'),
            login: (_client, refreshToken) => {
                if (refreshToken) {
                    throw invalidToken();
                }
            },
        });
        await t.ready();

        expect(t.states[STATE]).to.equal('');
        expect(t.states['info.connection']).to.equal(true);
    });

    it('keeps the token when the login server has an outage', async () => {
        const t = setup({
            token: stored('old'),
            login: () => {
                throw new AuthenticationError('HTTP 503', 503);
            },
        });
        await t.ready();

        expect(t.clients[0].login.callCount).to.equal(1);
        expect(t.states[STATE]).to.equal(stored('old'));
    });

    it('explains the browser login once and stops trying the password', async () => {
        const t = setup({
            login: () => {
                throw new InteractiveLoginRequiredError();
            },
        });
        await t.ready();
        expect(t.adapter.log.error.callCount).to.equal(1);
        expect(t.adapter.log.error.firstCall.args[0]).to.contain('Login with SMS verification');

        await t.adapter.handleClientError(new InteractiveLoginRequiredError());
        expect(t.adapter.log.error.callCount).to.equal(1);
    });

    const expired = () => new TokenExpiredError('expired', 4100, 401);

    it('renews an expired session with the stored token, once for concurrent requests', async () => {
        const t = setup({ token: stored('old'), login: client => client.rotate('new') });
        await t.ready();
        const client = t.clients[0];
        client.login.resetHistory();
        client.getGroups.resetHistory();
        client.getGroups.onCall(0).rejects(expired());
        client.getGroups.onCall(1).rejects(expired());

        await Promise.all([t.adapter.comfortCloudClient.getGroups(), t.adapter.comfortCloudClient.getGroups()]);

        expect(client.login.args).to.deep.equal([['user', 'secret', 'new']]);
        expect(t.states['info.connection']).to.equal(true);
    });

    it('does not repeat a password login that needs an SMS on every refresh', async () => {
        let passwordLogins = 0;
        const t = setup({
            token: stored('old'),
            login: (_client, refreshToken) => {
                if (refreshToken) {
                    return;
                }
                passwordLogins++;
                throw new InteractiveLoginRequiredError();
            },
        });
        await t.ready();
        const client = t.clients[0];
        client.getGroups.rejects(expired());
        client.login.callsFake(async (_user, _password, refreshToken) => {
            if (refreshToken) {
                throw invalidToken();
            }
            passwordLogins++;
            throw new InteractiveLoginRequiredError();
        });

        await t.adapter.refreshDevices();
        await t.adapter.refreshDevices();

        expect(passwordLogins).to.equal(1);
        expect(t.states['info.connection']).to.equal(false);
    });

    it('opens the login, stores the token and restarts', async () => {
        const t = setup();
        expect(await t.send('startBrowserLogin')).to.deep.equal({ openUrl: 'https://login' });

        const response = await t.send('completeBrowserLogin', { callbackUrl: 'panasonic-iot-cfc://x' });

        expect(response.result).to.contain('Login successful');
        expect(t.clients[1].completeBrowserLogin.firstCall.args).to.deep.equal([
            { url: 'https://login', codeVerifier: 'v', state: 's' },
            'panasonic-iot-cfc://x',
        ]);
        expect(t.states[STATE]).to.equal(stored('from-browser'));
        expect(t.adapter.restart.calledOnce).to.equal(true);
    });

    it('reports a login that was not started without restarting', async () => {
        const t = setup();
        const response = await t.send('completeBrowserLogin', { callbackUrl: 'panasonic-iot-cfc://x' });

        expect(response.error).to.contain('open the Panasonic login first');
        expect(t.adapter.restart.called).to.equal(false);
    });
});
