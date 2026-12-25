# pirten-redact

仅对 **Pirten** 供应商的出站请求做文本脱敏：把正文中的凭据、密钥或序列号替换为 `[REDACTED]`，本地对话原文保持不变。

## 作用范围

- 只处理真正发往 `pirten` 的请求（`ctx.provider.id === 'pirten'`；当请求缺少 provider 时，仅匹配 `model` 以 `pirten/` 开头的请求）。其他供应商、路由组原样透传。
- 递归扫描请求体中的用户消息、系统提示、工具参数和工具结果，但**不会**改写图片地址、文件数据、调用 ID 等协议标识或附件字段。
- 命中以下规则时替换匹配到的文本：
  - `Bearer ...` 令牌
  - 常见 API Key 前缀：`sk-`、`rk-`、`pk-`、`api-`、`token-`（含 `proj-` / `live-` / `test-` / `ant-` 变体）
  - GitHub 令牌：`ghp_`、`gho_`、`ghu_`、`ghs_`、`ghr_`、`github_pat_`
  - AWS Access Key：`AKIA...`
  - JWT：`eyJ...`
  - 键值赋值：`api_key=`、`secret:`、`token:`、`password:`、`serial_number:`、`license_key:`、`授权码：`、`序列号：`、`密钥:`（保留字段名，值替换为 `[REDACTED]`）
  - 分组序列号/授权码：如 `ABCDE-FGHIJ-KLMNO-PQRST`（要求至少含一个字母，避免误伤日期）
- 若敏感内容无法安全替换（例如命中受保护字段、函数调用参数替换后不再是合法 JSON），本地返回 **403** 拦截，不发送残缺请求；不会静默泄露或破坏工具/结果配对。

## 安装与配置

Magpie 插件页添加本地目录 `pirten-redact` 并启用，或执行：

```powershell
$plugin = (Get-Location).Path
magpie plugin add $plugin
```

插件选项：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `provider` | `pirten` | 需要脱敏的供应商 ID |

```powershell
magpie plugin options pirten-redact '{"provider":"pirten"}'
```

## 示例

输入（出站文本）：

- `authorization: Bearer eyJhbGciOi...`
- `api_key=sk-proj-0123456789abcdef...`
- `授权码：VMProtectPro2026`
- `序列号 ABCDE-FGHIJ-KLMNO-PQRST`

输出：

- `authorization: Bearer [REDACTED]`
- `api_key=[REDACTED]`
- `授权码：[REDACTED]`
- `序列号 [REDACTED]`

## 说明与限制

- 插件只做正则匹配，无法判断代码所有权、图片内容或未被规则覆盖的自定义格式；请勿主动提交真实凭据。
- 替换后的文本与本地历史不同，Pirten 站方可能提示历史内容发生变化。
- 本插件为同步网关中间件，不弹 Toast；命中受保护字段无法安全替换时，请求会收到本地 403 拒绝。
