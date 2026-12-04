# 使用

给生产方的最短路径：拿到 `ctx.backendResources`，把值和关闭方式交出去，并把这个登记挂到自己的 `ctx.effect` 上——插件卸载时资源随之关闭。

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

## `register(spec)`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `label` | 是 | 一行说明，UI 上最显眼的文本。空白会抛 `invalid-spec`。 |
| `value` | 否 | 任意 JavaScript 值；注册表原样持有，永不序列化、不出网。 |
| `kind` | 否 | 分类与 id 前缀，默认 `resource`。会规整成小写字母/数字/连字符（`Socket Server` → `socket-server`），最长 24 字符。 |
| `detail` | 否 | 第二行，适合放连接数、地址、最近一次动作。 |
| `sessionId` | 否 | 归属会话；省略表示全局资源，所有会话的列表都能看到。 |
| `cancel` | 否 | `(reason: string) => void \| Promise<void>`。可选：没有它表示只需要被追踪，关闭时只停止追踪。 |

`spec` 不是对象、`label` 为空、`cancel` 不是函数时抛 `ResourceError('invalid-spec')`；注册表已销毁时抛 `ResourceError('disposed')`。

## `ctx.backendResources`

| 成员 | 说明 |
| --- | --- |
| `list({ sessionId? })` | 视图数组，**不含 `value`**；给了 `sessionId` 时返回「全局资源 + 该会话的资源」。 |
| `get(id)` | 视图加 `value`，没找到返回 `undefined`。 |
| `has(id)` / `entries()` | 是否仍在追踪 / 带 value 的全部记录。 |
| `update(id, patch)` | 改展示元数据：`{ label?, detail?, startedAt? }`。`detail: null` 清空，`startedAt` 是 epoch 毫秒（会重置 UI 计时锚点）。真有变化才返回 `true` 并通知监听者；未知 id 抛 `unknown-resource`。 |
| `touch(id, at?)` | `update(id, { startedAt: at ?? 现在 })` 的简写：告诉 UI「这个资源刚被用过 / 刚重新开始」。 |
| `cancel(id, reason?)` | 调用取消回调，成功后再停止追踪；回调抛错时记录留在表里、状态变 `failed`。取消进行中重复请求返回 `'cancelling'`，回调不会重入。 |
| `release(id)` | 只停止追踪，不调用回调。 |
| `cancelAll(reason?)` | 关闭全部，返回成功关闭的数量。 |
| `onChange(listener)` | 每次可见集合变化后回调；监听者应重读 `list()` 而不是累积增量。返回解绑函数。 |
| `size` / `revision` / `disposed` | 当前数量 / 变更代数 / 是否已销毁。 |

## handle

| 成员 | 说明 |
| --- | --- |
| `id` | `<kind>-N`，注册表签发。计数器是**全进程一个**、按注册顺序递增、**不复用**，所以会出现 `socket-1`、`resource-2` 这种跳号。 |
| `value` | 当初登记的那个值。 |
| `status` | `active` / `cancelling` / `cancelled` / `released` / `failed`，实时读取。 |
| `error` | 取消失败时的错误信息。 |
| `update(patch)` / `touch(at?)` | 同服务上的方法；记录已关闭时返回 `false` 而不是抛错（关闭与刷新元数据可能同时发生）。 |
| `cancel(reason?)` | 关闭；已关闭的 handle 直接返回它落定的状态，不会报「未知资源」。 |
| `release()` | 停止追踪且不关闭。 |
| `dispose(reason?)` | 等同 `cancel`，专门给 `ctx.effect` 当清理函数用。 |

## 示例：连接池

```js
export function apply(ctx) {
  const pool = new Pool(maxConnections)

  const handle = ctx.backendResources.register({
    kind: 'pool',
    label: '数据库连接池',
    detail: `0/${maxConnections}`,
    value: pool,
    cancel: (reason) => pool.closeAll(reason),
  })

  ctx.effect(() => handle.dispose, 'my-plugin: pool')
  ctx.effect(() => pool.onChange((used) => {
    handle.update({ detail: `${used}/${maxConnections}`, startedAt: Date.now() })
  }), 'my-plugin: pool readout')
}
```

## 监听变化

`onChange` 不带增量：拿到通知后重读 `list()`（或 `entries()`）。观察者抛错会被吞掉，不会影响注册表本身。

```js
const stop = ctx.backendResources.onChange(() => {
  console.log(ctx.backendResources.list().map((row) => row.id))
})
ctx.effect(() => stop, 'my-plugin: resource observer')
```
