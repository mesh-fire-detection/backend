import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createHarness } from '#tests/support/harness'

const BUILD = '2.7.26.a8fad14'
const FILE = `firmware-rak4631-${BUILD}.uf2`
const KEY = randomBytes(32)

const statusOf = (response: Response): number => response.status

const dirs: string[] = []
afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function firmwareDir(bytes: Buffer): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfd-firmware-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, FILE), bytes)
    return dir
}

describe('GET /v1/firmware', () => {
    it('describes the published build without a session', async () => {
        const bytes = randomBytes(4096)
        const h = createHarness({
            joining: { firmwareDir: firmwareDir(bytes), firmwareBuild: BUILD },
        })

        const response = await h.request('/v1/firmware')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            firmware: {
                build: BUILD,
                version: '2.7.26',
                commit: 'a8fad14',
                board: 'rak4631',
                fileName: FILE,
                size: bytes.length,
                sha256: createHash('sha256').update(bytes).digest('hex'),
            },
        })
    })

    it('serves that build’s file and no other', async () => {
        const bytes = randomBytes(2048)
        const h = createHarness({
            joining: { firmwareDir: firmwareDir(bytes), firmwareBuild: BUILD },
        })

        const file = await h.request(`/v1/firmware/${FILE}`)
        expect(file.status).toBe(200)
        expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true)

        expect(statusOf(await h.request('/v1/firmware/firmware-rak4631-2.7.26.7d798c3.uf2'))).toBe(
            404
        )
        expect(statusOf(await h.request('/v1/firmware/..%2F..%2Fetc%2Fpasswd'))).toBe(404)
    })

    it('is 404 when no build is published or its file is missing', async () => {
        expect(statusOf(await createHarness().request('/v1/firmware'))).toBe(404)

        const h = createHarness({
            joining: { firmwareDir: firmwareDir(randomBytes(16)), firmwareBuild: '2.7.26.0000000' },
        })
        expect(statusOf(await h.request('/v1/firmware'))).toBe(404)
    })
})

describe('GET /v1/me/joining', () => {
    it('gives a member the private channel and radio settings', async () => {
        const h = createHarness({ joining: { channelKey: KEY } })
        const { cookie } = await h.signInAs('user')

        const response = await h.request('/v1/me/joining', { cookie })

        expect(response.status).toBe(200)
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        expect(await response.json()).toEqual({
            channel: { name: 'MFD', psk: KEY.toString('base64') },
            lora: { region: 'US', modemPreset: 'LONG_FAST' },
        })
    })

    it('refuses anyone signed out', async () => {
        const h = createHarness({ joining: { channelKey: KEY } })

        expect(statusOf(await h.request('/v1/me/joining'))).toBe(401)
    })

    it('never hands out a missing or public key, nor logs the key', async () => {
        const unset = createHarness()
        const member = await unset.signInAs('user')
        expect(statusOf(await unset.request('/v1/me/joining', { cookie: member.cookie }))).toBe(503)

        const publicKey = createHarness({
            joining: { channelKey: Buffer.from('1PG7OiApB1nwvP+rz05pAQ==', 'base64') },
        })
        const other = await publicKey.signInAs('user')
        expect(statusOf(await publicKey.request('/v1/me/joining', { cookie: other.cookie }))).toBe(
            503
        )

        const h = createHarness({ joining: { channelKey: KEY } })
        const { cookie } = await h.signInAs('user')
        await h.request('/v1/me/joining', { cookie })
        expect(h.logs()).not.toContain(KEY.toString('base64'))
    })
})
