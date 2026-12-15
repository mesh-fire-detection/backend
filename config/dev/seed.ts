import { randomBytes } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { parseEnv } from '#src/app/env'
import { createRuntime } from '#src/app/runtime'
import { closeDatabase } from '#src/shared/db/connection'
import { createLogger } from '#src/shared/logger'
import { systemClock } from '#src/shared/time'

import { seedDemoData } from './demoData.ts'

function requireUnusedPath(databasePath: string): void {
    const occupied = ['', '-wal', '-shm', '-journal'].some(
        (suffix) => lstatSync(databasePath + suffix, { throwIfNoEntry: false }) !== undefined
    )
    if (occupied) {
        throw new Error(
            'The database path or a SQLite sidecar already exists. Choose a fresh demo path.'
        )
    }
}

function populateDatabase(databasePath: string): void {
    // Use standalone local defaults. The command never loads the app's .env.
    const env = parseEnv({
        DATABASE_PATH: databasePath,
        AUTH_SECRET: randomBytes(32).toString('base64'),
        AUTH_URL: 'http://localhost:3000',
        CORS_ORIGIN: 'http://localhost:5173',
    })
    const now = systemClock()
    const { db, services } = createRuntime({
        env,
        clock: () => now,
        logger: createLogger('error'),
        mqttState: () => 'disabled',
    })
    try {
        seedDemoData(db, services, now)
        // Finish the WAL checkpoint before publishing the main database file alone.
        const journalMode: unknown = db.$client.pragma('journal_mode = DELETE', { simple: true })
        if (journalMode !== 'delete')
            throw new Error('Could not finish the seeded SQLite database.')
    } finally {
        closeDatabase(db)
    }
}

function main(): void {
    const [filename, ...extra] = process.argv.slice(2)
    if (filename === undefined || !filename.endsWith('.db') || extra.length > 0) {
        throw new Error('Usage: npm run db:seed -- data/<new-demo-name>.db')
    }
    const databasePath = path.resolve(filename)
    requireUnusedPath(databasePath)
    const parent = path.dirname(databasePath)
    mkdirSync(parent, { recursive: true })
    const scratch = mkdtempSync(path.join(parent, '.demo-seed-'))
    try {
        const stagedPath = path.join(scratch, 'seed.db')
        populateDatabase(stagedPath)
        requireUnusedPath(databasePath)
        // An atomic hard link also refuses a target created since the last check.
        linkSync(stagedPath, databasePath)
    } finally {
        try {
            rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
        } catch {
            process.stderr.write(`Could not remove the temporary seed directory at ${scratch}\n`)
        }
    }
    process.stdout.write(`Seeded synthetic demo database at ${databasePath}\n`)
}

try {
    main()
} catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    process.stderr.write(`Could not seed demo database: ${reason}\n`)
    process.exitCode = 1
}
