import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

const SNAPSHOT_FILE = 'node-register.json'

function git(cwd: string, args: readonly string[], input?: string): string {
    // Ignore ambient Git settings, including URL rewrites and alternate indexes.
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
    )
    const result = spawnSync(
        'git',
        [
            '-c',
            'protocol.allow=never',
            '-c',
            'protocol.file.allow=always',
            '-c',
            'protocol.ssh.allow=always',
            '-c',
            `core.hooksPath=${path.join(cwd, '.no-hooks')}`,
            ...args,
        ],
        {
            cwd,
            env: {
                ...env,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: path.join(cwd, '.no-gitconfig'),
                GIT_TERMINAL_PROMPT: '0',
                GIT_AUTHOR_NAME: 'Node Register Mirror',
                GIT_AUTHOR_EMAIL: 'node-register@localhost',
                GIT_COMMITTER_NAME: 'Node Register Mirror',
                GIT_COMMITTER_EMAIL: 'node-register@localhost',
            },
            encoding: 'utf8',
            input,
            timeout: 120_000,
        }
    )
    if (result.status !== 0) {
        // Git output can include destination details and server-provided text.
        throw new Error(`Git ${args[0] ?? 'command'} failed`)
    }
    return result.stdout.trim()
}

export function publishRegister(
    destination: string,
    branch: string,
    snapshot: () => string
): boolean {
    using scratch = mkdtempDisposableSync(path.join(tmpdir(), 'node-register-'))
    const ref = `refs/heads/${branch}`
    git(scratch.path, ['check-ref-format', ref])
    git(scratch.path, [
        'clone',
        '--bare',
        '--no-local',
        '--no-tags',
        '--single-branch',
        '--depth=1',
        '--template=',
        '--branch',
        branch,
        '--',
        destination,
        '.',
    ])
    const parent = git(scratch.path, ['rev-parse', '--verify', ref])
    const blob = git(scratch.path, ['hash-object', '-w', '--stdin'], snapshot())
    const current = git(scratch.path, ['ls-tree', parent, '--', SNAPSHOT_FILE])
    if (current === `100644 blob ${blob}\t${SNAPSHOT_FILE}`) return false

    // Use an index without checking out or running anything from the destination.
    git(scratch.path, ['read-tree', parent])
    git(scratch.path, ['update-index', '--add', '--cacheinfo', `100644,${blob},${SNAPSHOT_FILE}`])
    const tree = git(scratch.path, ['write-tree'])
    const commit = git(scratch.path, [
        'commit-tree',
        tree,
        '-p',
        parent,
        '--no-gpg-sign',
        '-m',
        'Update node register mirror',
    ])
    // The new commit descends from parent. Refuse any intervening update or rewind.
    git(scratch.path, [
        'push',
        `--force-with-lease=${ref}:${parent}`,
        '--',
        'origin',
        `${commit}:${ref}`,
    ])
    return true
}
