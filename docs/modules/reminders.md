# B2：持久提醒、后台调度与浏览器推送

## 当前交付与边界

已实现 B2.1～B2.6 的代码：计划确认时事务保存提醒；独立 Worker 到期创建站内通知；聊天窗口的“提醒”组件支持查看、已读、10 分钟后再提醒、设备绑定与解绑；Web Push 使用 Service Worker 和 VAPID；每日 / 每周重复计划需要结束日期，并区分整组与单次操作。

本机模式只监听回环地址。HTTPS 部署可开放自助注册，使用数据库持久会话与会话 CSRF。真实关页推送需在目标设备验收。

没有新增 MCP，也没有修改实际 `.env` 或自动部署长期服务。旧的 `createReminder` 仍为 CLI 内存演示；正式网页不暴露该演示工具，使用 `createCalendarEvent` 提出真实计划和提醒。

## 1. 在本机运行

保持两个终端运行，均位于项目根目录：

```powershell
# 终端一
pnpm web
```

```powershell
# 终端二
pnpm reminders:worker
```

二者使用同一个 `.env` 和 PostgreSQL。页面关闭后，独立 Worker 仍可生成通知。停止 Worker 后不能按时产生新通知；再次启动会恢复数据库任务。只有 Web 运行不能替代 Worker。顶部“提醒”显示最近心跳状态（90 秒判定窗口），页面可见时每 30 秒刷新、恢复焦点时再读取；这些查询不调用模型。

输入例如：

```text
明天下午3点去上课，提前10分钟提醒我。
从2026-10-26开始，每周一上午9点散步，准时提醒，到2026-11-30结束。
```

核对卡片的绝对日期、时刻、提前分钟数和重复范围后再确认。无具体时刻时不能设置提醒；提前分钟数 0 表示准时，留空或 `null` 表示不提醒，不会从备忘录正文自动创建提醒。重复规则仅支持每天 / 每周、最长一年、显式结束日期；不提供“永远重复”的隐式默认。跨日重复计划暂不支持。

卡片“编辑”可改提醒和重复规则；日历中的重复实例可选择“修改整组 / 删除整组”或“仅修改 / 删除这一次”。单次修改从原组排除对应日期，并保存独立计划；整组后续修改不会覆盖已经独立修改的那一次。此范围在确认卡中明确展示。

## 2. 开启浏览器推送

先在根目录 `.env` 设置真实联系邮箱：

```dotenv
PUSH_VAPID_SUBJECT=mailto:you@example.com
```

替换示例邮箱后运行：

```powershell
pnpm push:setup
```

该命令在本机生成 VAPID 密钥对并写入同一 `.env` 的 `PUSH_VAPID_PUBLIC_KEY` / `PUSH_VAPID_PRIVATE_KEY`，不会打印私钥，不覆盖已有有效配置。不要把 `.env`、订阅地址、订阅密钥或私钥发到聊天或提交仓库。重启 Web 和 Worker 后，在网页“提醒”中主动点击“开启浏览器提醒”，再由浏览器申请权限。

通知默认只显示“您有一条日程提醒，打开后查看”，不包含标题、地点或健康内容。点击只打开本站并经当前身份读取详情；Service Worker 不缓存对话或个人记录。服务端区分站内生成、推送服务受理、投递未知 / 失败及用户点击；不把推送受理写成“用户已经看到”。

订阅只接受已知浏览器推送服务的 HTTPS 端点与有效公钥，不接受任意 URL。配置后的设备只接收后续到期任务，不补发历史通知。每人最多 20 个设备，可以在组件中解绑；失效订阅自动停用。手动更换 VAPID 密钥后，需要解绑并重新启用对应设备。

浏览器支持、通知权限、操作系统设置和网络可达性都会影响接收。拒绝权限或推送不可用时，站内通知继续保存。后台接收机制及安全上下文要求见 [MDN Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API) 和 [showNotification](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification)。本机回环地址用于开发；手机等其他设备应使用下述 HTTPS 部署。

## 3. HTTPS 账号部署

这是可选配置，本机使用不需要设置登录密码或公共域名。远程模式仍由 Node 监听 `127.0.0.1`，通过 HTTPS 反向代理访问，Host 与 Origin 必须严格匹配，不能直接把本机固定身份模式的端口暴露公网。

在 `.env` 中设置：

```dotenv
WEB_PUBLIC_ORIGIN=https://your.actual.domain
WEB_ALLOW_SIGNUP=1
```

域名须为实际受控的 HTTPS Origin，不带路径或尾斜杠。重启服务后，用户在 HTTPS 首页点击「注册账号」，填写账号和密码后直接登录。登录名按小写保存，长度 3～64，首字符为字母或数字，后续可用英文字母、数字、点、下划线和连字符。密码长度为 12～256。每个新账号拥有独立的数据库所有者，凭据保存为带随机盐的 scrypt 哈希。

`WEB_ALLOW_SIGNUP` 默认为关闭。关闭注册后，已有账号仍可登录。注册请求必须来自同一 HTTPS Origin，数据库在每 15 分钟窗口内允许最多 20 次通过格式校验的尝试，服务进程同时处理最多 2 次注册。

账号需要重置密码时，管理员在项目目录运行以下命令。命令必须使用 Web 服务的同一数据库。

