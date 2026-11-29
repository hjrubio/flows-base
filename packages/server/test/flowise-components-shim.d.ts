declare module 'flowise-components' {
    export interface ICommonObject {
        [key: string]: any
    }
    export interface IAction {
        [key: string]: any
    }
    export interface IFileUpload {
        [key: string]: any
    }
    export interface INode {
        [key: string]: any
    }
    export interface INodeData {
        [key: string]: any
    }
    export interface INodeParams {
        [key: string]: any
    }
    export interface IServerSideEventStreamer {
        [key: string]: any
    }
    export interface IDatabaseEntity {
        [key: string]: any
    }
    export interface IMessage {
        [key: string]: any
    }
    export interface FlowiseMemory {
        [key: string]: any
    }
    export function removeFolderFromStorage(...args: any[]): any
    export function removeFilesFromStorage(...args: any[]): any
    export function addArrayFilesToStorage(...args: any[]): any
    export function addSingleFileToStorage(...args: any[]): any
    export function addBase64FilesToStorage(...args: any[]): any
    export function getFileFromStorage(...args: any[]): any
    export function getFileFromUpload(...args: any[]): any
    export function removeSpecificFileFromStorage(...args: any[]): any
    export function removeSpecificFileFromUpload(...args: any[]): any
    export function mapExtToInputField(...args: any[]): any
    export function mapMimeTypeToInputField(...args: any[]): any
    export function streamStorageFile(...args: any[]): any
    export function getStoragePath(...args: any[]): any
    export function webCrawl(...args: any[]): any
    export function xmlScrape(...args: any[]): any
    export function getVersion(...args: any[]): any
    export function convertChatHistoryToText(...args: any[]): any
    export function getInputVariables(...args: any[]): any
    export function handleEscapeCharacters(...args: any[]): any
    export function getEncryptionKeyPath(...args: any[]): any
    export function getS3Config(...args: any[]): any
    export function getCredentialData(...args: any[]): any
    export function getCredentialParam(...args: any[]): any
}
