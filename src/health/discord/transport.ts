import { FEED_HOST, FEED_PATH, FEED_PORT } from '#src/health/discord/schema'
import { OperationalPageSchema } from '#src/health/events/schema'
import { type Logger } from '#src/shared/logger'

function requestOptions() {
    return { signal: AbortSignal.timeout(5000), redirect: 'error' } as const
}

async function discardBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel()
    } catch {
        // The fetch can time out while closing a response whose body we do not use.
    }
}

export function createDiscordTransport(deps: {
    readonly token: string
    readonly webhook: string
    readonly fetch: typeof fetch
    readonly logger: Logger
}) {
    const { token, fetch, logger } = deps
    const webhook = new URL(deps.webhook)
    // A successful response should confirm a stored message.
    webhook.searchParams.set('wait', 'true')
    let feedAvailable: boolean | undefined

    return {
        async readFeed(after: number | null) {
            try {
                const url = new URL(FEED_PATH, `http://${FEED_HOST}:${FEED_PORT}`)
                if (after !== null) url.searchParams.set('after', String(after))
                const response = await fetch(url, {
                    ...requestOptions(),
                    headers: { Authorization: `Bearer ${token}` },
                })
                if (response.status !== 200) {
                    void discardBody(response)
                    throw new Error('Event feed request failed')
                }
                const data: unknown = await response.json()
                const page = OperationalPageSchema.parse(data)
                let id = after ?? page.next
                for (const event of page.events) {
                    if (event.id <= id || event.id > page.next) throw new Error('Invalid event ID')
                    id = event.id
                }
                if (page.next < id) throw new Error('Event cursor moved backward')

                if (feedAvailable !== true) logger.info('Discord event feed verified')
                feedAvailable = true
                return page
            } catch {
                if (feedAvailable !== false) logger.error('Discord event feed unavailable')
                feedAvailable = false
                return null
            }
        },

        async checkHealth(): Promise<boolean> {
            try {
                const response = await fetch(`http://${FEED_HOST}:3000/health`, requestOptions())
                void discardBody(response)
                return response.status === 200
            } catch {
                return false
            }
        },

        async post(content: string): Promise<number | null> {
            try {
                const response = await fetch(webhook, {
                    ...requestOptions(),
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
                })
                void discardBody(response)
                if (response.status === 200) {
                    logger.info('Discord operations alert delivered')
                    return null
                }
                logger.error({ status: response.status }, 'Discord alert queued for retry')
                if (response.status === 429) {
                    const retryAfter = Math.ceil(Number(response.headers.get('Retry-After')) * 1000)
                    if (retryAfter > 0 && Number.isSafeInteger(Date.now() + retryAfter))
                        return retryAfter
                }
            } catch {
                // Fetch errors can include the secret URL, and response bodies are untrusted.
                logger.error('Discord alert request failed; queued for retry')
            }
            return 0
        },
    }
}