```powershell
$setupSecret = Read-Host '设置 SilverLife 登录密码' -AsSecureString
try {
    $env:WEB_SETUP_PASSWORD = [System.Net.NetworkCredential]::new('', $setupSecret).Password
    pnpm web:password reset alice
} finally {
    Remove-Item Env:WEB_SETUP_PASSWORD
    $setupSecret.Dispose()
}
```

密码重置后，该账号原有登录会话会失效。并行登录验收使用两个浏览器配置文件或两台设备。

会话为 7 天有效的随机凭据，数据库保存凭据摘要。Cookie 为 HttpOnly、Secure、SameSite=Strict，CSRF 绑定会话。错误登录有持久限速。旧部署可继续用 `WEB_LOGIN_NAME`、`WEB_AUTH_PASSWORD_HASH` 和原 `WEB_USER_ID` 登录原所有者，原有记录归属保留。原账号密码仍可用不带参数的 `pnpm web:password` 更新。

部署示例：

- [Caddyfile.example](../../deploy/Caddyfile.example)：设置真实域名，为本机 Node 服务代理 HTTPS。需自行配置 DNS、证书与推送服务的网络访问，不会自动安装或启用代理。
- [Web systemd 服务](../../deploy/silverlife-web.service) 与 [Worker systemd 服务](../../deploy/silverlife-reminders.service)：按实际安装位置调整用户、工作目录与 Node 路径，先 `pnpm build`。服务用户需读取受保护的 `.env`；Web 需可写日志目录，Worker 只写数据库。
- 本机 Windows 开发可保持两个终端；若需要长期使用，应使用后台服务管理器保证 Worker 随系统启动和失败重启。

## 4. 数据与调度流程

```mermaid
sequenceDiagram
  participant U as 用户确认卡
  participant A as AgendaService
  participant DB as PostgreSQL
  participant W as 独立 Worker
  participant P as 浏览器推送服务
  participant SW as Service Worker
  U->>A: 确认当前参数及版本
  A->>DB: 同事务写计划、reminder_jobs、操作回执
  W->>DB: SKIP LOCKED 领取到期任务（90秒租约）
  W->>DB: 复核 owner/计划版本，唯一生成通知及投递记录
  W->>P: 事务外有界发送
  P-->>W: 受理 / 拒绝 / 超时未知
  P->>SW: 设备可用时推送
  SW->>U: 显示私密摘要，点击后受限打开本站
```

- 默认每 15 秒扫描，单批 20 项，推送并发最多 4；网络超时 10 秒。通常低负载时在到期后一轮扫描内生成通知，不对积压量或系统通知显示时间作保证。重复任务批量写入，日历按实例分页（每页最多 100 项），不会为每个重复日期发起独立数据库往返。
- 每个提醒任务只有一条站内通知，每个设备有独立投递记录。租约过期后可以恢复；重启不会重新执行业务工具。
- 修改或取消计划，在同一事务使旧版本任务、通知与尚未投递的记录失效；推送前再次核对。已进入外部发送的通知无法承诺撤回。
- 到期后宽限 15 分钟；过期任务生成“已错过”站内记录，不再推送数天前的通知。每设备最多尝试 3 次、重试间隔 30 秒，并受有效期约束；未知结果保留未知证据，以相同通知 tag 减少重复显示，不承诺恰好一次显示。
- “10分钟后再提醒”创建新的明确任务，以请求键防重；每条通知最多稍后提醒 10 次。
- 业务 schema 升级到 v2，Memory schema 仍为 v4；新增 `reminder_jobs`、`notifications`、`push_subscriptions`、`notification_deliveries`、心跳和认证表，既有 B1 数据原样保留。
- M5 导出覆盖提醒及设备元数据，排除推送端点 / 密钥、登录凭据；账户删除级联全部新数据。`pruneNotifications` 支持显式清理旧的已读 / 错过 / 取消通知，完整性检查增加 owner 和版本关联。

## 5. 验证与真实设备验收

```powershell
pnpm reminders:test
pnpm reminders:check
pnpm agenda:check
pnpm web:check
pnpm memory:test
pnpm release:check
```

`reminders:test` 使用专用测试库和固定时钟，覆盖事务回滚、并发领取、租约恢复、取消 / 修改竞态、过时任务、有限重试、失效订阅、稍后提醒、重复规则、数据隔离、M5 和个人登录。网络发送使用故障注入，不代表真实浏览器收到推送。

`reminders:check` 使用真实 Runtime / Executor、PostgreSQL、浏览器及独立 Worker 子进程。关闭聊天页后，将合成用户的测试任务调为到期并验证站内通知生成；重新打开页面验证未读、已读、稍后提醒和权限拒绝。仅操作专用 `_test` 数据库，清理自身合成用户并停止测试进程。截图位于 `logs/reminders-check/`。

真实设备验收必须另做，不能由上述脚本代替：

1. Web 和 Worker 使用相同数据库与 VAPID 配置，目标设备能访问应用及浏览器推送服务。
2. 在目标浏览器开启提醒并确认设备已绑定。
3. 新建未来几分钟的准时提醒，核对卡片并确认保存。
4. 关闭聊天标签页，保持后台服务运行，检查系统通知是否实际出现；记录设备、权限、到期与实际显示时刻。
5. 点击通知，核对登录后的原计划；再验证关闭权限、解绑设备、取消计划和断网恢复。

截至代码交付，自动测试与真实系统通知显示证据分开记录；尚未在用户真实设备上验证关页推送。可用 `pnpm reminders:worker` 先体验真实站内提醒，再按上述步骤开启设备推送。
