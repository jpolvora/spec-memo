/**
 * Creates a standard PKZip archive containing a single entry named `vault-backup.json`.
 */
export declare function packVaultZip(jsonPayload: string, entryName?: string): Buffer;
/**
 * Extracts the backup JSON string from a zip archive buffer.
 * Extracts `vault-backup.json` (or the single `.json` entry if exactly one exists).
 */
export declare function unpackVaultZip(zipBuffer: Buffer): string;
export interface ParsedMultipart {
    fields: Record<string, string>;
    files: Record<string, {
        filename?: string;
        contentType?: string;
        data: Buffer;
    }>;
}
/**
 * Parses multipart/form-data body buffer without external dependencies.
 */
export declare function parseMultipartFormData(body: Buffer, boundary: string): ParsedMultipart;
//# sourceMappingURL=status-backup.d.ts.map