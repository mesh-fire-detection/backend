import { type Env } from '#src/app/env'
import { createEvents, createServices, eventHooks, type Services } from '#src/app/services'
import { type MqttState } from '#src/health/schema'
import { createAuth, type Auth } from '#src/shared/auth/auth'
import { createMembership } from '#src/shared/auth/membership'
import { createCodeMailer } from '#src/shared/auth/signIn'
import { closeDatabase, type Db, openDatabase } from '#src/shared/db/connection'
import { createEmail, type Email } from '#src/shared/email/configure'
import { type Logger } from '#src/shared/logger'
import { type Clock } from '#src/shared/time'

export type Runtime = {
    readonly db: Db
    readonly auth: Auth
    readonly services: Services
    readonly email: Email
}

type RuntimeOptions = {
    readonly env: Env
    readonly clock: Clock
    readonly logger: Logger
    readonly mqttState: () => MqttState
}

/** Opens the database and builds auth and services from validated config. */
export function createRuntime(deps: RuntimeOptions): Runtime {
    const db = openDatabase(deps.env.DATABASE_PATH)
    try {
        return configureRuntime(db, deps)
    } catch (error) {
        closeDatabase(db)
        throw error
    }
}

function configureRuntime(db: Db, { env, clock, logger, mqttState }: RuntimeOptions): Runtime {
    const events = createEvents({ db, clock, logger, silentAfterMin: env.STATUS_OFFLINE_MIN })
    const hooks = eventHooks(events)
    const email = createEmail({
        config: {
            apiKey: env.RESEND_API_KEY,
            from: env.EMAIL_FROM,
            replyTo: env.EMAIL_REPLY_TO,
            previewDir: env.EMAIL_PREVIEW_DIR,
        },
        logger,
        clock,
        onFailure: hooks.onEmailFailure,
    })
    // Email is built first: auth sends sign-in and join codes through it.
    const membership = createMembership({ db, clock, onJoined: hooks.onJoined })
    const auth = createAuth(db, {
        secret: env.AUTH_SECRET,
        baseUrl: env.AUTH_URL,
        trustedOrigin: env.CORS_ORIGIN,
        rateLimit: true,
        mailer: createCodeMailer({ membership, email: email.service, logger }),
        membership,
        google:
            env.GOOGLE_CLIENT_ID !== undefined && env.GOOGLE_CLIENT_SECRET !== undefined
                ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
                : undefined,
    })
    const services = createServices({
        db,
        auth,
        clock,
        logger,
        config: {
            notehubChannelKey: env.NOTEHUB_ENABLED
                ? Buffer.from(env.MESH_CHANNEL_KEY ?? '', 'base64')
                : undefined,
            statusLateMin: env.STATUS_LATE_MIN,
            statusOfflineMin: env.STATUS_OFFLINE_MIN,
            lowBatteryPct: env.LOW_BATTERY_PCT,
            linkWindowMin: env.LINK_WINDOW_MIN,
            siteUrl: env.CORS_ORIGIN,
            joining: {
                channelName: env.MESH_CHANNEL_NAME,
                channelKey:
                    env.MESH_CHANNEL_KEY === undefined
                        ? undefined
                        : Buffer.from(env.MESH_CHANNEL_KEY, 'base64'),
                firmwareDir: env.FIRMWARE_DIR,
                firmwareBuild: env.FIRMWARE_BUILD,
            },
        },
        mqttState,
        email: email.service,
        events,
    })
    return { db, auth, services, email }
}
