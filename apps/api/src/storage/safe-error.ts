// Storage, database and SDK error messages can carry connection strings, access
// keys, signed URLs or request details. Anything that is logged or persisted goes
// through here: only short identifiers survive, plus messages we wrote ourselves.

// An error whose message was written by this codebase and contains no external text.
export class SafeMessageError extends Error {}

// "P1001", "28P01", "AccessDenied", "ECONNREFUSED" pass; anything that could be
// free text (spaces, ':', '/', '@', '=', '?') does not.
export function safeToken(value: unknown): string | undefined {
    return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

export interface ErrorDiagnostics {
    name?: string;
    code?: string;
    status?: number;
}

export function errorDiagnostics(error: unknown): ErrorDiagnostics {
    const e = (error ?? {}) as {
        name?: unknown;
        code?: unknown;
        errorCode?: unknown; // PrismaClientInitializationError
        Code?: unknown; // S3 XML error code
        $metadata?: { httpStatusCode?: unknown };
    };
    const status = e.$metadata?.httpStatusCode;
    return {
        name: safeToken(e.name),
        code: safeToken(e.code) ?? safeToken(e.errorCode) ?? safeToken(e.Code),
        status: Number.isInteger(status) ? (status as number) : undefined,
    };
}

// For logs: `{ err: safeErrorSummary(error) }` instead of the raw error.
export function safeErrorSummary(error: unknown): ErrorDiagnostics & { message?: string } {
    const summary: ErrorDiagnostics & { message?: string } = errorDiagnostics(error);
    if (error instanceof SafeMessageError) summary.message = error.message;
    return Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== undefined));
}

// Call-site lines only: a stack's leading lines repeat the (possibly multi-line) message.
export function safeStackFrames(error: unknown): string[] | undefined {
    const stack = (error as { stack?: unknown } | null | undefined)?.stack;
    return typeof stack === "string" ? stack.split("\n").filter((line) => /^\s+at /.test(line)).map((line) => line.trim()) : undefined;
}

// For persisted text such as StorageCleanupJob.lastError.
export function describeSafeError(error: unknown): string {
    if (error instanceof SafeMessageError) return error.message;
    const { name, code, status } = errorDiagnostics(error);
    const detail = [code && code !== name ? `code=${code}` : "", status ? `status=${status}` : ""].filter(Boolean).join(", ");
    return `${name ?? "Error"}${detail ? ` (${detail})` : ""}; details withheld`;
}
