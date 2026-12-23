import { createHash } from 'node:crypto'

import { type EventLog } from '#src/health/events/service'
import { type GatewayRepo } from '#src/mesh/gateways/repo'
import { signalReadings } from '#src/mesh/gateways/signal'
import { decodeEnvelope } from '#src/mesh/ingest/decode'
import {
    type AcceptedReading,
    DEDUPE_WINDOW_MS,
    type IngestService,
} from '#src/mesh/ingest/service'
import { type NodeRepo } from '#src/mesh/nodes/repo'
import { type NotehubRepo } from '#src/mesh/notehub/repo'
import { type NotehubEvents, type NotehubHealth, type SessionEvent } from '#src/mesh/notehub/schema'
import { DomainError } from '#src/shared/errors'
import { type Logger } from '#src/shared/logger'
import { type Clock } from '#src/shared/time'

/** How far a Notecard's or gateway's clock may run ahead before it is not believed. */
const CLOCK_SKEW_MS = 5 * 60_000

/**
 * How old a reading may be on arrival and still count as live. A gateway packs
 * its queue into one Note every 30 minutes (#81), so a reading routinely arrives
 * up to half an hour after it was heard; it is still the newest we have. Older
 * than this it waited out an outage, and is history only. Matches the longest
 * cellular delay the status lines allow for.
 */
const LIVE_WINDOW_MS = 60 * 60_000

/**
 * When the gateway heard a packet. Three clocks reach us and only two can be
 * trusted for this: the gateway's own (its `rx_time`, set when it heard the
 * packet) and the Notecard's (`capturedAt`, from the cell network, when the
 * gateway handed the packet over). The sensor's clock is often unset or wrong
 * on a node without GPS; it stays on the reading as `measuredAt` and decides
 * nothing here. Prefer the gateway's time, since packets can wait in its queue,
 * unless it claims to have heard the packet after it was handed over. Never
 * later than the server received it, so last-heard cannot move into the future.
 */
function heardAt(heardTime: number | undefined, capturedAt: Date, receivedAt: Date): Date {
    const gateway = heardTime === undefined ? undefined : heardTime * 1000
    const at =
        gateway !== undefined && gateway <= capturedAt.getTime() + CLOCK_SKEW_MS
            ? gateway
            : capturedAt.getTime()
    return new Date(Math.min(at, receivedAt.getTime()))
}

/**
 * Decode one base64 envelope; only encrypted telemetry on our key is accepted.
 * An envelope naming another gateway is `forbidden` whatever its payload, even
 * one that does not decrypt: identity is checked before content.
 */
function decodeTelemetry(envelope: string, channelKey: Buffer, gatewayNodeNum: number) {
    const bytes = Buffer.from(envelope, 'base64')
    if (bytes.length > 4096 || bytes.toString('base64') !== envelope) {
        throw new DomainError('bad_request', 'Invalid envelope encoding or size')
    }
    const decoded = decodeEnvelope(bytes, channelKey)
    const named = decoded.ok ? decoded.packet.gatewayNodeNum : decoded.gatewayNodeNum
    if (named !== undefined && named !== gatewayNodeNum) {
        throw new DomainError('forbidden', 'Envelope gateway does not match Notecard')
    }
    if (!decoded.ok || decoded.packet.payload.kind !== 'telemetry') {
        throw new DomainError('bad_request', 'Expected encrypted telemetry envelope')
    }
    return decoded.packet
}

type Packet = ReturnType<typeof decodeTelemetry>

