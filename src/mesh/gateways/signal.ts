import { type GatewaySignal } from '#src/mesh/nodes/schema'
import { type SessionEvent } from '#src/mesh/notehub/schema'
import { type gatewaySignals } from '#src/shared/db/schema'

type SignalRow = typeof gatewaySignals.$inferSelect

/** Bars the Notecard counts up to, and the fewest that are good and fair (docs/SPEC.md). */
const SCALE = {
    cellular: { maxBars: 4, good: 3, fair: 2 },
    wifi: { maxBars: 5, good: 4, fair: 2 },
} as const

/** A radio reports 0 when it has no reading; a real one is always negative. */
const measured = (value: number | null | undefined): number | null =>
    value === 0 ? null : (value ?? null)

/**
 * The signal readings on a Notehub session event, or nothing when it has none
 * (a session closing, or over satellite) or does not say when or on what network.
 */
export function signalReadings(event: SessionEvent) {
    const received = event.received ?? 0
    const rat = event.rat ?? ''
    const levels = {
        bars: measured(event.bars),
        rssi: measured(event.rssi),
        rsrp: measured(event.rsrp),
        rsrq: measured(event.rsrq),
    }
    const hasReading = Object.values(levels).some((value) => value !== null)
    // SINR does not count as a reading alone: 0 dB is a real ratio, but also
    // what a session that measured nothing would say.
    return hasReading && rat !== '' && received > 0
        ? { ...levels, sinr: event.sinr ?? null, rat, at: new Date(received * 1000) }
        : undefined
}

/**
 * Bars rather than any one reading decide the word: the Notecard already takes
 * the worst of power, quality and noise, which no single number shows.
 */
export function toGatewaySignal(row: SignalRow): GatewaySignal {
    const network = row.rat.toLowerCase().startsWith('wifi') ? 'wifi' : 'cellular'
    const { maxBars, good, fair } = SCALE[network]
    const { bars, rssi, rsrp, rsrq, sinr } = row
    const word = (count: number) => (count >= good ? 'good' : count >= fair ? 'fair' : 'weak')
    return {
        network,
        technology: row.rat,
        quality: bars === null ? null : word(bars),
        bars,
        maxBars,
        rssi,
        rsrp,
        rsrq,
        sinr,
        at: row.measuredAt.toISOString(),
    }
}
