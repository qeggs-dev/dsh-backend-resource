# 语义与边界

## 生命周期

- 状态机是 `active → cancelling → cancelled`；取消回调抛错时记录留在表里、状态变 `failed`，并保留错误文本。
- **取消回调最多执行一次**：取消进行中再请求只返回 `cancelling`，回调不会重入（即使回调内部再次调用 `cancel()`）。
- `release()` 只停止追踪、不调用回调，用于「值已经自己关掉了」或「所有权已转走」。
- 插件卸载时对全部资源调用 `cancel('backend-resource plugin unloading')`，最多等 `unloadTimeoutMs`；超时后仍未结束的记录会被强制摘下，不再等待。

## 数据边界

- `list()` / `entries()` 的公开视图只包含 `id / kind / label / detail / sessionId / status / 时间 / 错误 / valueType`；**`value` 永不进视图、永不进 HTTP 响应**。
- 注册表是进程内状态，不落盘：宿主重启后 id 从 1 重新开始，之前登记的资源和它们的关闭回调都不存在。
- `get(id)` 是宿主侧 API，调用者本来就在同一进程内，能拿到 `value`。

## 会话可见性

- `register({ sessionId })` 省略 = 全局资源，所有会话的列表都能看到。
- 给了 `sessionId` = 只在该会话的快照（`GET /backend-resource/events?session=<id>` 与 `/state?session=<id>`）里出现；全局资源仍然对所有会话可见。
- 这层是**展示隔离**，不是所有权围栏：宿主侧 `list()` 不过滤就能拿到全部记录，`cancel(id)` 也不校验调用者会话。需要严格归属时由生产方自己校验后再登记。

## HTTP 准入

- 三条路由（`/state`、`/events`、`/cancel`）都声明 `auth: 'required'`。**0.3.x** 由 Web carrier 自己完成浏览器准入（`webserver/authorize`），并把已准入的 Peer 作为 handler 第三参传入——handler 拿到 Peer 就不再问 Connection（`connection.admit()` 在 0.3 会去读插件没注入的 `connection.authentication` 而抛错，等于把 GUI 关在门外）。**0.2.x** 没有 Peer，才按能力探测问 `connection.admit` → 缺则 `connection.requestRejection` → 两者都无或抛错一律 403（fail closed，不能退回 Origin 判断）；只有完全没有 connection 服务的部署才退回 Origin + 进程令牌。
- 写接口要求本激活期签发的 token（`x-dsh-backend-resource` 头），并拒绝**明确的**外部 `http(s)` Origin；`Origin` 缺失、`null`、以及 `dsh-app:` / `file:` 这类非 http(s) scheme 一律放行——桌面页的请求正是这些形状。
- token 不是边界：能读快照的页面本来就有浏览器凭据；token 只防止「同机其它进程拿到 state 后顺手写」。

## UI 行为

- 没有资源时整个控件不渲染（chip 与面板都不出现），所以空闲会话不会多出一个入口。
- 面板打开后：点面板外、按 `Esc`、点右上角 `×` 会关闭；**滚动与发消息不会关它**——面板跟着 chip 重新定位，只有 chip 自己滚出视口才关闭。
- 最后一个资源被关掉时面板先关闭，之后新登记的资源不会让面板自己弹开。
- 面板通过 portal 渲染到 `document.body`：会话标题区有裁剪与渐隐，原地渲染会被切成一条。
- 视觉只使用主题 token（`--dsw-specific-menu`、`--dsw-menu-backdrop-filter`、`--dsw-elevation-panel`、`--dsw-alias-*`），不引入任何 Harness Client 包。

## 已知取舍

- `onChange` 只通知「该重读了」，不带增量；观察者抛错会被吞掉。
- **状态传输是事件驱动的长轮询**（`GET /backend-resource/events?session=<id>&rev=<n>`）：Client 发一个请求后 Host 挂起它，`registry.onChange` 触发时只唤醒「这个会话可见资源真的变了」的等待者并立即返回全量快照；没有固定轮询间隔。25 秒没有任何可见变化时返回当前快照作心跳，Client 随即再次等待。请求失败时 Client 用一次性退避定时器（1/2/4/8/15 秒封顶）重连，重连的第一个请求不带 `rev`，Host 立即回全量快照（吸收断线和插件重装期间漏掉的变更）。连接关闭或插件卸载时等待者被立即移除/结束。
- 面板打开且存在存活资源时，每秒刷新一次「已存活时长」的显示（纯 UI 计时，不访问 registry）。
- 取消回调没有超时：一个永不 settle 的回调会让记录停在 `cancelling`，直到插件卸载时被摘下。
