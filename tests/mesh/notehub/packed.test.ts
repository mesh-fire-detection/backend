import { describe, expect, it } from 'vitest'

import { readings } from '#src/shared/db/schema'
import { type Harness } from '#tests/support/harness'
import { deliver, notehubEvent, notehubHarness } from '#tests/support/notehub'
import { PortNum } from '#tests/support/packets'
import { ADMIN, GATEWAY_NODE } from '#tests/support/seed'

type PacketOptions = Parameters<typeof notehubEvent>[1]

const STRANGER = 0x0b_ad_ca_fe

/** A gateway's queue packed into one Note (#81): one Notehub event, many packets. */
function packedEvent(h: Harness, packets: PacketOptions[]) {
    const envelopes = packets.map((options) => notehubEvent(h, options).body.envelope)
    return { ...notehubEvent(h), body: { version: 2, envelopes } }
}

describe('Notehub packed Notes', () => {
    it('stores every packet of a packed Note from one event', async () => {
        const h = notehubHarness()
        const at = Math.floor(h.clock().getTime() / 1000)
        const response = await deliver(
            h,
            packedEvent(h, [
                { id: 1, heardTime: at - 1500 },
                { id: 2, heardTime: at - 900, battery: 80 },
                { id: 3, heardTime: at - 300 },
            ])
        )
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ inserted: 3, duplicates: 0, rejected: 0 })
        expect(h.services.readings.readings('sen-01', {}, ADMIN).readings.length).toBeGreaterThan(0)
        expect(h.services.nodes.get('sen-01', ADMIN).lastHeardAt).toBe(
            new Date((at - 300) * 1000).toISOString()
        )
    })

    it('skips an undecodable packet and an unregistered sender, and stores the rest', async () => {
        const h = notehubHarness()
        const at = Math.floor(h.clock().getTime() / 1000)
        const event = packedEvent(h, [
            { id: 1, heardTime: at - 600 },
            { id: 2, heardTime: at - 500, key: Buffer.alloc(16, 99) },
            { id: 3, heardTime: at - 400, from: STRANGER },
            { id: 4, heardTime: at - 300 },
        ])
        const response = await deliver(h, event)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ inserted: 2, duplicates: 0, rejected: 2 })
        // The event is recorded, so Notehub's retry of it is a duplicate, not a new delivery.
        const retry = await deliver(h, event)
        expect(await retry.json()).toEqual({ inserted: 0, duplicates: 4, rejected: 0 })
    })

    it('rejects the whole Note when a packet names another gateway', async () => {
        const h = notehubHarness()
        const response = await deliver(h, packedEvent(h, [{ id: 1 }, { id: 2, gateway: STRANGER }]))
        expect(response.status).toBe(403)
        expect(h.db.select().from(readings).all()).toHaveLength(0)
    })

    it('rejects the whole Note when a packet that is not telemetry names another gateway', async () => {
        const h = notehubHarness()
        const response = await deliver(
            h,
            packedEvent(h, [{ id: 1 }, { id: 2, gateway: STRANGER, portnum: PortNum.POSITION_APP }])
        )
        expect(response.status).toBe(403)
        expect(h.db.select().from(readings).all()).toHaveLength(0)
    })

    it('skips a packet that is not telemetry from this gateway', async () => {
        const h = notehubHarness()
        const response = await deliver(
            h,
            packedEvent(h, [{ id: 1 }, { id: 2, portnum: PortNum.POSITION_APP }])
        )
        expect(await response.json()).toEqual({ inserted: 1, duplicates: 0, rejected: 1 })
    })

    it('still refuses a version 1 retry once its sender is disabled', async () => {
        const h = notehubHarness()
        const event = notehubEvent(h)
        const first = await deliver(h, event)
        expect(first.status).toBe(200)
        h.services.nodes.update('sen-01', { enabled: false }, ADMIN)
        const retry = await deliver(h, event)
        expect(retry.status).toBe(403)
    })

    it('counts packets already delivered one per Note as duplicates', async () => {
        const h = notehubHarness()
        const at = Math.floor(h.clock().getTime() / 1000)
        await deliver(h, notehubEvent(h, { id: 1, heardTime: at - 60 }))
        const response = await deliver(
            h,
            packedEvent(h, [
                { id: 1, heardTime: at - 60 },
                { id: 2, heardTime: at - 30 },
            ])
        )
        expect(await response.json()).toEqual({ inserted: 1, duplicates: 1, rejected: 0 })
    })

    it('stores a Note oldest first, so every packet in it stays live', async () => {
        const h = notehubHarness()
        const at = Math.floor(h.clock().getTime() / 1000)
        await deliver(
            h,
            packedEvent(h, [
                { id: 2, heardTime: at - 300, value: 30 },
                { id: 1, heardTime: at - 1500, value: 20 },
            ])
        )
        const rows = h.db.select().from(readings).all()
        expect(rows.length).toBeGreaterThan(0)
        expect(rows.every((row) => row.liveEligible)).toBe(true)
        expect(h.services.nodes.get('sen-01', ADMIN).lastHeardAt).toBe(
            new Date((at - 300) * 1000).toISOString()
        )
    })

    it("keeps the gateway's own reading live when it follows another node's in a Note", async () => {
        const h = notehubHarness()
        const at = Math.floor(h.clock().getTime() / 1000)
        const response = await deliver(
            h,
            packedEvent(h, [
                { id: 1, heardTime: at - 120 },
                { id: 2, heardTime: at - 60, from: GATEWAY_NODE, battery: 70 },
            ])
        )
        expect(await response.json()).toEqual({ inserted: 2, duplicates: 0, rejected: 0 })
        const rows = h.db.select().from(readings).all()
        expect(rows.length).toBeGreaterThan(1)
        expect(rows.every((row) => row.liveEligible)).toBe(true)
        // The delivery still marks the gateway heard when it arrived.
        expect(h.services.nodes.get('cel-01', ADMIN).lastHeardAt).toBe(h.clock().toISOString())
    })
})
