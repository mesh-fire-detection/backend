import {
    type ForwarderState,
    type PendingSignals,
    PendingSignalsSchema,
} from '#src/health/discord/schema'
import { type OperationalPage, REJECTION_ALERT_THRESHOLD } from '#src/health/events/schema'
import { MS_PER_MINUTE } from '#src/shared/time'

const MIN_POST_INTERVAL = 15 * MS_PER_MINUTE
const RETRY_INTERVAL = MS_PER_MINUTE
const HEALTH_FAILURE_THRESHOLD = 3

const SIGNAL_LABELS = {
    'broker.disconnected': 'MQTT broker disconnected',
    'broker.subscribe_failed': 'MQTT subscription failed',
    'gateway.silent': 'Gateway silence detected',
    'ingest.rejected': `MQTT rejection tallies (${REJECTION_ALERT_THRESHOLD} or more packets each)`,
    'notehub.rejected': `Notehub rejection tallies (${REJECTION_ALERT_THRESHOLD} or more packets or deliveries each)`,
    'health.failing': 'Backend health check failed three times in a row',
} satisfies Record<keyof PendingSignals, string>

function discordContent(pending: PendingSignals): string | undefined {
    const lines = (Object.keys(SIGNAL_LABELS) as (keyof PendingSignals)[]).flatMap((type) =>
        pending[type] === 0 ? [] : [`- ${SIGNAL_LABELS[type]}: ${pending[type]}`]
    )
    return lines.length === 0 ? undefined : ['MFD backend operations', ...lines].join('\n')
}

export function createForwarder(deps: {
    readonly initial: ForwarderState
    readonly now: () => number
    readonly readFeed: (after: number | null) => Promise<OperationalPage | null>
    readonly checkHealth: () => Promise<boolean>
    readonly save: (state: ForwarderState) => void
    /** Null confirms delivery. A number is how long Discord asked us to wait on failure. */
    readonly post: (content: string) => Promise<number | null>
}) {
    let state = deps.initial
    let savedState = state
    let failedHealthChecks = 0

    const checkpoint = (next: ForwarderState): void => {
        deps.save(next)
        savedState = next
        state = next
    }

    // The runner awaits each tick before starting another one.
    return async function tick(): Promise<void> {
        const [page, healthy] = await Promise.all([deps.readFeed(state.after), deps.checkHealth()])
        failedHealthChecks = healthy
            ? 0
            : Math.min(HEALTH_FAILURE_THRESHOLD, failedHealthChecks + 1)
        // Keep probe transitions in memory even if the next checkpoint fails.
        if (healthy && state.unhealthy) state = { ...state, unhealthy: false }
        if (failedHealthChecks === HEALTH_FAILURE_THRESHOLD && !state.unhealthy) {
            state = {
                ...state,
                unhealthy: true,
                pending: {
                    ...state.pending,
                    'health.failing': state.pending['health.failing'] + 1,
                },
            }
        }
        let next = state
        if (page !== null && state.after !== page.next) {
            const pending = { ...state.pending }
            for (const { type } of page.events) pending[type] += 1
            next = { ...state, after: page.next, pending }
        }
        // Commit the cursor and its pending signals together before attempting delivery.
        if (next !== savedState) checkpoint(next)

        const content = discordContent(state.pending)
        const now = deps.now()
        if (content === undefined || now < state.nextPostAt) return

        // Reserve a retry window on disk before POST in case the process dies in flight.
        checkpoint({ ...state, nextPostAt: now + RETRY_INTERVAL })
        const retryAfter = await deps.post(content)
        if (retryAfter === null) {
            // A confirmed delivery stays acknowledged in this process even if the disk is full.
            state = {
                ...state,
                pending: PendingSignalsSchema.parse({}),
                nextPostAt: deps.now() + MIN_POST_INTERVAL,
            }
            checkpoint(state)
        } else if (retryAfter > RETRY_INTERVAL) {
            state = { ...state, nextPostAt: deps.now() + retryAfter }
            checkpoint(state)
        }
    }
}
