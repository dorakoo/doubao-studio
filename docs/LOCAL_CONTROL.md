# 本机受控自动化接口

任务查询的 `attachmentCount` 是任务配置中的参考附件数，`runAttachmentCount` 是本次运行输入快照中的附件数，尚无运行快照时省略。两者都不代表网页已接收附件。接口不返回素材路径。

独立 Fast 验收包中，豆包账号的 `predictedQuota` 是本机每日 6 点的估计值。4–5 秒按 1 点，6–15 秒按 2 点。任务回读中的 `estimatedQuotaUnits` 表示当前运行提交意图对应的预计用量，只有账号台账写入成功后才能点击发送。该值不证明实际扣费。禁止重新导入或重新发送原提示词。Dola 不应用这套点数。

Fast 专版自动检查新任务的生成参数卡。已授权的未回复旧卡可用 `POST .../tasks/{taskId}/confirm-generation`，请求仅含 `requestId` 和原 `runId`。不能传入回复内容。仅在同一条无附件任务与原卡片匹配时回复一次“确认”。`CHECKING_CONFIRMATION` 表示已接收检查请求，`generationReply` 的 `intent_recorded` 与 `observed` 分别表示已登记发送意图与已读到回复。都不得重发。已手动确认时使用只读 `reconcile`。详见 [确认条件与命令](FREE_FAST.md)。

**2.3.9 批量验收候选** 在下述 2.3.8 协议上新增在线 CSV、按批启动和原会话观察。正式安装版 2.3.8 未包含这些端点。详见 [候选操作、验收与回滚](BATCH_HANDOFF_20261212.md)。

| 方法 | 相对项目路径 | 请求与返回 |
| --- | --- | --- |
| POST | `/v1/projects/{projectId}/imports/csv` | `requestId, csvBase64, contentSha256, dryRun`。默认仅校验，显式 false 才写入，执行意图必须为 hold |
| POST | `/v1/projects/{projectId}/batches/{batchId}/arm` | `requestId, expectedCount`。仅放行首次执行且预检通过的待启动 CSV 行 |
| POST | `/v1/projects/{projectId}/batches/{batchId}/tasks/{taskId}/reconcile` | `requestId, runId`。只观察已绑定原会话的豆包视频任务，202 只说明观察请求已接收，继续 GET 核对结果 |

查询任务新增 `executionIntent`、`runId` 和可选的 `entryTrace`。三项写操作沿用回环鉴权，未开放远程文件读取或网页脚本接口。

豆包工作室 **2.3.8** 的受控接口用于让本机 Agent 可靠控制**正在运行的正式实例**。它按项目、批次和任务 ID 定位，不依赖截图坐标、DOM 序号或跨会话元素编号。2.3.5 修复首次就绪竞态；2.3.6 确保后台账号 Webview 预热不会撤销主 Renderer 的控制桥就绪状态；2.3.7 增加视频页面分阶段就绪与受理后持久化观察；**2.3.8** 将执行意图与指派彻底分离，并补齐脱敏账号查询、只指派、产物查询与按稳定 artifact ID 的单产物下载。

| 入口 | 用途 | 是否可用于正式任务 | 生命周期 |
| --- | --- | --- | --- |
| `--local-control` | 项目、批次、任务、账号与产物的脱敏查询，以及只指派（`assign`，永远 hold）、执行控制（`start/pause/cancel/retry`）和单产物下载 | 是；必须 Bearer 鉴权并先确认 `ready=true` | 随正式实例运行，最长受 8 小时令牌期限约束 |
| `--local-cdp` | Webview 加载、partition 与合成问题的开发诊断 | 否；不提供稳定业务语义 | 有人值守短时开启，用后退出应用并确认端口关闭 |
| Computer Use / 截图坐标 | 临时人工辅助 | 否 | 不得长时间持有控制宿主 |

推荐顺序固定为：**内置直接接口 → 浏览器/CDP 接口 → Computer Use**。浏览器层只补充直接接口尚未覆盖的应用 UI 能力；Computer Use 只做可见、单次、有人值守的最后兜底。详细操作矩阵见 [`USAGE_NOTICE_2.3.4.md`](USAGE_NOTICE_2.3.4.md)。

