# 豆包工作室 2.3.9 批量验收候选

2026-12-12，Windows x64，未签名、未发布。开发分支 `codex/doubao-dola-compat`，本次修改前版本 `9f7bf6e`。安装版 2.3.8 的 app.asar 与交接记录摘要一致，候选还包含该工作树已有的 Dola 与账号识别修复。

## 12 月 12 日追加验收

真实账号第 08 镜使用独立的 [Fast 验收包](./FREE_FAST.md)。原表第 9 行是纯文本任务，已核对提示词、16∶9、6 秒和 Seedance 2.0 Fast。原任务发送一次，Agent 通过指定运行回复一次“确认”。平台明确提示使用每日免费额度。工作室按用户提供的每日 6 点规则预占 2 点，实际扣点与余额不可见。正式队列原行仍未启动，切勿重复生成。

平台提示生成完成时，消息中只有封面。界面辅助打开一次预览后，Agent 在原会话回读到唯一视频，原运行状态为 done，输出数为 1。下载一次得到 318876 字节的 MP4，1280×720，6.08 秒，145 帧，H.264 和 AAC，完整解码通过。片尾双手动作与制作单不同，待剪辑复核。正式安装文件和任务文件校验值保持不变。

后续候选增加唯一封面悬停和附件数回读。新任务自动触发确认、自动加载封面仍需真实连续验收。带图任务未在本次提交范围内。以下为此前批量候选的用法和历史记录。

## 使用边界

交接快照中前 3 行在进入视频模式时失败，其余 9 行是待启动。旧版模拟轨迹存在误点推荐问题后再点视频按钮且最终报成功的情况。现场缺少点击事件和平台流水，无法判定历史问答的来源或是否实际扣费。原批、S09 和其他正式任务均未纳入测试，不要用候选包导入或补跑它们。

解压整个目录。程序名为“豆包工作室-批量验收”，独立使用 `%APPDATA%\doubao-studio-batch-preview`。不要复制正式数据、凭据、分区或快捷方式。需要 Agent 时从候选目录运行以下命令，CLI 使用 Node.js 24。仅在同一 Windows 用户下使用，保留完整目录结构。

```powershell
& '.\豆包工作室-批量验收.exe' --local-control
node .\studio-agent.mjs health
node .\studio-agent.mjs projects
node .\studio-agent.mjs accounts
```

程序单实例运行。已有窗口若未启用本机控制，另开窗口不会启动服务。CLI 在候选程序旁默认读候选发现目录。仓库脚本默认找正式发现目录，验收时需显式传 `--control "$env:APPDATA\doubao-studio-batch-preview\DoubaoStudioControl"`。健康检查必须返回 ready。不得粘贴令牌。

## 界面操作

1. 先确认任务调度栏的项目和导入按钮提示中的项目 ID。两个开关用于下次导入。导入完成后再开启不会补跑。手工添加任务仍沿用原有的自动指派偏好。
2. 最近一次 CSV 批次的摘要显示已指派、待启动和可调度数量。悬停可查逐行原因。待启动不参与调度。排队表示已有执行授权，仍受暂停、账号占用和依赖门禁约束。
3. “启动本批”会重新检查行数、状态、运行记录、账号、预计额度和依赖。失败、已运行、已提交、未指派、受阻和 Dola 任务都不经此入口启动。依赖未满足的行保留 hold，条件恢复后需另行授权。额度单位是工作室的本地估算。
4. 视频入口只匹配当前编辑区的完整标签，菜单须与触发器关联。进入后核对选中状态、模型和参数控件。推荐问题、同名多入口、未知弹窗和会话切换均不能作为成功依据。入口诊断区分 entry_missing、controls_missing、menu_missing、entry_covered 和 unknown_dialog。推广仅处理同一弹窗内的明确稍后提醒或关闭按钮，消失后才继续。CSV 素材授权需人工处理。

## Agent 示例

下面仅为仿真样本示例。先准备独立的测试文件和实际存在的目标项目 ID。仅对获准执行的样本使用启动命令。

```powershell
$project = 'default-project'
$request = [guid]::NewGuid().ToString()
node .\studio-agent.mjs validate --project $project --request $request --file .\fixture.csv
node .\studio-agent.mjs import --project $project --request $request --file .\fixture.csv
```

CSV 支持 UTF-8 BOM、引号、逗号和换行。表头可使用 `prompt,mode,model,duration,aspect_ratio,attachments,audio,account,depends_on,dependency_policy`。错误与回执中 row 从第一条数据行算 1。沿用桌面格式，depends_on 用含表头的行号，首条数据行是 2，多项以竖线分隔。支持账号 ID、唯一名称及平台前缀。

在线入口上限 1 MiB、500 行。素材只允许 `assetRootId=studio`，在候选数据目录下建立 `DoubaoStudioAssets` 文件夹，使用相对路径。最多 9 张 JPG、JPEG、PNG 或 WebP 和一条 MP3、WAV、M4A 或 AAC，每个文件大于零且不超过 20 MiB。按扩展名和文件属性校验，拒绝路径逃逸及链接。摘要针对原始 CSV 字节，不证明素材内容未变化。导入策略默认 `preserve_then_fill_missing`，也可用 `preserve` 仅保留原指派。

真实导入与批次行回执一次落盘，返回 projectId、batchId、requestId、contentSha256、createdCount、reusedCount、rows。校验不消耗请求号。断线时用原请求号、原参数重放，摘要或策略改变会冲突。相同输入换号会报重复，旧版无摘要时比对项目内整批行序、提示词、参数和附件。持久回执随任务保存，删掉整批后无法提供历史去重。不要用换号重试解决不确定状态。

