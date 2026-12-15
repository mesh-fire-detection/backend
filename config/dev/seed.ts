import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { parseEnv } from '#src/app/env'
import { createRuntime } from '#src/app/runtime'
import { closeDatabase } from '#src/shared/db/connection'
import { createLogger } from '#src/shared/logger'
import { systemClock } from '#src/shared/time'

import { seedDemoData } from './demoData.ts'

function main(): void {
    const [filename, ...extra] = process.argv.slice(2)
    if (filename === undefined || !filename.endsWith('.db') || extra.length > 0) {
        throw new Error('Usage: npm run db:seed -- data/<new-demo-name>.db')
    }
    const databasePath = path.resolve(filename)
    if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(databasePath + suffix))) {
        throw new Error('SQLite sidecar files already exist. Choose a fresh demo path.')
    }
    mkdirSync(path.dirname(databasePath), { recursive: true })
    // Exclusive creation keeps an existing database (including a symlink) untouched.
    closeSync(openSync(databasePath, 'wx'))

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
    } finally {
        closeDatabase(db)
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
