import { describe, expect, it } from 'vitest'

import { GatewaysStatusSchema } from '#src/mesh/gateways/schema'
import { NodePathSchema } from '#src/mesh/nodes/schema'
import { gatewaySignals } from '#src/shared/db/schema'
import { MS_PER_MINUTE } from '#src/shared/time'
import { type Harness } from '#tests/support/harness'
import { deliver, notehubEvent, notehubHarness, sessionEvent } from '#tests/support/notehub'
import { ADMIN } from '#tests/support/seed'

const NOTHING_STORED = { inserted: 0, duplicates: 0, rejected: 0 }

async function accepted(h: Harness, body: unknown) {
    const response = await deliver(h, body)
    expect(response.status).toBe(200)
    return response.json()
}

async function pathOf(h: Harness, id: string) {
    const { cookie } = await h.signInAs('user')
    const response = await h.request(`/v1/nodes/${id}/path`, { cookie })
    return NodePathSchema.parse(await response.json())
}

const notecardOf = (h: Harness) =>
    h.services.nodes.get('cel-01', ADMIN).connections.find(({ via }) => via === 'notecard')

describe('the signal a Notecard opened its session with', () => {
    it('is on the path of a node behind the gateway, the gateway, and its status', async () => {
        const h = notehubHarness()
        const measuredAt = h.clock().toISOString()
        expect(await accepted(h, sessionEvent(h))).toEqual(NOTHING_STORED)
        h.advance(20 * MS_PER_MINUTE)
        await accepted(h, { ...notehubEvent(h), transport: 'cell:emtc:lte-fdd' })

        // Its own time, not the later packet's.
        const signal = {
            network: 'cellular',
            technology: 'emtc',
            quality: 'good',
            bars: 3,
            maxBars: 4,
            rssi: -63,
            rsrp: -94,
            rsrq: -11,
            sinr: 12,
            at: measuredAt,
        }
        const link = { via: 'notecard', network: 'cellular', lastUsedAt: h.clock().toISOString() }
        const { deliveries } = await pathOf(h, 'sen-01')
        expect(deliveries[0]?.connections).toEqual([{ ...link, signal }])
        expect(notecardOf(h)).toEqual({ ...link, signal })

        const { cookie } = await h.signInAs('user')
        const response = await h.request('/v1/gateways/status', { cookie })
        const status = GatewaysStatusSchema.parse(await response.json())
        expect(status.gateways[0]?.connections).toMatchObject([
            { via: 'mqtt' },
            { via: 'notecard', signal },
        ])
        expect(status.gateways[0]?.connections[0]).not.toHaveProperty('signal')
    })

    it('does not count as hearing the gateway or as a delivery', async () => {
        const h = notehubHarness()
        await accepted(h, sessionEvent(h))

        expect(h.services.nodes.get('cel-01', ADMIN)).toMatchObject({
            lastHeardAt: null,
            status: 'offline',
        })
        expect(notecardOf(h)?.lastUsedAt).toBeNull()
        expect(h.services.notehub.health()).toEqual({ status: 'waiting', lastReceivedAt: null })
    })

    it('does not clear a packet storage failure, which only a stored packet does', async () => {
        const h = notehubHarness()
        await accepted(h, notehubEvent(h))
        h.db.$client.exec(
            "CREATE TRIGGER reject_notehub BEFORE INSERT ON notehub_events BEGIN SELECT RAISE(ABORT, 'test failure'); END"
        )
        const failed = await deliver(h, notehubEvent(h, { id: 2 }))
        expect(failed.status).toBe(503)

        await accepted(h, sessionEvent(h))
        expect(h.services.notehub.health().status).toBe('failing')

        h.db.$client.exec('DROP TRIGGER reject_notehub')
        await accepted(h, [sessionEvent(h), notehubEvent(h, { id: 2 })])
        expect(h.services.notehub.health().status).toBe('ok')
    })

    it('keeps every session, once each, and shows the newest by when it was measured', async () => {
        const h = notehubHarness()
        const older = sessionEvent(h, { bars: 1 })
        h.advance(30 * MS_PER_MINUTE)
        const newer = sessionEvent(h, { bars: 2 })
        await accepted(h, newer)
        await accepted(h, [older, newer])

        expect(h.db.select().from(gatewaySignals).all()).toHaveLength(2)
        expect(notecardOf(h)?.signal).toMatchObject({ bars: 2, quality: 'fair' })
    })

    it('stores nothing for a session that measured nothing, or does not say when or on what', async () => {
        const h = notehubHarness()
        const unmeasured = { bars: 0, rssi: 0, rsrp: 0, rsrq: 0, sinr: 0 }
        const closed = {
            rat: undefined,
            bars: undefined,
            rssi: undefined,
            rsrp: undefined,
            rsrq: undefined,
            sinr: undefined,
        }
        for (const fields of [
            { ...closed, req: 'session.end', body: { closed: true } },
            unmeasured,
            { received: undefined },
            { rat: null },
        ]) {
            expect(await accepted(h, sessionEvent(h, fields))).toEqual(NOTHING_STORED)
        }

        expect(h.db.select().from(gatewaySignals).all()).toHaveLength(0)
        expect(notecardOf(h)).not.toHaveProperty('signal')
    })

    it('is null, never zero, for a reading the Notecard did not have', async () => {
        const h = notehubHarness()
        await accepted(h, sessionEvent(h, { bars: 0, rsrp: 0, rsrq: undefined, sinr: 0 }))

        expect(notecardOf(h)?.signal).toMatchObject({
            quality: null,
            bars: null,
            rssi: -63,
            rsrp: null,
            rsrq: null,
            sinr: 0,
        })
    })

    it.each([
        ['emtc', 1, 'weak', 4],
        ['emtc', 2, 'fair', 4],
        ['lte', 3, 'good', 4],
        ['wifi-2.4', 1, 'weak', 5],
        ['wifi-2.4', 3, 'fair', 5],
        ['wifi-2.4', 4, 'good', 5],
    ])('on %s with %i bars is %s', async (rat, bars, quality, maxBars) => {
        const h = notehubHarness()
        await accepted(h, sessionEvent(h, { rat, bars }))
        expect(notecardOf(h)?.signal).toMatchObject({ bars, maxBars, quality })
    })

    it('is left off once the Notecard delivers over another network', async () => {
        const h = notehubHarness()
        await accepted(h, sessionEvent(h, { rat: 'emtc' }))
        await accepted(h, { ...notehubEvent(h), transport: 'wifi' })

        expect(notecardOf(h)).toMatchObject({ network: 'wifi' })
        expect(notecardOf(h)).not.toHaveProperty('signal')
    })

    it('is never dated later than the server received it', async () => {
        const h = notehubHarness()
        await accepted(h, sessionEvent(h, { received: h.clock().getTime() / 1000 + 3600 }))
        expect(notecardOf(h)?.signal?.at).toBe(h.clock().toISOString())
    })

    it('is refused from another Notecard, and rolled back with a refused batch', async () => {
        const h = notehubHarness()
        const other = await deliver(h, sessionEvent(h, { device: 'dev:860322068099999' }))
        expect(other.status).toBe(403)
        const batch = await deliver(h, [sessionEvent(h), notehubEvent(h, { from: 0x99 })])
        expect(batch.status).toBe(403)
        expect(h.db.select().from(gatewaySignals).all()).toHaveLength(0)
    })

    it('comes without the tower location, which is neither returned nor stored', async () => {
        const h = notehubHarness()
        await accepted(h, sessionEvent(h))
        const stored = JSON.stringify(h.db.select().from(gatewaySignals).all())
        const shown = JSON.stringify(h.services.nodes.get('cel-01', ADMIN))
        for (const text of [stored, shown, h.logs()]) {
            expect(text).not.toContain('46.87')
            expect(text).not.toContain('113.99')
        }
    })
})
