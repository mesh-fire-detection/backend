import { z } from 'zod'

import { nodes } from '#src/shared/db/schema'

const IdSchema = z
    .string()
    .min(1)
    .max(32)
    .regex(/^[\da-z]+(?:-[\da-z]+)*$/)

const MirrorNodeSchema = z.strictObject({
    id: IdSchema,
    nodeNum: z.number().int().min(1).max(0xff_ff_ff_fe),
    type: z.enum(nodes.type.enumValues).nullable(),
    enabled: z.boolean(),
    powerSource: z.enum(nodes.powerSource.enumValues).nullable(),
})

const MirrorGatewaySchema = z.strictObject({ nodeId: IdSchema, enabled: z.boolean() })

export const MirrorSchema = z.strictObject({
    version: z.literal(1),
    nodes: z.array(MirrorNodeSchema),
    gateways: z.array(MirrorGatewaySchema),
})

export type Mirror = z.infer<typeof MirrorSchema>
