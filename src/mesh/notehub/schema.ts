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

const EventSchema = z.object({
    event: z.uuid(),
    device: z.string().regex(/^dev:\d{15}$/),
    file: z.literal('mesh.qos'),
    when: z.number().positive().max(253_402_300_799),
    body: z.discriminatedUnion('version', [BodyV1Schema, BodyV2Schema]),
    /** Notehub's metadata on how the Notecard connected; kept, never trusted for identity. */
    transport: z.string().max(80).optional(),
})

export const NotehubRequestSchema = z
    .union([EventSchema, z.array(EventSchema).min(1).max(16)])
    .transform((value) => (Array.isArray(value) ? value : [value]))

export type NotehubEvents = z.infer<typeof NotehubRequestSchema>

export const NotehubHealthSchema = z.object({
    status: z.enum(['disabled', 'waiting', 'ok', 'failing']),
    lastReceivedAt: z.iso.datetime().nullable(),
})
export type NotehubHealth = z.infer<typeof NotehubHealthSchema>