export function createNotehubService(deps: {
    readonly repo: NotehubRepo
    readonly gatewayRepo: GatewayRepo
    readonly nodeRepo: NodeRepo
    readonly ingest: IngestService
    readonly transact: <T>(fn: () => T) => T
    readonly clock: Clock
    readonly logger: Logger
    readonly eventLog: EventLog
    readonly channelKey: Buffer | undefined
}) {
    const { repo, gatewayRepo, nodeRepo, ingest, transact, clock, logger, eventLog, channelKey } =
        deps
    let storageFailed = false

    const gatewayFor = (nodeId: string) => {
        const gateway = gatewayRepo.findByNodeId(nodeId)
        const node = nodeRepo.findById(nodeId)
        if (
            gateway?.enabled !== true ||
            node?.enabled !== true ||
            gateway.notecardUid === null ||
            gateway.notehubTokenHash === null
        ) {
            throw new DomainError('forbidden', 'Gateway is not enabled for Notehub')
        }
        return { gateway, node }
    }

    const enabledSender = (packet: Packet) => {
        const sender = nodeRepo.findByNodeNum(packet.fromNodeNum)
        if (sender?.enabled !== true) {
            throw new DomainError('forbidden', 'Sender is not registered and enabled')
        }
        return sender
    }

    /** One packet skipped inside a packed Note; the rest of the Note is stored. */
    const noteRejected = (gatewayId: string, error: DomainError) => {
        const { kind: reason, message } = error
        logger.warn({ gatewayId, reason, message }, 'Notehub packet skipped')
        eventLog.count('notehub.rejected', {
            subject: { kind: 'gateway', id: gatewayId },
            details: { reason, message, scope: 'envelope' },
        })
    }

    /** Keep the signal a session opened with; a session without one stores nothing. */
    const storeSignal = (gatewayId: string, event: SessionEvent, receivedAt: Date) => {
        const readings = signalReadings(event)
        if (readings === undefined) return
        const { at, ...signal } = readings
        const measuredAt = new Date(Math.min(at.getTime(), receivedAt.getTime()))
        repo.insertSignal({ eventId: event.event, gatewayId, measuredAt, receivedAt, ...signal })
    }

    return {
        authenticate(authorization: string | undefined): string {
            const token = /^Bearer ([\w-]{43,128})$/.exec(authorization ?? '')?.[1]
            const hash = createHash('sha256')
                .update(token ?? '')
                .digest('hex')
            const gateway = gatewayRepo.findByNotehubTokenHash(hash)
            if (token === undefined || gateway === undefined) {
                throw new DomainError('unauthorized', 'Valid Notehub credential required')
            }
            gatewayFor(gateway.nodeId)
            if (channelKey === undefined)
                throw new DomainError('unavailable', 'Notehub ingest is disabled')
            return gateway.nodeId
        },

        accept(gatewayId: string, events: NotehubEvents) {
            if (channelKey === undefined)
                throw new DomainError('unavailable', 'Notehub ingest is disabled')
            const key = channelKey
            const receivedAt = clock()
            const hasPackets = events.some((event) => event.file === 'mesh.qos')
            const readings: AcceptedReading[] = []
            let inserted = 0
            let duplicates = 0
            let rejected = 0

            /** Store one packet; returns whether it was new. */
            const storeOne = (packet: Packet, capturedAt: Date) => {
                const sender = enabledSender(packet)
                const sourceTime = packet.sourceTime ?? 0
                const recordedAt = heardAt(packet.heardTime, capturedAt, receivedAt)
                const sourceHash = sourceTime > 0 ? packet.sourceHash : undefined
                const recentPacket = repo.recentPacket(
                    packet.fromNodeNum,
                    packet.packetId,
                    new Date(receivedAt.getTime() - DEDUPE_WINDOW_MS)
                )
                if (
                    recentPacket?.sourceHash !== null &&
                    recentPacket?.sourceHash !== undefined &&
                    recentPacket.sourceHash !== packet.sourceHash
                ) {
                    throw new DomainError('conflict', 'Packet ID was reused with different content')
                }
                const alreadyStored = sourceHash !== undefined && repo.hasSourceHash(sourceHash)
                const liveEligible =
                    receivedAt.getTime() - recordedAt.getTime() <= LIVE_WINDOW_MS &&
                    (sender.lastHeardAt === null || recordedAt >= sender.lastHeardAt)
                const stored = alreadyStored
                    ? undefined
                    : ingest.store(packet, receivedAt, { recordedAt, liveEligible })
                if (
                    stored !== undefined &&
                    !stored.outcome.accepted &&
                    stored.outcome.reason !== 'duplicate'
                ) {
                    throw new DomainError('forbidden', 'Sender or gateway is not enabled')
                }
                if (sourceHash !== undefined) repo.insertSample(sourceHash, receivedAt)
                if (stored?.outcome.accepted !== true) return false
                readings.push(...stored.readings)
                return true
            }

            try {
                transact(() => {
                    const { gateway, node: gatewayNode } = gatewayFor(gatewayId)

                    const decode = (envelope: string) =>
                        decodeTelemetry(envelope, key, gatewayNode.nodeNum)

                    for (const event of events) {
                        if (event.device !== gateway.notecardUid) {
                            throw new DomainError('forbidden', 'Notecard does not match credential')
                        }
                        if (event.file === '_session.qo') {
                            storeSignal(gatewayId, event, receivedAt)
                            continue
                        }
                        const capturedAt = new Date(event.when * 1000)
                        if (capturedAt.getTime() > receivedAt.getTime() + CLOCK_SKEW_MS) {
                            throw new DomainError(
                                'bad_request',
                                'Event capture time is in the future'
                            )
                        }
                        const envelopes =
                            event.body.version === 1 ? [event.body.envelope] : event.body.envelopes
                        const contentHash = createHash('sha256')
                            .update(JSON.stringify([event.device, event.when, event.body]))
                            .digest('hex')
                        const previous = repo.event(event.event)
                        if (previous !== undefined) {
                            if (
                                previous.gatewayId !== gatewayId ||
                                previous.contentHash !== contentHash
                            ) {
                                throw new DomainError(
                                    'conflict',
                                    'Event ID was reused with different content'
                                )
                            }
                            // A version 1 retry still needs its sender enabled, as before
                            // packing; a packed Note's skipped senders were counted then.
                            if (event.body.version === 1) enabledSender(decode(event.body.envelope))
                            duplicates += envelopes.length
                            continue
                        }
                        if (event.body.version === 1) {
                            // One packet: anything wrong with it rejects the delivery, as before.
                            const packet = decode(event.body.envelope)
                            if (storeOne(packet, capturedAt)) inserted++
                            else duplicates++
                        } else {
                            // A packed queue: a bad packet is skipped, so it cannot hold
                            // back the rest of the mesh. Identity mismatches still reject.
                            const packets: Packet[] = []
                            for (const envelope of envelopes) {
                                try {
                                    packets.push(decode(envelope))
                                } catch (error) {
                                    // A packet naming another gateway rejects the delivery.
                                    if (
                                        !(error instanceof DomainError) ||
                                        error.kind === 'forbidden'
                                    )
                                        throw error
                                    rejected++
                                    noteRejected(gatewayId, error)
                                }
                            }
                            // Oldest first, so a later packet is never stored as older
                            // than one already heard in the same Note.
                            const heard = (packet: Packet) =>
                                heardAt(packet.heardTime, capturedAt, receivedAt).getTime()
                            const oldestFirst = packets.toSorted((a, b) => heard(a) - heard(b))
                            for (const packet of oldestFirst) {
                                try {
                                    if (storeOne(packet, capturedAt)) inserted++
                                    else duplicates++
                                } catch (error) {
                                    if (!(error instanceof DomainError)) throw error
                                    rejected++
                                    noteRejected(gatewayId, error)
                                }
                            }
                        }
                        repo.insertEvent({
                            eventId: event.event,
                            gatewayId,
                            contentHash,
                            capturedAt,
                            receivedAt,
                            transport: event.transport ?? null,
                        })
                    }
                    // A session proves the Notecard is up, not the board that hears the mesh.
                    if (hasPackets) ingest.gatewayDelivered(gatewayId, receivedAt)
                })
                // Nor does storing one show that packets can be stored again.
                if (hasPackets) storageFailed = false
            } catch (error) {
                if (error instanceof DomainError) {
                    logger.warn({ gatewayId, reason: error.kind }, 'Notehub delivery rejected')
                    eventLog.count('notehub.rejected', {
                        subject: { kind: 'gateway', id: gatewayId },
                        details: { reason: error.kind },
                    })
                    throw error
                }
                storageFailed = true
                logger.error({ gatewayId }, 'Notehub storage failed')
                eventLog.count('notehub.storage_failed', {
                    subject: { kind: 'gateway', id: gatewayId },
                })
                throw new DomainError('unavailable', 'Unable to store delivery; retry later')
            }
            ingest.evaluate(readings)
            return { inserted, duplicates, rejected }
        },

        health(): NotehubHealth {
            try {
                const lastReceivedAt = repo.lastReceivedAt()?.toISOString() ?? null
                const enabled = channelKey !== undefined && repo.hasCredentials()
                return {
                    status: enabled
                        ? storageFailed
                            ? 'failing'
                            : lastReceivedAt === null
                              ? 'waiting'
                              : 'ok'
                        : 'disabled',
                    lastReceivedAt,
                }
            } catch {
                return { status: 'failing', lastReceivedAt: null }
            }
        },
    }
}

export type NotehubService = ReturnType<typeof createNotehubService>
