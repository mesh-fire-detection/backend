import { randomUUID } from 'node:crypto'

import { create, toBinary } from '@bufbuild/protobuf'
import { Telemetry } from '@meshtastic/protobufs'

import { createHarness, type Harness } from '#tests/support/harness'
import { CHANNEL_KEY, envelopeBytes, PortNum } from '#tests/support/packets'
import { GATEWAY_NODE, SENSOR_NODE, seedMesh } from '#tests/support/seed'

export const NOTEHUB_TOKEN = 'test-notehub-credential-'.padEnd(64, 'a')
export const NOTECARD_UID = 'dev:860322068012345'

export function notehubHarness(databasePath?: string): Harness {
    const h = createHarness({ databasePath, notehubChannelKey: CHANNEL_KEY })
    seedMesh(h)
    h.services.gateways.update('cel-01', { notecardUid: NOTECARD_UID, notehubToken: NOTEHUB_TOKEN })
    return h
}

export function notehubEvent(
    h: Harness,
    options: {
        id?: number
        from?: number
        gateway?: number
        at?: number
        value?: number
        battery?: number
        encrypt?: boolean
        key?: Buffer
        sourceTime?: number
        /** When the gateway heard it, by its clock; absent as when its clock is unset. */
        heardTime?: number
        /** Another app's port, to send a packet that is not telemetry. */
        portnum?: PortNum
    } = {}
) {
    const at = options.at ?? Math.floor(h.clock().getTime() / 1000)
    const variant =
        options.battery === undefined
            ? {
                  case: 'airQualityMetrics' as const,
                  value: create(Telemetry.AirQualityMetricsSchema, {
                      pm25Standard: options.value ?? 25,
                      pm25Environmental: 20,
                      particles100um: 0,
                  }),
              }
            : {
                  case: 'deviceMetrics' as const,
                  value: create(Telemetry.DeviceMetricsSchema, {
                      batteryLevel: options.battery,
                  }),
              }
    const payload = toBinary(
        Telemetry.TelemetrySchema,
        create(Telemetry.TelemetrySchema, {
            time: options.sourceTime ?? at,
            variant,
        })
    )
    const envelope = envelopeBytes({
        from: options.from ?? SENSOR_NODE,
        gateway: options.gateway ?? GATEWAY_NODE,
        id: options.id ?? 1,
        portnum: options.portnum ?? PortNum.TELEMETRY_APP,
        payload,
        ...(options.heardTime !== undefined && { rxTime: options.heardTime }),
        ...(options.encrypt !== undefined && { encrypt: options.encrypt }),
        ...(options.key !== undefined && { key: options.key }),
    })
    return {
        event: randomUUID(),
        device: NOTECARD_UID,
        file: 'mesh.qos',
        when: at,
        body: { version: 1, envelope: Buffer.from(envelope).toString('base64') },
    }
}

/**
 * Notehub's event for a Notecard opening a session, shaped like the example in
 * Blues' event API reference, with the metadata the backend must not keep.
 */
export function sessionEvent(h: Harness, fields: Readonly<Record<string, unknown>> = {}) {
    const at = h.clock().getTime() / 1000
    return {
        event: randomUUID(),
        session: randomUUID(),
        device: NOTECARD_UID,
        file: '_session.qo',
        req: 'session.begin',
        received: at,
        when: Math.floor(at),
        body: { opened: true, why: 'periodic sync' },
        tower_lat: 46.87,
        tower_lon: -113.99,
        rat: 'emtc',
        bars: 3,
        rssi: -63,
        rsrp: -94,
        rsrq: -11,
        sinr: 12,
        ...fields,
    }
}

export function deliver(h: Harness, body: unknown, token = NOTEHUB_TOKEN) {
    return h.request('/v1/ingest/notehub', {
        method: 'POST',
        body,
        headers: { authorization: `Bearer ${token}` },
    })
}
