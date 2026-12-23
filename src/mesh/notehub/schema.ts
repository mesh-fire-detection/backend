import { z } from 'zod'

/** Packets one version 2 Note may carry; the 64 KiB request limit applies as well. */
const MAX_ENVELOPES_PER_NOTE = 64

const EnvelopeSchema = z
    .string()
    .min(4)
    .max(5464)
    .regex(/^(?:[\dA-Za-z+/]{4})*(?:[\dA-Za-z+/]{2}==|[\dA-Za-z+/]{3}=)?$/)

/** One packet per Note. */
const BodyV1Schema = z.object({ version: z.literal(1), envelope: EnvelopeSchema }).strict()

const EnvelopeListSchema = z.array(EnvelopeSchema).min(1).max(MAX_ENVELOPES_PER_NOTE)

/** A gateway's queue packed into one Note: one Notehub event for many packets (#81). */
const BodyV2Schema = z.object({ version: z.literal(2), envelopes: EnvelopeListSchema }).strict()

const DeviceSchema = z.string().regex(/^dev:\d{15}$/)
const EpochSecondsSchema = z.number().positive().max(253_402_300_799)

const PacketEventSchema = z.object({
    event: z.uuid(),
    device: DeviceSchema,
    file: z.literal('mesh.qos'),
    when: EpochSecondsSchema,
    body: z.discriminatedUnion('version', [BodyV1Schema, BodyV2Schema]),
    /** Notehub's metadata on how the Notecard connected; kept, never trusted for identity. */
    transport: z.string().max(80).optional(),
})

/**
 * Notehub's own event when a Notecard opens or closes a session. Opening one is
 * the only time signal readings arrive: `mesh.qos` events carry none (#72).
 * Closing one, and any satellite session, has none either, so all are optional.
 * Its Wi-Fi name, cell ID and location are left out here, and so never stored.
 */
const SessionEventSchema = z.object({
    event: z.uuid(),
    device: DeviceSchema,
    file: z.literal('_session.qo'),
    /** When Notehub received it, by Notehub's clock. */
    received: EpochSecondsSchema.nullish(),
    rat: z.string().max(40).nullish(),
    bars: z.number().int().min(0).max(5).nullish(),
    rssi: z.number().nullish(),
    rsrp: z.number().nullish(),
    rsrq: z.number().nullish(),
    sinr: z.number().nullish(),
})
export type SessionEvent = z.infer<typeof SessionEventSchema>

const EventSchema = z.discriminatedUnion('file', [PacketEventSchema, SessionEventSchema])

export const NotehubRequestSchema = z
    .union([EventSchema, z.array(EventSchema).min(1).max(16)])
    .transform((value) => (Array.isArray(value) ? value : [value]))

export type NotehubEvents = z.infer<typeof NotehubRequestSchema>

export const NotehubHealthSchema = z.object({
    status: z.enum(['disabled', 'waiting', 'ok', 'failing']),
    lastReceivedAt: z.iso.datetime().nullable(),
})
export type NotehubHealth = z.infer<typeof NotehubHealthSchema>
