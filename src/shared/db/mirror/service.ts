import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

import { closeDatabase, type Db, openDatabase } from '#src/shared/db/connection'
import { errorCode, MirrorError } from '#src/shared/db/mirror/errors'
import { insertRegister, readRegister } from '#src/shared/db/mirror/repo'
import { MirrorSchema } from '#src/shared/db/mirror/schema'

export function exportRegister(databasePath: string): string {
    const data = MirrorSchema.parse(readRegister(databasePath))
    return `${JSON.stringify(data, null, 4)}\n`
}

function readSnapshot(snapshotPath: string) {
    const json = readFileSync(snapshotPath, 'utf8')
    let input: unknown
    try {
        input = JSON.parse(json)
    } catch {
        throw new MirrorError('The snapshot is not valid JSON.')
    }
    const parsed = MirrorSchema.safeParse(input)
    if (!parsed.success)
        throw new MirrorError('The snapshot does not match the node register format.')
    return parsed.data
}

function makeStandalone(db: Db): void {
    // Switching out of WAL checkpoints committed pages into the main file.
    const message = 'Could not finish the restored database. Check available storage.'
    try {
        const journalMode: unknown = db.$client.pragma('journal_mode = DELETE', { simple: true })
        if (journalMode === 'delete') return
    } catch {
        throw new MirrorError(message)
    }
    throw new MirrorError(message)
}

export function restoreRegister(snapshotPath: string, databasePath: string): void {
    const unusedPathMessage = 'Restore requires an unused database path.'
    if (['', '-wal', '-shm', '-journal'].some((suffix) => existsSync(databasePath + suffix))) {
        throw new MirrorError(unusedPathMessage)
    }
    const data = readSnapshot(snapshotPath)
    const scratch = mkdtempSync(path.join(path.dirname(databasePath), '.register-'))
    try {
        const stagedPath = path.join(scratch, 'restored.sqlite')
        const db = openDatabase(stagedPath)
        try {
            insertRegister(db, {
                nodes: data.nodes.map((node) => ({ ...node, name: node.id })),
                gateways: data.gateways.map(({ nodeId }) => ({ nodeId, enabled: false })),
            })
            makeStandalone(db)
        } finally {
            closeDatabase(db)
        }
        // Publish the completed database atomically. Linking fails if the target exists.
        chmodSync(stagedPath, 0o600)
        try {
            linkSync(stagedPath, databasePath)
        } catch (error) {
            if (errorCode(error) === 'EEXIST') throw new MirrorError(unusedPathMessage)
            throw error
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}
