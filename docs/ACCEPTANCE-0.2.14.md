# 验收记录 · huoqu 0.2.14

日期：2026-11-29。本记录只写本次**实测**结果；未跑的部分在第 4 节逐条列出，不并入通过。
本记录随 `v0.2.14` 一并提交。

## 1. 版本与改动范围

| 项目 | 值 |
| --- | --- |
| 插件版本 | `0.2.14`（`package.json` 唯一来源；`HUOQU_VERSION` 由此派生） |
| 产品代码 | `lib/capture.js`：内置采集的 loopback 目标携带精确 `localOrigin` |
| 契约文档 | `docs/API.md` §5 补 Desktop BrowserHost 的精确 origin 要求 |
| 测试 | `test/capture.test.mjs` 增加 loopback / 公网两条 `capture_start` 报文断言 |
| 版本递增 | 0.2.13 → 0.2.14（`package.json`、`package-lock.json`、双语 README） |

## 2. 环境

| 项目 | 实测值 |
| --- | --- |
| 机器 / 系统 | macOS 27.0.1（Darwin 27），arm64 |
| Node.js | v26.13.1 |
| 依赖 | `playwright-core@1.58.2`（唯一运行时依赖） |

## 3. 实测验证

```sh
cd "$DSH_HOME/plugins/huoqu"
for file in lib/*.js; do node --check "$file" || exit 1; done
node --test test/*.test.mjs
```

| 套件 | tests | pass | fail | skipped | exit |
| --- | ---: | ---: | ---: | ---: | ---: |
| 默认（无浏览器 opt-in） | 225 | 215 | 0 | 10 | 0 |

被跳过的 10 项是需要真实浏览器的 opt-in 用例，不计入通过。

## 4. 未验证（不算通过）

1. **真实 Desktop BrowserHost 往返**：未在重建后的宿主里跑内置采集。宿主侧本轮改了 `capture_start` 的精确 origin 校验，需要重建/重启 DSH 后才能做端到端核对；本记录只有单元测试与源码证据。
2. **浏览器 opt-in 套件**（`HUOQU_BROWSER_TESTS=1`）与官方 ASAR 契约套件：本版未跑。
3. **侧栏加载验收**：未 ⌘Q 重开核对 `GET version` / 工具 schema / `pluginVersion`；重启后应显示 `0.2.14`。
4. **Chrome 身份采集**：未运行，需配套插件与扩展。
