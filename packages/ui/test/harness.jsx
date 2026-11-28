import { createRoot } from 'react-dom/client'
import { useMemo } from 'react'
import { BrowserRouter } from 'react-router-dom'
import { Provider } from 'react-redux'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { SnackbarProvider } from 'notistack'

import { store } from '@/store'
import ConfirmContextProvider from '@/store/context/ConfirmContextProvider'
import Chatflows from '@/views/chatflows'
import Agentflows from '@/views/agentflows'
import ChatbotFull from '@/views/chatbot'
import ViewMessagesDialog from '@/ui-component/dialog/ViewMessagesDialog'
import { ChatMessage } from '@/views/chatmessage/ChatMessage'

const theme = createTheme({
    palette: {
        asyncSelect: { main: '#fafafa' },
        timeMessage: { main: '#eeeeee' }
    }
})
const mode = new URLSearchParams(window.location.search).get('mode')

const Screen = () => {
    const dialogProps = useMemo(() => ({ title: 'View Messages', chatflow: { id: 'flow-1' } }), [])
    if (mode === 'chatflows') return <Chatflows />
    if (mode === 'agentflows') return <Agentflows />
    if (mode === 'chatbot') return <ChatbotFull />
    if (mode === 'messages') {
        return <ViewMessagesDialog show={true} dialogProps={dialogProps} onCancel={() => {}} />
    }
    if (mode === 'canvas') {
        return <ChatMessage open={true} chatflowid='flow-1' isDialog={false} />
    }
    return null
}

createRoot(document.getElementById('root')).render(
    <Provider store={store}>
        <ConfirmContextProvider>
            <SnackbarProvider>
                <ThemeProvider theme={theme}>
                    <BrowserRouter>
                        <Screen />
                    </BrowserRouter>
                </ThemeProvider>
            </SnackbarProvider>
        </ConfirmContextProvider>
    </Provider>
)
