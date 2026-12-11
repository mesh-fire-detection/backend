import { z } from 'zod'

import { NodeIdSchema } from '#src/shared/db/ids'
import { nodes } from '#src/shared/db/schema'

const MirrorNodeSchema = z.strictObject({
    id: NodeIdSchema,
    nodeNum: z.number().int().min(1).max(0xff_ff_ff_fe),
    type: z.enum(nodes.type.enumValues).nullable(),
    enabled: z.boolean(),
    powerSource: z.enum(nodes.powerSource.enumValues).nullable(),
})

const MirrorGatewaySchema = z.strictObject({ nodeId: NodeIdSchema, enabled: z.boolean() })

export const MirrorSchema = z.strictObject({
    version: z.literal(1),
    nodes: z.array(MirrorNodeSchema),
    gateways: z.array(MirrorGatewaySchema),
})

export type Mirror = z.infer<typeof MirrorSchema>
