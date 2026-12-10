import { describe, expect, it, vi } from 'vitest'

import { type ForwarderState, PendingSignalsSchema } from '#src/health/discord/schema'
import { createForwarder } from '#src/health/discord/service'
import { type OperationalPage } from '#src/health/events/schema'
import { MS_PER_MINUTE } from '#src/shared/time'

function diskFull(): never {
    throw new Error('Disk full')
}

function fixture() {
    let now = 0
    let saved: ForwarderState = {
        after: null,
        pending: PendingSignalsSchema.parse({}),
        unhealthy: false,
        nextPostAt: 0,
    }
    const readFeed = vi.fn<(after: number | null) => Promise<OperationalPage | null>>()
    readFeed.mockResolvedValue(null)
    const checkHealth = vi.fn().mockResolvedValue(true)
    const post = vi.fn<(content: string) => Promise<number | null>>().mockResolvedValue(null)
    const save = vi.fn((state: ForwarderState) => {
        saved = structuredClone(state)
    })
    const restart = () =>
        createForwarder({ initial: saved, now: () => now, readFeed, checkHealth, save, post })
    return {
        restart,
        readFeed,
        checkHealth,
        post,
        save,
        saved: () => saved,
        advance: (minutes: number) => {
            now += minutes * MS_PER_MINUTE
        },
    }
}