## 启动

默认不监听任何端口。仅在明确传入参数时开启：

```powershell
& '豆包工作室.exe' --local-control
```

系统默认选择一个空闲端口。需要固定端口时：

```powershell
& '豆包工作室.exe' --local-control --local-control-port=17891
```

服务只绑定 `127.0.0.1`。端口冲突、非法端口或启动失败会 fail-closed，不会改为监听其他网卡。

运行时发现文件位于 Electron `userData/DoubaoStudioControl`：

- `control-info.json`：协议版本、`127.0.0.1`、端口、PID、启动/到期时间；不含令牌。
- `control-token`：短期 Bearer 令牌，按当前操作系统用户私有权限写入；应用退出时删除。

令牌有效期为 8 小时，不会写入控制接口响应或应用日志。客户端应从文件读取，不要复制到聊天、报告或命令历史。正常退出会删除发现文件；进程被强制终止时残留文件中的令牌也会因监听器消失或到期而失效，下次启动将覆盖它。

## 协议

所有请求都必须包含 `Authorization: Bearer <token>`。写命令还必须使用唯一 `requestId`；同一请求（包括并发到达）返回同一结果，不会重复执行，复用到其他命令则返回 `REQUEST_ID_CONFLICT`。

只读端点：

- `GET /v1/health`
- `GET /v1/accounts`
- `GET /v1/projects`
- `GET /v1/projects/{projectId}`
- `GET /v1/projects/{projectId}/batches`
- `GET /v1/projects/{projectId}/batches/{batchId}/tasks`
- `GET /v1/projects/{projectId}/batches/{batchId}/tasks/{taskId}`
- `GET /v1/projects/{projectId}/batches/{batchId}/tasks/{taskId}/artifacts`

无批次任务使用稳定批次标识 `_unbatched`。写端点：

- `POST .../tasks/{taskId}/start`
- `POST .../tasks/{taskId}/assign`
- `POST .../tasks/{taskId}/pause`
- `POST .../tasks/{taskId}/cancel`
- `POST .../tasks/{taskId}/retry`
- `POST .../tasks/{taskId}/artifacts/{artifactId}/download`

执行控制和产物下载的请求体仅为：

```json
{"requestId":"调用方生成的唯一 UUID"}
```

指派请求额外包含稳定账号 ID：

```json
{"requestId":"调用方生成的唯一 UUID","accountId":"account UUID"}
```

指派只保存账号，不会 arm、启动或触发网页动作；执行仍须使用新的 `requestId` 单独调用 `start`。下载只接受 URL 路径中的稳定 `artifactId`，远程 URL 与保存目录均从应用台账和设置读取。请求体传入 `url`、`saveDir` 或 `directory` 会被拒绝。下载响应只返回结果码、下载任务 ID 和字节数，不返回远程 URL或本地绝对路径。

`GET /v1/accounts` 返回账号稳定 ID、显示名、平台、脱敏健康与可用性、预测剩余额度、忙碌状态及是否需要人工操作。Dola 额外返回 `videoAutomation`，描述当前支持的模型、文本输入、时长和即时额度回读。外部 Agent 使用相同的 `assign`、`start` 和状态查询入口，每个 Dola 任务显式启动。`START_ACCEPTED` 表示本机已接收启动请求，仍需轮询终态。不支持的任务配置返回 `PLATFORM_TASK_UNSUPPORTED`。额度不可核对时暂停，`errorCode=dola_quota_unconfirmed`。

Dola 通过网页原生下载生成本机台账时，`GET .../artifacts` 返回稳定产物 ID、`locallySaved` 和播放器时长。相同的单产物下载接口回读已保存的受绑定文件，返回 `ARTIFACT_ALREADY_SAVED`、下载记录 ID 和字节数。控制响应不暴露本机路径或平台原对话。

应用重启时先核对下载凭据、最终 MP4 文件和原任务运行。三者一致时，Agent 继续用原任务 ID 和产物 ID 查到完成状态。Dola 已受理且尚未下载的任务进入 `manual_submission_observing` 并在原账号续查，Agent 可沿原任务 ID 轮询。工作室从原会话匹配提示词、时长和平台结果后执行原生下载。只记录提交意图、缺少受理会话的任务继续暂停。

