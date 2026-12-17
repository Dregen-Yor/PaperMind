import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vite'
import { desktopPackageErrors } from './scripts/lib/desktop-package.cjs'
import type { Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import electron from 'vite-plugin-electron'
import renderer from 'vite-plugin-electron-renderer'
import { resolve } from 'path'
import { copyFileSync, mkdirSync, readFileSync } from 'fs'

// dev.mjs 只在 macOS 注入品牌启动器（品牌副本里可执行文件的 file URL）。
// 其他平台返回 undefined，即让 vite-plugin-electron 使用默认的 electron 包。
function brandedLauncher() {
  return process.platform === 'darwin' ? process.env.PAPERMIND_ELECTRON_LAUNCHER : undefined
}

// vite-plugin-electron 在 serve 期间把 Electron 子进程挂在 process.electronApp 上
// （见其 electron-env.d.ts）；tsconfig 未覆盖本文件，这里就地取窄类型。
function electronAppRunning() {
  return Boolean((process as { electronApp?: unknown }).electronApp)
}

// Copy pdfjs worker to public/ so it's served statically (offline-safe)
try {
  mkdirSync(resolve(__dirname, 'public'), { recursive: true })
  copyFileSync(
    resolve(__dirname, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs'),
    resolve(__dirname, 'public/pdf.worker.min.mjs'),
  )
} catch { /* ignore if already exists */ }

function desktopModules(): Plugin {
  return {
    name: 'desktop-modules',
    apply: 'build',
    generateBundle(_, bundle) {
      const modules = Object.values(bundle).flatMap(chunk => chunk.type === 'chunk'
        ? Object.keys(chunk.modules).filter(id => chunk.modules[id].renderedLength > 0) : [])
      const errors = desktopPackageErrors(modules)
      if (errors.length) this.error('桌面应用引入评测代码：' + errors.join(', '))
    },
  }
}

function buildLabel() {
  const { version } = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'))
  let revision = ''
  try {
    revision = execFileSync('git', ['describe', '--always', '--dirty', '--exclude=*'], { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch { /* Source archives have no Git checkout. */ }
  return `PaperMind ${version} · 构建 ${new Date().toISOString()} ${revision}`.trim()
}

export default defineConfig({
  // Local public/ can contain old inference runtimes. Emit only desktop assets.
  build: { copyPublicDir: false },
  define: { 'import.meta.env.VITE_BUILD_LABEL': JSON.stringify(buildLabel()), __PAPERMIND_DESKTOP__: !process.env.VITEST },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['src/tests/setup.ts'],
    exclude: ['**/node_modules/**', 'dist', 'dist-electron', 'release', 'electron/**', 'scripts/tests/**', 'bench/results/**', '**/.worktrees/**'],
  },
  plugins: [
    vue(),
    {
      name: 'desktop-public-assets',
      apply: 'build',
      buildStart() {
        for (const fileName of ['pdf.worker.min.mjs', 'papermind-favicon.svg']) {
          this.emitFile({ type: 'asset', fileName, source: readFileSync(resolve(__dirname, 'public', fileName)) })
        }
      },
    },
    desktopModules(),
    electron([
      {
        entry: 'electron/main.ts',
        onstart(options) {
          const launcher = brandedLauncher()
          return launcher
            ? options.startup(undefined, undefined, launcher)
            : options.startup()
        },
        vite: {
          plugins: [desktopModules(), {
            name: 'pdf-preflight',
            buildStart() {
              for (const path of ['electron/pdfInspectorWorker.mjs', 'node_modules/pdfjs-dist/build/pdf.min.mjs',
                'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs']) {
                this.emitFile({ type: 'asset', fileName: path.split('/').pop(), source: readFileSync(resolve(__dirname, path)) })
              }
            },
          }],
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              // native module: keep external, loaded from node_modules at runtime
              external: ['better-sqlite3', 'sharp'],
            },
          },
        },
      },
      {
        entry: 'electron/preload.ts',
        onstart(options) {
          // 插件只对最后完成构建的那个入口调用 onstart：首个 dev 周期若 preload 后完成，
          // 旧的裸 reload() 会在没有运行实例时回落到未品牌化的 electron 包。
          const launcher = brandedLauncher()
          if (launcher && !electronAppRunning()) {
            return options.startup(undefined, undefined, launcher)
          }
          options.reload()
        },
        vite: {
          plugins: [desktopModules()],
          build: {
            outDir: 'dist-electron',
          },
        },
      },
    ]),
    // Vitest 下跳过 renderer()：它会把 node:fs 等内建模块重写为 CJS shim
    // （.vite-electron-renderer/fs.mjs 里含 require），与 bench/ 的 ESM 测试
    // （直接使用 node:fs / node:crypto）冲突，会报 require is not defined。
    ...(process.env.VITEST ? [] : [renderer()]),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
})
