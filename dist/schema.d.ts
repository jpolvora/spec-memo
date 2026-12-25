import { z } from 'zod';
import { MemoRecord, RecordFrontmatter } from './types.js';
export declare const RecordKindSchema: z.ZodEnum<["trap", "decision", "spec", "plan", "state", "log", "scratch", "review", "prompt", "session"]>;
export declare const RecordStatusSchema: z.ZodEffects<z.ZodEnum<["active", "paused", "shipped", "superseded", "archived", "completed", "resolved"]>, "active" | "paused" | "shipped" | "superseded" | "archived" | "completed" | "resolved", unknown>;
/**
 * Record provenance. The known trio (`agent`, `human`, `imported`) is
 * normalized to lowercase; any other non-empty origin slug (e.g. a
 * workflow-skills skill name like `ws-configure-project`) is preserved
 * verbatim (trimmed) so skill-emitted logs ingest without frontmatter
 * rejection. Empty or non-string values still fail validation.
 */
export declare const RecordSourceSchema: z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, unknown>;
export declare const SeveritySchema: z.ZodEffects<z.ZodEnum<["low", "medium", "high", "critical"]>, "low" | "medium" | "high" | "critical", unknown>;
export declare const DeliverableSchema: z.ZodObject<{
    type: z.ZodEnum<["pr", "commit", "spec"]>;
    url: z.ZodOptional<z.ZodString>;
    sha: z.ZodOptional<z.ZodString>;
    title: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    type: "spec" | "pr" | "commit";
    url?: string | undefined;
    sha?: string | undefined;
    title?: string | undefined;
}, {
    type: "spec" | "pr" | "commit";
    url?: string | undefined;
    sha?: string | undefined;
    title?: string | undefined;
}>;
export declare const DateOrStringSchema: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
export declare const RecordFrontmatterSchema: z.ZodObject<{
    id: z.ZodString;
    kind: z.ZodEnum<["trap", "decision", "spec", "plan", "state", "log", "scratch", "review", "prompt", "session"]>;
    project: z.ZodString;
    status: z.ZodDefault<z.ZodEffects<z.ZodEnum<["active", "paused", "shipped", "superseded", "archived", "completed", "resolved"]>, "active" | "paused" | "shipped" | "superseded" | "archived" | "completed" | "resolved", unknown>>;
    created: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
    updated: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
    source: z.ZodDefault<z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, unknown>>;
    title: z.ZodOptional<z.ZodString>;
    ttl: z.ZodOptional<z.ZodString>;
    expires_at: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    archivedReason: z.ZodOptional<z.ZodString>;
    resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    resolutionReason: z.ZodOptional<z.ZodString>;
    resolutionPr: z.ZodOptional<z.ZodString>;
    resolutionHistory: z.ZodOptional<z.ZodArray<z.ZodObject<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, "passthrough", z.ZodTypeAny, z.objectOutputType<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, z.ZodTypeAny, "passthrough">, z.objectInputType<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, z.ZodTypeAny, "passthrough">>, "many">>;
    expired: z.ZodOptional<z.ZodBoolean>;
    pathPatterns: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    tags: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    supersedes: z.ZodOptional<z.ZodString>;
    gitRemote: z.ZodOptional<z.ZodString>;
    relatedSlug: z.ZodOptional<z.ZodString>;
    severity: z.ZodOptional<z.ZodEffects<z.ZodEnum<["low", "medium", "high", "critical"]>, "low" | "medium" | "high" | "critical", unknown>>;
    linkedPaths: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    verifiedAtSha: z.ZodOptional<z.ZodString>;
    rationale: z.ZodOptional<z.ZodString>;
    layer: z.ZodOptional<z.ZodEnum<["application", "domain", "web", "infrastructure", "tests", "devops", "other"]>>;
    module: z.ZodOptional<z.ZodString>;
    occurrences: z.ZodOptional<z.ZodNumber>;
    lastSeen: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    hits: z.ZodOptional<z.ZodNumber>;
    lastHit: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    helpfulCount: z.ZodOptional<z.ZodNumber>;
    staleCount: z.ZodOptional<z.ZodNumber>;
    lastFeedback: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    links: z.ZodOptional<z.ZodArray<z.ZodObject<{
        target: z.ZodString;
        type: z.ZodEnum<["fixes", "contradicts", "causes"]>;
    }, "strip", z.ZodTypeAny, {
        type: "fixes" | "contradicts" | "causes";
        target: string;
    }, {
        type: "fixes" | "contradicts" | "causes";
        target: string;
    }>, "many">>;
    aiSearchTerms: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    aiSummary: z.ZodOptional<z.ZodString>;
    aiRefineHash: z.ZodOptional<z.ZodString>;
    ide: z.ZodOptional<z.ZodString>;
    model: z.ZodOptional<z.ZodString>;
    agent: z.ZodOptional<z.ZodString>;
    sessionId: z.ZodOptional<z.ZodString>;
    turn: z.ZodOptional<z.ZodNumber>;
    taskSlug: z.ZodOptional<z.ZodString>;
    client: z.ZodOptional<z.ZodString>;
    billable: z.ZodOptional<z.ZodBoolean>;
    branch: z.ZodOptional<z.ZodString>;
    gitSha: z.ZodOptional<z.ZodString>;
    startTime: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    endTime: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    durationMinutes: z.ZodOptional<z.ZodNumber>;
    humanTotalMinutes: z.ZodOptional<z.ZodNumber>;
    agentRunningMinutes: z.ZodOptional<z.ZodNumber>;
    deliverables: z.ZodOptional<z.ZodArray<z.ZodObject<{
        type: z.ZodEnum<["pr", "commit", "spec"]>;
        url: z.ZodOptional<z.ZodString>;
        sha: z.ZodOptional<z.ZodString>;
        title: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        type: "spec" | "pr" | "commit";
        url?: string | undefined;
        sha?: string | undefined;
        title?: string | undefined;
    }, {
        type: "spec" | "pr" | "commit";
        url?: string | undefined;
        sha?: string | undefined;
        title?: string | undefined;
    }>, "many">>;
    summary: z.ZodOptional<z.ZodString>;
}, "passthrough", z.ZodTypeAny, z.objectOutputType<{
    id: z.ZodString;
    kind: z.ZodEnum<["trap", "decision", "spec", "plan", "state", "log", "scratch", "review", "prompt", "session"]>;
    project: z.ZodString;
    status: z.ZodDefault<z.ZodEffects<z.ZodEnum<["active", "paused", "shipped", "superseded", "archived", "completed", "resolved"]>, "active" | "paused" | "shipped" | "superseded" | "archived" | "completed" | "resolved", unknown>>;
    created: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
    updated: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
    source: z.ZodDefault<z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, unknown>>;
    title: z.ZodOptional<z.ZodString>;
    ttl: z.ZodOptional<z.ZodString>;
    expires_at: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    archivedReason: z.ZodOptional<z.ZodString>;
    resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    resolutionReason: z.ZodOptional<z.ZodString>;
    resolutionPr: z.ZodOptional<z.ZodString>;
    resolutionHistory: z.ZodOptional<z.ZodArray<z.ZodObject<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, "passthrough", z.ZodTypeAny, z.objectOutputType<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, z.ZodTypeAny, "passthrough">, z.objectInputType<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, z.ZodTypeAny, "passthrough">>, "many">>;
    expired: z.ZodOptional<z.ZodBoolean>;
    pathPatterns: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    tags: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    supersedes: z.ZodOptional<z.ZodString>;
    gitRemote: z.ZodOptional<z.ZodString>;
    relatedSlug: z.ZodOptional<z.ZodString>;
    severity: z.ZodOptional<z.ZodEffects<z.ZodEnum<["low", "medium", "high", "critical"]>, "low" | "medium" | "high" | "critical", unknown>>;
    linkedPaths: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    verifiedAtSha: z.ZodOptional<z.ZodString>;
    rationale: z.ZodOptional<z.ZodString>;
    layer: z.ZodOptional<z.ZodEnum<["application", "domain", "web", "infrastructure", "tests", "devops", "other"]>>;
    module: z.ZodOptional<z.ZodString>;
    occurrences: z.ZodOptional<z.ZodNumber>;
    lastSeen: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    hits: z.ZodOptional<z.ZodNumber>;
    lastHit: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    helpfulCount: z.ZodOptional<z.ZodNumber>;
    staleCount: z.ZodOptional<z.ZodNumber>;
    lastFeedback: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    links: z.ZodOptional<z.ZodArray<z.ZodObject<{
        target: z.ZodString;
        type: z.ZodEnum<["fixes", "contradicts", "causes"]>;
    }, "strip", z.ZodTypeAny, {
        type: "fixes" | "contradicts" | "causes";
        target: string;
    }, {
        type: "fixes" | "contradicts" | "causes";
        target: string;
    }>, "many">>;
    aiSearchTerms: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    aiSummary: z.ZodOptional<z.ZodString>;
    aiRefineHash: z.ZodOptional<z.ZodString>;
    ide: z.ZodOptional<z.ZodString>;
    model: z.ZodOptional<z.ZodString>;
    agent: z.ZodOptional<z.ZodString>;
    sessionId: z.ZodOptional<z.ZodString>;
    turn: z.ZodOptional<z.ZodNumber>;
    taskSlug: z.ZodOptional<z.ZodString>;
    client: z.ZodOptional<z.ZodString>;
    billable: z.ZodOptional<z.ZodBoolean>;
    branch: z.ZodOptional<z.ZodString>;
    gitSha: z.ZodOptional<z.ZodString>;
    startTime: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    endTime: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    durationMinutes: z.ZodOptional<z.ZodNumber>;
    humanTotalMinutes: z.ZodOptional<z.ZodNumber>;
    agentRunningMinutes: z.ZodOptional<z.ZodNumber>;
    deliverables: z.ZodOptional<z.ZodArray<z.ZodObject<{
        type: z.ZodEnum<["pr", "commit", "spec"]>;
        url: z.ZodOptional<z.ZodString>;
        sha: z.ZodOptional<z.ZodString>;
        title: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        type: "spec" | "pr" | "commit";
        url?: string | undefined;
        sha?: string | undefined;
        title?: string | undefined;
    }, {
        type: "spec" | "pr" | "commit";
        url?: string | undefined;
        sha?: string | undefined;
        title?: string | undefined;
    }>, "many">>;
    summary: z.ZodOptional<z.ZodString>;
}, z.ZodTypeAny, "passthrough">, z.objectInputType<{
    id: z.ZodString;
    kind: z.ZodEnum<["trap", "decision", "spec", "plan", "state", "log", "scratch", "review", "prompt", "session"]>;
    project: z.ZodString;
    status: z.ZodDefault<z.ZodEffects<z.ZodEnum<["active", "paused", "shipped", "superseded", "archived", "completed", "resolved"]>, "active" | "paused" | "shipped" | "superseded" | "archived" | "completed" | "resolved", unknown>>;
    created: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
    updated: z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>;
    source: z.ZodDefault<z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, unknown>>;
    title: z.ZodOptional<z.ZodString>;
    ttl: z.ZodOptional<z.ZodString>;
    expires_at: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    archivedReason: z.ZodOptional<z.ZodString>;
    resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    resolutionReason: z.ZodOptional<z.ZodString>;
    resolutionPr: z.ZodOptional<z.ZodString>;
    resolutionHistory: z.ZodOptional<z.ZodArray<z.ZodObject<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, "passthrough", z.ZodTypeAny, z.objectOutputType<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, z.ZodTypeAny, "passthrough">, z.objectInputType<{
        resolvedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
        resolutionReason: z.ZodOptional<z.ZodString>;
        resolutionPr: z.ZodOptional<z.ZodString>;
        verifiedAtSha: z.ZodOptional<z.ZodString>;
        reactivatedAt: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    }, z.ZodTypeAny, "passthrough">>, "many">>;
    expired: z.ZodOptional<z.ZodBoolean>;
    pathPatterns: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    tags: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    supersedes: z.ZodOptional<z.ZodString>;
    gitRemote: z.ZodOptional<z.ZodString>;
    relatedSlug: z.ZodOptional<z.ZodString>;
    severity: z.ZodOptional<z.ZodEffects<z.ZodEnum<["low", "medium", "high", "critical"]>, "low" | "medium" | "high" | "critical", unknown>>;
    linkedPaths: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    verifiedAtSha: z.ZodOptional<z.ZodString>;
    rationale: z.ZodOptional<z.ZodString>;
    layer: z.ZodOptional<z.ZodEnum<["application", "domain", "web", "infrastructure", "tests", "devops", "other"]>>;
    module: z.ZodOptional<z.ZodString>;
    occurrences: z.ZodOptional<z.ZodNumber>;
    lastSeen: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    hits: z.ZodOptional<z.ZodNumber>;
    lastHit: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    helpfulCount: z.ZodOptional<z.ZodNumber>;
    staleCount: z.ZodOptional<z.ZodNumber>;
    lastFeedback: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    links: z.ZodOptional<z.ZodArray<z.ZodObject<{
        target: z.ZodString;
        type: z.ZodEnum<["fixes", "contradicts", "causes"]>;
    }, "strip", z.ZodTypeAny, {
        type: "fixes" | "contradicts" | "causes";
        target: string;
    }, {
        type: "fixes" | "contradicts" | "causes";
        target: string;
    }>, "many">>;
    aiSearchTerms: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    aiSummary: z.ZodOptional<z.ZodString>;
    aiRefineHash: z.ZodOptional<z.ZodString>;
    ide: z.ZodOptional<z.ZodString>;
    model: z.ZodOptional<z.ZodString>;
    agent: z.ZodOptional<z.ZodString>;
    sessionId: z.ZodOptional<z.ZodString>;
    turn: z.ZodOptional<z.ZodNumber>;
    taskSlug: z.ZodOptional<z.ZodString>;
    client: z.ZodOptional<z.ZodString>;
    billable: z.ZodOptional<z.ZodBoolean>;
    branch: z.ZodOptional<z.ZodString>;
    gitSha: z.ZodOptional<z.ZodString>;
    startTime: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    endTime: z.ZodOptional<z.ZodEffects<z.ZodUnion<[z.ZodString, z.ZodDate]>, string, string | Date>>;
    durationMinutes: z.ZodOptional<z.ZodNumber>;
    humanTotalMinutes: z.ZodOptional<z.ZodNumber>;
    agentRunningMinutes: z.ZodOptional<z.ZodNumber>;
    deliverables: z.ZodOptional<z.ZodArray<z.ZodObject<{
        type: z.ZodEnum<["pr", "commit", "spec"]>;
        url: z.ZodOptional<z.ZodString>;
        sha: z.ZodOptional<z.ZodString>;
        title: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        type: "spec" | "pr" | "commit";
        url?: string | undefined;
        sha?: string | undefined;
        title?: string | undefined;
    }, {
        type: "spec" | "pr" | "commit";
        url?: string | undefined;
        sha?: string | undefined;
        title?: string | undefined;
    }>, "many">>;
    summary: z.ZodOptional<z.ZodString>;
}, z.ZodTypeAny, "passthrough">>;
export type ValidatedFrontmatter = z.infer<typeof RecordFrontmatterSchema> & RecordFrontmatter;
export declare function validateFrontmatter(data: unknown): {
    success: true;
    data: ValidatedFrontmatter;
} | {
    success: false;
    errors: string[];
};
/**
 * Parse a raw markdown string with YAML frontmatter into a MemoRecord.
 */
export declare function parseRecord(fileContent: string, filePath?: string): MemoRecord;
/**
 * Serialize frontmatter and body into Markdown string with YAML frontmatter.
 */
export declare function serializeRecord(record: {
    frontmatter: RecordFrontmatter;
    body: string;
}): string;
//# sourceMappingURL=schema.d.ts.map