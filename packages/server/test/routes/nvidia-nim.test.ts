import http from 'http'
import { AddressInfo } from 'net'
import axios from 'axios'

const mockNim = {
    preload: jest.fn().mockResolvedValue(undefined),
    downloadInstaller: jest.fn().mockResolvedValue(undefined),
    pullImage: jest.fn().mockResolvedValue(undefined),
    startContainer: jest.fn().mockResolvedValue(undefined),
    userImageLibrary: jest.fn().mockResolvedValue([])
}

jest.mock('nim-container-manager', () => ({ NimContainerManager: mockNim }))
jest.mock('../../src/DataSource', () => ({ getDataSource: jest.fn(() => ({})) }))

const TEST_USERNAME = 'test-user'
const TEST_PASSWORD = 'test-password-placeholder'
const SUPPORTED_IMAGE_TAG = 'meta/llama-3.1-8b-instruct-rtx:latest'

const routes: Array<{ method: 'GET' | 'POST'; path: string }> = [
    { method: 'GET', path: '/api/v1/nvidia-nim/preload' },
    { method: 'GET', path: '/api/v1/nvidia-nim/get-token' },
    { method: 'GET', path: '/api/v1/nvidia-nim/download-installer' },
    { method: 'POST', path: '/api/v1/nvidia-nim/pull-image' },
    { method: 'POST', path: '/api/v1/nvidia-nim/start-container' },
    { method: 'POST', path: '/api/v1/nvidia-nim/get-image' },
    { method: 'POST', path: '/api/v1/nvidia-nim/get-container' }
]

const internalAuthHeaders = {
    'x-request-from': 'internal',
    Authorization: `Basic ${Buffer.from(`${TEST_USERNAME}:${TEST_PASSWORD}`).toString('base64')}`
}

describe('/api/v1/nvidia-nim authentication', () => {
    let server: http.Server
    let baseUrl: string
    let tokenRequest: jest.SpyInstance

    const send = (method: string, path: string, headers: Record<string, string> = {}, body?: any) =>
        fetch(`${baseUrl}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', ...headers },
            body: method === 'GET' ? undefined : JSON.stringify(body ?? { imageTag: SUPPORTED_IMAGE_TAG, apiKey: 'placeholder' })
        })

    const expectNimUntouched = () => {
        for (const fn of Object.values(mockNim)) expect(fn).not.toHaveBeenCalled()
        expect(tokenRequest).not.toHaveBeenCalled()
    }

    beforeAll(async () => {
        process.env.FLOWISE_USERNAME = TEST_USERNAME
        process.env.FLOWISE_PASSWORD = TEST_PASSWORD
        tokenRequest = jest.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'placeholder' } })

        const { App } = require('../../src')
        const serverApp = new App()
        await serverApp.config()
        server = http.createServer(serverApp.app)
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve))
        delete process.env.FLOWISE_USERNAME
        delete process.env.FLOWISE_PASSWORD
    })

    beforeEach(() => {
        jest.clearAllMocks()
    })

    it.each(routes)('rejects unauthenticated $method $path', async ({ method, path }) => {
        const res = await send(method, path)
        expect(res.status).toBe(401)
        expectNimUntouched()
    })

    it.each(routes)('rejects $method $path with the internal header but no credentials', async ({ method, path }) => {
        const res = await send(method, path, { 'x-request-from': 'internal' })
        expect(res.status).toBe(401)
        expectNimUntouched()
    })

    it('allows an authenticated request to pull a supported image', async () => {
        const res = await send('POST', '/api/v1/nvidia-nim/pull-image', internalAuthHeaders)
        expect(res.status).toBe(200)
        expect(mockNim.pullImage).toHaveBeenCalledWith(SUPPORTED_IMAGE_TAG, 'placeholder')
    })

    it('allows an authenticated request to start a supported image', async () => {
        const res = await send('POST', '/api/v1/nvidia-nim/start-container', internalAuthHeaders)
        expect(res.status).toBe(200)
        expect(mockNim.startContainer).toHaveBeenCalledWith(SUPPORTED_IMAGE_TAG, 'placeholder')
    })

    it.each(['/api/v1/nvidia-nim/pull-image', '/api/v1/nvidia-nim/start-container'])(
        'rejects an authenticated request to %s with an unsupported image tag',
        async (path) => {
            for (const imageTag of ['attacker/image:latest', 'nvcr.io/nim.example.com/image', undefined, ['x']]) {
                const res = await send('POST', path, internalAuthHeaders, { imageTag, apiKey: 'placeholder' })
                expect(res.status).toBe(400)
            }
            expectNimUntouched()
        }
    )
})
