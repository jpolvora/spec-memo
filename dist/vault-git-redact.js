import { redactSecretsInPayload } from './safety.js';
/** Redact credentials in persisted/exposed vault-git error strings. */
export function redactVaultGitError(msg) {
    if (msg == null || msg === '')
        return null;
    let s = String(redactSecretsInPayload(msg));
    s = s.replace(/\/\/([^/@:\s]+):([^@/]+)@/g, '//***:***@');
    return s;
}
export function safeVaultGitError(err) {
    if (!err)
        return undefined;
    return redactVaultGitError(err) ?? undefined;
}
//# sourceMappingURL=vault-git-redact.js.map