`GET .../artifacts` 只返回稳定产物 ID、类型、发现时间、验证状态和是否可下载，不返回远程地址、会话地址或本地路径。

写命令会在主进程和 Renderer 各自重新校验项目、批次、任务归属，然后调用应用现有的依赖、账号健康、额度、任务锁和防重复调度链。控制面不会直接写 `tasks.json`。

`GET /v1/health` 的 `ready` / `rendererReady` 只有在 Renderer 已注册调度桥时才为 `true`。HTTP 存活但 `ready=false` 时不得发送写命令。命令被调度门禁拒绝时返回稳定机器码，例如 `SCHEDULER_PAUSED`、`ACCOUNT_REQUIRED`、`DEPENDENCY_NOT_READY`、`QUOTA_UNAVAILABLE`、`ACCOUNT_ACTION_REQUIRED`、`ACCOUNT_BUSY`、`TASK_LOCKED` 和 `INVALID_TASK_STATUS`，不回显内部页面文案。

## Agent 使用顺序

1. 启动唯一一个带 `--local-control` 的正式实例，等待账号顺序预热；不要并行启动第二个桌面实例。
2. 读取发现文件与令牌文件，调用健康端点；只有 `ready=true` 且 `rendererReady=true` 才继续。
3. 先查询账号，再依次列出项目、批次和任务，用返回的稳定 ID 构造完整路径；不得用显示名称代替 ID。
4. 指派和启动必须是两个独立写请求：先 `assign`，确认成功后由操作者明确决定是否 `start`；不得把指派成功解释为执行授权。
5. 每个写动作生成新的 UUID `requestId`；网络结果不确定时用同一 `requestId` 重试，不得换新 ID 盲目重发。同一 ID 跨命令复用会返回 `REQUEST_ID_CONFLICT`。
6. 查询任务产物并选定单一稳定 `artifactId` 后才能下载；客户端不得传入网页媒体 URL 或文件目录。
7. 遇到账号登录、人机验证、额度、会员、未知弹窗或提交状态不确定，保留任务状态并交由人工处理；不得通过 CDP 或坐标脚本绕过。
8. 工作结束后关闭客户端；若曾开启 CDP，退出整个应用并确认调试端口不再监听。

启动后若健康端点仍为 `ready=false`，客户端应在有限时间内继续只读轮询，不得下发写命令。2.3.5 的 Renderer 会在命令监听注册后的 5 秒启动窗口内幂等重申就绪；超过该窗口仍未就绪应视为运行故障并停止，而不是改用截图坐标绕过。

## 安全边界

接口不支持任意 JavaScript、DOM/CDP、Cookie、localStorage、请求头或账号 Session 读取。返回的任务快照不包含完整提示词、素材绝对路径、音频路径、产物 URL、会话 URL或页面内容。带非本机 Host/Origin 的请求一律拒绝，且不开放 CORS。

每次真正下发的控制命令通过现有应用日志边界记录脱敏审计：动作、结果码、requestId 与项目/批次/任务 ID；不记录提示词、素材、网页内容或平台凭据。

## 开发者短时 CDP 验收

本机受控接口仍然不提供任意 JavaScript、DOM 或 CDP 能力。为了排查 Electron
Webview 的加载、隔离分区和合成问题，2.3.4 另提供一个**默认关闭**的开发者验收入口：

```powershell
& '豆包工作室.exe' --local-cdp
```

默认端口是 `9333`；也可显式指定本机端口：

```powershell
& '豆包工作室.exe' --local-cdp --local-cdp-port=9334
```

该入口固定监听 `127.0.0.1`，不接受监听地址参数，不能暴露到局域网或公网。裸
CDP 能接触页面运行态，因此只允许在有人值守的短时开发验收中使用；禁止读取或
输出 Cookie、Token、Local Storage、完整账号 Session、提示词和素材内容。

验收完成后必须立即关闭控制客户端并退出带 CDP 参数的豆包工作室，随后确认端口
已无监听。日常运行和 Agent 调度应使用前述带令牌、按项目/批次/任务定位的本机
受控接口，不应开启 CDP。
