import { randomUUID } from 'node:crypto'

import { createApp } from '#src/app/server'
import { createEvents, createServices, eventHooks, type AppConfig } from '#src/app/services'
import { type MqttState } from '#src/health/schema'
import { type Role } from '#src/shared/auth/access'
import { createAuth } from '#src/shared/auth/auth'
import { createMembership } from '#src/shared/auth/membership'
import { createCodeMailer } from '#src/shared/auth/signIn'
import { openDatabase } from '#src/shared/db/connection'
import { type PreviewStore } from '#src/shared/email/preview'
import { createEmailService } from '#src/shared/email/service'
import { createLogger } from '#src/shared/logger'
import { createFakeEmail } from '#tests/support/email'

export const SITE_ORIGIN = 'https://meshfiredetection.org'
export const START = new Date('2026-06-01T12:00:00.000Z')
export const GOOGLE_TEST_CLIENT = { clientId: 'test-client-id', clientSecret: 'test-client-secret' }

export const TEST_CONFIG: AppConfig = {
    statusLateMin: 30,
    statusOfflineMin: 120,
    lowBatteryPct: 20,
    linkWindowMin: 1440,
    siteUrl: SITE_ORIGIN,
    joining: {
        channelName: 'MFD',
        channelKey: undefined,
        firmwareDir: 'data/no-firmware',
        firmwareBuild: undefined,
    },
}

type RequestOptions = {
    readonly method?: string
    readonly body?: unknown
    readonly cookie?: string
    readonly headers?: Readonly<Record<string, string>>
}

type HarnessOptions = {
    readonly databasePath?: string | undefined
    /** Mounts the development API console, as the DEV_CONSOLE env flag does. */
    readonly notehubChannelKey?: Buffer | undefined
    readonly devConsole?: boolean | undefined
    /** False stands in for a deployment with no provider key, as /health reports it. */
    readonly emailConfigured?: boolean | undefined
    /** Emails allowed in 24 hours, for reaching the cap without sending dozens. */
    readonly emailDailyLimit?: number | undefined
    /** Supplied when a test wants /dev/mail, which the app mounts only with one. */
    readonly emailPreview?: PreviewStore | undefined
    /** Turns on Google sign-in with a test client; tests fake Google's token endpoint. */
    readonly google?: boolean | undefined
    /** The Firmware page's build and channel, over the defaults that publish neither. */
    readonly joining?: Partial<AppConfig['joining']> | undefined
}

/** A fresh in-memory database, services, and HTTP app per call, with a controllable clock. */
export function createHarness({
    databasePath = ':memory:',
    devConsole,
    notehubChannelKey,
    emailConfigured = true,
    emailDailyLimit = 90,
    emailPreview,
    google = false,
    joining,
}: HarnessOptions = {}) {
    let now = START.getTime()
    let mqttState: MqttState = 'disabled'
    const clock = () => new Date(now)
    const logLines: string[] = []
    // Captured rather than silenced: several rules here are about what must
    // never be written down, and a test can only check what it can read.
    const logger = createLogger('debug', {
        write: (line: string) => {
            logLines.push(line)
        },
    })

    const db = openDatabase(databasePath)
    const events = createEvents({
        db,
        clock,
        logger,
        silentAfterMin: TEST_CONFIG.statusOfflineMin,
    })
    const fakeEmail = createFakeEmail()
    const emailService = createEmailService({
        sender: fakeEmail.sender,
        configured: emailConfigured,
        dailyLimit: emailDailyLimit,
        clock,
        logger,
        onFailure: eventHooks(events).onEmailFailure,
    })
    const membership = createMembership({ db, clock, onJoined: eventHooks(events).onJoined })
    const auth = createAuth(db, {
        secret: 'test-secret-that-is-at-least-32-characters',
        baseUrl: 'http://localhost:3000',
        trustedOrigin: SITE_ORIGIN,
        rateLimit: false,
        mailer: createCodeMailer({ membership, email: emailService, logger }),
        membership,
        google: google ? GOOGLE_TEST_CLIENT : undefined,
    })
    const services = createServices({
        db,
        auth,
        clock,
        logger,
        config: {
            ...TEST_CONFIG,
            notehubChannelKey,
            joining: { ...TEST_CONFIG.joining, ...joining },
        },
        mqttState: () => mqttState,
        email: emailService,
        events,
    })
    const app = createApp({
        logger,
        auth,
        services,
        corsOrigin: SITE_ORIGIN,
        devConsole,
        emailPreview,
    })

    const request = (path: string, options: RequestOptions = {}): Promise<Response> => {
        const headers: Record<string, string> = {
            origin: SITE_ORIGIN,
            ...options.headers,
            ...(options.cookie !== undefined && { cookie: options.cookie }),
            ...(options.body !== undefined && { 'content-type': 'application/json' }),
        }
        return Promise.resolve(
            app.request(path, {
                method: options.method ?? 'GET',
                headers,
                ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
            })
        )
    }

    /** Signs in through the real auth endpoint and returns the session cookie. */
    const signIn = async (email: string, password: string): Promise<string> => {
        const response = await request('/v1/auth/sign-in/email', {
            method: 'POST',
            body: { email, password },
        })
        if (response.status !== 200) {
            throw new Error(`sign-in failed with ${response.status}: ${await response.text()}`)
        }
        const cookies = response.headers.getSetCookie().map((line) => line.split(';', 1)[0])
        return cookies.join('; ')
    }

    /** An account with the given role, not signed in. */
    const createUser = async (
        role: Role
    ): Promise<{ id: string; email: string; password: string }> => {
        const email = `${role}-${randomUUID()}@example.org`
        const password = 'correct horse battery'
        const { user } = await auth.api.createUser({
            body: { email, name: `Test ${role}`, password, role },
        })
        return { id: user.id, email, password }
    }

    /** Creates an account with the given role and returns its id and session cookie. */
    const signInAs = async (role: Role): Promise<{ id: string; cookie: string }> => {
        const { id, email, password } = await createUser(role)
        return { id, cookie: await signIn(email, password) }
    }

    return {
        db,
        auth,
        app,
        email: fakeEmail,
        services,
        clock,
        request,
        signIn,
        signInAs,
        createUser,
        /** Everything written to the log, for rules about what must not be. */
        logs: () => logLines.join(''),
        setMqttState: (state: MqttState) => {
            mqttState = state
        },
        advance: (ms: number) => {
            now += ms
        },
    }
}

export type Harness = ReturnType<typeof createHarness>
