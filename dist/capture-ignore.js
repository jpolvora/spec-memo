import * as fs from 'node:fs';
import * as path from 'node:path';
import { matchesPathPattern } from './indexer.js';
import { isPathInside } from './safety.js';
import { readVaultConfig, getVaultRoot, getProjectMetadata } from './vault.js';
import { resolveProjectIdentity } from './identity.js';
const IGNORE_MARKER = '.spec-memo-ignore';
/** Built-in baseline patterns active even without a project marker file (AC2). */
export const DEFAULT_IGNORE_PATTERNS = [
    '.git/',
    'node_modules/',
    'dist/',
    'build/',
    '.venv/',
    '.env',
    '.env.*',
    '*.pem',
    '*.key',
    '*.crt',
    '*.p12',
    '*.pfx',
    '*.bin',
    '*.exe',
    '*.dll',
    '*.so',
    '*.dylib',
    '*.zip',
    '*.tar',
    '*.gz',
    '*.7z',
    '*.rar',
    '*.iso',
    '*.dmg',
    '*.img',
    '*.sqlite',
    '*.db'
];
const ignoreCache = new Map();
function configMtime(vaultRoot) {
    try {
        const configPath = path.join(vaultRoot, 'config.json');
        const stat = fs.statSync(configPath);
        return `${stat.mtimeMs}:${stat.size}:${fs.readFileSync(configPath, 'utf8')}`;
    }
    catch {
        return '0';
    }
}
function logicalCacheKey(productRoot, projectId, vaultRoot) {
    return `${path.resolve(productRoot)}|${projectId || ''}|${vaultRoot || ''}`;
}
function normalizeRelativePath(filePath, productRoot) {
    const resolvedRoot = path.resolve(productRoot);
    const resolvedTarget = path.resolve(path.isAbsolute(filePath) ? filePath : path.join(resolvedRoot, filePath));
    if (!isPathInside(resolvedTarget, resolvedRoot)) {
        return null;
    }
    return path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/');
}
function validatePatternSyntax(pattern) {
    if (!pattern || !pattern.trim()) {
        return 'empty pattern';
    }
    try {
        matchesPathPattern('sample/path.ts', pattern);
        return null;
    }
    catch {
        return 'invalid glob syntax';
    }
}
function parseIgnoreFile(content, source) {
    const rules = [];
    const invalidLines = [];
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }
        let negated = false;
        let pattern = trimmed;
        if (pattern.startsWith('!')) {
            negated = true;
            pattern = pattern.slice(1).trim();
        }
        if (!pattern) {
            invalidLines.push({ line: i + 1, text: raw, reason: 'empty negation pattern' });
            continue;
        }
        const syntaxError = validatePatternSyntax(pattern);
        if (syntaxError) {
            invalidLines.push({ line: i + 1, text: raw, reason: syntaxError });
            continue;
        }
        rules.push({ pattern, negated, source, line: i + 1 });
    }
    return { rules, invalidLines };
}
function loadConfigIgnorePaths(projectId, vaultRoot) {
    if (!projectId) {
        return [];
    }
    try {
        const { config } = readVaultConfig(vaultRoot);
        const projectCfg = config.projects?.[projectId];
        const ignorePaths = projectCfg?.ignorePaths;
        if (!Array.isArray(ignorePaths)) {
            return [];
        }
        return ignorePaths
            .filter((p) => typeof p === 'string' && p.trim().length > 0)
            .map((pattern) => ({
            pattern: pattern.trim(),
            negated: false,
            source: 'config.json'
        }));
    }
    catch {
        return [];
    }
}
/**
 * Load merged ignore rules for a product repository (cached per marker mtime).
 */
