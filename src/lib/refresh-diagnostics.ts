import { ServiceError } from 'panasonic-comfort-cloud-client';

const states = {
    devices: {
        active: 'refreshInProgress',
        attempt: 'lastRefreshAttempt',
        success: 'lastSuccessfulRefresh',
    },
    history: {
        active: 'historyRefreshInProgress',
        attempt: 'lastHistoryRefreshAttempt',
        success: 'lastSuccessfulHistoryRefresh',
    },
};

type Kind = keyof typeof states;
type Value = string | number | boolean;

/**
 * Describe the failed operation without persisting raw response bodies or credentials.
 *
 * @param context operation or device that failed
 * @param error underlying error
 */
export function describeRefreshError(context: string, error: unknown): string {
    if (error instanceof ServiceError) {
        return `${context} (HTTP ${error.httpCode}, code ${error.code})`;
    }
    return context;
}

/** Reports the outcome of whole refresh cycles. */
export class RefreshDiagnostics {
    private readonly active = { devices: 0, history: 0 };
    private consecutiveErrors = 0;
    private stopped = false;
    private writes = Promise.resolve();

    /** @param write publishes a state and handles write failures */
    constructor(private readonly write: (id: string, value: Value) => Promise<void>) {}

    /** Reset per-run counters and activity while retaining timestamps from previous runs. */
    start(): Promise<void> {
        return this.publish({
            refreshInProgress: false,
            historyRefreshInProgress: false,
            consecutiveErrors: 0,
            lastError: '',
        });
    }

    /** Finish pending writes and clear activity flags before the adapter stops. */
    stop(): Promise<void> {
        this.stopped = true;
        return this.publish({ refreshInProgress: false, historyRefreshInProgress: false });
    }

    /**
     * Record an attempt and its outcome, including failures handled within a cycle.
     *
     * @param kind devices or history
     * @param refresh returns the first partial failure, or undefined for a complete refresh
     */
    async track(kind: Kind, refresh: () => Promise<string | undefined>): Promise<void> {
        if (this.stopped) {
            return;
        }
        const ids = states[kind];
        this.active[kind]++;
        let failure: string | undefined;
        try {
            await this.publish({ [ids.attempt]: new Date().toISOString(), [ids.active]: true });
            if (!this.stopped) {
                failure = await refresh();
            }
        } catch (error) {
            failure = describeRefreshError('Refresh failed', error);
            throw error;
        } finally {
            this.active[kind]--;
            if (!this.stopped) {
                const values: Record<string, Value> = { [ids.active]: this.active[kind] > 0 };
                if (!failure) {
                    values[ids.success] = new Date().toISOString();
                }
                if (kind === 'devices') {
                    this.consecutiveErrors = failure ? this.consecutiveErrors + 1 : 0;
                    values.consecutiveErrors = this.consecutiveErrors;
                    values.lastError = failure ?? '';
                }
                await this.publish(values);
            }
        }
    }

    // Keep start, completion and unload notifications in order when calls race.
    private publish(values: Record<string, Value>): Promise<void> {
        this.writes = this.writes.then(async () => {
            await Promise.all(Object.entries(values).map(([id, value]) => this.write(`info.${id}`, value)));
        });
        return this.writes;
    }
}
