// Only pass messages composed by the mirror. Underlying errors can contain private data.
export class MirrorError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'MirrorError'
    }
}

export function errorCode(error: unknown): unknown {
    return error instanceof Error && 'code' in error ? error.code : undefined
}
