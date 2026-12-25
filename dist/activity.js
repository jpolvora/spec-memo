import crypto from "node:crypto";
import { redactAbsolutePathsInText, redactSecretsInPayload } from "./safety.js";
function sanitizeString(value) {
    const redacted = redactSecretsInPayload(value);
    return redactAbsolutePathsInText(redacted).slice(0, 500);
}
function sanitizeEvent(input) {
    const pathValue = input.path
        ? (input.path.startsWith("/api/") ? input.path.slice(0, 500) : sanitizeString(input.path))
        : undefined;
    return {
        ...input,
        summary: sanitizeString(input.summary),
        tool: input.tool ? sanitizeString(input.tool) : undefined,
        method: input.method ? sanitizeString(input.method) : undefined,
        path: pathValue,
        projectId: input.projectId ? sanitizeString(input.projectId) : undefined,
        clientIp: input.clientIp ? sanitizeString(input.clientIp) : undefined,
        clientName: input.clientName ? sanitizeString(input.clientName) : undefined,
        clientType: input.clientType,
        operation: input.operation ? sanitizeString(input.operation) : undefined
    };
}
export function eventMatchesProjectFilter(event, projectId) {
    if (!projectId) {
        return true;
    }
    return !event.projectId || event.projectId === projectId;
}
const MAX_CLIENT_REGISTRY = 100;
function trimClients(clients) {
    if (clients.size <= MAX_CLIENT_REGISTRY)
        return;
    const entries = Array.from(clients.entries()).sort((a, b) => new Date(a[1].lastSeenAt).getTime() - new Date(b[1].lastSeenAt).getTime());
    const toRemove = clients.size - MAX_CLIENT_REGISTRY;
    for (let i = 0; i < toRemove; i++) {
        clients.delete(entries[i][0]);
    }
}
export function createActivityBus(options = {}) {
    const capacity = options.capacity ?? 200;
    const buffer = [];
    const clients = new Map();
    const subscribers = new Set();
    let seq = 0;
    let closed = false;
    const startedAt = Date.now();
    function emit(event) {
        for (const sub of subscribers) {
            if (eventMatchesProjectFilter(event, sub.filter?.projectId)) {
                try {
                    sub.listener(event);
                }
                catch {
                    // ignore subscriber errors
                }
            }
        }
    }
    return {
        startedAt,
        capacity,
        capture(input) {
            if (closed) {
                return null;
            }
            const clean = sanitizeEvent(input);
            seq += 1;
            const event = {
                id: `evt-${crypto.randomBytes(4).toString("hex")}`,
                seq,
                ts: new Date().toISOString(),
                type: clean.type,
                kind: clean.kind,
                ok: clean.ok,
                durationMs: Math.max(0, Math.round(clean.durationMs)),
                summary: clean.summary
            };
            if (clean.tool)
                event.tool = clean.tool;
            if (clean.method)
                event.method = clean.method;
            if (clean.path)
                event.path = clean.path;
            if (clean.statusCode != null)
                event.statusCode = clean.statusCode;
            if (clean.projectId)
                event.projectId = clean.projectId;
            if (clean.clientIp)
                event.clientIp = clean.clientIp;
            if (clean.clientName)
                event.clientName = clean.clientName;
            if (clean.clientType)
                event.clientType = clean.clientType;
            if (clean.operation)
                event.operation = clean.operation;
            buffer.push(event);
            if (buffer.length > capacity) {
                buffer.shift();
            }
            emit(event);
            return event;
        },
        list(filter) {
            return buffer.filter((e) => eventMatchesProjectFilter(e, filter?.projectId));
        },
        subscribe(listener, filter) {
            const entry = { listener, filter };
            subscribers.add(entry);
            return () => {
                subscribers.delete(entry);
            };
        },
        registerClient(info) {
            const now = new Date().toISOString();
            const id = info.id || `${info.ip}::${info.clientName || 'client'}`;
            const existing = clients.get(id);
            const updated = {
                id,
                ip: info.ip,
                clientName: info.clientName || existing?.clientName || 'MCP Client',
                clientType: info.clientType || existing?.clientType || 'direct-remote',
                userAgent: info.userAgent || existing?.userAgent,
                projectId: info.projectId || existing?.projectId,
                lastOperation: info.lastOperation || existing?.lastOperation,
                connectedAt: existing?.connectedAt || now,
                lastSeenAt: now,
                active: info.active !== false,
                requestCount: (existing?.requestCount || 0) + 1
            };
            clients.set(id, updated);
            trimClients(clients);
            return updated;
        },
        updateClientActivity(id, update) {
            const existing = clients.get(id);
            if (existing) {
                if (update.operation)
                    existing.lastOperation = update.operation;
                if (update.projectId)
                    existing.projectId = update.projectId;
                if (update.clientName)
                    existing.clientName = update.clientName;
                existing.lastSeenAt = new Date().toISOString();
                existing.requestCount = (existing.requestCount || 0) + 1;
                existing.active = true;
            }
        },
        disconnectClient(id) {
            const existing = clients.get(id);
            if (existing) {
                existing.active = false;
                existing.lastSeenAt = new Date().toISOString();
                trimClients(clients);
            }
        },
        listClients() {
            return Array.from(clients.values()).sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime());
        },
        close() {
            closed = true;
            subscribers.clear();
            clients.clear();
        }
    };
}
//# sourceMappingURL=activity.js.map