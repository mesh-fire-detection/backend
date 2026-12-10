import { z } from 'zod'

export const FEED_HOST = '127.0.0.1'
export const FEED_PORT = 3001
export const FEED_PATH = '/events'

export const FeedTokenSchema = z.string().regex(/^[\da-f]{64}$/u)
export const FeedQuerySchema = z.strictObject({
    after: z.string().regex(/^\d+$/u).transform(Number).pipe(z.int().nonnegative()).optional(),
})

export const WebhookUrlSchema = z
    .string()
    .regex(/^https:\/\/discord\.com\/api\/webhooks\/\d{17,20}\/[\w-]{20,200}$/u)

export const PendingSignalsSchema = z.strictObject({
    'broker.disconnected': z.int().nonnegative().default(0),
    'broker.subscribe_failed': z.int().nonnegative().default(0),
    'gateway.silent': z.int().nonnegative().default(0),
    'ingest.rejected': z.int().nonnegative().default(0),
    'notehub.rejected': z.int().nonnegative().default(0),
    'health.failing': z.int().nonnegative().default(0),
})
export type PendingSignals = z.infer<typeof PendingSignalsSchema>

export const ForwarderStateSchema = z.strictObject({
    after: z.int().nonnegative().nullable(),
    unhealthy: z.boolean(),
    pending: PendingSignalsSchema,
    nextPostAt: z.int().nonnegative(),
})
export type ForwarderState = z.infer<typeof ForwarderStateSchema>
