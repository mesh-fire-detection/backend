import { type Services } from '#src/app/services'
import { MeshPacketSchema, type MeshPayload } from '#src/mesh/ingest/schema'
import { approximatePosition } from '#src/mesh/nodes/position'
import { type Db, transaction } from '#src/shared/db/connection'
import { alertRules, gateways, nodeMembers, nodes, users } from '#src/shared/db/schema'
import { MS_PER_MINUTE, MS_PER_SECOND } from '#src/shared/time'

const DEMO_MEMBER_ID = 'demo-observer'
const TEMPERATURE = 'environmentMetrics.temperature'
const HUMIDITY = 'environmentMetrics.relativeHumidity'
const PARTICLES = 'airQualityMetrics.pm25Standard'
const INTERVAL_MIN = 30
const WIFI = 0xde_00_00_01
const CELL = 0xde_00_00_02

type DemoNode = Pick<
    typeof nodes.$inferInsert,
    'id' | 'nodeNum' | 'name' | 'type' | 'powerSource' | 'enabled'
>

const DEMO_NODES = {
    wifi: {
        id: 'demo-wifi',
        nodeNum: WIFI,
        name: 'Demo Thimble Crossing',
        type: 'wifi',
        powerSource: 'mains',
    },
    cell: {
        id: 'demo-cell',
        nodeNum: CELL,
        name: 'Demo Paper Comet',
        type: 'cellular',
        powerSource: 'solar',
    },
    satellite: {
        id: 'demo-satellite',
        nodeNum: 0xde_00_00_03,
        name: 'Demo Tin Moon',
        type: 'satellite',
        powerSource: 'solar',
        enabled: false,
    },
    cinder: {
        id: 'demo-cinder',
        nodeNum: 0xde_00_00_04,
        name: 'Demo Cinder Kite',
        type: 'sensor',
        powerSource: 'solar',
    },
    mist: {
        id: 'demo-mist',
        nodeNum: 0xde_00_00_05,
        name: 'Demo Mist Marble',
        type: 'sensor',
        powerSource: 'battery',
    },
    relay: {
        id: 'demo-relay',
        nodeNum: 0xde_00_00_06,
        name: 'Demo Velvet Relay',
        type: 'base',
        powerSource: 'solar',
    },
    vision: {
        id: 'demo-vision',
        nodeNum: 0xde_00_00_07,
        name: 'Demo Lantern Eye',
        type: 'vision',
        powerSource: 'battery',
    },
    bench: {
        id: 'demo-bench',
        nodeNum: 0xde_00_00_08,
        name: 'Demo Cardboard Bench',
        type: 'test',
        powerSource: 'mains',
        enabled: false,
    },
} as const satisfies Record<string, DemoNode>

const TELEMETRY = [
    { node: DEMO_NODES.wifi, gateway: WIFI, ageMin: 3, battery: 101, volts: 4.24 },
    { node: DEMO_NODES.cell, gateway: CELL, ageMin: 360, battery: 76, volts: 3.95 },
    { node: DEMO_NODES.cinder, gateway: WIFI, ageMin: 5, battery: 84, volts: 4 },
    { node: DEMO_NODES.mist, gateway: CELL, ageMin: 375, battery: 58, volts: 3.79 },
    { node: DEMO_NODES.relay, gateway: WIFI, ageMin: 90, battery: 65, volts: 3.85 },
    { node: DEMO_NODES.vision, gateway: WIFI, ageMin: 8, battery: 11, volts: 3.32 },
] as const

const tenth = (value: number): number => Math.round(value * 10) / 10

