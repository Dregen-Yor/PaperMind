import { createDesktopOpenQueue } from './desktopOpen'
import { desktopMenu } from './desktopMenu'
import { app, dialog, Menu, BrowserWindow, nativeImage, protocol, screen, shell } from 'electron'
import { join } from 'path'
import { kbApi, initDb, getDocumentRepository, getDocumentsRoot } from './db'
import { registerIpc } from './ipc'
import { configureIdentity, getIconPath } from './branding'
import { registerPreviewWindow, unregisterPreviewWindow } from './webPreview'
import { serveDocumentRequest } from './documentProtocol'

configureIdentity(app, process.platform)

// Fix GPU crash on Linux (Intel GBM/Wayland ENOMEM)
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('disable-software-rasterizer')

const getRuntimeIconPath = () => getIconPath({
  platform: process.platform,
  isPackaged: app.isPackaged,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
})

let mainWindow: BrowserWindow | null = null

const createWindow = () => {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize
  const win = new BrowserWindow({
    resizable: true,
    minWidth: Math.min(320, width),
    minHeight: Math.min(300, height),
    width: Math.min(Math.floor(width * 0.92), process.platform === 'linux' ? 1080 : 1200),
    height: Math.min(Math.floor(height * 0.92), process.platform === 'linux' ? 720 : 800),
    icon: process.platform === 'darwin' ? undefined : getRuntimeIconPath(),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  mainWindow = win
  win.on('closed', () => {
    unregisterPreviewWindow(win)
    mainWindow = null
  })
  registerPreviewWindow(win)

  const openExternalUrl = (url: string) => {
    try {
      const protocol = new URL(url).protocol
      if (protocol === 'http:' || protocol === 'https:') void shell.openExternal(url)
    } catch { /* Ignore malformed URLs. */ }
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url)
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return
    event.preventDefault()
    openExternalUrl(url)
  })

  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(join(__dirname, '../dist/index.html'))
  }
}

// File transaction recovery must only run in the process that owns the database.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  protocol.registerSchemesAsPrivileged([{
    scheme: 'papermind-document',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  }])
  const desktopFiles = createDesktopOpenQueue()
  const handlesFiles = app.isPackaged && (process.platform === 'linux' || process.platform === 'win32')
  if (handlesFiles) desktopFiles.enqueue(process.argv)
  app.on('second-instance', (_event, argv) => {
    if (handlesFiles) desktopFiles.enqueue(argv ?? [])
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(() => {
    if (process.platform === 'darwin' && !app.isPackaged) {
      const iconPath = getRuntimeIconPath()
      const icon = nativeImage.createFromPath(iconPath)
      if (icon.isEmpty()) {
        console.warn('[branding] Unable to load icon:', iconPath)
      } else {
        app.dock?.setIcon(icon)
      }
    }

    if (process.platform !== 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate(desktopMenu))
    initDb()
    protocol.handle('papermind-document', request => serveDocumentRequest(request, getDocumentRepository(), getDocumentsRoot()))
    const importSelected = registerIpc()
    createWindow()
    const win = mainWindow
    if (handlesFiles && win) {
      win.webContents.once('did-finish-load', () => {
        desktopFiles.connect(async path => {
          const bases = kbApi.list()
          if (!bases.length) {
            dialog.showErrorBox('无法导入', '请先创建知识库。')
            return null
          }
          let offset = 0
          while (!win.isDestroyed()) {
            const page = bases.slice(offset, offset + 3)
            const buttons = page.map(base => base.name.replaceAll('&', '&&'))
            if (bases.length > 3) buttons.push(offset + 3 < bases.length ? '下一组 ›' : '回到第一组')
            buttons.push('取消')
            const { response } = await dialog.showMessageBox(win, {
              type: 'question', message: '选择知识库，导入并打开文档',
              detail: path, buttons, defaultId: 0, cancelId: buttons.length - 1,
            })
            if (win.isDestroyed() || response < 0 || response >= buttons.length - 1) return null
            if (page[response]) return page[response].id
            offset = offset + 3 < bases.length ? offset + 3 : 0
          }
          return null
        }, async (path, kb) => {
          try {
            const [result] = await importSelected([path], kb)
            if (win.isDestroyed()) return
            if (!result.success) {
              dialog.showErrorBox('无法打开文档', result.error.message)
              return
            }
            win.webContents.send('document:opened', result.document.id)
          } catch { dialog.showErrorBox('无法打开文档', '请检查文件和目标知识库后重试。') }
        })
      })
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}
