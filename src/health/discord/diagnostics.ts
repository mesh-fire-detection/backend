const SAFE_ERROR_CODES = new Set([
    'MISSING_DIRECTORY',
    'ENOENT',
    'ENOTDIR',
    'EISDIR',
    'EACCES',
    'EPERM',
    'ENOSPC',
    'EROFS',
    'EIO',
    'EADDRINUSE',
    'EADDRNOTAVAIL',
    'SQLITE_BUSY',
    'SQLITE_CANTOPEN',
    'SQLITE_CORRUPT',
    'SQLITE_ERROR',
    'SQLITE_FULL',
    'SQLITE_IOERR',
    'SQLITE_LOCKED',
    'SQLITE_NOTADB',
    'SQLITE_READONLY',
])

export function safeErrorCode(error: unknown): string {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    return typeof code === 'string' && SAFE_ERROR_CODES.has(code) ? code : 'UNKNOWN'
}
