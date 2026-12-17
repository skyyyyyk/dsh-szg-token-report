/**
 * 客户端打包脚本 —— 用 esbuild 产出 `lib/client.js`。
 *
 * 产物契约逐条对齐 DSH 官方客户端预设（`packages/client/tsdown.client.ts`）：
 *
 *  1. 产物形态 = `window.__ModuleLoader__.load({ id, factory: (require) => { … } })`，
 *     工厂内的 `require` 即 dsh 客户端的模块表（见 `packages/client/web/src/platform.ts`）；
 *  2. `PLATFORM_MODULES` 里的说明符**保持 external**，由模块表提供（本插件运行时只用到
 *     `react/jsx-runtime`；其余是 `import type`，编译期即被抹掉）；
 *  3. 样式文件按全局表注入：把 CSS 文本嵌进工厂，执行时插入
 *     `<style data-plugin="<id>" data-plugin-css="<id>/<文件名>">`，同名只插一次。
 *
 * 与预设的**唯一**差异是不做 CSS 压缩（lightningcss 不在本环境可用）：
 * 换成原样内联，浏览器解析结果一致，代价只是产物大十几 KB。
 *
 * 用法：`node scripts/build-client.mjs`（在插件目录下执行）。
 *
 * @module dsh-szg-token-report/scripts/build-client
 */

import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件 id（模块表里的键，也是样式标签的前缀）。 */
const PLUGIN_ID = 'dsh-szg-token-report'

/** 客户端入口（源码，不经过 tsc 中间产物）。 */
const ENTRY = 'src/client/index.ts'

/** 产物路径。 */
const OUTFILE = 'lib/client.js'

/** dsh 客户端模块表里的说明符：必须保持 external，由宿主注入的 require 解析。 */
const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

/**
 * 生成「全局样式注入」模块。
 *
 * 与预设保持同一契约：相同 `data-plugin-css` 只插一次，
 * 因此客户端热更新重复执行工厂也不会叠加重复样式。
 * @param fileId - 样式文件的绝对路径。
 * @param css - 样式文本。
 * @returns 可被 esbuild 打包的 JS 源码。
 */
function styleInjectionModule(fileId, css) {
  const base = fileId.replace(/\\/g, '/').split('/').pop() ?? 'style.css'
  const tagId = `${PLUGIN_ID}/${base}`
  return [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(tagId)};`,
    'if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {',
    '  const tag = document.createElement("style");',
    `  tag.dataset.plugin = ${JSON.stringify(PLUGIN_ID)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
    'export {};',
  ].join('\n')
}

/**
 * 把 `.css` 导入换成样式注入模块。
 * @returns esbuild 插件。
 */
function globalCssPlugin() {
  return {
    name: 'szg-global-css',
    setup(build) {
      build.onResolve({ filter: /\.css$/ }, (args) => {
        const file = resolve(dirname(args.importer === '' ? join(process.cwd(), ENTRY) : args.importer), args.path)
        // Relative virtual path: the source map must not carry machine-specific absolute paths.
        return { path: `./${basename(file)}`, namespace: 'dsh-css', pluginData: { file } }
      })
      build.onLoad({ filter: /.*/, namespace: 'dsh-css' }, async (args) => {
        if (args.pluginData.file.endsWith('.module.css')) {
          // 模块化 CSS 需要导出类名映射（lightningcss 的活儿）；本插件未使用，直接报错而不是静默降级。
          return { errors: [{ text: `${args.pluginData.file}：本打包脚本不支持 CSS Modules（未使用 lightningcss）` }] }
        }
        const css = await readFile(args.pluginData.file, 'utf8')
        return { contents: styleInjectionModule(args.pluginData.file, css), loader: 'js', resolveDir: dirname(args.pluginData.file) }
      })
    },
  }
}

/**
 * 打包客户端半边。
 * @returns 无。
 */
async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const esbuild = process.env.SZG_ESBUILD === undefined
    ? await import('esbuild')
    : await import(process.env.SZG_ESBUILD)
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [ENTRY],
    outfile: OUTFILE,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome120',
    jsx: 'automatic',
    external: PLATFORM_MODULES,
    sourcemap: 'linked',
    logLevel: 'warning',
    plugins: [globalCssPlugin()],
    // 工厂外壳：模块表按此形态取出本插件的 exports（apply/name 等）。
    banner: {
      js: `window.__ModuleLoader__.load({\n\tid: ${JSON.stringify(PLUGIN_ID)},\n\tfactory: (require) => {\n\t\tvar module = { exports: {} };\n\t\tvar exports = module.exports;\n\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });`,
    },
    footer: { js: '\t\treturn module.exports;\n\t}\n});' },
  })
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(error.text)
    process.exitCode = 1
    return
  }
  const written = await stat(join(root, OUTFILE))
  console.log(`已生成 ${OUTFILE}（${written.size} 字节）`)
}

await main()
