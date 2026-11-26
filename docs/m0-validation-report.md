# PromptLoom · M0 技术验证报告

- **分支**：`feat/m0-tech-validation`
- **日期**：2026-11-26
- **技术栈实测版本**：Vite `6.4.6` · React `19.3.1` · TypeScript `5.9.3 (Strict)` · Tailwind CSS `4.3.5` · CodeMirror 6 (`@codemirror/view 6.44.1` / `@codemirror/merge 6.13.0` / `@codemirror/autocomplete 6.20.4`) · Dexie `4.4.7` · Zod `3.25.76` · `@octokit/core 6.1.6` · Vitest `3.2.7`
- **生产构建体积（未拆包）**：`dist/assets/index-*.js` **`184.95 kB (gzip)`** + CSS `3.75 kB (gzip)`，远低于 M5 指标（`≤ 350 kB gzip`）。

---

## 一、6 项核心前提验证结果总表

| 编号 | 验证项 | 验证状态 | 实测数据 / 核心结论 |
| :--- | :--- | :--- | :--- |
| **M0-1** | GitHub API 浏览器直连 CORS | **公开端点实测通过；鉴权到期头待私有库实测** | 浏览器直连 `https://api.github.com/repos/octocat/Hello-World` 返回 **HTTP 200**，直接可读 `etag`、`x-ratelimit-limit`、`x-ratelimit-remaining` 等 **12 个响应头**。鉴权请求下的 `github-authentication-token-expiration` 头已接入实盘探针，待你提供测试库 PAT 或在 M4 实测确认。 |
| **M0-2** | WebCrypto Git Blob SHA-1 一致性 | **实测通过** | `tests/m0-sha-and-dify.test.ts` 中 8 组用例（空字符串、ASCII、中文标点、4 字节 Emoji/ZWJ `👨‍👩‍👧‍👦 👩🏻‍💻`、CRLF、2 万字长文本、规范化 JSON）与真实 `git hash-object --stdin` **逐字节 100% 匹配**；浏览器内 `window.crypto.subtle` 4 组实测耗时 **1ms**。 |
| **M0-3** | 空仓库 409 规避 + `PATCH ref` 422 并发 | **文档核对 + 探针代码就绪（未打实盘私有库）** | 官方文档确认空库调 `POST /git/trees` 返回 `409 Conflict`，需先用 `PUT /contents/manifest.json` 初始化；并发控制 `PATCH /git/refs` (`force: false`) 探针已内置到 `http://127.0.0.1:5173/`，待配置测试私有库时一键实测。 |
| **M0-4** | GraphQL 批量拉取与版本落盘方案 | **文档核对 + 架构建议定稿（未打实盘压测）** | GitHub 官方限制 GraphQL 单次查询资源上限，别名过多（如 100～200 个 blob）易触发部分响应报错，推荐每批 **10～25 个 blob**。**工程建议定稿**：采用每提示词聚合 **`prompts/<id>/versions.json`（按 `versionId` 并集合并）** 替代逐版本单文件，冷启动请求数降低约 10 倍且保持零冲突。 |
| **M0-5** | CodeMirror 6 + `@codemirror/merge` | **实测通过** | 自定义高亮（`{{var}}` / 橙波浪线非法变量 / `{{@snippet}}` / 红波浪线缺失片段 / `{{#dify#}}`）、`{{@` 自动补全、`@codemirror/merge` 并排 Diff 复用同一套高亮全部跑通；**30,960 字压测载入 2.8ms、单次输入均值 0.68ms（峰值 1.60ms，远优于 ≤50ms 指标）**；375px 手机端零溢出、0 控制台报错。 |
| **M0-6** | Dify 最新变量与 `{{#...#}}` 规则 | **源码/文档核对 + 单测通过** | 核对 `langgenius/dify` 引擎正则 `\{\{#([a-zA-Z0-9_]{1,50}(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,29}){1,10})#\}\}` 及单段内置引用（`{{#context#}}` / `{{#query#}}` / `{{#histories#}}`），原样保留不误提；自定义 `{{var}}` 校验规则（字母/数字/下划线、不以数字开头、≤48 字符）已落地 `src/core/difyRules.ts` 并通过单测。 |

---

## 二、实测产出与可复现资产

- **核心模块（可直接复用至 M1～M4）**：
  - `src/core/gitBlobSha.ts`：WebCrypto Git Blob SHA-1 + 键排序规范化 JSON 序列化
  - `src/core/difyRules.ts`：Dify 4 类 Token 解析与变量命名校验
  - `src/editor/promptLoomCm6.ts`：CodeMirror 6 高亮扩展、`{{@` 补全、`@codemirror/merge` 并排 Diff
- **自动化测试**：`tests/m0-sha-and-dify.test.ts`（`pnpm test` 11/11 通过；`pnpm build` 0 错）
- **交互式验证台**：`src/m0/M0LabPage.tsx` + `src/m0/githubProbes.ts`（运行地址 `http://127.0.0.1:5173/`，含纯内存不落盘的私有仓库实盘探针入口）

---

## 三、待确认决策（进入 M1 前）

1. **版本文件落盘结构**：推荐直接采纳 **`prompts/<promptId>/versions.json`（按 `versionId` 取并集合并）**，规避单文件过多时的 GraphQL 批量上限风险，冷启动同步快约 10 倍。
2. **私有库实盘探针（M0-1 鉴权头 / M0-3 / M0-4）**：
   - **选项 A（推荐）**：直接采纳 `versions.json` 方案，立即进入 **M1 本地核心开发**（把定稿视觉与 5 套主题色 + IndexedDB + CodeMirror 6 完整落地），待 **M4 GitHub 同步阶段**再使用你的测试私有库一次性实盘跑通全部同步用例。
   - **选项 B**：现在你打开 `http://127.0.0.1:5173/` 在底部输入框贴入测试仓库与临时 PAT，现场跑完 M0-1/3/4 私有库实盘探针后再进 M1。
