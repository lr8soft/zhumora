import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'
import { existsSync, mkdirSync } from 'fs'

// Playwright 浏览器路径：优先使用项目内 .local-browsers
const localBrowsers = resolve(__dirname, 'node_modules/playwright-core/.local-browsers')
if (existsSync(localBrowsers)) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = localBrowsers
}

// esbuild 会把待转译的 chunk 写进 os.tmpdir()，再让 Go 子进程读取并删除。Windows 上杀软会短暂
// 锁住刚写入的用户 Temp 文件，删除得到 "remove ...: Access is denied"，renderer 打包随之失败。
// 构建期临时目录改到项目内（.temp 已在 .gitignore），避开用户 Temp 上的文件锁。
const buildTemp = resolve(__dirname, '.temp/esbuild')
mkdirSync(buildTemp, { recursive: true })
process.env.TMP = buildTemp
process.env.TEMP = buildTemp
process.env.TMPDIR = buildTemp

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          terminatorWorker: resolve(__dirname, 'src/main/desktop/terminatorWorker.ts')
        },
        output: { entryFileNames: '[name].js' },
        external: ['@mediar-ai/terminator', '@mediar-ai/terminator-win32-x64-msvc']
      }
    }
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          avatar: resolve(__dirname, 'src/preload/avatar.ts')
        },
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          avatar: resolve(__dirname, 'src/renderer/avatar.html')
        }
      }
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@renderer': resolve(__dirname, 'src/renderer/src')
      }
    },
    plugins: [react()]
  }
})
