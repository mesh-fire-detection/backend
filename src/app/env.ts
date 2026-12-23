import { z } from 'zod'

import { FirmwareBuildSchema } from '#src/mesh/network/joining'

const minutes = (fallback: number) => z.coerce.number().int().positive().default(fallback)
const optionalText = z
    .string()
    .optional()
    .transform((value) => (value === '' ? undefined : value))

/**
 * Every setting the app reads from the environment. Nothing else reads
 * `process.env`; add a variable here and to docs/ARCHITECTURE.md together.
 */
const EnvSchema = z
    .object({
        PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
        /** Caddy is the only thing that should reach the app. */
        HOST: z.string().min(1).default('127.0.0.1'),
        LOG_LEVEL: z
            .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
            .default('info'),
        DATABASE_PATH: z.string().min(1).default('data/mesh.db'),
        DISCORD_ALERT_FEED_TOKEN_FILE: optionalText,

        /** Serves the API console at /dev. Never enable on a public host. */
        DEV_CONSOLE: z.stringbool().default(false),

        /** Leave unset to run without ingest (local development). */
        MQTT_URL: optionalText.pipe(z.url().optional()),
        MQTT_USERNAME: optionalText,
        MQTT_PASSWORD: optionalText,
        MQTT_TOPIC: z
            .string()
            .min(1)
            .refine((topic) => !topic.endsWith('/'), {
                // Unquoted, `#` starts a comment in .env files and is silently cut off.
                error: 'must not end with "/"; quote the value in .env, e.g. MQTT_TOPIC="msh/US/2/e/#"',
            })
            .default('msh/US/2/e/#'),
        MESH_CHANNEL_KEY: optionalText,
        /** The private channel's name, written to nodes with its key; Meshtastic allows 11 characters. */
        MESH_CHANNEL_NAME: z.string().min(1).max(11).default('MFD'),
        /** Where release UF2 files are kept, named `firmware-rak4631-<build>.uf2`. */
        FIRMWARE_DIR: z.string().min(1).default('data/firmware'),
        /** The build the Firmware page installs, e.g. `2.7.26.a8fad14`; unset publishes none. */
        FIRMWARE_BUILD: optionalText.pipe(FirmwareBuildSchema.optional()),
        NOTEHUB_ENABLED: z.stringbool().default(false),

        /**
         * Leave unset to run without sending (local development). Messages are
         * then written to EMAIL_PREVIEW_DIR and listed at /dev/mail instead.
         */
        RESEND_API_KEY: optionalText,
        /** The sender, e.g. `Mesh Fire Detection <no-reply@send.meshfiredetection.org>`. */
        EMAIL_FROM: optionalText,
        /** Where replies should go. People reply to automated mail regardless. */
        EMAIL_REPLY_TO: optionalText,
        EMAIL_PREVIEW_DIR: z.string().min(1).default('tmp/mail'),
        /** Most emails sent in any 24 hours. Resend's free tier refuses past 100. */
        EMAIL_DAILY_LIMIT: z.coerce.number().int().positive().default(90),

        AUTH_SECRET: z.string().min(32, 'AUTH_SECRET must be at least 32 characters'),
        /** Public URL of this API, e.g. https://api.meshfiredetection.org */
        AUTH_URL: z.url(),
        CORS_ORIGIN: z.url(),
        /**
         * Google sign-in, from the OAuth client in Google Cloud. Set both or
         * neither; unset leaves Google off.
         */
        GOOGLE_CLIENT_ID: optionalText,
        GOOGLE_CLIENT_SECRET: optionalText,

        /*
         * Sized for nodes reporting every 30 minutes: late after two and a half
         * reports' time, offline after six, so one slow packet does not make a
         * healthy node late.
         */
        STATUS_LATE_MIN: minutes(75),
        STATUS_OFFLINE_MIN: minutes(180),
        LOW_BATTERY_PCT: z.coerce.number().min(0).max(100).default(20),
        LINK_WINDOW_MIN: minutes(1440),
    })
    .superRefine((env, ctx) => {
        if (env.STATUS_OFFLINE_MIN <= env.STATUS_LATE_MIN) {
            ctx.addIssue({
                code: 'custom',
                path: ['STATUS_OFFLINE_MIN'],
                message: 'must be greater than STATUS_LATE_MIN',
            })
        }
        if (env.RESEND_API_KEY !== undefined && env.EMAIL_FROM === undefined) {
            ctx.addIssue({
                code: 'custom',
                path: ['EMAIL_FROM'],
                message: 'required with RESEND_API_KEY: the address messages are sent from',
            })
        }
        if ((env.GOOGLE_CLIENT_ID === undefined) !== (env.GOOGLE_CLIENT_SECRET === undefined)) {
            ctx.addIssue({
                code: 'custom',
                path: [
                    env.GOOGLE_CLIENT_ID === undefined
                        ? 'GOOGLE_CLIENT_ID'
                        : 'GOOGLE_CLIENT_SECRET',
                ],
                message: 'set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET together, or neither',
            })
        }
        if (env.MQTT_URL === undefined && !env.NOTEHUB_ENABLED) return
        const keyBytes = Buffer.from(env.MESH_CHANNEL_KEY ?? '', 'base64').length
        if (keyBytes !== 16 && keyBytes !== 32) {
            ctx.addIssue({
                code: 'custom',
                path: ['MESH_CHANNEL_KEY'],
                message:
                    'required with MQTT_URL or NOTEHUB_ENABLED: a private base64 AES key of 16 or 32 bytes (default keys are rejected)',
            })
        }
    })

export type Env = z.infer<typeof EnvSchema>

/** Fails fast with a readable list of problems. Never echoes values, which may be secrets. */
export function parseEnv(source: Readonly<Record<string, string | undefined>>): Env {
    const result = EnvSchema.safeParse(source)
    if (!result.success) {
        const problems = result.error.issues.map(
            (issue) => `  ✖ ${issue.path.join('.') || '(root)'}: ${issue.message}`
        )
        throw new Error(`Invalid environment:\n${problems.join('\n')}`)
    }
    return result.data
}
