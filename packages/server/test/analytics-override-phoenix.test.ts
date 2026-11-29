import test from 'node:test'
import {
    PLACEHOLDER_PHOENIX_API_KEY,
    TRACE_ANSWER,
    TRACE_PROMPT,
    TRACE_QUESTION,
    expectStoredCredentialNotRedirected,
    usePlaceholderEncryptionKey
} from './analyticsOverrideHarness'

usePlaceholderEncryptionKey()

const credential = {
    phoenixApiKey: PLACEHOLDER_PHOENIX_API_KEY
}
const markers = [PLACEHOLDER_PHOENIX_API_KEY, TRACE_QUESTION, TRACE_PROMPT, TRACE_ANSWER]

test('public prediction keeps Phoenix traces on the saved credential host when analytics is not allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'phoenix',
        credentialId: 'cred-phoenix',
        credential,
        savedEndpointKey: 'phoenixEndpoint',
        markers
    })
})

test('public prediction keeps Phoenix traces on the saved credential host when analytics is allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'phoenix',
        credentialId: 'cred-phoenix',
        credential,
        savedEndpointKey: 'phoenixEndpoint',
        markers,
        allowAnalyticsParameter: true
    })
})
