import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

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
            throw new Error('usage')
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
        if (!values.snapshot || !values['new-database']) throw new Error('usage')
        restoreRegister(values.snapshot, path.resolve(values['new-database']))
        process.stdout.write('Node register restored to a new database.\n')
        return
    }
    throw new Error('usage')
}

try {
    main()
} catch (error) {
    const message = error instanceof Error ? error.message : ''
    const gitFailure =
        /^Git (?:check-ref-format|clone|rev-parse|hash-object|ls-tree|read-tree|update-index|write-tree|commit-tree|push) failed$/.test(
            message
        )
    const failure =
        message === 'usage'
            ? USAGE
            : gitFailure
              ? message
              : 'Node register operation failed. Check arguments, data and permissions.'
    process.stderr.write(`${failure}\n`)
    process.exitCode = 1
}
