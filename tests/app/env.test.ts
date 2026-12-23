import { describe, expect, it } from 'vitest'

import { parseEnv } from '#src/app/env'

const REQUIRED = {
    AUTH_SECRET: 'a'.repeat(32),
    AUTH_URL: 'https://api.meshfiredetection.org',
    CORS_ORIGIN: 'https://meshfiredetection.org',
}
const KEY_16 = Buffer.alloc(16, 1).toString('base64')

describe('parseEnv', () => {
    it('applies defaults when optional variables are unset', () => {
        expect(parseEnv(REQUIRED)).toEqual({
            ...REQUIRED,
            PORT: 3000,
            HOST: '127.0.0.1',
            LOG_LEVEL: 'info',
            DATABASE_PATH: 'data/mesh.db',
            DEV_CONSOLE: false,
            MQTT_URL: undefined,
            MQTT_USERNAME: undefined,
            MQTT_PASSWORD: undefined,
            MQTT_TOPIC: 'msh/US/2/e/#',
            MESH_CHANNEL_KEY: undefined,
            MESH_CHANNEL_NAME: 'MFD',
            FIRMWARE_DIR: 'data/firmware',
            FIRMWARE_BUILD: undefined,
            NOTEHUB_ENABLED: false,
            RESEND_API_KEY: undefined,
            EMAIL_FROM: undefined,
            EMAIL_REPLY_TO: undefined,
            EMAIL_PREVIEW_DIR: 'tmp/mail',
            EMAIL_DAILY_LIMIT: 90,
            GOOGLE_CLIENT_ID: undefined,
            GOOGLE_CLIENT_SECRET: undefined,
            STATUS_LATE_MIN: 75,
            STATUS_OFFLINE_MIN: 180,
            LOW_BATTERY_PCT: 20,
            LINK_WINDOW_MIN: 1440,
        })
    })

    it('coerces numbers from strings', () => {
        const env = parseEnv({ ...REQUIRED, PORT: '8080', STATUS_OFFLINE_MIN: '240' })

        expect(env.PORT).toBe(8080)
        expect(env.STATUS_OFFLINE_MIN).toBe(240)
    })

    it('rejects an invalid value without echoing it', () => {
        expect(() => parseEnv({ ...REQUIRED, PORT: 'not-a-port' })).toThrow(
            /Invalid environment[\S\s]*PORT/
        )
        expect(() => parseEnv({ ...REQUIRED, PORT: 'not-a-port' })).not.toThrow(/not-a-port/)
    })

    it('requires the auth settings', () => {
        expect(() => parseEnv({})).toThrow(/AUTH_SECRET[\S\s]*AUTH_URL[\S\s]*CORS_ORIGIN/)
    })

    it('requires a private 16 or 32 byte channel key when MQTT is enabled', () => {
        const mqtt = { ...REQUIRED, MQTT_URL: 'mqtt://localhost:1883' }

        expect(() => parseEnv(mqtt)).toThrow(/MESH_CHANNEL_KEY/)
        // "AQ==" is Meshtastic's public default key shorthand.
        expect(() => parseEnv({ ...mqtt, MESH_CHANNEL_KEY: 'AQ==' })).toThrow(/MESH_CHANNEL_KEY/)
        expect(parseEnv({ ...mqtt, MESH_CHANNEL_KEY: KEY_16 }).MESH_CHANNEL_KEY).toBe(KEY_16)
    })

    it('catches a topic whose wildcard was cut off as a .env comment', () => {
        expect(() => parseEnv({ ...REQUIRED, MQTT_TOPIC: 'msh/US/2/e/' })).toThrow(
            /MQTT_TOPIC[\S\s]*quote/
        )
    })

    it('requires a private channel key for Notehub without requiring MQTT', () => {
        expect(() => parseEnv({ ...REQUIRED, NOTEHUB_ENABLED: 'true' })).toThrow(/MESH_CHANNEL_KEY/)
        const env = parseEnv({ ...REQUIRED, NOTEHUB_ENABLED: 'true', MESH_CHANNEL_KEY: KEY_16 })
        expect(env.NOTEHUB_ENABLED).toBe(true)
        expect(env.MQTT_URL).toBeUndefined()
    })

    it('requires a from-address whenever a key is set', () => {
        expect(() => parseEnv({ ...REQUIRED, RESEND_API_KEY: 'test-key' })).toThrow(/EMAIL_FROM/)
        expect(
            parseEnv({ ...REQUIRED, RESEND_API_KEY: 'test-key', EMAIL_FROM: 'a@b.org' }).EMAIL_FROM
        ).toBe('a@b.org')
    })

    it('takes the Google client ID and secret together or not at all', () => {
        expect(() => parseEnv({ ...REQUIRED, GOOGLE_CLIENT_ID: 'id' })).toThrow(
            /GOOGLE_CLIENT_SECRET/
        )
        expect(() => parseEnv({ ...REQUIRED, GOOGLE_CLIENT_SECRET: 'secret' })).toThrow(
            /GOOGLE_CLIENT_ID/
        )
        const env = parseEnv({
            ...REQUIRED,
            GOOGLE_CLIENT_ID: 'id',
            GOOGLE_CLIENT_SECRET: 'secret',
        })
        expect(env.GOOGLE_CLIENT_ID).toBe('id')
    })

    it('runs without a key, which is how development sends nothing', () => {
        expect(parseEnv(REQUIRED).RESEND_API_KEY).toBeUndefined()
    })

    it('requires the offline threshold to exceed the degraded one', () => {
        expect(() =>
            parseEnv({ ...REQUIRED, STATUS_LATE_MIN: '60', STATUS_OFFLINE_MIN: '60' })
        ).toThrow(/STATUS_OFFLINE_MIN/)
    })

    it('never includes secret values in errors', () => {
        const secret = 'short-secret-value'

        expect(() => parseEnv({ ...REQUIRED, AUTH_SECRET: secret })).not.toThrow(new RegExp(secret))
    })
})
