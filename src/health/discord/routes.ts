import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import {
    FEED_HOST,
    FEED_PATH,
    FEED_PORT,
    FeedQuerySchema,
    FeedTokenSchema,
} from '#src/health/discord/schema'
import { type EventLog } from '#src/health/events/service'
import { access, type AppEnv } from '#src/shared/auth/access'
import { errorBody } from '#src/shared/http/errors'
import { validate } from '#src/shared/http/validate'
import { type Logger } from '#src/shared/logger'

/** Served only on the dedicated loopback listener, outside the browser-session API. */
export function discordFeed(events: EventLog, token: string) {
    const expected = Buffer.from(FeedTokenSchema.parse(token), 'hex')
    const app = new Hono<AppEnv>()
    app.onError((error, c) => {
        const status = error instanceof HTTPException ? error.status : 503
        if (status === 401) {
            return c.json(errorBody('unauthorized', 'Valid event feed credential required'), 401)
        }
        return status === 400
            ? c.json(errorBody('bad_request', 'Invalid event cursor'), 400)
            : c.json(errorBody('unavailable', 'Event feed unavailable'), 503)
    })
    app.notFound((c) => c.json(errorBody('not_found', 'No such route'), 404))

    return app.get(
        FEED_PATH,
        // No browser session is used. Every feed request needs the machine credential.
        access('public'),
        async (c, next) => {
            c.header('Cache-Control', 'no-store')
            const auth = c.req.header('Authorization')
            const presented = FeedTokenSchema.safeParse(auth?.slice(7))
            if (
                !auth?.startsWith('Bearer ') ||
                !presented.success ||
                !timingSafeEqual(expected, Buffer.from(presented.data, 'hex'))
            ) {
                throw new HTTPException(401)
            }
            await next()
        },
        validate('query', FeedQuerySchema),
        (c) => c.json(events.operationalPage(c.req.valid('query').after))
    )
}

export function startDiscordFeed(events: EventLog, file: string, logger: Logger) {
    try {
        const app = discordFeed(events, readFileSync(file, 'utf8').trim())
        const server = serve({
            fetch: app.fetch,
            hostname: FEED_HOST,
            port: FEED_PORT,
            overrideGlobalObjects: false,
        })
        server.on('error', () => {
            logger.error('Discord event feed listener failed')
        })
        return () => {
            server.close()
        }
    } catch {
        logger.error('Discord event feed could not start; check its credential file')
        return
    }
}
