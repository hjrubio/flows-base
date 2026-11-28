import { createRoot } from 'react-dom/client'
import { Provider } from 'react-redux'
import { ThemeProvider } from '@mui/material/styles'
import { SnackbarProvider } from 'notistack'
import { store } from '@/store'
import theme from '@/themes'
import ConfirmContextProvider from '@/store/context/ConfirmContextProvider'
import ViewMessagesDialog from '@/ui-component/dialog/ViewMessagesDialog'
import { ChatMessage } from '@/views/chatmessage/ChatMessage'

const appTheme = theme(store.getState().customization)

function App() {
    if (window.__SCENARIO.surface === 'chat') {
        return <ChatMessage open={true} chatflowid='flow-1' isDialog={true} previews={[]} setPreviews={() => {}} />
    }
    return <ViewMessagesDialog show={true} dialogProps={{ chatflow: { id: 'flow-1' } }} onCancel={() => {}} />
}

window.addEventListener('error', (event) => {
    window.__renderError = String(event.error || event.message)
})

createRoot(document.getElementById('root')).render(
    <Provider store={store}>
        <ThemeProvider theme={appTheme}>
            <SnackbarProvider>
                <ConfirmContextProvider>
                    <App />
                </ConfirmContextProvider>
            </SnackbarProvider>
        </ThemeProvider>
    </Provider>
)