/** Replays synthetic packets in chronological order per node, using the same evaluator as MQTT. */
function replayTelemetry(services: Services, now: Date): void {
    let packetId = 0
    for (const { node, gateway, ageMin, battery, volts } of TELEMETRY) {
        const send = (age: number, payload: MeshPayload): void => {
            const at = new Date(now.getTime() - age * MS_PER_MINUTE)
            const sensorTime = Math.floor(at.getTime() / MS_PER_SECOND)
            const isGateway = node.nodeNum === gateway
            const result = services.ingest.handle(
                MeshPacketSchema.parse({
                    fromNodeNum: node.nodeNum,
                    gatewayNodeNum: gateway,
                    packetId: ++packetId,
                    hops: isGateway ? 0 : 1,
                    direct: isGateway
                        ? null
                        : { snr: 5 + (packetId % 4), rssi: -89 - (packetId % 5) },
                    payload: { ...payload, sensorTime },
                }),
                at
            )
            if (!result.accepted)
                throw new Error(`Demo packet rejected for ${node.id}: ${result.reason}`)
        }

        // Keep all series in the default 24-hour history. Device, environment and
        // particle messages have distinct times, as with separate firmware reports.
        for (
            let age = ageMin + Math.floor((1380 - ageMin) / INTERVAL_MIN) * INTERVAL_MIN;
            age >= ageMin;
            age -= INTERVAL_MIN
        ) {
            const daily = Math.cos(((age - 360) * 2 * Math.PI) / 1440)
            if (node.type === 'sensor') {
                const cinder = node.id === DEMO_NODES.cinder.id
                const heatSpike = cinder && age >= 330 && age <= 450
                const particleSpike = cinder && age <= 125
                send(age + 2, {
                    kind: 'telemetry',
                    deviceMetrics: null,
                    readings: [
                        {
                            metric: TEMPERATURE,
                            value: tenth(19 + 6 * daily + (heatSpike ? 19 : 0) - (cinder ? 0 : 3)),
                        },
                        { metric: HUMIDITY, value: tenth(54 - 16 * daily + (cinder ? 0 : 10)) },
                    ],
                })
                send(age + 1, {
                    kind: 'telemetry',
                    deviceMetrics: null,
                    readings: [
                        {
                            metric: PARTICLES,
                            value: Math.round(7 + 3 * daily + (particleSpike ? 47 : 0)),
                        },
                    ],
                })
            }
            const batteryPct = Math.min(101, battery + Math.floor((age - ageMin) / 120))
            const voltage = Number(
                (battery === 101 ? volts : volts + (age - ageMin) / 12_000).toFixed(3)
            )
            const uptimeS = (2880 - age) * 60
            send(age, {
                kind: 'telemetry',
                deviceMetrics: { batteryPct, voltage, uptimeS },
                readings: [
                    { metric: 'deviceMetrics.batteryLevel', value: batteryPct },
                    { metric: 'deviceMetrics.voltage', value: voltage },
                    { metric: 'deviceMetrics.uptimeSeconds', value: uptimeS },
                ],
            })
        }
    }
}

/** Populates a freshly migrated database with one local-only demo network. */
export function seedDemoData(db: Db, services: Services, now: Date): void {
    const installedAt = new Date(now.getTime() - 7 * 1440 * MS_PER_MINUTE)
    const timestamps = { createdAt: installedAt, updatedAt: installedAt }
    const demoNodes: readonly DemoNode[] = Object.values(DEMO_NODES)
    const demoGateways: readonly DemoNode[] = [
        DEMO_NODES.wifi,
        DEMO_NODES.cell,
        DEMO_NODES.satellite,
    ]
    transaction(db, () => {
        db.insert(users)
            .values({
                id: DEMO_MEMBER_ID,
                name: 'Demo Observer',
                email: 'observer@example.test',
                emailVerified: true,
                role: 'user',
                ...timestamps,
            })
            .run()
        db.insert(nodes)
            .values(
                demoNodes.map((node, index) => {
                    // Only fictional grid-cell positions in the open Pacific.
                    const [longitude, latitude] = approximatePosition([
                        -140 + index * 0.02,
                        35 + (index % 3) * 0.02,
                    ])
                    return {
                        ...node,
                        longitude,
                        latitude,
                        elevationM: 100 + index * 50,
                        antennaHeightM: 2 + (index % 3),
                        firmware: '0.0.0-demo',
                        deployedOn: installedAt.toISOString().slice(0, 10),
                        ...timestamps,
                    }
                })
            )
            .run()
        db.insert(nodeMembers)
            .values(
                demoNodes.map(({ id }) => ({
                    nodeId: id,
                    userId: DEMO_MEMBER_ID,
                    addedAt: installedAt,
                }))
            )
            .run()
        db.insert(gateways)
            .values(
                demoGateways.map(({ id, enabled = true }) => ({
                    nodeId: id,
                    mqttUsername: id,
                    enabled,
                    ...timestamps,
                }))
            )
            .run()
        db.insert(alertRules)
            .values(
                [
                    {
                        id: 'de000000-0000-4000-8000-000000000001',
                        metric: TEMPERATURE,
                        threshold: 36,
                    },
                    {
                        id: 'de000000-0000-4000-8000-000000000002',
                        metric: PARTICLES,
                        threshold: 35,
                    },
                ].map((rule) => ({
                    ...rule,
                    nodeId: DEMO_NODES.cinder.id,
                    ownerId: DEMO_MEMBER_ID,
                    comparison: 'above' as const,
                    durationS: 3600,
                    cooldownS: 7200,
                    enabled: true,
                    ...timestamps,
                }))
            )
            .run()

        replayTelemetry(services, now)
        services.evaluation.sweepSystemAlerts(now)
    })
}
