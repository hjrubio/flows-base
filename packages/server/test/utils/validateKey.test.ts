import { Request } from 'express'
import { ChatFlow } from '../../src/database/entities/ChatFlow'
import { validateChatflowAPIKey } from '../../src/utils/validateKey'
import { compareKeys, getAPIKeys } from '../../src/utils/apiKey'

jest.mock('../../src/utils/apiKey')

const basicAuthHeader = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`

describe('validateChatflowAPIKey', () => {
    let req: Partial<Request>
    let chatflow: ChatFlow

    beforeEach(() => {
        req = {
            headers: {}
        }
        chatflow = {
            apikeyid: null
        } as ChatFlow
        process.env.FLOWISE_USERNAME = 'placeholder-user'
        process.env.FLOWISE_PASSWORD = 'placeholder-password'
        ;(getAPIKeys as jest.Mock).mockResolvedValue([])
        ;(compareKeys as jest.Mock).mockImplementation((expected, supplied) => expected === supplied)
    })

    afterEach(() => {
        delete process.env.FLOWISE_USERNAME
        delete process.env.FLOWISE_PASSWORD
    })

    it('should return true if chatflow.apikeyid is not set and the chatflow is public', async () => {
        chatflow.isPublic = true
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(true)
    })

    it('should return false if chatflow.apikeyid is not set and the chatflow is private', async () => {
        chatflow.isPublic = false
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(false)
    })

    it('should return false if chatflow.apikeyid is not set and isPublic was never set', async () => {
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(false)
    })

    it('should return true for a private chatflow when the admin credentials are supplied', async () => {
        chatflow.isPublic = false
        req.headers['authorization'] = basicAuthHeader('placeholder-user', 'placeholder-password')
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(true)
    })

    it('should return false for a private chatflow when the admin credentials are wrong', async () => {
        chatflow.isPublic = false
        req.headers['authorization'] = basicAuthHeader('placeholder-user', 'wrong-password')
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(false)
    })

    it('should return true for a private chatflow when a valid API key is supplied', async () => {
        chatflow.isPublic = false
        req.headers['authorization'] = 'Bearer placeholder-key'
        ;(getAPIKeys as jest.Mock).mockResolvedValue([{ id: 'key-id', apiKey: 'placeholder-key', apiSecret: 'placeholder-key' }])
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(true)
    })

    it('should return false if chatflow.apikeyid is set but authorization header is missing', async () => {
        chatflow.apikeyid = 'some-api-key-id'
        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(false)
    })

    it('should return false if supplied key does not match the expected key', async () => {
        chatflow.apikeyid = 'some-api-key-id'
        req.headers['authorization'] = 'Bearer invalid-key'
        ;(getAPIKeys as jest.Mock).mockResolvedValue([{ id: 'some-api-key-id', apiSecret: 'expected-secret-key' }])

        const result = await validateChatflowAPIKey(req as Request, chatflow)
        expect(result).toBe(false)
    })
})
