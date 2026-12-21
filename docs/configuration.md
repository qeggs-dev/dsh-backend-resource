# 配置与安装

## 安装

三个等价入口：

- **插件管理面板**：插件 → 添加插件，选本目录或 `.tgz`；
- **`plugin_manager`**：`action: install_bundle`，`target` 填绝对目录、`.tgz` 路径，或 `github:qeggs-dev/dsh-backend-resource`；
- **从 checkout**：直接把插件目录交给 `install_bundle`。

它是一个 bundle（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），行 id 固定为 `backend-resource`；改名或迁移目录后要 `remove_bundle` + `install_bundle`，不能只移动目录。

## 行配置

```yaml
- insert:
    - id: backend-resource
      name: '@qeggs-dev/dsh-backend-resource'
      config:
        unloadTimeoutMs: 3000
```

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `unloadTimeoutMs` | `3000` | 插件卸载时等待各取消回调的上限（毫秒）；超时后仍未结束的记录会被「摘下」（不等待回调），避免引用泄漏。`0` 表示无限等待。 |

配置项都可省略。这个插件没有内置资源：注册表默认是空的，Client 控件在有资源之前完全不渲染。

## 端口与路径

插件不监听端口，只在宿主已有的 Web 服务器上注册三个精确路径：

| 端点 | 用途 |
| --- | --- |
| `GET /backend-resource/state?session=<id>` | 一次性全量快照（catch-up / 手工查看）；需要浏览器的 DSH 凭据。 |
| `GET /backend-resource/events?session=<id>&rev=<n>` | 事件驱动长轮询：`rev` 缺失或落后时立即返回全量快照；等于当前 revision 时挂起，直到本会话可见资源变化或 25 秒心跳。Client 只持有这一条等待请求，没有固定轮询。 |
| `POST /backend-resource/cancel` | 关闭 / 移除资源；需要 `x-dsh-backend-resource` 头携带本激活期签发的 token。 |

App 激活期变化（插件重装、宿主重启）后 token 会换新；Client 断线重连后的首个快照会带回新 token，所以不需要手工处理。

## Client 半

`dsh.client` 声明了 `platform: web`、`immediately: true`，并注入 `@deepseek-ai/dsh-client-ui-conversation`（会话标题栏的 actions 槽位由它声明）。改动 `client.js` 后刷新页面即可；改动 `index.js` 需要重启 DSH 或重装插件。
