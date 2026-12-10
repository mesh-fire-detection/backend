import Database from 'better-sqlite3'
import { asc } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { type Db, transaction } from '#src/shared/db/connection'
import { type Mirror } from '#src/shared/db/mirror/schema'
import { gateways, nodes } from '#src/shared/db/schema'

export function readRegister(databasePath: string): Mirror {
    const client = new Database(databasePath, { readonly: true, fileMustExist: true })
    try {
        client.pragma('busy_timeout = 5000')
        const db = drizzle({ client, casing: 'snake_case' })
        return db.transaction((tx) => ({
            version: 1,
            nodes: tx
                .select({
                    id: nodes.id,
                    nodeNum: nodes.nodeNum,
                    type: nodes.type,
                    enabled: nodes.enabled,
                    powerSource: nodes.powerSource,
                })
                .from(nodes)
                .orderBy(asc(nodes.id))
                .all(),
            gateways: tx
                .select({ nodeId: gateways.nodeId, enabled: gateways.enabled })
                .from(gateways)
                .orderBy(asc(gateways.nodeId))
                .all(),
        }))
    } finally {
        client.close()
    }
}

export function insertRegister(
    db: Db,
    records: {
        readonly nodes: (typeof nodes.$inferInsert)[]
        readonly gateways: (typeof gateways.$inferInsert)[]
    }
): void {
    transaction(db, () => {
        for (const node of records.nodes) db.insert(nodes).values(node).run()
        for (const gateway of records.gateways) db.insert(gateways).values(gateway).run()
    })
}
