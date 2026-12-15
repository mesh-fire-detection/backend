import { expect, it } from 'vitest'
import { z } from 'zod'

import { AlertSchema } from '#src/alerts/lifecycle/schema'
import { NetworkSchema } from '#src/mesh/network/schema'
import { MetricsResponseSchema, ReadingsResponseSchema } from '#src/mesh/readings/schema'
import { closeDatabase } from '#src/shared/db/connection'
import { MS_PER_MINUTE } from '#src/shared/time'
import { createHarness } from '#tests/support/harness'

import { seedDemoData } from '../../config/dev/demoData.ts'

it('seeds a map with fresh, late and offline nodes and links between them', async () => {
    const h = createHarness()
    try {
        seedDemoData(h.db, h.services, h.clock())
        const response = await h.request('/api/network.json')
        expect(response.status).toBe(200)
        const network = NetworkSchema.parse(await response.json())
        expect(network.nodes.map(({ id, status }) => [id, status])).toEqual([
            ['demo-cell', 'offline'],
            ['demo-cinder', 'online'],
            ['demo-mist', 'offline'],
            ['demo-relay', 'late'],
            ['demo-vision', 'online'],
            ['demo-wifi', 'online'],
        ])
        expect(network.links).toContainEqual(
            expect.objectContaining({ from: 'demo-cinder', to: 'demo-wifi' })
        )
    } finally {
        closeDatabase(h.db)
    }
})

it('lets the demo member sign in by code and browse spaced history and evaluated alerts', async () => {
    const h = createHarness()
    try {
        const now = h.clock()
        seedDemoData(h.db, h.services, now)

        const email = 'observer@example.test'
        const code = await h.request('/v1/auth/email-otp/send-verification-otp', {
            method: 'POST',
            body: { email, type: 'sign-in' },
        })
        expect(code.status).toBe(200)
        const otp = /is (\d{6})\./.exec(h.email.sent.at(-1)?.text ?? '')?.[1]
        const signIn = await h.request('/v1/auth/sign-in/email-otp', {
            method: 'POST',
            body: { email, otp },
        })
        expect(signIn.status).toBe(200)
        const cookie = signIn.headers
            .getSetCookie()
            .map((line) => line.split(';', 1)[0])
            .join('; ')

        const readingsResponse = await h.request('/v1/nodes/demo-cinder/readings', { cookie })
        const { readings } = ReadingsResponseSchema.parse(await readingsResponse.json())
        for (const [metric, latestAgeMin] of [
            ['environmentMetrics.temperature', 7],
            ['environmentMetrics.relativeHumidity', 7],
            ['airQualityMetrics.pm25Standard', 6],
        ] as const) {
            const samples = readings.filter((reading) => reading.metric === metric)
            expect(samples).toHaveLength(46)
            expect(new Set(samples.map(({ value }) => value)).size).toBeGreaterThan(5)
            const latest = now.getTime() - latestAgeMin * MS_PER_MINUTE
            expect(samples.map(({ recordedAt }) => Date.parse(recordedAt))).toEqual(
                Array.from({ length: 46 }, (_, index) => latest - (45 - index) * 30 * MS_PER_MINUTE)
            )
        }
        const metricsResponse = await h.request('/v1/nodes/demo-vision/metrics', { cookie })
        const { metrics } = MetricsResponseSchema.parse(await metricsResponse.json())
        expect(metrics).toHaveLength(46)
        expect(metrics.at(-1)).toMatchObject({ batteryPct: 11, voltage: 3.32, uptimeS: 172_320 })

        const alertsResponse = await h.request('/v1/alerts', { cookie })
        const { alerts } = z
            .object({ alerts: z.array(AlertSchema) })
            .parse(await alertsResponse.json())
        expect(alerts).toHaveLength(5)
        expect(
            alerts.map(({ kind, metric, nodeId, status, events }) => ({
                kind,
                metric,
                nodeId,
                status,
                events: events.map((event) => event.status),
            }))
        ).toEqual(
            expect.arrayContaining([
                {
                    kind: 'rule',
                    metric: 'environmentMetrics.temperature',
                    nodeId: 'demo-cinder',
                    status: 'resolved',
                    events: ['open', 'resolved'],
                },
                {
                    kind: 'rule',
                    metric: 'airQualityMetrics.pm25Standard',
                    nodeId: 'demo-cinder',
                    status: 'open',
                    events: ['open'],
                },
                {
                    kind: 'offline',
                    metric: null,
                    nodeId: 'demo-cell',
                    status: 'open',
                    events: ['open'],
                },
                {
                    kind: 'offline',
                    metric: null,
                    nodeId: 'demo-mist',
                    status: 'open',
                    events: ['open'],
                },
                {
                    kind: 'low_battery',
                    metric: null,
                    nodeId: 'demo-vision',
                    status: 'open',
                    events: ['open'],
                },
            ])
        )
    } finally {
        closeDatabase(h.db)
    }
})
