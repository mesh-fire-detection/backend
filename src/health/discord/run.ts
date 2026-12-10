import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'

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
    const credentials = process.env['CREDENTIALS_DIRECTORY']
    if (credentials === undefined) throw new Error('Missing credentials directory')
    const token = readFileSync(path.join(credentials, 'feed-token'), 'utf8').trim()
    const webhook = readFileSync(path.join(credentials, 'webhook'), 'utf8').trim()
    const transport = createDiscordTransport({
        token: FeedTokenSchema.parse(token),
        webhook: WebhookUrlSchema.parse(webhook),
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

    const stateDirectory = process.env['STATE_DIRECTORY']
    if (stateDirectory === undefined) throw new Error('Missing state directory')
    const file = path.join(stateDirectory, 'state.json')
    const tick = createForwarder({
        ...transport,
        initial: loadState(file),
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
        } catch {
            logger.error('Discord alert cycle could not save state; will retry')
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
} catch {
    logger.error('Discord forwarder could not start; check credentials and state file')
    process.exitCode = 1
}