export function loadIgnoreRules(productRoot, options = {}) {
    const resolvedRoot = path.resolve(productRoot);
    const vaultRoot = options.vaultRoot || getVaultRoot();
    const markerPath = path.join(resolvedRoot, IGNORE_MARKER);
    const markerMtime = fs.existsSync(markerPath) ? fs.statSync(markerPath).mtimeMs : 0;
    const cfgMtime = configMtime(vaultRoot);
    const key = logicalCacheKey(resolvedRoot, options.projectId, vaultRoot);
    const cached = ignoreCache.get(key);
    if (cached && cached.markerMtime === markerMtime && cached.cfgMtime === cfgMtime) {
        return {
            activeRuleCount: cached.rules.length,
            invalidLines: cached.invalidLines,
            rules: cached.rules
        };
    }
    const rules = DEFAULT_IGNORE_PATTERNS.map((pattern) => ({
        pattern,
        negated: false,
        source: 'builtin'
    }));
    const invalidLines = [];
    if (fs.existsSync(markerPath)) {
        try {
            const parsed = parseIgnoreFile(fs.readFileSync(markerPath, 'utf8'), '.spec-memo-ignore');
            rules.push(...parsed.rules);
            invalidLines.push(...parsed.invalidLines);
            for (const bad of parsed.invalidLines) {
                console.warn(`Warning: .spec-memo-ignore line ${bad.line}: ${bad.reason} (${bad.text.trim()})`);
            }
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            invalidLines.push({ line: 0, text: markerPath, reason: msg });
            console.warn(`Warning: failed to read ${IGNORE_MARKER}: ${msg}`);
        }
    }
    rules.push(...loadConfigIgnorePaths(options.projectId, vaultRoot));
    ignoreCache.set(key, { markerMtime, cfgMtime, rules, invalidLines });
    return { activeRuleCount: rules.length, invalidLines, rules };
}
function pathMatchesRule(relativePath, rule) {
    const normPath = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const pattern = rule.pattern.replace(/\\/g, '/').replace(/^\.\//, '');
    const candidates = [pattern];
    if (!pattern.includes('/')) {
        candidates.push(`**/${pattern}`);
    }
    if (pattern.endsWith('/')) {
        const dirPattern = pattern.slice(0, -1);
        if (dirPattern) {
            candidates.push(`${dirPattern}/**`);
        }
    }
    for (const candidate of candidates) {
        if (matchesPathPattern(normPath, candidate)) {
            return true;
        }
        if (candidate.endsWith('/')) {
            const dirOnly = candidate.slice(0, -1);
            if (normPath === dirOnly || normPath.startsWith(`${dirOnly}/`)) {
                return true;
            }
        }
    }
    return false;
}
/**
 * Evaluate whether a file path is excluded from capture/indexing (AC5).
 */
export function isPathIgnored(filePath, productRoot, options = {}) {
    return evaluatePathIgnore(filePath, productRoot, options).ignored;
}
export function evaluatePathIgnore(filePath, productRoot, options = {}) {
    const relativePath = normalizeRelativePath(filePath, productRoot);
    if (relativePath === null) {
        return { ignored: true };
    }
    const { rules } = loadIgnoreRules(productRoot, options);
    let ignored = false;
    let matchedRule;
    for (const rule of rules) {
        if (!pathMatchesRule(relativePath, rule)) {
            continue;
        }
        if (rule.negated) {
            ignored = false;
            matchedRule = undefined;
        }
        else {
            ignored = true;
            matchedRule = rule;
        }
    }
    return { ignored, rule: ignored ? matchedRule : undefined };
}
/**
 * Stable machine-readable code for the AC6 strictness throw, so sync-apply can
 * distinguish a pathPatterns offender (skip-and-log) from a linkedPaths
 * offender (strict abort) instead of matching on the message substring.
 */
export const CAPTURE_IGNORE_AC6_CODE = 'CAPTURE_IGNORE_AC6';
/**
 * Strip pathPatterns that target ignored paths; throw if all patterns removed (AC6).
 * `field` names which frontmatter field is being sanitized; it is stamped on the
 * thrown error so callers can tell pathPatterns offenders from linkedPaths ones.
 */
export function sanitizePathPatterns(pathPatterns, productRoot, options = {}, field = 'pathPatterns') {
    if (!pathPatterns || pathPatterns.length === 0) {
        return [];
    }
    const kept = [];
    for (const pattern of pathPatterns) {
        if (isPathPatternIgnored(pattern, productRoot, options)) {
            continue;
        }
        kept.push(pattern);
    }
    if (pathPatterns.length > 0 && kept.length === 0) {
        const err = new Error(`Safety violation: all ${field} match ignored paths.`);
        err.code = CAPTURE_IGNORE_AC6_CODE;
        err.field = field;
        throw err;
    }
    return kept;
}
function isPathPatternIgnored(pattern, productRoot, options) {
    const sample = pattern
        .replace(/\*\*/g, 'sample')
        .replace(/\*/g, 'sample')
        .replace(/\?/g, 'x')
        .replace(/^\//, '');
    if (sample && isPathIgnored(sample, productRoot, options)) {
        return true;
    }
    const dirOnly = pattern.replace(/\/\*\*$/, '').replace(/\/$/, '');
    if (dirOnly && dirOnly !== pattern && isPathIgnored(dirOnly, productRoot, options)) {
        return true;
    }
    return false;
}
const PATH_TOKEN_REGEX = /(?:^|[\s('"`,\[])(?:(?:file:\/\/)?(?:[A-Za-z]:[/\\]|\/)[^\s'"`,\]]+|(?:\.{0,2}\/)?(?:[\w.-]+[/\\])+[\w.-]+\.[\w.-]+)(?=$|[\s'"`,\]\):])/g;
/**
 * Redact file path references in prompt text that match ignore rules (AC7).
 */
export function redactIgnoredPathsInText(text, productRoot, options = {}) {
    if (!text || typeof text !== 'string') {
        return text;
    }
    return text.replace(PATH_TOKEN_REGEX, (match, offset, full) => {
        const prefix = match.match(/^[\s('"`,\[]*/)?.[0] || '';
        const token = match.slice(prefix.length);
        if (!token || token === '[PATH_IGNORED]') {
            return match;
        }
        const candidate = token.replace(/^file:\/\//, '');
        if (isPathIgnored(candidate, productRoot, options)) {
            return `${prefix}[PATH_IGNORED]`;
        }
        return match;
    });
}
export function checkCapturePath(targetPath, productRoot, options = {}) {
    const relativePath = normalizeRelativePath(targetPath, productRoot);
    const evalResult = evaluatePathIgnore(targetPath, productRoot, options);
    if (evalResult.ignored) {
        const rule = evalResult.rule;
        return {
            status: 'IGNORED',
            path: path.resolve(productRoot, relativePath || targetPath),
            relativePath: relativePath || targetPath.replace(/\\/g, '/'),
            match: rule
                ? {
                    pattern: rule.pattern,
                    line: rule.line,
                    source: rule.source
                }
                : undefined
        };
    }
    return {
        status: 'CAPTURED',
        path: path.resolve(productRoot, relativePath || targetPath),
        relativePath: relativePath || targetPath.replace(/\\/g, '/')
    };
}
export function formatCheckCaptureResult(result) {
    if (result.status === 'IGNORED' && result.match) {
        const linePart = result.match.line != null ? ` line ${result.match.line}` : '';
        return `${result.status} (matched${linePart}: ${result.match.pattern}, source: ${result.match.source})`;
    }
    if (result.status === 'IGNORED') {
        return `${result.status} (outside repository root or matched ignore boundary)`;
    }
    return `${result.status} (no ignore rule matched)`;
}
export function clearIgnoreCacheForTests() {
    ignoreCache.clear();
}
/**
 * Resolve the consumer product repository root for capture-boundary checks.
 */
export function resolveCaptureProductRoot(options) {
    if (options.cwd) {
        return resolveProjectIdentity(options.cwd, { vaultRoot: options.vaultRoot }).rootPath;
    }
    if (options.projectId) {
        const lastSeen = getProjectMetadata(options.projectId, options.vaultRoot)?.lastSeenRoot;
        if (lastSeen) {
            return path.resolve(lastSeen);
        }
        throw new Error('Capture boundary requires cwd or a bootstrapped projectId with lastSeenRoot.');
    }
    return resolveProjectIdentity(process.cwd(), { vaultRoot: options.vaultRoot }).rootPath;
}
//# sourceMappingURL=capture-ignore.js.map