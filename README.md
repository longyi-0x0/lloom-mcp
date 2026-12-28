# @lonyi/lloom-mcp

lloom 的 Model Context Protocol (MCP) 服务端，基于 `@lonyi/lloom-tools` 自动发现工具并按 JSON Schema 校验输入输出。

## 在 MCP 客户端安装

需要 Node.js 22 或更新版本。在支持通过命令启动 STDIO 服务的 MCP 客户端中，将命令设为 `npx`，参数设为 `-y` 和 `@lonyi/lloom-mcp`。使用 `mcpServers` 配置格式的客户端可以粘贴以下配置。

```json
{
  "mcpServers": {
    "lloom": {
      "command": "npx",
      "args": ["-y", "@lonyi/lloom-mcp"]
    }
  }
}
```

Codex CLI 使用同一个 STDIO 启动命令。

```sh
codex mcp add lloom -- npx -y @lonyi/lloom-mcp
```

默认服务只读取客户端所在机器上的 `.lloom` 文件。向工具传入绝对路径可以避免客户端工作目录不同导致的路径解析问题。MCP Registry 使用仓库中的 [server.json](https://github.com/longyi-0x0/lloom/blob/main/server.json) 描述安装方式。

## 本地工作流

在本仓库运行 `pnpm run build` 后，执行 `node server.mjs`。默认的 `core` 模式只注册三个只读工具。AI 直接搜索和读取相关声明，按用户要求编辑本地文件，审阅任务保持只读。语法和工程示例见 [lloom 通用技能](https://github.com/longyi-0x0/lloom-skills)。

- `lloom.check` 检查解析和布局，传入 `file`，可选 `target`、`state`、`width` 和 `height`。
- `lloom.render` 预览实际画面。传 `format: "png"` 返回图片，省略时返回 SVG。可用 `states: ["Overview", "Selected"]` 对照指定状态。省略状态时使用默认状态，没有默认状态时合成普通层。
- `lloom.verify_flows` 检查事件目标、可见状态、`@setState` 去向和状态可达性。实际点击和页面切换仍需在宿主中验证。

文件路径相对于服务进程工作目录。建议传入绝对路径。相对导入和 npm 公开路径以声明导入的文件所在目录为准。

## 按任务启用其他工具

启动时使用 `--profile`，例如 `node server.mjs --profile preview`。使用 npx 时可将 `"--profile", "preview"` 追加到配置的 `args`。切换后重新连接服务。每种模式只注册选中的工具。

| 模式 | 在默认三个工具之外提供的功能 |
| --- | --- |
| `core` | 无 |
| `extended` | `analyze`、`inspect_graph`、`icons`、`export` |
| `gallery` | `gallery`、`export` |
| `preview` | `preview` 和五个 `preview.*` 组件验收工具 |
| `full` | 全部 23 个工具，包括旧版查询、提案、`render_source` 和 `guide` |

升级后，依赖原有工具集的客户端请显式选择 `full`。仅在需要草稿审阅时从 `outline` 或 `inspect` 取版本，使用 `propose` 生成草稿，通过 `proposalId` 调用 `check` 和 `render`，获得授权后调用 `apply`。源文件或导入变化后应重新核对。

在 `full` 模式中，`inspect` 省略 `sourceOffset` 时返回完整属性。传入 `sourceOffset` 时，每页只返回 `revision`、`object.target`、规范化的 `source` 和 `nextOffset`，不会重复附带状态和事件。原始注释、行号和约束以本地源文件为准。

## 自定义工具服务端

`createLloomServer()` 与 `createLocalToolRegistry()` 都默认使用 `core`。例如，`createLloomServer(createLocalToolRegistry("extended"))` 可启用扩展工具。宿主可以复用默认工具实现，或将自定义的 `ToolRegistry` 交给 MCP 服务端。工具定义、Schema 和注册表由 [Tools](https://github.com/longyi-0x0/lloom-sdk/blob/main/packages/tools/README.md) 提供。

```js
import { ToolRegistry, toolDefinitions } from "@lonyi/lloom-tools";
import { createLloomServer } from "@lonyi/lloom-mcp";

export function createPluginServer(renderFromPlugin) {
  const registry = new ToolRegistry();
  registry.register(toolDefinitions.render, renderFromPlugin);
  return createLloomServer(registry);
}
```

## 组件验收（preview 或 full）

使用 `lloom.preview.list`、`lloom.preview.inspect`、`lloom.preview.render`、`lloom.preview.compare` 和 `lloom.preview.check` 调用实现工程的 Runner。用 `package` 指定包含 `lloom.package.json` 的目录，缺省使用服务端工作目录。即使只列目录，Runner 也可以执行实现工程代码。用户授权后才传入 `trustImplementation: true`。

- `list` 支持 `missing: true` 和 `group`，用于集中查看映射缺项。
- `inspect`、`render` 和 `compare` 使用 `address` 选择设计，例如 `./controls.lloom#Button`。可用 `state`、`props`、`width`、`height` 指定输入。
- `render` 和 `compare` 成功采集后同时返回 `image/png` 内容块及结构化 JSON。读取 `check` 的结构化结果中的 `passed` 判断是否通过验收。

原有 `lloom.preview` 仍支持通过 `export` 导出设计输入、通过 `check` 和 `evidence` 文件验收其他语言仓库的结果，也提供 Web 静态索引和 Chromium 验收。用 `root`、`address` 和 `targets` 指定范围。运行已授权的 Web 实现时设置 `trustImplementation: true`。命令与报告示例见[逐组件验收](https://github.com/longyi-0x0/lloom-preview/blob/main/docs/gallery/preview.md)。
