import { spawnSync } from 'node:child_process'
import {
    linkSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

import Database from 'better-sqlite3'
import { expect, it, onTestFinished } from 'vitest'

const CLI = path.resolve('config/dev/seed.ts')

function scratchDirectory(): string {
    const directory = mkdtempSync(path.join(tmpdir(), 'seed-cli-test-'))
    onTestFinished(() => {
        rmSync(directory, { recursive: true, force: true })
    })
    return directory
}

function seed(target: string, preload?: string) {
    const args = [
        '--import',
        'tsx',
        '--conditions=development',
        ...(preload === undefined ? [] : ['--require', preload]),
    ]
    return spawnSync(process.execPath, [...args, CLI, target], {
        encoding: 'utf8',
        timeout: 30_000,
    })
}

it('leaves no database or sidecars after a failed WAL transition and allows a clean retry', () => {
    const directory = scratchDirectory()
    const target = path.join(directory, 'demo.db')
    const preload = path.join(directory, 'failCheckpoint.cjs')
    const sqliteModule = createRequire(import.meta.url).resolve('better-sqlite3')
    // Simulate SQLite leaving the mode unchanged after the seed wrote its data.
    writeFileSync(
        preload,
        [
            `const Database = require(${JSON.stringify(sqliteModule)})`,
            'const original = Database.prototype.pragma',
            'Database.prototype.pragma = function (command, options) {',
            "    if (command === 'journal_mode = DELETE') return 'wal'",
            '    return original.call(this, command, options)',
            '}',
        ].join('\n')
    )

    const failed = seed(target, preload)
    expect(failed.status, failed.stderr).toBe(1)
    expect(failed.stderr).toContain('Could not finish the seeded SQLite database.')
    expect(readdirSync(directory)).toEqual(['failCheckpoint.cjs'])

    const retried = seed(target)
    expect(retried.status, retried.stderr).toBe(0)
    expect(new Set(readdirSync(directory))).toEqual(new Set(['demo.db', 'failCheckpoint.cjs']))
    const database = new Database(target, { readonly: true, fileMustExist: true })
    try {
        expect(database.pragma('journal_mode', { simple: true })).toBe('delete')
        expect(database.pragma('quick_check', { simple: true })).toBe('ok')
        expect(database.prepare('SELECT count(*) FROM alerts').pluck().get()).toBe(5)
    } finally {
        database.close()
    }
}, 90_000)

it('preserves an occupied target and its hard-link alias', () => {
    const directory = scratchDirectory()
    const original = path.join(directory, 'existing.db')
    const alias = path.join(directory, 'demo.db')
    writeFileSync(original, 'Existing database contents')
    linkSync(original, alias)

    const failed = seed(alias)
    expect(failed.status, failed.stderr).toBe(1)
    expect(failed.stderr).toContain('already exists')
    expect(readFileSync(original, 'utf8')).toBe('Existing database contents')
    expect(readFileSync(alias, 'utf8')).toBe('Existing database contents')
    expect(new Set(readdirSync(directory))).toEqual(new Set(['demo.db', 'existing.db']))
})

it.each(['-wal', '-shm', '-journal'])('preserves an existing %s sidecar', (suffix) => {
    const directory = scratchDirectory()
    const target = path.join(directory, 'demo.db')
    writeFileSync(target + suffix, 'Existing sidecar contents')

    const failed = seed(target)
    expect(failed.status, failed.stderr).toBe(1)
    expect(failed.stderr).toContain('already exists')
    expect(readFileSync(target + suffix, 'utf8')).toBe('Existing sidecar contents')
    expect(readdirSync(directory)).toEqual([`demo.db${suffix}`])
})

// Windows runners can require developer mode or extra privileges to create symbolic links.
it.skipIf(process.platform === 'win32').each(['', '-wal'])(
    'preserves a dangling symlink at the requested path plus suffix %j',
    (suffix) => {
        const directory = scratchDirectory()
        const target = path.join(directory, 'demo.db')
        symlinkSync('missing.db', target + suffix)

        const failed = seed(target)
        expect(failed.status, failed.stderr).toBe(1)
        expect(failed.stderr).toContain('already exists')
        expect(readlinkSync(target + suffix)).toBe('missing.db')
        expect(readdirSync(directory)).toEqual([`demo.db${suffix}`])
    }
)
