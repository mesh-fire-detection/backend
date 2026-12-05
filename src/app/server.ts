import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'

import { alertRoutes } from '#src/alerts/lifecycle/routes'
import { ruleRoutes } from '#src/alerts/rules/routes'
import { eventHooks, type Services } from '#src/app/services'
import { eventRoutes } from '#src/health/events/routes'
import { healthRoutes } from '#src/health/routes'
import { gatewayRoutes } from '#src/mesh/gateways/routes'
import { joiningRoutes } from '#src/mesh/network/joining'
import { networkRoutes } from '#src/mesh/network/routes'
import { nodeRoutes } from '#src/mesh/nodes/routes'
import { notehubRoutes } from '#src/mesh/notehub/routes'
import { readingsRoutes } from '#src/mesh/readings/routes'
import { access, sessionMiddleware, type AppEnv } from '#src/shared/auth/access'
import { AUTH_BASE_PATH, type Auth } from '#src/shared/auth/auth'
import { type PreviewStore } from '#src/shared/email/preview'
import { DEV_CONSOLE_PATH, devConsoleRoutes } from '#src/shared/http/devConsole'
import { DEV_MAIL_PATH, devMailRoutes } from '#src/shared/http/devMail'
import { createErrorHandler, notFound } from '#src/shared/http/handler'
import { rateLimit } from '#src/shared/http/rateLimit'
import { type Logger } from '#src/shared/logger'
import { userRoutes } from '#src/users/routes'

export type AppDeps = {
    readonly logger: Logger
    readonly auth: Auth
    readonly services: Services
    readonly corsOrigin: string
    /** Mounts the development API console. Off unless explicitly enabled. */
    readonly devConsole?: boolean | undefined
    /**
     * Present only when no provider is configured. With the console on, its
     * messages are readable at /dev/mail so sign-in can be worked on locally.
     */
    readonly emailPreview?: PreviewStore | undefined
}

/** Builds the HTTP app without listening, so tests can drive it through `app.request()`. */
export function createApp({
    logger,
    auth,
    services,
    corsOrigin,
    devConsole = false,
    emailPreview,
}: AppDeps): Hono<AppEnv> {
    const app = new Hono<AppEnv>()

    app.onError(createErrorHandler(logger, eventHooks(services.events).onServerFailure))
    app.notFound(notFound)

    app.use(secureHeaders())
    app.use(
        cors({
            origin: corsOrigin,
            credentials: true,
            allowMethods: ['GET', 'POST', 'PATCH', 'DELETE'],
            allowHeaders: ['Content-Type'],
            // The website reads the server's clock from it, so ages do not depend on the visitor's.
            exposeHeaders: ['Date'],
            maxAge: 600,
        })
    )
    app.use('/v1/*', rateLimit(600, 15))
    // Asking for a sign-in code spends an email, and the provider's free tier
    // allows a hundred a day. Tighter than the general limit because the cost
    // is not ours alone: exhausting the allowance stops everyone signing in.
    app.use(`${AUTH_BASE_PATH}/email-otp/*`, rateLimit(10, 15))
    app.use(sessionMiddleware(auth))

    // Better Auth enforces its own access rules on every endpoint under this path.
    app.on(['GET', 'POST'], `${AUTH_BASE_PATH}/*`, access('public'), (c) => auth.handler(c.req.raw))

    app.route('/', healthRoutes(services.health))
    app.route('/', eventRoutes(services.events))
    app.route('/', networkRoutes(services.network))
    app.route('/', joiningRoutes(services.joining))
    app.route('/', userRoutes(services.users))
    app.route('/', nodeRoutes(services.nodes))
    app.route('/', readingsRoutes(services.readings))
    app.route('/', gatewayRoutes(services.gateways))
    app.route('/', notehubRoutes(services.notehub))
    app.route('/', ruleRoutes(services.rules))
    app.route('/', alertRoutes(services.alerts))

    // Last, so the document it builds sees every route above it.
    if (devConsole) {
        if (emailPreview !== undefined) {
            app.route(`${DEV_CONSOLE_PATH}${DEV_MAIL_PATH}`, devMailRoutes(emailPreview))
        }
        app.route(DEV_CONSOLE_PATH, devConsoleRoutes(app))
    }

    return app
}
