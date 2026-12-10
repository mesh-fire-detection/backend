import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { eq } from 'drizzle-orm'
import { expect, onTestFinished, test } from 'vitest'

import { closeDatabase, openDatabase } from '#src/shared/db/connection'
import { publishRegister } from '#src/shared/db/mirror/git'
import { gateways, nodes } from '#src/shared/db/schema'

const cli = path.resolve('src/shared/db/mirror/run.ts')

function run(...args: string[]) {
    return spawnSync(process.execPath, ['--conditions=development', cli, ...args], {
        encoding: 'utf8',
    })
}

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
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
        expect(run(...exportArgs, '--private-destination').stdout.trim()).toBe(
            'Node register updated.'
        )
        expect(git(destination, 'rev-list', '--count', 'mirror')).toBe('3')
        expect(git(destination, 'diff', '--name-only', firstCommit, 'mirror')).toBe(
            'node-register.json'
        )
        expect(git(destination, 'show', `${firstCommit}:node-register.json`)).toBe(firstJson)
        const snapshot = path.join(scratch, 'node-register.json')
        writeFileSync(snapshot, git(destination, 'show', 'mirror:node-register.json'))
        const restoredPath = path.join(scratch, 'restored.sqlite')
        const restoreArgs = ['restore', '--snapshot', snapshot, '--new-database', restoredPath]
        expect(run(...restoreArgs).stdout.trim()).toBe('Node register restored to a new database.')
        const original = readFileSync(restoredPath)
        expect(run(...restoreArgs).status).toBe(1)
        expect(readFileSync(restoredPath)).toEqual(original)

        const restored = openDatabase(restoredPath)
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
    for (const gateway of [
        { nodeId: 'fixture', enabled: true, mqttUsername: 'excluded-fixture-user' },
        { nodeId: 'fixture', enabled: true },
    ]) {
        writeFileSync(snapshot, JSON.stringify({ version: 1, nodes: [], gateways: [gateway] }))
        const result = run('restore', '--snapshot', snapshot, '--new-database', target)
        expect(result.status).toBe(1)
        expect(result.stderr).not.toContain('excluded-fixture-user')
        expect(existsSync(target)).toBe(false)
    }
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
    ).toThrow('Git push failed')
    expect(git(destination, 'log', '-1', '--format=%s', 'mirror')).toBe('Concurrent change')
})
