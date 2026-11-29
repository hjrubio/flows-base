import test from 'node:test'
import {
    PLACEHOLDER_ARIZE_API_KEY,
    PLACEHOLDER_ARIZE_SPACE_ID,
    TRACE_ANSWER,
    TRACE_PROMPT,
    TRACE_QUESTION,
    expectStoredCredentialNotRedirected,
    listenHttp2,
    usePlaceholderEncryptionKey
} from './analyticsOverrideHarness'

usePlaceholderEncryptionKey()

const credential = {
    arizeApiKey: PLACEHOLDER_ARIZE_API_KEY,
    arizeSpaceId: PLACEHOLDER_ARIZE_SPACE_ID
}
const markers = [PLACEHOLDER_ARIZE_API_KEY, TRACE_QUESTION, TRACE_PROMPT, TRACE_ANSWER]

test('public prediction keeps Arize traces on the saved credential host when analytics is not allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'arize',
        credentialId: 'cred-arize',
        credential,
        savedEndpointKey: 'arizeEndpoint',
        markers,
        listen: listenHttp2
    })
})

test('public prediction keeps Arize traces on the saved credential host when analytics is allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'arize',
        credentialId: 'cred-arize',
        credential,
        savedEndpointKey: 'arizeEndpoint',
        markers,
        listen: listenHttp2,
        allowAnalyticsParameter: true
    })
})
