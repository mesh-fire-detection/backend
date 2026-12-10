import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'

import { ZodError } from 'zod'

import { safeErrorCode } from '#src/health/discord/diagnostics'
import {
    FeedTokenSchema,
    ForwarderStateSchema,
    PendingSignalsSchema,
    WebhookUrlSchema,
} from '#src/health/discord/schema'
import { createForwarder } from '#src/health/discord/service'
import { createDiscordTransport } from '#src/health/discord/transport'
import { createLogger } from '#src/shared/logger'

const logger = createLogger('info')

function requiredDirectory(name: 'CREDENTIALS_DIRECTORY' | 'STATE_DIRECTORY'): string {
    const directory = process.env[name]
    if (!directory) {
        throw Object.assign(new Error('Missing service directory'), { code: 'MISSING_DIRECTORY' })
    }
    return directory
}

function loadStartup<T>(
    operation: 'load_credentials' | 'load_state',
    load: () => T
): T | undefined {
    try {
        return load()
    } catch (error) {
        const invalidCode =
            operation === 'load_credentials' ? 'INVALID_CREDENTIAL' : 'INVALID_STATE'
        const code =
            error instanceof ZodError || error instanceof SyntaxError
                ? invalidCode
                : safeErrorCode(error)
        logger.error({ operation, code }, 'Discord forwarder could not start')
        process.exitCode = 1
        return
    }
}

function loadState(file: string) {
    try {
        const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
        return ForwarderStateSchema.parse(data)
    } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
        return {
            after: null,
            unhealthy: false,
            pending: PendingSignalsSchema.parse({}),
            nextPostAt: 0,
        }
    }
}

async function main(): Promise<void> {
    const credentials = loadStartup('load_credentials', () => {
        const directory = requiredDirectory('CREDENTIALS_DIRECTORY')
        const token = readFileSync(path.join(directory, 'feed-token'), 'utf8').trim()
        const webhook = readFileSync(path.join(directory, 'webhook'), 'utf8').trim()
        return { token: FeedTokenSchema.parse(token), webhook: WebhookUrlSchema.parse(webhook) }
    })
    if (credentials === undefined) return
    const transport = createDiscordTransport({
        ...credentials,
        fetch,
        logger,
    })
    if (process.argv[2] === '--check') {
        const [page, healthy] = await Promise.all([
            transport.readFeed(null),
            transport.checkHealth(),
        ])
        if (page === null || !healthy) {
            logger.error(
                'Discord forwarder check failed; check local event feed and backend health'
            )
            process.exitCode = 1
        } else {
            logger.info('Discord forwarder configuration and local probes verified')
        }
        return
    }

    const startupState = loadStartup('load_state', () => {
        const file = path.join(requiredDirectory('STATE_DIRECTORY'), 'state.json')
        return { file, initial: loadState(file) }
    })
    if (startupState === undefined) return
    const { file, initial } = startupState
    const tick = createForwarder({
        ...transport,
        initial,
        now: Date.now,
        save: (state) => {
            const temp = `${file}.new`
            writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flush: true })
            renameSync(temp, file)
        },
    })

    const stop = new AbortController()
    const shutdown = () => {
        stop.abort()
    }
    process.once('SIGTERM', shutdown)
    process.once('SIGINT', shutdown)
    while (!stop.signal.aborted) {
        try {
            await tick()
        } catch (error) {
            logger.error(
                { operation: 'save_state', code: safeErrorCode(error) },
                'Discord alert cycle could not save state; will retry'
            )
        }
        try {
            await setTimeout(30_000, undefined, { signal: stop.signal })
        } catch {
            break
        }
    }
}

try {
    await main()
} catch (error) {
    logger.error(
        { operation: 'run_forwarder', code: safeErrorCode(error) },
        'Discord forwarder stopped'
    )
    process.exitCode = 1
}