describe('Discord forwarder', () => {
    it('baselines history, keeps a failed batch across restart and coalesces newer events', async () => {
        const f = fixture()
        let tick = f.restart()
        f.readFeed.mockResolvedValueOnce({ events: [], next: 50 })
        await tick()
        expect(f.readFeed).toHaveBeenLastCalledWith(null)
        expect(f.post).not.toHaveBeenCalled()

        f.readFeed.mockResolvedValueOnce({ events: [{ id: 52, type: 'gateway.silent' }], next: 53 })
        f.post.mockImplementationOnce(() => {
            expect(f.saved().after).toBe(53)
            expect(f.saved().pending['gateway.silent']).toBe(1)
            return Promise.resolve(2 * MS_PER_MINUTE)
        })
        await tick()
        expect(f.readFeed).toHaveBeenLastCalledWith(50)
        expect(f.post).toHaveBeenCalledTimes(1)

        tick = f.restart()
        f.readFeed.mockResolvedValueOnce({
            events: [{ id: 54, type: 'notehub.rejected' }],
            next: 54,
        })
        f.advance(1)
        await tick()
        expect(f.readFeed).toHaveBeenLastCalledWith(53)
        expect(f.post).toHaveBeenCalledTimes(1)
        f.advance(1)
        await tick()
        expect(f.post).toHaveBeenLastCalledWith(
            [
                'MFD backend operations',
                '- Gateway silence detected: 1',
                '- Notehub rejection tallies (10 or more packets or deliveries each): 1',
            ].join('\n')
        )
        expect(f.saved().pending['gateway.silent']).toBe(0)
        expect(f.saved().after).toBe(54)

        tick = f.restart()
        f.readFeed.mockResolvedValueOnce({
            events: [{ id: 55, type: 'ingest.rejected' }],
            next: 55,
        })
        f.advance(14)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(2)
        f.advance(1)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(3)
        expect(f.post.mock.lastCall?.[0]).toContain('MQTT rejection tallies')
    })

    it('posts one incident for sustained health failures even when the feed is down', async () => {
        const f = fixture()
        let tick = f.restart()
        f.checkHealth.mockResolvedValue(false)
        await tick()
        await tick()
        expect(f.post).not.toHaveBeenCalled()
        await tick()
        expect(f.post).toHaveBeenCalledExactlyOnceWith(
            'MFD backend operations\n- Backend health check failed three times in a row: 1'
        )

        f.advance(15)
        tick = f.restart()
        await tick()
        await tick()
        await tick()
        expect(f.post).toHaveBeenCalledTimes(1)

        f.checkHealth.mockResolvedValueOnce(true)
        await tick()
        await tick()
        await tick()
        expect(f.post).toHaveBeenCalledTimes(1)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(2)
    })

    it('keeps its previous cursor and skips posting when it cannot save new work', async () => {
        const f = fixture()
        f.readFeed.mockResolvedValueOnce({ events: [], next: 20 })
        const tick = f.restart()
        await tick()
        f.readFeed.mockResolvedValue({
            events: [{ id: 21, type: 'broker.disconnected' }],
            next: 21,
        })
        f.save.mockImplementationOnce(diskFull)
        await expect(tick()).rejects.toThrow('Disk full')
        expect(f.post).not.toHaveBeenCalled()
        await tick()
        expect(f.readFeed).toHaveBeenLastCalledWith(20)
        expect(f.post.mock.lastCall?.[0]).toContain('MQTT broker disconnected: 1')
    })

    it('retains a confirmed delivery and its cooldown in memory if the checkpoint fails', async () => {
        const f = fixture()
        const tick = f.restart()
        f.readFeed.mockResolvedValueOnce({ events: [], next: 20 })
        await tick()
        f.readFeed.mockResolvedValueOnce({
            events: [{ id: 21, type: 'broker.disconnected' }],
            next: 21,
        })
        f.post.mockImplementationOnce(() => {
            f.save.mockImplementationOnce(diskFull).mockImplementationOnce(diskFull)
            return Promise.resolve(null)
        })
        await expect(tick()).rejects.toThrow('Disk full')
        expect(f.saved().pending['broker.disconnected']).toBe(1)

        f.advance(1)
        await expect(tick()).rejects.toThrow('Disk full')
        expect(f.post).toHaveBeenCalledTimes(1)
        await tick()
        expect(f.saved().pending['broker.disconnected']).toBe(0)
        expect(f.saved().nextPostAt).toBe(15 * MS_PER_MINUTE)

        f.readFeed.mockResolvedValueOnce({ events: [{ id: 22, type: 'gateway.silent' }], next: 22 })
        f.advance(13)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(1)
        f.advance(1)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(2)
        expect(f.post).toHaveBeenLastCalledWith(
            'MFD backend operations\n- Gateway silence detected: 1'
        )
    })

    it('rearms after a healthy probe whose checkpoint fails and counts the retried page once', async () => {
        const f = fixture()
        const tick = f.restart()
        f.readFeed.mockResolvedValueOnce({ events: [], next: 20 })
        f.checkHealth.mockResolvedValue(false)
        await tick()
        await tick()
        await tick()
        expect(f.post).toHaveBeenCalledTimes(1)
        expect(f.saved().unhealthy).toBe(true)

        const page = {
            events: [{ id: 21, type: 'gateway.silent' }],
            next: 21,
        } satisfies OperationalPage
        f.readFeed.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
        f.checkHealth.mockResolvedValueOnce(true)
        f.save.mockImplementationOnce(diskFull)
        await expect(tick()).rejects.toThrow('Disk full')
        expect(f.saved().after).toBe(20)
        expect(f.saved().unhealthy).toBe(true)

        await tick()
        expect(f.readFeed).toHaveBeenLastCalledWith(20)
        expect(f.saved().after).toBe(21)
        expect(f.saved().unhealthy).toBe(false)
        await tick()
        f.advance(15)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(2)
        expect(f.post).toHaveBeenLastCalledWith(
            'MFD backend operations\n- Gateway silence detected: 1\n- Backend health check failed three times in a row: 1'
        )
    })

    it('keeps an outage whose checkpoint fails even when the backend recovers before the next save', async () => {
        const f = fixture()
        const tick = f.restart()
        f.readFeed.mockResolvedValueOnce({ events: [], next: 20 })
        f.checkHealth.mockResolvedValue(false)
        await tick()
        await tick()

        const page = {
            events: [{ id: 21, type: 'gateway.silent' }],
            next: 21,
        } satisfies OperationalPage
        f.readFeed
            .mockResolvedValueOnce(page)
            .mockResolvedValueOnce(page)
            .mockResolvedValueOnce(page)
        f.save.mockImplementationOnce(diskFull).mockImplementationOnce(diskFull)
        await expect(tick()).rejects.toThrow('Disk full')
        await expect(tick()).rejects.toThrow('Disk full')
        expect(f.saved().after).toBe(20)
        expect(f.post).not.toHaveBeenCalled()

        f.checkHealth.mockResolvedValueOnce(true)
        await tick()
        expect(f.readFeed).toHaveBeenLastCalledWith(20)
        expect(f.saved().after).toBe(21)
        expect(f.saved().unhealthy).toBe(false)
        expect(f.post).toHaveBeenCalledExactlyOnceWith(
            'MFD backend operations\n- Gateway silence detected: 1\n- Backend health check failed three times in a row: 1'
        )
    })

    it('honors a longer retry delay even when saving that delay fails', async () => {
        const f = fixture()
        const tick = f.restart()
        f.readFeed.mockResolvedValueOnce({ events: [], next: 20 })
        await tick()
        f.readFeed.mockResolvedValueOnce({
            events: [{ id: 21, type: 'broker.disconnected' }],
            next: 21,
        })
        f.post.mockImplementationOnce(() => {
            f.save.mockImplementationOnce(diskFull)
            return Promise.resolve(2 * MS_PER_MINUTE)
        })
        await expect(tick()).rejects.toThrow('Disk full')
        expect(f.saved().nextPostAt).toBe(MS_PER_MINUTE)

        f.advance(1)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(1)
        expect(f.saved().nextPostAt).toBe(2 * MS_PER_MINUTE)
        f.advance(1)
        await tick()
        expect(f.post).toHaveBeenCalledTimes(2)
        expect(f.post).toHaveBeenLastCalledWith(
            'MFD backend operations\n- MQTT broker disconnected: 1'
        )
    })
})
