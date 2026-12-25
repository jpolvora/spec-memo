import type http from "node:http";
/** Fixed window for collapsing repeated unauthorized WARN blocks (us-87). */
export declare const UNAUTH_LOG_WINDOW_MS = 60000;
/** Hard cap on live throttle slots so rotating client keys cannot grow memory unboundedly. */
export declare const UNAUTH_LOG_MAX_SLOTS = 1000;
export type UnauthLogAction = "full" | "rollup" | "suppress";
/**
 * Decide whether to emit a full unauthorized WARN, a single rollup, or suppress.
 * Key typically `${subsystem}:${clientIp}`.
 */
export declare function decideUnauthorizedLog(clientKey: string, now?: number): {
    action: UnauthLogAction;
    totalInWindow: number;
    additionalAfterFirst: number;
};
/** Test-only: clear in-memory windows between cases. */
export declare function resetUnauthorizedLogStateForTests(): void;
/** Test-only: current slot cardinality (for MAX_SLOTS assertions). */
export declare function unauthorizedLogSlotCountForTests(): number;
/**
 * Connecting-socket IP for throttle identity.
 * Do not trust X-Forwarded-For without a trusted-proxy allowlist — spoofed headers
 * would mint unbounded slots and defeat the O(1) unauthorized-log bound.
 */
export declare function clientIpFromRequest(req: http.IncomingMessage): string;
export declare function unauthorizedClientKey(subsystem: string, clientIp: string): string;
//# sourceMappingURL=auth-noise.d.ts.map