```powershell
$batch = '<导入回执中的 batchId>'
node .\studio-agent.mjs query --project $project --batch $batch
$arm = [guid]::NewGuid().ToString()
node .\studio-agent.mjs arm --project $project --batch $batch --count 12 --request $arm
node .\studio-agent.mjs query --project $project --batch $batch
```

count 是批次总行数。独立执行授权下也可用 `import-arm` 替代上述 import 和 arm，参数同 import，启动请求号自动追加 `-arm`。不确定时保留两条回执，先查询实际状态。armedCount 只代表授权数量。排队、受理和出片须分别核对。

```powershell
$task = '<任务 ID>'
$run = '<查询返回的 runId>'
$read = [guid]::NewGuid().ToString()
node .\studio-agent.mjs reconcile --project $project --batch $batch --task $task --run $run --request $read
node .\studio-agent.mjs query --project $project --batch $batch --task $task
```

观察限已绑定的豆包视频，回执 OBSERVING 后持续查询。只在原运行、账号、会话及唯一提示词对应的生成回复中取唯一 HTTPS 视频。旧确认卡后出现明确生成回执才更新阶段。观察窗口最长 15 分钟，连续无法关联约 30 秒转人工复核。没有可靠绑定、折叠的提示词、仅有 blob 地址、多个视频或陌生结构时可能无法恢复。回读不自动下载，已有产物可沿用原 artifact 查询与下载接口。done、outputCount 和 artifact ID 均应核实。Dola 继续走已有单独启动及恢复路径。

## 第 08 镜补充验收（2026-12-12 晚）

按用户授权，正式版正常退出后，单次临时构建沿用所选豆包账号原分区。任务、控制服务和下载台账与正式版分开。此构建没有导出登录凭据或加入交付包。恢复正式版后安装文件和正式任务文件摘要均与切换前相同。

第 08 镜取自制作单第 9 条，6 秒横屏。单行校验、导入、指派、启动和 Agent 状态查询已跑通。原任务未启动。隔离任务只运行一次，在写入提交意图前停止，轨迹为 `composer:menu_missing:1:trigger`。没有生成回执、产物或下载。平台扣减未知。

只读复查发现推荐区域外层包住了整个编辑区，导致旧版排除合法技能栏按钮，随后进入没有关联菜单的对话选择器。源码已将例外限定到编辑区内部、同组有可见技能、标识与完整文案均匹配的按钮。新增外层推荐容器、内层推荐按钮、更多按钮、无技能栏和重复入口的回归测试。旧候选包不含此修复。修复后尚未再次提交真实视频，不能据此认定真实出片通过。

## 第 08 镜第二次运行与模式复查

使用 `93002d7` 对同一条隔离任务复验。工作室选对了视频按钮，但在 16 轮检查后返回 `composer:controls_missing:1:entry`，未写入提交意图。Agent 回读 0 个产物。现场检查发现模型和参数控件已挂载，当前模式由嵌套的两层 `skill_input_exit_button` 表示。

补修后只把同一个技能的嵌套标签当作模式证据，不点击退出按钮。多个独立标签、模式不符或缺失参数仍不能通过。空白输入区实测一次进入视频模式，连续三次只读复查均就绪，没有追加点击。该检查不含提示词、参数设定、提交和下载。完整校验 58 个文件共 1201 项通过，ESLint 0 错误、147 个警告。

## 第 08 镜第三次运行与参数菜单

用户限定免费额度、Seedance 2.0 Fast、16∶9、6 秒。使用 `c9531ef` 和只用于本次隔离验收的发送前限制，未允许 Mini。任务进入了视频模式，随后在配置参数后的输入区检查停止，轨迹为 `composer:entry_missing:0`。任务保持失败，没有提交标记、平台回执、产物或下载。工作室本地估算不能证明免费或实扣。

在空白页单独复现时，模型、比例、时长都正确，但参数菜单仍展开，覆盖了编辑器中心。补修仅在按钮与菜单存在明确关联、时长滑块唯一且与目标相符、无对话框并且焦点在滑块时发送一次 Escape。菜单收起后再次核对参数和编辑区。真实空白页回读 Fast、16∶9、6 秒，连续三次只读检查就绪。没有重启生成任务，仍未验证真实免费出片。临时构建的费用检查不在通用安装版中。

## 首轮验收与回滚

- 使用独立 Electron 数据目录和模拟网页，拦截测试实例的 HTTP/HTTPS。5 个模拟账号均就绪。快速切换两个开关后从设置读回均为开。实际调用候选 CLI 校验新增 0、在线导入 12 条 hold、UI 摘要 12/12。模拟前 3 条失败后仅授权其余 9 条，重复相同启动请求未新增任务，确认首个运行记录已建立即退出。没有将这 9 条统计为出片。
- 自动化覆盖入口完整点击轨迹、推广和遮挡、账号重名、无额度、越界素材、依赖循环、错项目、重复请求、重启、刚指派即启动、错运行与重复登记。运行 `pnpm run validate`。本机 esbuild 大文件临时传输遇到 Windows 删除拒绝，最终验证仅在构建进程采用内存传输。类型、工程检查、58 个文件共 1191 项测试、渲染与主进程构建通过，ESLint 0 错误、147 警告。
- 独立未签名包空配置启动后 CLI 健康检查 ready，默认项目 0 任务、0 账号。退出后控制发现文件已清除。真实平台控件、扣费、真实生成及下载均未验证。确认后的回读和重启登记有分层自动化测试，尚未在 Electron 中完整连跑。
- 回滚只需退出候选版，使用原正式版快捷方式。正式版安装文件摘要保持 `B75C9B0DC8C4480526A2033F39C3B5DBBFDE59E9B40209943C66D6607082436C`。不要将候选数据覆盖回正式目录。源码撤销可在干净分支上反向提交本次修复。未创建标签、未发布、未替换正式版。
