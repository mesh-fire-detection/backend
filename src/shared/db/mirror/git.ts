import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { errorCode, MirrorError } from '#src/shared/db/mirror/errors'

const SNAPSHOT_FILE = 'node-register.json'

/**
 * Drops ambient Git settings, including URL rewrites, alternate indexes, and the
 * GIT_DIR that Git exports to hooks, which would redirect commands to that repository.
 */
export function withoutGitSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return Object.fromEntries(
        Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
    )
}

function git(cwd: string, args: readonly string[], input?: string): string {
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
            'core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
            '-c',
            `core.hooksPath=${path.join(cwd, '.no-hooks')}`,
            ...args,
        ],
        {
            cwd,
            env: {
                ...withoutGitSettings(process.env),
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
    const command = args[0]
    const code = errorCode(result.error)
    if (code === 'ENOENT') throw new MirrorError('Git executable was not found.')
    if (code === 'ETIMEDOUT') throw new MirrorError(`Git ${command ?? 'command'} timed out.`)
    if (result.error) throw new MirrorError('Git could not run to completion.')
    if (command === 'push' && result.stdout.split('\n').some((line) => line.startsWith('!\t'))) {
        throw new MirrorError(
            'Git push was rejected. Check the destination branch and write access.'
        )
    }
    // Git output can include destination details and server-provided text.
    if (result.status !== 0) throw new MirrorError(`Git ${command ?? 'command'} failed.`)
    return result.stdout.trim()
}

export function publishRegister(
    destination: string,
    branch: string,
    snapshot: () => string
): boolean {
    const scratch = mkdtempSync(path.join(tmpdir(), 'node-register-'))
    try {
        return publishFromDirectory(scratch, destination, branch, snapshot)
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}

function publishFromDirectory(
    directory: string,
    destination: string,
    branch: string,
    snapshot: () => string
): boolean {
    const ref = `refs/heads/${branch}`
    git(directory, ['check-ref-format', ref])
    git(directory, [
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
    const parent = git(directory, ['rev-parse', '--verify', ref])
    const blob = git(directory, ['hash-object', '-w', '--stdin'], snapshot())
    const current = git(directory, ['ls-tree', parent, '--', SNAPSHOT_FILE])
    if (current === `100644 blob ${blob}\t${SNAPSHOT_FILE}`) return false

    // Use an index without checking out or running anything from the destination.
    git(directory, ['read-tree', parent])
    git(directory, ['update-index', '--add', '--cacheinfo', `100644,${blob},${SNAPSHOT_FILE}`])
    const tree = git(directory, ['write-tree'])
    const commit = git(directory, [
        'commit-tree',
        tree,
        '-p',
        parent,
        '--no-gpg-sign',
        '-m',
        'Update node register mirror',
    ])
    // The new commit descends from parent. Refuse any intervening update or rewind.
    git(directory, [
        'push',
        '--porcelain',
        `--force-with-lease=${ref}:${parent}`,
        '--',
        'origin',
        `${commit}:${ref}`,
    ])
    return true
}
