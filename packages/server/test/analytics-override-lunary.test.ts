import test from 'node:test'
import {
    PLACEHOLDER_LUNARY_APP_ID,
    TRACE_ANSWER,
    TRACE_PROMPT,
    TRACE_QUESTION,
    expectStoredCredentialNotRedirected,
    usePlaceholderEncryptionKey
} from './analyticsOverrideHarness'

usePlaceholderEncryptionKey()

const credential = {
    lunaryAppId: PLACEHOLDER_LUNARY_APP_ID
}
const markers = [PLACEHOLDER_LUNARY_APP_ID, TRACE_QUESTION, TRACE_PROMPT, TRACE_ANSWER]

test('public prediction keeps Lunary traces on the saved credential host when analytics is not allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'lunary',
        credentialId: 'cred-lunary',
        credential,
        savedEndpointKey: 'lunaryEndpoint',
        markers
    })
})

test('public prediction keeps Lunary traces on the saved credential host when analytics is allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'lunary',
        credentialId: 'cred-lunary',
        credential,
        savedEndpointKey: 'lunaryEndpoint',
        markers,
        allowAnalyticsParameter: true
    })
})
