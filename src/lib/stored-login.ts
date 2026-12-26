/**
 * The refresh token belongs to one account, so it is stored together with the username.
 *
 * @param username account the token was issued for
 * @param refreshToken current refresh token
 */
export function serializeStoredLogin(username: string, refreshToken: string): string {
    return JSON.stringify({ username, refreshToken });
}

/**
 * Returns the stored refresh token, or undefined if it belongs to another account.
 * Throws if the value is unreadable.
 *
 * @param value decrypted value written by serializeStoredLogin
 * @param username currently configured account
 */
export function parseStoredLogin(value: string, username: string): string | undefined {
    const stored = JSON.parse(value) as { username?: unknown; refreshToken?: unknown };
    return stored.username === username && typeof stored.refreshToken === 'string' ? stored.refreshToken : undefined;
}
