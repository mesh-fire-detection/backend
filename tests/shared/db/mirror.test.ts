import { execFileSync, spawnSync } from 'node:child_process'
import {
    copyFileSync,
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { expect, onTestFinished, test, vi } from 'vitest'

import { closeDatabase, openDatabase } from '#src/shared/db/connection'
import { publishRegister, withoutGitSettings } from '#src/shared/db/mirror/git'
import * as mirrorRepo from '#src/shared/db/mirror/repo'
import { exportRegister, restoreRegister } from '#src/shared/db/mirror/service'
import { gateways, nodes } from '#src/shared/db/schema'

const cli = path.resolve('src/shared/db/mirror/run.ts')
const cliArgs = ['--disable-warning=ExperimentalWarning', '--conditions=development', cli]

function run(...args: string[]) {
    return spawnSync(process.execPath, [...cliArgs, ...args], {
        encoding: 'utf8',
        env: withoutGitSettings(process.env),
    })
}

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: withoutGitSettings(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
}

function createScratchDirectory(): string {
    const directory = mkdtempSync(path.join(tmpdir(), 'mirror-test-'))
    onTestFinished(() => {
        rmSync(directory, { recursive: true, force: true })
    })
    return directory
}

function setupGit(directory: string): { seed: string; destination: string } {
    const destination = path.join(directory, 'destination.git')
    const seed = path.join(directory, 'seed')
    git(directory, 'init', '--bare', '--initial-branch=mirror', destination)
    git(directory, 'init', '--initial-branch=mirror', seed)
    writeFileSync(path.join(seed, 'README'), 'Mirror fixture\n')
    git(seed, 'add', 'README')
    git(
        seed,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-m',
        'Initialize mirror'
    )
    git(seed, 'push', destination, 'mirror')
    return { seed, destination }
}

// `git push` from a linked worktree exports GIT_DIR to the pre-push hook that runs this suite.
test('leaves the repository named by an inherited GIT_DIR untouched', () => {
    const scratch = createScratchDirectory()
    const decoy = path.join(scratch, 'decoy')
    const decoyGit = path.join(decoy, '.git')
    // Set before the first Git command, so a regression can only reach the decoy.
    vi.stubEnv('GIT_DIR', decoyGit)
    onTestFinished(() => {
        vi.unstubAllEnvs()
    })
    git(scratch, 'init', '--initial-branch=decoy', decoy)
    const config = readFileSync(path.join(decoyGit, 'config'), 'utf8')
    const listDecoy = () => new Set(readdirSync(decoyGit, { recursive: true, encoding: 'utf8' }))
    const entries = listDecoy()

    const { destination } = setupGit(scratch)
    const published = publishRegister(destination, 'mirror', () => '{}\n')

    expect(readFileSync(path.join(decoyGit, 'config'), 'utf8')).toBe(config)
    expect(listDecoy()).toEqual(entries)
    expect(published).toBe(true)
    expect(git(destination, 'rev-list', '--count', 'mirror')).toBe('2')
})

// Spawning Git and Node repeatedly under the full Windows suite can take over 30 seconds.
test('records changes only, excludes sensitive fields, and restores Git data to a new database', () => {
    const scratch = createScratchDirectory()
    const { destination } = setupGit(scratch)
    const database = path.join(scratch, 'source.sqlite')
    const db = openDatabase(database)
    try {
        db.insert(nodes)
            .values([
                {
                    id: 'sensor-fixture',
                    nodeNum: 12,
                    name: 'Excluded synthetic name',
                    type: 'sensor',
                    longitude: 12.34,
                    latitude: 56.78,
                    exactPosition: true,
                    elevationM: 123,
                    reportedLongitude: 13.34,
                    reportedLatitude: 57.78,
                    firmware: 'excluded firmware',
                    hardwareId: 'affeaffe',
                    note: 'Excluded synthetic note',
                    powerSource: 'solar',
                    lastHeardAt: new Date(123_000),
                },
                { id: 'gateway-fixture', nodeNum: 11, name: 'Fixture gateway', type: 'cellular' },
            ])
            .run()
        db.insert(gateways)
            .values({
                nodeId: 'gateway-fixture',
                mqttUsername: 'excluded-fixture-user',
                notecardUid: 'dev:000000000000000',
                notehubTokenHash: 'excluded-fixture-hash',
            })
            .run()

        const exportArgs = [
            'export',
            '--database',
            database,
            '--destination',
            destination,
            '--branch',
            'mirror',
        ]
        expect(run(...exportArgs).status).toBe(1)
        expect(git(destination, 'rev-list', '--count', 'mirror')).toBe('1')

        const first = run(...exportArgs, '--private-destination')
        expect(first.status, first.stderr).toBe(0)
        expect(first.stdout.trim()).toBe('Node register updated.')
        const firstCommit = git(destination, 'rev-parse', 'mirror')
        const firstJson = git(destination, 'show', 'mirror:node-register.json')
        const firstSnapshot: unknown = JSON.parse(firstJson)
        expect(firstSnapshot).toEqual({
            version: 1,
            nodes: [
                {
                    id: 'gateway-fixture',
                    nodeNum: 11,
                    type: 'cellular',
                    enabled: true,
                    powerSource: null,
                },
                {
                    id: 'sensor-fixture',
                    nodeNum: 12,
                    type: 'sensor',
                    enabled: true,
                    powerSource: 'solar',
                },
            ],
            gateways: [{ nodeId: 'gateway-fixture', enabled: true }],
        })

        db.update(nodes)
            .set({ longitude: 99, lastHeardAt: new Date(456_000) })
            .run()
        expect(run(...exportArgs, '--private-destination').stdout.trim()).toBe(
            'Node register unchanged.'
        )
        expect(git(destination, 'rev-parse', 'mirror')).toBe(firstCommit)

        db.update(nodes).set({ enabled: false }).where(eq(nodes.id, 'sensor-fixture')).run()
        // Called directly to avoid starting Node again: the first export covers how the CLI
        // reports an update, and the rejected snapshots below cover how it reports a refusal.
        expect(publishRegister(destination, 'mirror', () => exportRegister(database))).toBe(true)
        expect(git(destination, 'rev-list', '--count', 'mirror')).toBe('3')
        expect(git(destination, 'diff', '--name-only', firstCommit, 'mirror')).toBe(
            'node-register.json'
        )
        expect(git(destination, 'show', `${firstCommit}:node-register.json`)).toBe(firstJson)
        const snapshot = path.join(scratch, 'node-register.json')
        writeFileSync(snapshot, git(destination, 'show', 'mirror:node-register.json'))
        const restoredPath = path.join(scratch, 'restored.sqlite')
        expect(
            run('restore', '--snapshot', snapshot, '--new-database', restoredPath).stdout.trim()
        ).toBe('Node register restored to a new database.')
        const original = readFileSync(restoredPath)
        expect(() => {
            restoreRegister(snapshot, restoredPath)
        }).toThrow(/^Restore requires an unused database path\.$/)
        expect(readFileSync(restoredPath)).toEqual(original)

        // Read only the published main file, without changing its journal mode.
        const standalonePath = path.join(scratch, 'standalone.sqlite')
        copyFileSync(restoredPath, standalonePath)
        const standalone = new Database(standalonePath, { readonly: true, fileMustExist: true })
        try {
            expect(standalone.pragma('journal_mode', { simple: true })).toBe('delete')
            expect(standalone.pragma('integrity_check', { simple: true })).toBe('ok')
        } finally {
            standalone.close()
        }

        const restored = openDatabase(standalonePath)
        try {
            expect(restored.select().from(nodes).orderBy(nodes.id).all()).toMatchObject([
                { id: 'gateway-fixture', name: 'gateway-fixture', nodeNum: 11, enabled: true },
                {
                    id: 'sensor-fixture',
                    name: 'sensor-fixture',
                    nodeNum: 12,
                    enabled: false,
                    longitude: null,
                    latitude: null,
                    reportedLongitude: null,
                    exactPosition: false,
                    powerSource: 'solar',
                },
            ])
            expect(restored.select().from(gateways).all()).toMatchObject([
                {
                    nodeId: 'gateway-fixture',
                    enabled: false,
                    mqttUsername: null,
                    notecardUid: null,
                    notehubTokenHash: null,
                },
            ])
            expect(restored.$client.pragma('foreign_key_check')).toEqual([])
        } finally {
            closeDatabase(restored)
        }
    } finally {
        closeDatabase(db)
    }
}, 90_000)

test('rejects extra fields and orphaned gateways without creating a restore target', () => {
    const scratch = createScratchDirectory()
    const snapshot = path.join(scratch, 'snapshot.json')
    const target = path.join(scratch, 'recovered.sqlite')
    for (const [content, message] of [
        ['{excluded-fixture-user', 'The snapshot is not valid JSON.'],
        [
            JSON.stringify({
                version: 1,
                nodes: [],
                gateways: [
                    { nodeId: 'fixture', enabled: true, mqttUsername: 'excluded-fixture-user' },
                ],
            }),
            'The snapshot does not match the node register format.',
        ],
        [
            JSON.stringify({
                version: 1,
                nodes: [],
                gateways: [{ nodeId: 'fixture', enabled: true }],
            }),
            'The snapshot contains duplicate or inconsistent register entries.',
        ],
    ] as const) {
        writeFileSync(snapshot, content)
        const result = run('restore', '--snapshot', snapshot, '--new-database', target)
        expect(result.status).toBe(1)
        expect(result.stderr.trim()).toBe(message)
        expect(existsSync(target)).toBe(false)
    }
    expect(readdirSync(scratch)).toEqual(['snapshot.json'])
})

test('a failed transition out of WAL leaves no published target or staging files', () => {
    const scratch = createScratchDirectory()
    const snapshot = path.join(scratch, 'snapshot.json')
    const target = path.join(scratch, 'recovered.sqlite')
    writeFileSync(
        snapshot,
        JSON.stringify({
            version: 1,
            nodes: [{ id: 'fixture', nodeNum: 11, type: 'test', enabled: true, powerSource: null }],
            gateways: [],
        })
    )
    const insertRegister = mirrorRepo.insertRegister
    vi.spyOn(mirrorRepo, 'insertRegister').mockImplementationOnce((db, records) => {
        insertRegister(db, records)
        expect(db.$client.pragma('journal_mode', { simple: true })).toBe('wal')
        // SQLite can return the unchanged mode when a mode switch cannot complete.
        vi.spyOn(db.$client, 'pragma').mockReturnValueOnce('wal')
    })
    expect(() => {
        restoreRegister(snapshot, target)
    }).toThrow('Could not finish the restored database.')
    expect(readdirSync(scratch)).toEqual(['snapshot.json'])
})

test('reports a missing Git executable without printing operator paths', () => {
    const scratch = createScratchDirectory()
    const env = Object.fromEntries(
        Object.entries(withoutGitSettings(process.env)).filter(
            ([key]) => key.toUpperCase() !== 'PATH'
        )
    )
    const result = spawnSync(
        process.execPath,
        [
            ...cliArgs,
            'export',
            '--database',
            path.join(scratch, 'private-source.sqlite'),
            '--destination',
            path.join(scratch, 'private-destination.git'),
            '--branch',
            'mirror',
            '--private-destination',
        ],
        { encoding: 'utf8', env: { ...env, PATH: scratch } }
    )
    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe('Git executable was not found.')
})

test('refuses a stale publish after another writer advances the branch', () => {
    const { destination, seed } = setupGit(createScratchDirectory())
    expect(() =>
        publishRegister(destination, 'mirror', () => {
            git(
                seed,
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=fixture@localhost',
                '-c',
                'commit.gpgSign=false',
                'commit',
                '--allow-empty',
                '-m',
                'Concurrent change'
            )
            git(seed, 'push', destination, 'mirror')
            return '{"version":1,"nodes":[],"gateways":[]}\n'
        })
    ).toThrow(/^Git push was rejected\. Check the destination branch and write access\.$/)
    expect(git(destination, 'log', '-1', '--format=%s', 'mirror')).toBe('Concurrent change')
})
