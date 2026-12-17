// Native roles retain Electron's platform-specific accelerators.
export const desktopMenu = [
  { label: '文件', submenu: [
    { role: 'close', label: '关闭窗口' },
    { role: 'quit', label: '退出' },
  ] },
  { label: '编辑', submenu: [
    { role: 'undo', label: '撤销' },
    { role: 'redo', label: '重做' },
    { role: 'cut', label: '剪切' },
    { role: 'copy', label: '复制' },
    { role: 'paste', label: '粘贴' },
    { role: 'delete', label: '删除' },
    { role: 'selectAll', label: '全选' },
  ] },
  { label: '视图', submenu: [
    { role: 'reload', label: '重新加载' },
    { role: 'forceReload', label: '强制重新加载' },
    { role: 'toggleDevTools', label: '切换开发者工具' },
    { role: 'resetZoom', label: '实际大小' },
    { role: 'zoomIn', label: '放大' },
    { role: 'zoomOut', label: '缩小' },
    { role: 'togglefullscreen', label: '切换全屏' },
  ] },
  { label: '窗口', submenu: [
    { role: 'minimize', label: '最小化' },
    { role: 'zoom', label: '缩放' },
  ] },
] satisfies Electron.MenuItemConstructorOptions[]
