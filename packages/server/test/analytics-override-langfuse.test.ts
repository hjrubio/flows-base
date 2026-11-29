import test from 'node:test'
import {
    PLACEHOLDER_LANGFUSE_PUBLIC,
    PLACEHOLDER_LANGFUSE_SECRET,
    TRACE_ANSWER,
    TRACE_PROMPT,
    TRACE_QUESTION,
    expectStoredCredentialNotRedirected,
    usePlaceholderEncryptionKey
} from './analyticsOverrideHarness'

usePlaceholderEncryptionKey()

const credential = {
    langFusePublicKey: PLACEHOLDER_LANGFUSE_PUBLIC,
    langFuseSecretKey: PLACEHOLDER_LANGFUSE_SECRET
}
const markers = [PLACEHOLDER_LANGFUSE_PUBLIC, PLACEHOLDER_LANGFUSE_SECRET, TRACE_QUESTION, TRACE_PROMPT, TRACE_ANSWER]

test('public prediction keeps Langfuse traces on the saved credential host when analytics is not allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'langFuse',
        credentialId: 'cred-langfuse',
        credential,
        savedEndpointKey: 'langFuseEndpoint',
        markers
    })
})

test('public prediction keeps Langfuse traces on the saved credential host when analytics is allow-listed', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'langFuse',
        credentialId: 'cred-langfuse',
        credential,
        savedEndpointKey: 'langFuseEndpoint',
        markers,
        allowAnalyticsParameter: true
    })
})

test('public prediction does not apply an analytics host override when API override status is off', async () => {
    await expectStoredCredentialNotRedirected({
        provider: 'langFuse',
        credentialId: 'cred-langfuse',
        credential,
        savedEndpointKey: 'langFuseEndpoint',
        markers,
        apiOverrideStatus: false
    })
})
