# 豆包工作室 2.3.9 · Fast 免费限定验收包

Windows x64 本地候选，未签名、未公开发布。解压完整目录，运行「豆包工作室-Fast免费验收.exe」。标题栏应显示「豆包 Fast · 额度估算」。数据目录为 `%APPDATA%\doubao-studio-free-fast`。独立账号、队列、项目和控制服务。不要复制登录凭据或正式任务文件。退出本窗口即可回到原安装版。

## 执行边界

豆包视频任务只接受 Seedance 2.0 Fast。按使用经验，每个账号本地自然日预计 6 点，4–5 秒预计 1 点，6–15 秒预计 2 点。时长还须网页实际可选。其他设备、手动操作、另一份工作室的用量无法自动计入。不要交叉使用同一账号。Dola 使用独立规则。

网页隐藏额度时，工作室核对模型、比例、时长、编辑器、发送按钮与费用提示。通过检查才会记录提交意图并预占本地额度，写入失败则不发送。点击前再次检查。遇到付费、升级、额度不足或未知弹窗就停。未显示价格不保证平台实际免费，预计点数不能当作扣费回执。提交不确定时保留预占，恢复观察不重复扣点。

| Agent 回读 | 处理 |
| --- | --- |
| `fast_model_required` | 模型不符，检查原表。不会自动改为 Mini。 |
| `fast_controls_changed` | 模型、参数、输入区或按钮未能确认。 |
| `free_quote_unconfirmed` | 网页检查异常或超时。不要反复启动。 |
| `local_quota_unavailable` | 预计余额不足或写入未成功，未点击发送。 |
| `free_quote_blocked` | 遇到费用、会员、余额限制或弹窗。 |
| `free_material_confirmation` | 素材授权可能直接触发提交，已暂停。 |
| `submission_uncertain` | 已记录发送意图，先核对原账号原对话，禁止补发。 |

## Agent 运行

在解压目录使用 PowerShell 和 Node.js 24。首次启动时加 `--local-control`。保持程序与工具同目录，勿将工具单独拷到其他目录。只使用与当前包对应的控制服务。

```powershell
& '.\豆包工作室-Fast免费验收.exe' --local-control
node .\studio-agent.mjs health
node .\studio-agent.mjs projects
node .\studio-agent.mjs accounts
```

已导入的批次先查状态。使用真实的项目、批次、任务和产物 ID。下载只接受原任务的产物 ID，不接受外部网址或指定保存路径。

```powershell
$scope = @('--project',$project,'--batch',$batch,'--task',$task)
node .\studio-agent.mjs query @scope
node .\studio-agent.mjs artifacts @scope
# 仅在已核对原任务唯一可下载视频后执行
node .\studio-agent.mjs download @scope --artifact $artifact --request ([guid]::NewGuid().ToString())
```

新任务使用 `validate`、`import`、`query`、`arm`，先查重复与归属。导入默认为待启动。仅按本次授权启动合格任务。详情见同目录 LOCAL_CONTROL.md。暂停、已受理、生成中、可下载、已保存是不同状态，成片还需核对本地文件和实际时长。

## 验收范围

本机启动成功仅说明调度受理。验收时分别记录平台受理、产物归属、下载结果以及文件实际时长。Agent 查询的 predictedQuota 只表示本机估算。
