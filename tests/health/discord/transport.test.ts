import { describe, expect, it, vi } from 'vitest'

import { createDiscordTransport } from '#src/health/discord/transport'
import { createLogger } from '#src/shared/logger'

function fixture() {
    const webhook = new URL('https://example.invalid/mock-post-target')
    const token = 'a'.repeat(64)
    const logs: string[] = []
    const fetch = vi.fn<typeof globalThis.fetch>()
    const transport = createDiscordTransport({
        token,
        webhook: webhook.href,
        fetch,
        logger: createLogger('info', {
            write: (line) => {
                logs.push(line)
            },
        }),
    })
    return { transport, fetch, webhook, token, logs }
}

describe('Discord transport', () => {
    it('sends only its summary, disables mentions and asks for confirmation', async () => {
        const f = fixture()
        f.fetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
        expect(await f.transport.post('A test summary')).toBeNull()
        const [target, request] = f.fetch.mock.lastCall ?? []
        expect(target).toHaveProperty('href', `${f.webhook.href}?wait=true`)
        expect(request).toMatchObject({ method: 'POST', redirect: 'error' })
        expect(request?.body).toBe(
            JSON.stringify({ content: 'A test summary', allowed_mentions: { parse: [] } })
        )
        expect(JSON.stringify(request)).not.toContain(f.token)
    })

    it('honors Discord rate limits and omits response bodies and fetch errors from logs', async () => {
        const f = fixture()
        f.fetch.mockResolvedValueOnce(
            new Response('private response', { status: 429, headers: { 'Retry-After': '91.5' } })
        )
        expect(await f.transport.post('A test summary')).toBe(91_500)
        f.fetch.mockRejectedValueOnce(new Error(f.webhook.href))
        expect(await f.transport.post('A test summary')).toBe(0)
        expect(f.logs.join('\n')).toContain('queued for retry')
        expect(f.logs.join('\n')).not.toMatch(/private response|example\.invalid|mock-post-target/u)
    })

    it('keeps the credential local and refuses malformed pages and out-of-order IDs', async () => {
        const f = fixture()
        f.fetch.mockResolvedValueOnce(Response.json({ events: [], next: 100 }))
        expect(await f.transport.readFeed(null)).toEqual({ events: [], next: 100 })
        expect(f.fetch.mock.lastCall?.[0]).toHaveProperty('href', 'http://127.0.0.1:3001/events')
        expect(f.fetch.mock.lastCall?.[1]).toMatchObject({
            headers: { Authorization: `Bearer ${f.token}` },
            redirect: 'error',
        })
        f.fetch.mockResolvedValueOnce(
            Response.json({ events: [{ id: 100, type: 'gateway.silent' }], next: 101 })
        )
        expect(await f.transport.readFeed(100)).toBeNull()
        expect(f.fetch.mock.lastCall?.[0]).toHaveProperty(
            'href',
            'http://127.0.0.1:3001/events?after=100'
        )
        f.fetch.mockResolvedValueOnce(Response.json({ events: [], next: 100, adminData: [] }))
        expect(await f.transport.readFeed(100)).toBeNull()
        expect(f.logs.join('\n')).not.toContain(f.token)
    })

    it('checks only the local health status without passing credentials', async () => {
        const f = fixture()
        f.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
        expect(await f.transport.checkHealth()).toBe(false)
        f.fetch.mockRejectedValueOnce(new Error('Connection refused'))
        expect(await f.transport.checkHealth()).toBe(false)
        f.fetch.mockResolvedValueOnce(new Response(null, { status: 200 }))
        expect(await f.transport.checkHealth()).toBe(true)
        expect(f.fetch.mock.lastCall?.[0]).toBe('http://127.0.0.1:3000/health')
        expect(f.fetch.mock.lastCall?.[1]?.headers).toBeUndefined()
    })
})
