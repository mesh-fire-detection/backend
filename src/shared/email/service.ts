import {
    describeFailure,
    type EmailMessage,
    type EmailSender,
    type EmailState,
    type SendFailure,
    type SendResult,
} from '#src/shared/email/message'
import { type Logger } from '#src/shared/logger'
import { type Clock, MS_PER_MINUTE } from '#src/shared/time'

/**
 * Consecutive failures before /health calls email failing. One is a blip; a
 * run of them means nobody is receiving sign-in codes.
 */
const FAILURES_BEFORE_FAILING = 3

const DAY_MS = 24 * 60 * MS_PER_MINUTE

export type EmailServiceDeps = {
    readonly sender: EmailSender
    /**
     * False when no provider is configured and messages are being written for
     * development. Sending still works; /health reports it as `disabled` so a
     * real deployment missing its key is obvious.
     */
    readonly configured: boolean
    /**
     * The most messages handed to the provider in any 24 hours, of every kind,
     * since they share one allowance. Not applied when nothing is configured.
     */
    readonly dailyLimit: number
    readonly clock: Clock
    readonly logger: Logger
    /** Told the template of every message that could not be sent, and why. */
    readonly onFailure: (template: string, reason: SendFailure['kind']) => void
}

/**
 * Retries once, and only when the request never completed. A 4xx is our
 * mistake or an exhausted allowance; repeating it burns more of what is left
 * and cannot succeed. The provider's idempotency key makes the retry safe when
 * a timed-out request was in fact accepted.
 */
async function sendOnceWithRetry(sender: EmailSender, message: EmailMessage): Promise<SendResult> {
    const first = await sender.send(message)
    return first.ok || first.failure.kind === 'rejected' ? first : sender.send(message)
}

/**
 * Wraps a sender with the daily cap, the retry rule, the logging rule, and the
 * state /health reports. A caller composes a message and asks for it to be sent;
 * providers, retries and failure counting live here.
 *
 * The cap is kept in memory, like the request limits, so a restart starts it
 * again. The provider's own limit is still there behind it.
 */
export function createEmailService({
    sender,
    configured,
    dailyLimit,
    clock,
    logger: parent,
    onFailure,
}: EmailServiceDeps) {
    const logger = parent.child({ component: 'email' })
    let consecutiveFailures = 0
    /** When each message of the last 24 hours was handed over, oldest first. */
    let handedOver: readonly number[] = []

    const atCap = (): boolean => {
        const since = clock().getTime() - DAY_MS
        handedOver = handedOver.filter((at) => at > since)
        return configured && handedOver.length >= dailyLimit
    }

    const attempt = (message: EmailMessage): Promise<SendResult> => {
        if (atCap()) return Promise.resolve({ ok: false, failure: { kind: 'capped' } })
        // Counted before it is sent, so requests arriving together cannot pass the cap.
        handedOver = [...handedOver, clock().getTime()]
        return sendOnceWithRetry(sender, message)
    }

    return {
        /**
         * Never throws, and never logs the recipient or the body: a sign-in
         * code in a log file is a sign-in code anyone with the log can use.
         */
        async send(message: EmailMessage): Promise<SendResult> {
            const result = await attempt(message)
            if (result.ok) {
                consecutiveFailures = 0
                logger.info({ template: message.template, id: result.id }, 'sent')
                return result
            }

            consecutiveFailures += 1
            logger.error(
                {
                    template: message.template,
                    failure: describeFailure(result.failure),
                    consecutiveFailures,
                },
                'send failed'
            )
            onFailure(message.template, result.failure.kind)
            return result
        },

        state(): EmailState {
            if (!configured) return 'disabled'
            return atCap() || consecutiveFailures >= FAILURES_BEFORE_FAILING ? 'failing' : 'ok'
        },
    }
}

export type EmailService = ReturnType<typeof createEmailService>
