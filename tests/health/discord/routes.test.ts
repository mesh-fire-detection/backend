import { describe, expect, it, vi } from 'vitest'

import { discordFeed } from '#src/health/discord/routes'
import { createLogger } from '#src/shared/logger'
import { createHarness } from '#tests/support/harness'

const TOKEN = 'a'.repeat(64)
const headers = { Authorization: `Bearer ${TOKEN}` }
const silentLogger = createLogger('silent')

async function status(request: Response | Promise<Response>): Promise<number> {
    const response = await request
    return response.status
}

describe('local Discord event feed', () => {
    it('requires the scoped bearer, and does not accept or authorize admin sessions', async () => {
        const h = createHarness()
        const admin = await h.signInAs('admin')
        const feed = discordFeed(h.services.events, TOKEN, silentLogger)
        expect(await status(feed.request('/events'))).toBe(401)
        expect(await status(feed.request('/events', { headers: { cookie: admin.cookie } }))).toBe(
            401
        )
        expect(
            await status(
                feed.request('/events', {
                    headers: { Authorization: `Bearer ${'b'.repeat(64)}` },
                })
            )
        ).toBe(401)
        expect(
            await status(feed.request('/events', { headers: { Authorization: `Basic  ${TOKEN}` } }))
        ).toBe(401)
        expect(await status(feed.request('/v1/events', { headers }))).toBe(404)
        expect(await status(h.request('/v1/events', { headers }))).toBe(401)
        expect(await status(h.request('/events', { headers }))).toBe(404)
        expect(await status(feed.request('/events', { method: 'POST', headers }))).toBe(404)
        expect(await status(feed.request('/events?after=-1', { headers }))).toBe(400)
        expect(await status(feed.request('/events?limit=9000', { headers }))).toBe(400)
    })

    it('starts at the tail and projects only qualifying types and IDs', async () => {
        const h = createHarness()
        const events = h.services.events
        const feed = discordFeed(events, TOKEN, silentLogger)
        const subject = { kind: 'gateway', id: 'private-gateway-label' } as const
        events.record('broker.disconnected')
        const baseline = await feed.request('/events', { headers })
        expect(baseline.headers.get('cache-control')).toBe('no-store')
        expect(await baseline.json()).toEqual({ events: [], next: 1 })

        events.record('broker.subscribe_failed')
        events.record('gateway.silent', { subject, details: { lastAt: 'private-time' } })
        for (let index = 0; index < 10; index += 1) {
            events.count('ingest.rejected', { subject, details: { reason: 'private-code' } })
            if (index < 9) events.count('notehub.rejected', { subject })
            events.count('ingest.dropped', { subject })
        }
        events.flush()
        events.record('user.disabled', { subject: { kind: 'user', id: 'private-user' } })
        const page = await feed.request('/events?after=1', { headers })
        expect(await page.json()).toEqual({
            events: [
                { id: 2, type: 'broker.subscribe_failed' },
                { id: 3, type: 'gateway.silent' },
                { id: 4, type: 'ingest.rejected' },
            ],
            next: 7,
        })
        const emptyPage = await feed.request('/events?after=7', { headers })
        expect(await emptyPage.json()).toEqual({
            events: [],
            next: 7,
        })
    })

    it('advances past an entire page of ignored events', async () => {
        const h = createHarness()
        const feed = discordFeed(h.services.events, TOKEN, silentLogger)
        for (let index = 0; index < 500; index += 1) h.services.events.record('server.started')
        h.services.events.record('broker.disconnected')
        const ignored = await feed.request('/events?after=0', { headers })
        expect(await ignored.json()).toEqual({ events: [], next: 500 })
        const next = await feed.request('/events?after=500', { headers })
        expect(await next.json()).toEqual({
            events: [{ id: 501, type: 'broker.disconnected' }],
            next: 501,
        })
    })

    it.each([
        ['SQLITE_IOERR', 'SQLITE_IOERR'],
        ['private-code', 'UNKNOWN'],
    ])('logs a safe code for a feed read failure with code %s', async (code, expectedCode) => {
        const h = createHarness()
        const lines: string[] = []
        const logger = createLogger('error', {
            write: (line) => {
                lines.push(line)
            },
        })
        vi.spyOn(h.services.events, 'operationalPage').mockImplementation(() => {
            throw Object.assign(new Error('private diagnostic'), { code, path: 'private path' })
        })
        const feed = discordFeed(h.services.events, TOKEN, logger)
        const response = await feed.request('/events', { headers })
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            error: { code: 'unavailable', message: 'Event feed unavailable' },
        })
        expect(lines.join('')).toContain(`"operation":"read_feed","code":"${expectedCode}"`)
        expect(lines.join('')).not.toMatch(/private/u)
        expect(lines.join('')).not.toContain(TOKEN)
    })
})
