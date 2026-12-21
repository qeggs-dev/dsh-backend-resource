# 验证

## 单元测试

```text
node --test --test-isolation=none "tests/*.test.mjs"
```

或 `npm test`。沙箱里不能带进程隔离（裸 `node --test` 会 `spawn EPERM`）。

| 文件 | 覆盖 |
| --- | --- |
| `tests/registry.test.mjs` | 注册、id 分配、取消一次、失败可重试、`release`、`update` / `touch`、会话过滤、`cancelAll`、观察者、卸载超时 |
| `tests/admission.test.mjs` | Origin 准入矩阵、`admit`（0.3.x）/ `requestRejection`（0.2.x）双路径透传与 fail-closed |
| `tests/routes.test.mjs` | 用假 Web carrier 跑真实 handler：401 / 403 / 200 / 400 / 404 / 405、token、取消与释放、`auth: 'required'` 声明、0.3.x 传入 Peer 时不再二次问 Connection，以及事件长轮询的挂起 / 唤醒 / 会话隔离 / 心跳 / 断线清理 / 卸载收尾 |
| `tests/feed.test.mjs` | Client 事件流：首帧无 `rev`、后续带 `rev` 等待、无固定轮询无定时器、心跳快照去重、失败一次性退避（1→2→4→8→15 秒封顶）、恢复后重发全量、`stop` 中止 / 取消重试，以及源码守卫（只剩面板打开时的时长显示 `setInterval`） |
| `tests/manifest.test.mjs` | 包名 = patch 行 name = client loader id、导出的文件都存在、locale 元数据、图标、许可证 |
| `tests/archive.test.mjs` | 分发包的 tar / zip 写出的字节能被标准格式读回 |

## 装机验收

1. `plugin_manager` `install_bundle`（目录、`.tgz` 或 `github:qeggs-dev/dsh-backend-resource`），结果必须是 `application: applied`。
2. `list_plugins` 里 patch id `backend-resource` 的行 `fiberPhase: active`。
3. `curl http://127.0.0.1:<port>/backend-resource/state` 与 `/backend-resource/events` 在裸终端应当得到 401/403（缺浏览器凭据）；GUI 自己刷新页面时 chip 正常工作。
4. 让一个生产方插件登记一个资源：标题旁出现计数 chip，面板里能看到该行；点「关闭」后回调执行一次、行消失；资源为空时 chip 整个消失。
5. 关掉生产者插件：它登记的资源应当随之消失（`ctx.effect` 清理调用 `dispose`）。

## 分发产物

```text
npm run dist
```

在 `dist/` 下产出：

- `qeggs-dev-dsh-backend-resource-<version>.tgz` — `install_bundle` 可直接安装；
- `dsh-backend-resource-<version>.zip` — 安装技能（`SKILL.md`）+ README + 上面那个 tgz。

`dist/` 在 `.gitignore` 里；`SKILL.md` 与 `scripts/build-dist.mjs` 是打包源，进仓库。
