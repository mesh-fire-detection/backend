import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { Hono } from 'hono'
import { z } from 'zod'

import { access, requireViewer, type AppEnv } from '#src/shared/auth/access'
import { DomainError, notFound } from '#src/shared/errors'
import { validate } from '#src/shared/http/validate'
import { type Logger } from '#src/shared/logger'

/**
 * What a node needs to join the network from the website's Firmware page: the
 * current firmware build, and the private channel and radio settings every
 * node shares. The build is public; the channel key goes to members only.
 */
export type JoiningConfig = {
    /** Meshtastic's channel name, which also names the MQTT topic segment. */
    readonly channelName: string
    /** The private channel key; undefined until the deployment has one. */
    readonly channelKey: Buffer | undefined
    /** Where release UF2 files are kept, named as the firmware release names them. */
    readonly firmwareDir: string
    /** `major.minor.patch.commit` of the build to install; unset publishes none. */
    readonly firmwareBuild: string | undefined
}

/** The board our releases target; the file name carries it, as the web flasher expects. */
const BOARD = 'rak4631'

/** Meshtastic's default key and its one-byte shorthands are public, so never handed out. */
const DEFAULT_KEY = Buffer.from('1PG7OiApB1nwvP+rz05pAQ==', 'base64')

export const FirmwareBuildSchema = z
    .string()
    .regex(/^\d+\.\d+\.\d+\.[\da-f]{7,40}$/, 'major.minor.patch.commit, e.g. 2.7.26.a8fad14')

const FileParamsSchema = z.object({ fileName: z.string().min(1).max(120) })

export type FirmwareRelease = {
    readonly build: string
    readonly version: string
    readonly commit: string
    readonly board: string
    readonly fileName: string
    readonly size: number
    readonly sha256: string
}

export type JoiningSettings = {
    readonly channel: { readonly name: string; readonly psk: string }
    readonly lora: { readonly region: 'US'; readonly modemPreset: 'LONG_FAST' }
}

type Loaded = {
    readonly mtimeMs: number
    readonly bytes: Buffer
    readonly release: FirmwareRelease
}

export function createJoiningService(deps: {
    readonly config: JoiningConfig
    readonly logger: Logger
}) {
    const { config, logger } = deps
    let cached: Loaded | undefined

    /** Reads and hashes the file once, again only when it is replaced on disk. */
    const load = (): Loaded => {
        const build = config.firmwareBuild
        if (build === undefined) throw notFound('Firmware release')
        const fileName = `firmware-${BOARD}-${build}.uf2`
        const filePath = path.join(config.firmwareDir, fileName)
        let stat: fs.Stats
        try {
            stat = fs.statSync(filePath)
        } catch {
            logger.warn({ fileName }, 'firmware file missing')
            throw notFound('Firmware release')
        }
        if (cached?.release.fileName === fileName && cached.mtimeMs === stat.mtimeMs) return cached
        const bytes = fs.readFileSync(filePath)
        const [version = '', commit = ''] = /^(.+)\.([\da-f]+)$/.exec(build)?.slice(1) ?? []
        cached = {
            mtimeMs: stat.mtimeMs,
            bytes,
            release: {
                build,
                version,
                commit,
                board: BOARD,
                fileName,
                size: bytes.length,
                sha256: createHash('sha256').update(bytes).digest('hex'),
            },
        }
        return cached
    }

    return {
        firmware(): FirmwareRelease {
            return load().release
        },

        /** Only the current build's own file; any other name does not exist. */
        firmwareFile(fileName: string): Buffer {
            const loaded = load()
            if (loaded.release.fileName !== fileName) throw notFound('Firmware file')
            return loaded.bytes
        },

        /** Logged by who asked, never with the key. */
        settings(viewerId: string): JoiningSettings {
            const key = config.channelKey
            if (
                key === undefined ||
                (key.length !== 16 && key.length !== 32) ||
                key.equals(DEFAULT_KEY)
            ) {
                throw new DomainError('unavailable', 'The private channel is not configured')
            }
            logger.info({ by: viewerId }, 'channel settings issued')
            return {
                channel: { name: config.channelName, psk: key.toString('base64') },
                lora: { region: 'US', modemPreset: 'LONG_FAST' },
            }
        },
    }
}

export type JoiningService = ReturnType<typeof createJoiningService>

export function joiningRoutes(service: JoiningService) {
    return new Hono<AppEnv>()
        .get('/v1/firmware', access('public'), (c) => {
            c.header('Cache-Control', 'no-cache')
            return c.json({ firmware: service.firmware() })
        })
        .get(
            '/v1/firmware/:fileName',
            access('public'),
            validate('param', FileParamsSchema),
            (c) => {
                const bytes = service.firmwareFile(c.req.valid('param').fileName)
                // The name carries the build, so a file never changes under its name.
                c.header('Cache-Control', 'public, max-age=31536000, immutable')
                c.header('Content-Type', 'application/octet-stream')
                return c.body(new Uint8Array(bytes))
            }
        )
        .get('/v1/me/joining', access('user'), (c) => {
            c.header('Cache-Control', 'no-store')
            return c.json(service.settings(requireViewer(c).id))
        })
}
