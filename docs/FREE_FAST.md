# 豆包工作室 2.3.9 · Fast 免费限定验收包

Windows x64 本地候选，未签名、未公开发布。解压完整目录，运行「豆包工作室-Fast免费验收.exe」。标题栏应显示「豆包 Fast · 仅免费」。数据目录为 `%APPDATA%\doubao-studio-free-fast`。独立账号、队列、项目和控制服务。不要复制登录凭据或正式任务文件。退出本窗口即可回到原安装版。

## 执行边界

豆包视频任务只接受 Seedance 2.0 Fast。设置完成后，工作室核对当前编辑器里的模型、比例、时长和发送按钮。当前输入区或发送按钮关联的悬浮提示须明确表示本次生成免费，例如“本次生成将消耗每日免费额度”。本地预计单位、模型可选、没有价格、历史对话或用户输入都不能作为免费依据。没有报价时会暂停，即便账号可用。其他平台仍按各自规则执行。

| Agent 回读 | 处理 |
| --- | --- |
| `fast_model_required` | 模型不符，检查原表。不会自动改为 Mini。 |
| `fast_controls_changed` | 模型、参数、输入区或按钮未能确认。 |
| `free_quote_unconfirmed` | 页面无明确免费信息。不要反复启动。 |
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

已在真实账号核对 Fast、16∶9、6 秒、提示词输入和发送前停止。第 08 镜未获得免费报价，未提交，未出片。此包不能作为真实生成、扣减、下载或批量生产通过的证据。
