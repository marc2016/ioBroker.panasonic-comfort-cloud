import { type ComfortCloudClient, TokenExpiredError } from 'panasonic-comfort-cloud-client';

/** Operations the adapter uses once a client has logged in. */
export type CloudRequests = Pick<
    ComfortCloudClient,
    'getGroups' | 'getDevice' | 'getDeviceHistoryData' | 'setParameters' | 'dispose'
>;

/**
 * Retry a request once if the cloud rejects its token. Concurrent requests
 * from the same session share the login, including ones that fail late.
 *
 * @param client authenticated client with the accepted app version and platform
 * @param login logs in again using that client
 * @param setConnected updates the adapter connection indicator
 */
export function withTokenRetry(
    client: ComfortCloudClient,
    login: () => Promise<unknown>,
    setConnected: (connected: boolean) => Promise<unknown>,
): CloudRequests {
    let session: { login?: Promise<void> } = {};
    let disposed = false;

    function checkActive(): void {
        if (disposed) {
            throw new Error('Comfort Cloud client was disposed.');
        }
    }

    async function renewSession(): Promise<void> {
        try {
            await setConnected(false);
            checkActive();
            await login();
            checkActive();
            await setConnected(true);
        } catch (error) {
            // Login can start an automatic refresh timer even if it fails or finishes after unload.
            client.dispose();
            throw error;
        } finally {
            session = {};
        }
    }

    async function run<T>(request: () => Promise<T>, canRetry = true): Promise<T> {
        if (session.login) {
            await session.login;
        }
        checkActive();
        const startedWith = session;
        try {
            return await request();
        } catch (error) {
            if (!(error instanceof TokenExpiredError) || disposed) {
                throw error;
            }
            if (!canRetry) {
                if (startedWith === session) {
                    await setConnected(false);
                }
                throw error;
            }
            startedWith.login ??= renewSession();
            await startedWith.login;
            return run(request, false);
        }
    }

    return {
        getGroups: () => run(() => client.getGroups()),
        getDevice: (...args) => run(() => client.getDevice(...args)),
        getDeviceHistoryData: (...args) => run(() => client.getDeviceHistoryData(...args)),
        setParameters: (...args) => run(() => client.setParameters(...args)),
        dispose: () => {
            disposed = true;
            client.dispose();
        },
    };
}
