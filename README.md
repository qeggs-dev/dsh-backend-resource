<div align="center">

<img src="icon.svg" alt="后台资源图标" width="96" height="96">

# 后台资源

像管后台任务那样管后台资源：任意 JS 值 + 一个取消回调，配上可关闭的资源列表

<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2f5fc4?style=flat-square"></a>
<a href="https://github.com/qeggs-dev/dsh-backend-resource"><img alt="DSH plugin" src="https://img.shields.io/badge/DSH-plugin-2f5fc4?style=flat-square"></a>
<img alt="Version" src="https://img.shields.io/badge/version-1.0.0-informational?style=flat-square">

</div>

> English: managed background resources for DeepSeek Harness — a Host plugin hands over any JavaScript value plus one cancel callback, and the registry owns the id, the lifecycle, change notifications, and a closable resource list beside the session title.

## 能力

- **`ctx.backendResources` 服务**：`register({ value, label, kind?, detail?, sessionId?, cancel? })` 返回 handle；注册表签发 `<kind>-N` id，管生命周期，并保证取消回调最多执行一次
- **任意值**：socket、worker、watcher、子进程、带定时器的普通对象——原样持有，不序列化、不出网
- **可关闭的列表**：会话标题旁的计数 chip → 面板；逐行关闭、失败重试、移除；没有资源时整个控件不出现
- **会话可见性**：`sessionId` 省略即全局，给了就只在该会话的列表里出现
- **可变元数据**：`update()` / `touch()` 可以改标题、第二行与「已存活时长」的计时锚点
- **卸载即关闭**：生产方把登记挂到 `ctx.effect` 上，插件卸载时资源自动关闭

## 快速开始

生产方插件：

```js
export const inject = ['backendResources']

export function apply(ctx) {
  const socket = openSocket()
  ctx.effect(() => ctx.backendResources.register({
    kind: 'socket',
    label: '行情推送',
    detail: socket.url,
    value: socket,
    cancel: (reason) => socket.close(reason),
  }).dispose, 'my-plugin: socket')
}
```

## 安装

```text
plugin_manager → install_bundle → github:qeggs-dev/dsh-backend-resource
```

也可以安装 `dist/` 里的 `.tgz`，或把 checkout 目录直接交给 `install_bundle`。行 id 固定为 `backend-resource`。

## 文档

- [使用：服务与 handle 的完整 API](docs/usage.md)
- [配置与安装](docs/configuration.md)
- [语义与边界](docs/boundaries.md)
- [验证与分发](docs/verification.md)

## 许可证

MIT © Qeggs
