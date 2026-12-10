import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

import { closeDatabase, openDatabase } from '#src/shared/db/connection'
import { insertRegister, readRegister } from '#src/shared/db/mirror/repo'
import { MirrorSchema } from '#src/shared/db/mirror/schema'

export function exportRegister(databasePath: string): string {
    const data = MirrorSchema.parse(readRegister(databasePath))
    return `${JSON.stringify(data, null, 4)}\n`
}

export function restoreRegister(snapshotPath: string, databasePath: string): void {
    if (['', '-wal', '-shm', '-journal'].some((suffix) => existsSync(databasePath + suffix))) {
        throw new Error('restore requires an unused database path')
    }
    const input: unknown = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    const data = MirrorSchema.parse(input)
    const scratch = mkdtempSync(path.join(path.dirname(databasePath), '.register-'))
    try {
        const stagedPath = path.join(scratch, 'restored.sqlite')
        const db = openDatabase(stagedPath)
        try {
            insertRegister(db, {
                nodes: data.nodes.map((node) => ({ ...node, name: node.id })),
                gateways: data.gateways.map(({ nodeId }) => ({ nodeId, enabled: false })),
            })
        } finally {
            closeDatabase(db)
        }
        // Publish the completed database atomically. Linking fails if the target exists.
        chmodSync(stagedPath, 0o600)
        linkSync(stagedPath, databasePath)
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}
