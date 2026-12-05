import { type Power, type PowerSource } from '#src/mesh/nodes/schema'
import { MS_PER_MINUTE } from '#src/shared/time'

/** Meshtastic reports a battery level above 100 when it finds no battery, or USB holding it up. */
const POWERED_LEVEL = 100

/**
 * The firmware's lithium curve (`OCV_ARRAY`), 100 % down to 0 % in tens. With
 * no pin for USB, the firmware itself calls a node plugged in above 4.2 V.
 */
const OCV = [4.19, 4.05, 3.99, 3.89, 3.8, 3.72, 3.63, 3.53, 3.42, 3.3, 3.1] as const

/** Above this a charger is holding the battery up: the firmware's own test for USB. */
const USB_VOLTS = 4.2

/** Below this the node has no battery, or one too flat to count. */
const NO_BATTERY_VOLTS = 2.6

/** A rise this large over at least half an hour means something is charging the battery. */
const CHARGING_RISE_VOLTS = 0.03
export const CHARGING_WINDOW_MS = 60 * MS_PER_MINUTE
const CHARGING_MIN_SPAN_MS = 30 * MS_PER_MINUTE

/** A trend needs this many readings, over at least the charging span, to be worth saying. */
const TREND_MIN_SAMPLES = 3
const MS_PER_HOUR = 60 * MS_PER_MINUTE

type PowerSample = {
    readonly batteryPct: number | null
    readonly voltage: number | null
    readonly at: Date
    /** Heard over the mesh, or uploaded by a browser connected to the node by USB or Bluetooth. */
    readonly via: 'mesh' | 'browser'
}

/** A node's latest power report, and its voltages over the last hour, oldest first. */
export type PowerInput = {
    readonly latest: PowerSample
    readonly volts: readonly { readonly voltage: number; readonly at: Date }[]
}

/** Charge estimated from voltage the way the firmware does it, for a node that reports 101. */
export function batteryFromVoltage(volts: number): number | null {
    if (!Number.isFinite(volts) || volts < NO_BATTERY_VOLTS) return null
    if (volts >= OCV[0]) return 100
    for (const [index, upper] of OCV.entries()) {
        const lower = OCV[index + 1]
        if (lower === undefined) break
        if (volts >= lower)
            return Math.round(100 - (index + (upper - volts) / (upper - lower)) * 10)
    }
    return 0
}

function rising(volts: PowerInput['volts']): boolean {
    const first = volts[0]
    const last = volts.at(-1)
    return first === undefined || last === undefined
        ? false
        : last.at.getTime() - first.at.getTime() >= CHARGING_MIN_SPAN_MS &&
              last.voltage - first.voltage >= CHARGING_RISE_VOLTS
}

/**
 * How fast the charge is moving, in percent an hour, from the voltages of the
 * last hour: the slope of a least-squares line through their charge estimates,
 * so one noisy reading does not swing it. Null until there are enough readings
 * over long enough, or when a voltage is off the curve.
 */
function trendPctPerHour(volts: PowerInput['volts']): number | null {
    const first = volts[0]
    const last = volts.at(-1)
    if (
        first === undefined ||
        last === undefined ||
        volts.length < TREND_MIN_SAMPLES ||
        last.at.getTime() - first.at.getTime() < CHARGING_MIN_SPAN_MS
    )
        return null
    const points: { hours: number; pct: number }[] = []
    for (const { voltage, at } of volts) {
        const pct = batteryFromVoltage(voltage)
        if (pct === null) return null
        points.push({ hours: (at.getTime() - first.at.getTime()) / MS_PER_HOUR, pct })
    }
    const meanHours = points.reduce((sum, point) => sum + point.hours, 0) / points.length
    const meanPct = points.reduce((sum, point) => sum + point.pct, 0) / points.length
    let covariance = 0
    let variance = 0
    for (const { hours, pct } of points) {
        covariance += (hours - meanHours) * (pct - meanPct)
        variance += (hours - meanHours) ** 2
    }
    return variance === 0 ? null : Math.round((covariance / variance) * 10) / 10
}

/**
 * What powers a node, from what it reported and what its people said. Plugged
 * in and a battery level can both be true. A battery is only low when nothing
 * else is powering the node, so a node on USB with a worn-out battery is not.
 */
export function powerOf(
    input: PowerInput | undefined,
    source: PowerSource | null,
    lowBatteryPct: number
): Power | null {
    const mains = source === 'mains'
    if (input === undefined) {
        return mains
            ? {
                  pluggedIn: true,
                  charging: false,
                  trendPctPerHour: null,
                  batteryPct: null,
                  battery: 'unknown',
                  at: null,
                  via: null,
              }
            : null
    }
    const { latest } = input
    // 101 from the firmware, or a voltage only a charger reaches, when a browser sent no level.
    const external =
        (latest.batteryPct !== null && latest.batteryPct > POWERED_LEVEL) ||
        (latest.voltage !== null && latest.voltage > USB_VOLTS)
    const pluggedIn = external || mains
    const none = latest.voltage !== null && latest.voltage < NO_BATTERY_VOLTS
    const estimated = latest.voltage === null ? null : batteryFromVoltage(latest.voltage)
    const percent = none
        ? null
        : external || latest.batteryPct === null
          ? estimated
          : latest.batteryPct
    const battery = none
        ? 'none'
        : percent === null
          ? 'unknown'
          : !pluggedIn && percent < lowBatteryPct
            ? 'low'
            : 'ok'
    return {
        pluggedIn,
        charging: !pluggedIn && rising(input.volts),
        // A charger holds the voltage still, so plugged in has no trend to show.
        trendPctPerHour: pluggedIn ? null : trendPctPerHour(input.volts),
        batteryPct: percent === null ? null : Math.round(percent),
        battery,
        at: latest.at.toISOString(),
        via: latest.via,
    }
}
