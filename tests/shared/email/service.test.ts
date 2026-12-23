import { describe, expect, it } from 'vitest'

import { type EmailMessage, type SendResult } from '#src/shared/email/message'
import { createEmailService } from '#src/shared/email/service'
import { signInCode } from '#src/shared/email/templates'
import { createLogger } from '#src/shared/logger'
import { createFakeEmail } from '#tests/support/email'

const MESSAGE: EmailMessage = signInCode('ranger@example.org', '314159', 10)
const UNREACHABLE: SendResult = { ok: false, failure: { kind: 'unreachable' } }
const REJECTED: SendResult = { ok: false, failure: { kind: 'rejected', status: 422 } }
const QUOTA: SendResult = { ok: false, failure: { kind: 'rejected', status: 429 } }

const HOUR_MS = 60 * 60_000

function setup(configured = true, dailyLimit = 90) {
    const email = createFakeEmail()
    let now = Date.parse('2026-12-23T20:00:00.000Z')
    const failures: string[] = []
    const service = createEmailService({
        sender: email.sender,
        configured,
        dailyLimit,
        clock: () => new Date(now),
        logger: createLogger('silent'),
        onFailure: (template, reason) => {
            failures.push(`${template} ${reason}`)
        },
    })
    const advance = (ms: number) => {
        now += ms
    }
    return { email, service, failures, advance }
}

describe('email service', () => {
    it('sends a message and reports the provider id', async () => {
        const { email, service } = setup()

        const result = await service.send(MESSAGE)

        expect(result).toEqual({ ok: true, id: 'fake-id' })
        expect(email.attempts()).toBe(1)
        expect(email.sent[0]).toMatchObject({ to: 'ranger@example.org', template: 'sign-in-code' })
    })

    it('retries once when the request never completed', async () => {
        const { email, service } = setup()
        email.willReturn(UNREACHABLE)

        const result = await service.send(MESSAGE)

        expect(result.ok).toBe(true)
        expect(email.attempts()).toBe(2)
    })

    it('gives up after one retry rather than hammering a dead provider', async () => {
        const { email, service } = setup()
        email.willReturn(UNREACHABLE, UNREACHABLE)

        const result = await service.send(MESSAGE)

        expect(result).toEqual(UNREACHABLE)
        expect(email.attempts()).toBe(2)
    })

    it('does not retry a rejection, which cannot succeed by repeating', async () => {
        const { email, service } = setup()
        email.willReturn(REJECTED)

        const result = await service.send(MESSAGE)

        expect(result).toEqual(REJECTED)
        expect(email.attempts()).toBe(1)
    })

    it('does not retry an exhausted allowance, which would burn more of it', async () => {
        const { email, service } = setup()
        email.willReturn(QUOTA)

        await service.send(MESSAGE)

        expect(email.attempts()).toBe(1)
    })
})

describe('daily cap', () => {
    const CAPPED: SendResult = { ok: false, failure: { kind: 'capped' } }

    it('sends up to the cap, then refuses without asking the provider', async () => {
        const { email, service, failures } = setup(true, 2)

        await service.send(MESSAGE)
        expect(service.state()).toBe('ok')
        await service.send(MESSAGE)
        expect(service.state()).toBe('failing')

        expect(await service.send(MESSAGE)).toEqual(CAPPED)
        expect(email.attempts()).toBe(2)
        expect(failures).toEqual(['sign-in-code capped'])
    })

    it('counts any 24 hours, so midnight does not start it again', async () => {
        const { service, advance } = setup(true, 2)
        await service.send(MESSAGE)
        advance(6 * HOUR_MS)
        await service.send(MESSAGE)

        expect(await service.send(MESSAGE)).toEqual(CAPPED)
        advance(18 * HOUR_MS - 1)
        expect(await service.send(MESSAGE)).toEqual(CAPPED)
        advance(1)

        expect(service.state()).toBe('ok')
        expect(await service.send(MESSAGE)).toMatchObject({ ok: true })
        expect(await service.send(MESSAGE)).toEqual(CAPPED)
    })

    it('holds when requests arrive together', async () => {
        const { email, service } = setup(true, 3)

        const results = await Promise.all(Array.from({ length: 5 }, () => service.send(MESSAGE)))

        expect(results.filter((result) => result.ok)).toHaveLength(3)
        expect(email.attempts()).toBe(3)
    })

    it('counts a retried message once', async () => {
        const { email, service } = setup(true, 2)
        email.willReturn(UNREACHABLE)

        await service.send(MESSAGE)
        await service.send(MESSAGE)

        expect(email.attempts()).toBe(3)
    })

    it('does not limit messages only written for development', async () => {
        const { service } = setup(false, 1)

        await service.send(MESSAGE)

        expect(await service.send(MESSAGE)).toMatchObject({ ok: true })
        expect(service.state()).toBe('disabled')
    })
})

describe('email state', () => {
    it('is disabled when no provider is configured', () => {
        expect(setup(false).service.state()).toBe('disabled')
    })

    it('stays ok through a single failure, which may be a blip', async () => {
        const { email, service } = setup()
        email.willReturn(REJECTED)

        await service.send(MESSAGE)

        expect(service.state()).toBe('ok')
    })

    it('reports failing once failures repeat', async () => {
        const { email, service } = setup()
        email.willReturn(REJECTED, REJECTED, REJECTED)

        await service.send(MESSAGE)
        await service.send(MESSAGE)
        await service.send(MESSAGE)

        expect(service.state()).toBe('failing')
    })

    it('recovers as soon as a message gets through', async () => {
        const { email, service } = setup()
        email.willReturn(REJECTED, REJECTED, REJECTED)
        await service.send(MESSAGE)
        await service.send(MESSAGE)
        await service.send(MESSAGE)

        await service.send(MESSAGE)

        expect(service.state()).toBe('ok')
    })
})
