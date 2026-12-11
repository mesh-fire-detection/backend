import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { errorCode, MirrorError } from '#src/shared/db/mirror/errors'
import { publishRegister } from '#src/shared/db/mirror/git'
import { exportRegister, restoreRegister } from '#src/shared/db/mirror/service'

const USAGE = [
    'node dist/shared/db/mirror/run.js export --database <path> --destination <absolute Git path or SSH URL> --branch <branch> --private-destination',
    'node dist/shared/db/mirror/run.js restore --snapshot <file> --new-database <unused path>',
].join('\n')

function isDestination(value: string): boolean {
    if (path.isAbsolute(value) && !value.startsWith('//') && !value.startsWith('\\\\')) return true
    const url = URL.parse(value)
    return (
        url?.protocol === 'ssh:' &&
        url.hostname !== '' &&
        url.password === '' &&
        url.pathname.length > 1 &&
        url.search === '' &&
        url.hash === ''
    )
}

function main(): void {
    const [command, ...args] = process.argv.slice(2)
    if (command === 'export') {
        const { values } = parseArgs({
            args,
            options: {
                database: { type: 'string' },
                destination: { type: 'string' },
                branch: { type: 'string' },
                'private-destination': { type: 'boolean' },
            },
        })
        if (
            !values.database ||
            !values.destination ||
            !values.branch ||
            !values['private-destination'] ||
            !isDestination(values.destination)
        ) {
            throw new MirrorError(USAGE)
        }
        const database = path.resolve(values.database)
        const changed = publishRegister(values.destination, values.branch, () =>
            exportRegister(database)
        )
        process.stdout.write(changed ? 'Node register updated.\n' : 'Node register unchanged.\n')
        return
    }
    if (command === 'restore') {
        const { values } = parseArgs({
            args,
            options: { snapshot: { type: 'string' }, 'new-database': { type: 'string' } },
        })
        if (!values.snapshot || !values['new-database']) throw new MirrorError(USAGE)
        restoreRegister(values.snapshot, path.resolve(values['new-database']))
        process.stdout.write('Node register restored to a new database.\n')
        return
    }
    throw new MirrorError(USAGE)
}

function failureMessage(error: unknown): string {
    if (error instanceof MirrorError) return error.message
    switch (errorCode(error)) {
        case 'ENOENT':
        case 'ENOTDIR': {
            return 'A required file or directory could not be found.'
        }
        case 'EACCES':
        case 'EPERM': {
            return 'The operation lacks the required filesystem permissions.'
        }
        case 'ENOSPC':
        case 'SQLITE_FULL': {
            return 'There is insufficient storage for the node register operation.'
        }
        case 'SQLITE_CONSTRAINT_FOREIGNKEY':
        case 'SQLITE_CONSTRAINT_PRIMARYKEY':
        case 'SQLITE_CONSTRAINT_UNIQUE': {
            return 'The snapshot contains duplicate or inconsistent register entries.'
        }
        default: {
            return 'Node register operation failed. Check arguments, data and permissions.'
        }
    }
}

try {
    main()
} catch (error) {
    process.stderr.write(`${failureMessage(error)}\n`)
    process.exitCode = 1
}
