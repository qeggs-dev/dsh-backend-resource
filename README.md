# backend-resource · 后台资源管理器

像 `ctx.jobs` 管后台任务那样管**后台资源**：任何会被插件长期持有的 JS 对象（socket、worker、watcher、子进程、带定时器的普通对象）连同**一个取消回调**一起登记进来，注册表负责 id、生命周期状态、变更通知，以及「取消回调最多执行一次」这条保证；Web UI 里则出现和后台任务一样的可关闭列表。

- **Host 半**：`ctx.backendResources` 服务 + 两个同源 HTTP 端点
- **Client 半**：会话标题右侧的计数 chip → 可关闭面板，逐行关闭 / 重试 / 移除
- **空表不占位**：注册表默认为空，没有资源时控件完全不渲染（也不会有空面板）

## 安装

用 `plugin_manager` 的 `install_bundle` 安装本目录（它是一个 bundle：`package.json` 里的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。不要手写 profile 的 `package.json` 或 `cordis.patch.yml`。

```json
{ "unloadTimeoutMs": 3000 }
```

配置项可省略：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `unloadTimeoutMs` | `3000` | 插件卸载时等待各取消回调的上限；超时后仍未结束的记录会被「摘下」（不等待回调），避免引用泄漏。 |

## 插件接口

给生产方的最短路径：拿 `ctx.backendResources`，把值和关闭方式交出去，并把这个登记挂到自己的 `ctx.effect` 上——插件卸载时资源随之关闭。

```js
export const inject = ['backendResources']

export function apply(ctx) {
  const socket = openQuoteSocket()

  ctx.effect(() => ctx.backendResources.register({
    kind: 'socket',                     // 分类 + id 前缀，默认 'resource'
    label: '行情推送',                   // 必填，一行说明
    detail: socket.url,                 // 可选，第二行
    sessionId: undefined,               // 省略 = 全局；给了就只在该会话的列表里出现
    value: socket,                      // 任意 JS 值，原样持有，不会序列化/出网
    cancel: async (reason) => {         // 可选；没有它表示「只需要被追踪」
      await socket.close(reason)
    },
  }).dispose, 'my-plugin: quote socket')
}
```

`ctx.effect` 的清理函数会拿到 `handle.dispose`，所以插件卸载 = 关闭资源。若资源的所有权已经转走、或值已经自己关掉了，用 `release()` 而不是 `dispose()`。

### `ctx.backendResources`

| 成员 | 说明 |
| --- | --- |
| `register(spec)` | 登记一个资源，返回 handle。`spec` 不是对象、`label` 为空、`cancel` 不是函数时抛 `ResourceError('invalid-spec')`。 |
| `list({ sessionId? })` | 视图数组，**不含 `value`**；给了 `sessionId` 时返回「全局资源 + 该会话的资源」。 |
| `get(id)` | 视图加 `value`，没找到返回 `undefined`。 |
| `has(id)` / `entries()` | 是否仍在追踪 / 带 value 的全部记录。 |
| `update(id, patch)` | 改已登记资源的展示元数据：`{ label?, detail?, startedAt? }`。`detail: null` 表示清空，`startedAt` 是 epoch 毫秒（会重置 UI 的计时锚点）。真有变化才返回 `true` 并通知监听者；未知 id 抛 `unknown-resource`。 |
| `touch(id, at?)` | `update(id, { startedAt: at ?? 现在 })` 的简写：告诉 UI「这个资源刚刚被用过/刚重新开始」，让「已存活时长」从这一刻重新算。 |
| `cancel(id, reason?)` | 调用取消回调，成功后再停止追踪；回调抛错时记录留在表里、状态变 `failed`。重复请求不会二次回调（返回 `'cancelling'`）。 |
| `release(id)` | 只停止追踪，不调用回调。 |
| `cancelAll(reason?)` | 关闭全部，返回成功关闭的数量。 |
| `onChange(listener)` | 每次可见集合变化后回调，监听者应重读 `list()` 而不是累积增量；返回解绑函数。 |
| `size` / `revision` | 当前数量 / 变更代数。 |

### handle

| 成员 | 说明 |
| --- | --- |
| `id` | `<kind>-N`，注册表签发。 |
| `value` | 当初登记的那个值。 |
| `status` | `active` / `cancelling` / `cancelled` / `released` / `failed`，实时读取。 |
| `error` | 取消失败时的错误信息。 |
| `update(patch)` | 同 `ctx.backendResources.update(id, patch)`；记录已关闭时返回 `false` 而不是抛错（关闭与刷新元数据可能同时发生）。 |
| `touch(at?)` | 同 `ctx.backendResources.touch(id, at)`，用来刷新「已注册时长」。 |
| `cancel(reason?)` | 关闭；已关闭的 handle 直接返回它落定的状态，不会报「未知资源」。 |
| `release()` | 停止追踪且不关闭。 |
| `dispose(reason?)` | 等同 `cancel`，专门给 `ctx.effect` 当清理函数用。 |

### 语义边界

- **取消回调最多执行一次**：取消进行中再请求只得到 `cancelling`，回调不会重入。
- **失败可见**：回调抛错不会把记录悄悄扔掉，状态变 `failed` 并保留错误文本，面板上给「重试 / 移除」。
- **值不出网**：宿主 HTTP 只发视图（`id/kind/label/detail/sessionId/status/时间/错误/valueType`），`value` 始终留在进程内。
- **卸载即关闭**：插件卸载时对全部资源调用 `cancel('backend-resource plugin unloading')`，最多等 `unloadTimeoutMs`。

## Web UI

- 只在有资源时出现：会话标题右侧的计数 chip（有活动资源时带状态点）。
- 点开是**可关闭面板**：点面板外、按 `Esc` 或点右上角 `×` 都会关掉；**滚动和发消息不会关它**——会话每流一个 token 都会滚动，所以面板改为跟着 chip 重新定位，只有 chip 本身滚出视口才关闭。
- 每行：状态点 · 类型标签 · 名称 / 第二行（detail 或 valueType、状态、已存活时长）；右侧「关闭」。时长从 `startedAt` 算起，生产者可以用 `touch()` / `update({ startedAt })` 重置它。
- 关闭中的行显示「关闭中」并禁用；失败的行显示红色原因和「重试 / 移除」。
- 面板挂在 `conversation.session.header.actions`（order 30，排在后台任务之后），并通过 portal 渲染到 `document.body`——会话标题区有裁剪与渐隐，原地渲染会被切成一条。
- 视觉只使用主题 token（`--dsw-alias-*`），不引入任何 Harness Client 包。

## HTTP 端点（Client 专用）

| 端点 | 说明 |
| --- | --- |
| `GET /backend-resource/state?session=<id>` | 返回 `{ ok, token, revision, resources }`；仅同源可读。 |
| `POST /backend-resource/cancel` | body `{ id }` / `{ id, release: true }` / `{ all: true, reason }`；要求 `x-dsh-backend-resource` 头等于本激活期签发的 token，并校验同源。 |

## 文件

| 文件 | 作用 |
| --- | --- |
| `registry.js` | 纯注册表（不依赖 Cordis / HTTP），可单独测试。 |
| `index.js` | Host 半：`ctx.backendResources`、卸载清理、HTTP 端点。 |
| `client.js` | Client 半：计数 chip + 可关闭面板。 |
| `tests/registry.test.mjs` | 注册表语义测试：`node --test --test-isolation=none "tests/*.test.mjs"`。 |
