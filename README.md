# magpie-dumate

OpenCode & Magpie provider plugin for **Baidu DuMate（百度搭子，qianfan 桌面版）** personal points.

把 DuMate 账号的个人模型积分额度接入 Magpie：登录后即可在任意 agent 里使用
`dumate/model-text`（智能路由）等模型，调用消耗 DuMate 积分。
企业版（企业工作台账号）同样支持，见下文「企业版」。

## 当前版本：0.7.0（2026-12-26）

- **双端签到**：官方把每日签到拆成 Web/手机端 + PC 端后，插件现在两端各自独立
  `GET → POST → GET`；Web 已领 200 会继续领 PC 的 300，Cookie 按 origin 隔离，
  验证码 / 风控 / 登录过期立即停止。
- **桌面端企业席位**：桌面客户端登录的是企业租户时，自动按企业席位处理（`ent:` 账号键、
  企业 token 端点与 `X-Dumate-Prd-Source: enterprise`），不再误当个人席位。
- **`model-text` / `dm-auto-model/text.L0` 实际后端是 DeepSeek V4.1 Flash**：2026-12-26 实测
  `X-Dumate-Gw-Realmodel: deepseek-v4.1-flash-low-latency-1017`；显示名已标注。
- **DeepSeek 等 `model-tm-*` 恢复显示**（#28）；`channel_denied` 也纳入自动剔除。
- **权限仍以账号为准**：直调 `model-tm-deepseek` 在本机账号仍 403；想用 DeepSeek 选
  `model-text` / `dm-auto-model/text.L0`。

0.6.x 的社区整合与修复见下方[变更记录](#变更记录)。

## 功能

- **跨平台桌面登录识别**（0.3.0 起）：macOS `~/Library/Application Support/qianfan-desktop-app/`、
  Windows `%APPDATA%\qianfan-desktop-app\`、Linux `$XDG_CONFIG_HOME/qianfan-desktop-app/`。
  `DUMATE_USER_DATA_DIR` 在任何平台都优先。0.2.1 只拼 `%APPDATA%`，在 Mac / Linux 上
  该变量为空、退化成相对路径，桌面登录态永远找不到——这正是 0.3.0 修复的跨平台问题。
- **真实模型清单**（0.3.0 起）：从**当前激活账号**的
  `<数据目录>/qianfan_desk_xdg/<账号>/config/opencode/opencode.json` 读取
  `provider.QianfanPersonalQuota.models`，只导入 id / 名称 / 上下文与输出上限 / 输入模态，
  排除内部任务路由、mock、OCR、向量与重排入口（`model-tm-*` 例外：tm 档位是真实对话模型，
  含 DeepSeek；见 0.6.1）；对重复 API id 去重。纯元数据快照独立保存在
  `~/.config/magpie/magpie-dumate/models.snapshot.json`，源文件删除或损坏时用最近一次有效清单，
  新装且无快照时回退包内带日期的参考清单。**清单存在 ≠ 账号有调用权限。**
- **模型调用**：`https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions`（OpenAI 兼容），
  凭据链路 = Cookie → `/api/dumate/app/token/get` 换 gateway token → `Authorization: Bearer`。
  token 自动缓存与续期（服务端有效期约 14 小时，插件每小时主动刷新）。
- **请求变换（0.5.0 / 0.6.0）**：补云端网关要求的整套桌面请求头（`X-Dumate-Client-Type: desktop`、
  `dumate-version`、`X-Requested-With`、`Origin` / `Referer`、`X-Dumate-Prd-Source`、
  `X-Dumate-Account-Id` 与 `csrftoken`，均取自当前登录态/本机客户端，缺失不编造）；模型名路由
  （`[1M]` 后缀剥离、`glm-5→glm-53` 版本替代带诊断头、未知模型显式拒绝）；
  `max_tokens` 预算钳制与 400 上限自学习（见「预算钳制与模型路由」）。
- **每日签到（双端）**：magpie `checkin` hook 分别处理 Web/手机端与 PC 端官方入口，
  两端独立判断、独立领取，积分只按 `totalPoints` 前后差额计算（Settings → Usage → Plugins 开关）。
- **余额展示**：magpie `usage` hook，在 Usage 页显示剩余/总积分、最近到期积分包；
  额度窗口按 Magpie 的 credits 形状上报，Usage 卡片还会显示「每天用掉的积分」。
- **四种登录方式**：
  1. 桌面端登录态复用（读取本机 `qianfan-desktop-app/auth.json` + `.cookie-key`，**只读**）
  2. 浏览器登录（无需安装 DuMate：打开 login.bce.baidu.com 登录后，从 DevTools → Network
     复制请求头的 `Cookie` 整行——关键 Cookie 是 httpOnly，`document.cookie` 拿不到）
  3. 手动粘贴 Cookie 字符串
  4. 企业版（企业工作台 Cookie，需先在插件选项配置 `enterpriseBase`，见下文「企业版」）
- **图标**：magpie 有**两条互不相通的取图路径**，两处都要给，少一处就有地方是空框：

  | 显示位置 | 取图来源 | 本插件的声明处 |
  |---|---|---|
  | 已安装列表、provider 行、登录对话框 | 运行时 `auth.icon`（插件代码算出来的） | `index.mjs` 的 `auth.icon` |
  | **插件 → 发现 → GitHub 商店卡片** | **只读 `package.json` 的 `magpie.icon`** | `package.json` 的 `magpie.icon` |

  商店卡片那条是最容易漏的：magpie 扫 GitHub 时只 `fetch` 仓库根目录的 `package.json`
  （`internal/plugin/github.go`：`t.Icon = ownIcon(pj.Magpie.Icon)`），
  **根本不看插件目录里的 `icon.png` / `icon.svg`**。字段缺失时 `ownIcon()` 返回空串，
  前端 `logo()` 拿到空值就画一个空心线框占位——看起来像"图没上传成功"，其实是一个字都没写。

  `magpie.icon` 的格式约束（`internal/plugin/market.go` 的 `ownIcon()`）：
  必须是 `https://` 或 `data:image/` 开头的字符串，长度上限 `3<<19`（1.5 MB），否则一律丢弃。

  运行时 `auth.icon` 按此顺序取第一个可用的：
  1. 插件目录内自带的 `icon.png`（**推荐**，插件自包含，换机器也能用）
  2. 本机已安装 DuMate 的官方图标（256 → 128 → 512，只读借用，不复制）
  3. 插件目录内自带的 `icon.svg`（矢量兜底）
  4. 空串 → magpie 默认方块

  任何一级读取失败都只会降级，不会影响 provider 加载。

  **当前实际使用**：`icon.png` 取自客户端 `icons/256x256.png`（31.8KB），已随插件自带；
  `package.json` 的 `magpie.icon` 内嵌的是同一张图（base64 后 43,466 字符）。
  **换图标时两处都要改**：改了 `icon.png` 之后要重新生成 `magpie.icon` 再提交，
  否则商店卡片会一直是旧图。
  **选哪一张**：用 `256x256.png`，不要 `512x512.png`（101.5KB）或 `1024x1024.png`（244.6KB）——
  magpie 只在插件卡片和 Installed 行渲染，实际尺寸 20–40px，256 与 512 缩到这个尺寸无可辨差异，
  但 base64 编码后体积只有三分之一（插件加载时每次都要编码，`package.json` 也要重写一遍）。
  不要把 `trayTemplate.png` 拿来用，那是 macOS 菜单栏的纯黑剪影，深色主题下会整个消失。

## 安装

前提：`magpie` 命令能被解析到。Magpie 是绿色单文件版，**默认不会进 PATH**，
所以先确认一次：

```powershell
magpie --version
```

报「无法将 magpie 项识别为 cmdlet」就说明它在 PATH 外。用完整路径调用，
或把所在目录加进用户 PATH（只对之后新开的终端生效）：

```powershell
# 方式 A：完整路径调用（把 <magpie 目录> 换成实际位置）
<magpie 目录>\magpie-windows-amd64.exe plugin add <本插件目录>
<magpie 目录>\magpie-windows-amd64.exe plugin login dumate

# 方式 B：把 magpie 所在目录加进用户 PATH
$d = "<magpie 目录>"
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path","User") + ";$d", "User")
```

PATH 配好后就可以简写：

```bash
magpie plugin add ./magpie-dumate
magpie plugin login dumate
```

> Windows 上可以在 PATH 里的某个目录（例如 `%APPDATA%\npm`）放一个 `magpie.cmd` 转发到 exe，
> 之后 `magpie` 就能直接用。注意**不要把 exe 本身改名**：Magpie 的 WebView2 用户数据目录
> 是按 exe 文件名生成的，改名会让 `%APPDATA%\<原名>` 被弃用，登录态和缓存看起来就"消失"了。

### 不想用命令行？直接改配置登记（等价于 `plugin add`）

`plugin add <本地目录>` 做的事其实就一件：往 `~/.config/magpie/plugins.json` 的 `plugins` 数组里
加一条 `spec`。所以手工加一条完全等价，**不需要把插件文件复制到 `.config/magpie` 里**：

```json
{
  "plugins": [
    { "spec": "<本插件目录的绝对路径>" }
  ]
}
```

改完重启 Magpie 即可。本地目录是**原地加载**（官方原文 "a folder is loaded where it is;
nothing is installed"），所以以后改 `index.mjs` 只要重载就生效，不用重新 `add`。

### 🔴 一个插件 = 一条 spec，没有"写个 magpie 就都连上"

这是最容易误解的地方。`plugins.json` 的结构是 `{"plugins": [{"spec", "off"?, "options"?}]}`，
**每条 spec 只指向一个插件模块入口**，Magpie **不会扫描父目录去发现子插件**。
即使所有插件都放在 `magpie/` 下，`plugin add ./magpie` 也只会尝试加载 `magpie/` 自身的入口文件，
不会把 `magpie/magpie-dumate`、`magpie/magpie-plugin-xxx` 自动注册进来。

所以：

- **每加一个新插件 = 新增一条 spec**，逐条加，没有捷径。
- `magpie/` 只是**你放源码的目录**，不是 Magpie 的插件注册单位。
- 一个 spec 内部可以导出多个 provider/hook（那是同一个包的事），但那不减少 spec 条数。

运行时可以把 `plugin-providers.json` 当作验证依据：它是 magpie 生成的缓存，
每个条目形如 `{"id":"dumate","spec":"D:\\...\\magpie-dumate"}` —— **id 与 spec 一一对应**。

> ⚠️ 不要手工把插件文件夹塞进 `.config/magpie/plugins/node_modules/`。那个目录由 Magpie 用
> `bun install` 按 `plugins/package.json` 的依赖清单维护（npm / git 装的包才落地在这里），
> 手工放进去的包在下次安装依赖时会被清掉。本地插件就走 `spec` 绝对路径，不需要复制。
>
> 手工改 `plugins.json` 前先备份。建议先退出 Magpie 再改：GUI 运行时会持有插件列表状态，
> 在这个状态下改文件有被回写覆盖的风险（这一点属预防性建议，未做专项验证）。
>
> 改完不生效时：终端里每条 `magpie` 命令都会新起一个 host，所以总能读到最新目录内容；
> GUI 则需要**关掉再打开该插件**（Plugins › Installed 里的开关），让它重新加载。

## 登录方式说明

1. **桌面端登录态复用**（推荐）：读取本机 `qianfan-desktop-app/auth.json` + `.cookie-key` 解密复用，只读不写。
2. **浏览器登录**（免装 DuMate）：打开登录链接 → 登录跳转到 console.bce.baidu.com 后，F12 → Network 面板 → 任一请求的 Request Headers 里复制 **Cookie 整行值** 粘贴。
   注意：关键登录 Cookie（BDUSS/STOKEN/bce-sessionid）是 httpOnly，`document.cookie` 拿不到，必须用 Network 面板的请求头。
3. **手动粘贴 Cookie 串**：同上来源，需包含 `bce-sessionid`。
4. **企业版登录**：见下一节「企业版」，需要先配置企业工作台域名。

登录后 Cookie 过期时（约几周）：方式 1 重新执行 `magpie plugin login dumate` 即可（若 DuMate 客户端重新登录过，插件 refresh 会自动跟随新 Cookie）；方式 2/3 需重新复制粘贴。

## 每日签到（双端）

官方当前把每日登录积分拆成两个独立入口：

| 端 | Origin | 所需 Cookie | 请求形态 |
|---|---|---|---|
| Web/手机端 | `https://dumate.baidu.com` | `BDUSS` | 动态 `dumate-version`、`X-Dumate-Client-Type: desktop`（浏览器 UA/Origin/Referer） |
| PC 端 | `https://console.bce.baidu.com` | `bce-sessionid` + `bce-user-info`（csrftoken） | 动态 `dumate-version`、`X-Dumate-Client-Type: desktop` |

2026-12-25 受控实测确认：Web origin 使用 `X-Dumate-Client-Type: web` + `dumate-version: 1.0.0`
POST 会返回 `410105`。Baidu 当前门禁要求两个 origin 都携带动态 `dumate-version` 和
`X-Dumate-Client-Type: desktop`；Web 仍保留浏览器 UA/Origin/Referer，不伪造 Device-ID，也不重试或切换二次请求。

规则与限制：

- 两端各自执行 `GET loginBonusInfo → 按 hasIssued 决定是否 POST loginBonus → GET 复核`；
  每次 `checkin` 每端最多 POST 一次，不自动重试或绕过风控。
- 一端的 `hasIssued=true` 不代表另一端已领。`issuedToast` 明确提示另一端点可领时继续处理；
  两端均有可用 Cookie 时永远分别检查，不因单端已完成而提前结束。
- Cookie 只发送给域名匹配的 hostname；没有域名信息的 Cookie 不外发。只有 `BDUSS` 时只走 Web，
  只有 console 会话时只走 PC；缺少 PC csrf 或提示中另一端的 Cookie 时会明确失败，不误报 `done`。
- 任一端确认到账即返回 `claimed`，全部完成返回 `done`，全部失败返回 `failed`；部分失败会在
  `message` 中按端分别说明。只有所有结果均为 `done`/`claimed` 且没有未解决的跨端提示时才设置
  北京时间次日零点 `until`；`inactive`、状态未确认或部分失败都保持可重试，不锁到次日。
- `410105` 映射为版本门禁错误，不标记登录失效；验证码、风控或登录过期会立即停止本次签到。
- 不依赖本机安装 PC 客户端，也不生成或伪造设备 ID。Web 请求形态来自公开客户端实现的交叉核对，
  本次补丁只做离线 mock 验证，未使用真实账号调用接口。

## 企业版

企业版走的是企业工作台（`https://<slug>.dumate.cn` 这类租户域名），Cookie 与个人版
（console.bce.baidu.com）完全不同，凭据链路是：

```
工作台 Cookie → GET {企业域名}/api/dumate-enterprise/app/v1/user_token（约 14 小时有效）
              → 同一个网关 https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
                并带 X-Dumate-Prd-Source: enterprise
```

网关是同一个，但**企业版令牌与个人令牌互不通用**：企业 seat 必须带
`X-Dumate-Prd-Source: enterprise`，带 `personal` 会被网关 401；反之个人 seat 也只认 `personal`。
插件按 seat 里的 `enterprise` 字段区分两条链路（token 缓存也按端点隔离，不会串）。

### 配置

先给插件设置企业工作台域名（协议必须是 `https`，必须是 `dumate.cn` 裸主机名，末尾斜杠会被忽略）：

```bash
magpie plugin options magpie-dumate '{"enterpriseBase":"https://<slug>.dumate.cn"}'
```

然后在 `magpie plugin login dumate` 里选「百度搭子企业版（企业工作台 Cookie）」：
打开 `{enterpriseBase}/ent-app` 登录后，从 DevTools → Network 复制任一请求的
**Cookie 整行值** 粘贴（企业 Cookie 名与个人版不同，且关键项是 httpOnly，
`document.cookie` 拿不到）。插件会用 `{enterpriseBase}/api/dumate-enterprise/app/v1/user` 探测一次，成功才收下。

### 与个人版的差异

- **没有个人签到**：`checkin` 对企业 seat 直接返回 `inactive`（企业版没有个人签到），不发起任何请求。
- **余额**：企业资源点在企业管理后台，插件侧拿不到数字；Usage 页只显示
  `资源点见企业管理后台`，以及当前登录的企业名/显示名。
- **登录态校验**：`{enterpriseBase}/api/dumate-enterprise/app/v1/user` 返回 401 或 302 到百度登录页即视为失效，提示重新登录。
- **账号键**：同一人可同时持有个人 seat 与企业 seat（两个积分池），企业 seat 的 accountId 带
  `ent:` 前缀，避免顶掉个人登录。

## 测试

测试全部在 `tests/` 目录（`tests/run-tests.mjs` 是统一入口，`tests/tools/` 放脱敏与验收工具；根目录只放运行时文件）。

```bash
node tests/run-tests.mjs --quick   # 29 个离线套件，不联网不耗积分（约 2 分钟）
node tests/run-tests.mjs           # 全部 41 套件（真实调用网关，消耗少量积分）
node tests/run-tests.mjs test-smoke test-stress   # 只跑指定套件
node tests/run-tests.mjs --quick test-unit test-static   # 只跑指定离线套件（秒级）
```

> 只改文档/单模块时用最后一行挑套件跑，能秒级得到反馈。
> 套件数量以 `tests/run-tests.mjs` 的 `OFFLINE`/`ONLINE` 名单为准，本节数字由 `test-docs-audit` 断言把守；
> 用例数随迭代变化，不写进文档，以 runner 合计行为准。

**换台机器能跑吗？** 离线套件在**任何机器**上都能跑：其中三个（`test-points-audit`、
`test-client-fingerprint`、`test-windows-paths`）需要本机 DuMate 登录态做真实数据比对，
拿不到时会打印 `SKIP` 并以 0 退出，不算失败。联网套件则**必须**有可用登录态，否则会报错。

<details><summary>各套件明细</summary>

| 套件 | 覆盖 |
|---|---|
| test-unit | 纯函数：Cookie 解析/域过滤/引号/csrf/容错 |
| test-static | 代码走查：缓存/头清理/泄漏面/失败信息 |
| test-config-edge | config/models hook 契约与幂等 |
| test-checkin-branches | checkin 五分支（fetch mock） |
| test-checkin-dual-end | Web/PC 双端签到、部分领取、Cookie 隔离与错误门禁（全离线 mock） |
| test-desktop-paths | 桌面登录路径矩阵 + auth.json 容错 |
| test-macos-paths | 三平台路径 / 覆盖优先级 / 激活账号定位 / 目录注入防护 |
| test-model-catalog | 模型元数据隔离 / 别名去重 / 快照回退 / 推理白名单与档位矩阵（含头部档位） |
| test-model-permissions | 网关模型权限：/models 缓存 / 合并后过滤 / 403 剔除 |
| test-enterprise | 企业版：工作台域名校验 / 企业 token 端点隔离 / 企业标记 / usage / checkin / 个人对照 |
| test-desktop-enterprise | 企业版桌面登录态：enterprise 标记 / `ent:` 账号键 / refresh 保留 / `/models` 企业头 |
| test-token-lifecycle | token 单飞 / 刷新边界 / 异常形态 |
| test-delivery-review | 交付链审查（指引/文档/报错/路径） |
| test-edge-cases | 401 自愈 / windows 计算 / null 字段 / X-Magpie-Effort 头消费 |
| test-daily-quota | 每日积分包 / 今日用量 / 分包到期剩余 |
| test-issue-fixes | 上游 issue 回归：#3 多账号 seat / #13 设备头 / #14 残留目录 / #6 上游入口唯一 |
| test-bug-regression | 已修 bug 的回归哨兵（6 个专杀用例） |
| test-determinism | 跨套件确定性（两轮签名比对） |
| test-upgrade-compat | 旧 seat / 脏 cookie / getAuth 抛错防御 |
| test-security | 凭据生命周期 / 域名白名单 / 泄漏面 |
| test-sse-robustness | SSE 变体：CRLF / 大 chunk / 截断 / 错误体 |
| test-docs-audit | README 与 runner/模型/bug 记录的一致性自检 |
| test-request-transform | 0.5.0 请求变换：身份头注入/防伪造/模型路由/未知拒绝/[1M]（全离线 mock） |
| test-budget-clamp | 0.5.0 预算钳制：floor/cap 矩阵/策略开关/400 上限学习/缓存卫生（全离线 mock） |
| test-smoke | 全链路冒烟 |
| test-stream-tools | SSE / tool_calls / 大 payload / 错误格式 |
| test-concurrency | 并发 / 坏凭据 401 / 缓存复用 |
| test-browser-login | 浏览器登录方式端到端模拟 |
| test-loader-real | Request 对象 / 流式工具 / refresh 三态 |
| test-multi-turn | 多轮上下文 / system / 参数透传 / 压力 |
| test-checkin-real-fields | 签到真实响应字段核对 |
| test-agent-session | agent 综合演练（多轮+并发工具+流式） |
| test-stress | 30 并发混合 / 断流 / 恢复 |
| test-model-routing | 智能路由观测 / 响应字段完整性 |
| test-perf-baseline | 性能基线：token 链路 / TTFB / 分位数 |
| test-points-audit | 积分守恒对账（本机凭据，仅本地可跑） |
| test-client-fingerprint | 请求指纹与真实客户端一致性（UA/Cookie/csrf） |
| test-release-ready | 发布就绪：版本/文件清单/语法（非 runner 套件见排除清单） |
| test-windows-paths | Windows 路径矩阵：空格/中文/缺失 APPDATA/反斜杠 |
| test-privacy | 隐私最小化：外发域名白名单/请求头清单/无机器信息 |
| test-llm-edge | LLM 边界：特殊字符/长输入/角色序列/参数边界 |

</details>

注意：`model-text` 是推理路由，`max_tokens` 给太小（≤64）时推理思考会吃光配额导致 content 为空、finish_reason=length——这是上游特性，不是插件问题。

## 模型

插件按三层合并，后一层覆盖前一层同 id 的条目：

1. **固定回退表**（没有 DuMate、没有快照时的保底，provider 仍能注册）：

   | ID | 说明 | 实际后端（2026-12-26 实测） |
   |---|---|---|
   | `model-text` | 智能路由（桌面端同款默认） | **DeepSeek V4.1 Flash**（`deepseek-v4.1-flash-low-latency-1017`） |
   | `dm-auto-model/text.L0` | Auto L0 路由 | **DeepSeek V4.1 Flash**（同上） |

   也就是说：**想要 DeepSeek，直接选 `model-text` 或 `dm-auto-model/text.L0` 就行**；
   它们不是"另一个模型"，当前后端就是 DeepSeek V4.1 Flash。自动路由可能随上游调整，
   以响应头 `X-Dumate-Gw-Realmodel` 为准。L1/L2 档不是 DeepSeek：参考实现实测
   `text.L1` → kimi-k3、`text.L2` → qwen3.8-max（本机未逐一复测）。

2. **真实清单**（0.3.0 起）：当前激活账号 `opencode.json` 里的对话入口，带真实
   `limit.context` / `limit.output` 与输入模态。显示名可能只是别名（例如旧配置的
   `glm-5` 实际调用 `model-text`），插件会把真实 API id 标进名称。
3. **用户在 magpie 里手动添加的模型与自定义设置**：优先级最高，导入不会覆盖。

本机 2026-11-13 实测：源文件 45 个条目，排除内部任务路由、mock、OCR、向量、
重排与专用文生图入口后得到 **22 个对话入口**，含 `deepseek-v41-flash`
（渠道声明 1,000,000 输入/上下文、384,000 最大输出、支持图像输入）。
这是**渠道声明值，没有做百万 tokens 极限测试**；不同账号、不同客户端版本清单数量会不同，
清单存在也不等于有调用权限。

包内 `models.default.json` 是 RanceLee 在 2026-11-13 分享的参考清单（`asOf` 带日期），
**只在源文件与快照都不可用时使用**，既不是本机实测，也不承诺账号能调用其中每个模型。

### 推理档位（0.4.0）

magpie 宿主把你在界面里选的推理档位放在 `X-Magpie-Effort` 请求头里传给插件
（宿主不改写请求正文），插件把它注入发给 DuMate 网关的正文；正文里显式的
`reasoning_effort` 优先于头部档位。

**只有 `deepseek-v41-flash` 声明档位。** 这是 2026-11-17 对本机真实网关逐模型
对照实测（同一 prompt，比 reasoning_tokens）后收紧的结果，其他模型的证据如下：

| 模型 | 实测（原值 vs 带档位） | 结论 |
|---|---|---|
| `deepseek-v41-flash` | 默认 rt=99；`none`→rt=0（真关思考）；`high`→72；`max`→103 | ✅ 语义成立，保留四档 `none/low/high/max`（low 与 high 上游同强度，归一到 high） |
| `glm-53` | 默认 rt=276；带任何 `reasoning_effort`→**rt=0** | ❌ 参数等于"关思考"，声明 high 会让人开关一开反而想得更少——不声明 |
| `model-text` | plain 48 / low 52 / high 72 | ❌ 差异落在生成长度噪声内，方向不稳定 |
| `dm-auto-model/text.L0` | plain 58 / low 55 / high **47** | ❌ 高档反而更低 |
| `kimi-k3` | 首测 low 140 / high 241；复测 low **461** / high 305 | ❌ 方向反转，是噪声不是档位 |
| `deepseek-v4-pro` | 三次重复：low [117,83] / high [97,79] | ❌ 高档 ≤ 低档，无分级证据 |
| `qwen4-max` | 连**不带任何额外参数**的请求都返回 400 `required headers invalid` | ❌ 当时上游有本插件未满足的必需头，与档位无关；0.6.0 已按 issue #19 补齐桌面请求头 |

因此：`glm-53`、`kimi-k3`、`qwen4-max`、`deepseek-v4-pro` 一律**不声明档位**，带档位时
请求一个字节都不改写。`model-text`、`dm-auto-model/text.L0` 同样不声明档位，但 **0.6.0 起
作为自动路由默认关闭思考**（见 0.6.0 变更记录与 PR #22；显式 `thinking` / `enable_thinking`
设置保留），不再属于「零改写」模型。

后续要晋升某个模型，按同一方法补证据（同 prompt 各档位 ≥3 次重复、看
reasoning_tokens 方向是否稳定），然后只改 `reasoning.mjs` 的 `REASONING` 表——
白名单是单一事实源，`models.mjs` 从它导入，C19 哨兵防止再出现第二份副本。

### 预算钳制与模型路由（0.5.0）

三项能力移植自 dumate2api（wearetheone777/dumate2api）的实测结论，按本插件的定位裁剪：

**身份头**：云端网关按桌面客户端校验整套请求头（issue #19：glm-54 / gpt-6-astra /
minimax-m4 缺头时返回 400 `required headers invalid`）。插件按当前登录态注入
`X-Dumate-Client-Type: desktop`、`dumate-version`（动态读桌面端版本）、
`X-Requested-With`、`Origin` / `Referer`、`X-Dumate-Prd-Source`、`X-Dumate-Account-Id`
与 `csrftoken`（从 `bce-user-info` Cookie 提取，取不到就不发，绝不编造）。调用方伪造的同名头
一律被覆盖；accountId 缺失或形态非法时回落 `global`，绝不跨账号复用。

**模型名路由**（同一请求只解析/序列化一次 JSON）：

| 入站模型 | 行为 |
|---|---|
| 可信清单内的名字（真实清单 ∪ 快照 ∪ 参考清单 ∪ 回退表） | 原样直通 |
| `glm-53[1M]` 这类带 `[1M]` 后缀的 | 只剥后缀；`[1M]` 是命名标记，不据此宣称 1M 上下文 |
| `glm-5` | 映射为 `glm-53`——**版本替代，不是同一模型**（桌面链路的 glm-5 别名对应 GLM-5.2，云端路由由 GLM-5.3 档服务）；响应带 `X-Magpie-Dumate-Route: glm-5=>glm-53` 诊断头 |
| 可信清单内、仅大小写不同的等价名 | 按清单记录的**规范 API ID** 出站（匹配归一、出站保真；出站 ID 永不改写大小写） |
| 完全未知的模型 ID | **显式 400 拒绝**，绝不静默兜底成 `model-text`——用户选了 A 却跑 B 且 200，比明确失败更难发现 |

**max_tokens 预算钳制**：dumate2api 实测发现小预算下长推理任务会出现
「思考耗尽预算、正文 0」。策略分层：

- `floor` 抬升**只对 `deepseek-v41-flash` 启用**（65536 下限 / 缺省 32768 抬到 floor）；
  其余模型维持既有显式预算行为（缺省不注入 `max_tokens`），只做保护性上限钳制。
- 上限优先级：**学习值 > 已验证静态上限 > 未知默认（131072）**。静态表来自
  dumate2api 实测（`model-text`/`text.L0`/`mm.L0`/`mm.L2` = 393216；
  `text.L1` = 2000000——**实测可接受值，不是已探明硬上限**）。
- `cap < floor` 时以 cap 为准：绝不为凑下限越过上游限制。
- 环境变量 `MAGPIE_DUMATE_BUDGET=off` 整体关闭抬升（原始透传退出路径）。

**上限自学习**：官方网关 400 且错误体是 max_tokens 范围类错误时，解析真实上限
（qianfan `[1, N]` / GLM 中文「超过 N」/ `Range of max_tokens` 三种格式），按
归一后模型键原子写入 `~/.config/magpie/magpie-dumate/caps.json`（0600，目录 0700，
TTL 7 天，损坏自愈，分析窗有界 8KB）。只学习不重试：本版本撞到 400 后记录上限、
透传错误，下一次请求自动受益。写盘失败静默降级，绝不影响本次响应。

配置文件里的 `127.0.0.1` 是 DuMate 内置 OpenCode 的本地代理，不是卸载后还能用的云端 API。
本插件只请求 `dumate-svc.baidu.com` 的官方 chat 端点，拒绝其他地址与重定向。
快照只解决「模型清单还在」，**不延长登录有效期**：本次只离线验证了源文件缺失时清单仍能加载，
没有验证卸载客户端后新进程取 token 的长期续期，因此**不承诺可以安全卸载 DuMate**。

## 安全说明

- Cookie 明文包含 BDUSS/STOKEN 等百度账号凭据，等同意志级凭据：插件只在内存中使用，
  持久化由 magpie `plugin-auth.json` 统一管理（与所有官方插件一致）。
- 桌面端登录态为**只读复用**，绝不写 DuMate 数据目录任何文件。
- 插件写**三个**文件，都在 magpie 自己配置目录的 `magpie-dumate/` 下：
  `models.snapshot.json`（模型元数据快照，0600）、0.5.0 新增的 `caps.json`
  （模型输出上限缓存，0600）与 0.6.0 新增的 `models.allowed.json`
  （按账号缓存网关 `/models` 权限清单：账号键、可调用模型 ID、抓取时间，0600），目录 0700。
  三者都只有元数据与账号键——不含 Cookie 明文、token、apiKey、prompt 或任何 endpoint
  （账号键优先取 accountId/name，缺失时用 Cookie 头的 SHA-256 前 16 位，不可逆）；
  `index.mjs` 依然零写文件调用，全部写盘收敛在 `budget.mjs`/`models.mjs`，
  「插件只读 DuMate 登录态」的承诺不变。
- 所有出站请求（`consoleGet`、双端 `checkinRequest`、企业端点 `/user_token`、聊天、`/models`）都用 `redirect: "manual"`：绝不带 Cookie / gateway token
  跟随重定向，同时保留 3xx 响应并判为登录失效。直接用 `redirect: "error"` 会让坏凭据
  退化成普通 502、丢掉 `signIn=expired`——这个回归是本次全量测试抓到后修掉的。
  聊天请求还校验目标必须是官方 chat 端点，其他地址返回 400。
- 自定义 DuMate 数据目录：设置环境变量 `DUMATE_USER_DATA_DIR`（三个平台都优先）。
- 手动指定模型配置文件：`DUMATE_OPENCODE_CONFIG`，必须是绝对路径，否则忽略。

## 已验证接口（2026-10 实测）

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/dumate/app/token/get` | GET | Cookie → gateway token（约 14h 有效） |
| `/api/dumate/points/quota_overview` | GET | 积分总览 |
| `/api/dumate/points/loginBonusInfo` | GET | Web/PC 双端签到状态（分别请求 `dumate.baidu.com` 与 `console.bce.baidu.com`） |
| `/api/dumate/points/loginBonus` | POST | 双端独立领取（域名过滤 Cookie；两个 origin 都带动态版本/desktop 头，PC 额外带 csrftoken） |
| `/api/dumate/user/info` | GET | 账号信息（登录验证） |
| `dumate-svc.baidu.com/gateway/apis/v1/chat/completions` | POST | 模型调用（消耗积分） |

## 变更记录

### 0.7.0（2026-12-26 双端签到 + 桌面企业席位）

- **双端签到**（PR #27，作者 `lwj19959632901-alt`）：官方把每日签到拆成 Web/手机端 200 + PC 端 300。
  插件现在两个固定官方 origin 各自 `GET loginBonusInfo → 按状态 POST loginBonus → GET 复核`；
  Web 已领 200 时会继续领 PC 的 300，任一端到账聚合为 `claimed`，全部完成才 `done`。
  Cookie 按目标 hostname 过滤（无域 Cookie 不外发），两端都带动态 `dumate-version` +
  `X-Dumate-Client-Type: desktop`，Web 保留浏览器 UA/Origin/Referer 且不伪造设备 ID；
  `410105` 映射为版本门禁，验证码/风控/登录过期立即停止；积分只按 `totalPoints` 差额计算。
- **桌面企业席位**（PR #29，作者 `Prologue23`）：桌面客户端 `auth.json` 为
  `activeProviderType: enterprise` 时，自动解析租户域名并校验企业 Cookie，登录结果为
  `enterprise: true` + `ent:` 账号键；`auth.refresh` 保留企业标记，`/models` 请求带
  `X-Dumate-Prd-Source: enterprise`，不再把企业席位误当个人席位。
- **`model-text` / `dm-auto-model/text.L0` 实际后端是 DeepSeek V4.1 Flash**：2026-12-26 实测
  `X-Dumate-Gw-Realmodel: deepseek-v4.1-flash-low-latency-1017`；显示名已标注。
- **DeepSeek 等 `model-tm-*` 恢复显示**（#28）：tm 档位不再按内部模型过滤；
  `channel_denied` 与 `model_access_denied` 一样会被剔除。
- 测试：`test-checkin-dual-end`（双端签到 24 项）、`test-desktop-enterprise`（企业桌面席位）
  与既有套件全部通过。
- 版本号升至 0.7.0。

### 0.6.2（2026-12-26 明示 model-text / text.L0 的 DeepSeek 后端）
### 0.6.0（2026-12-23 整合社区全部 PR 与 issue 修复）

以社区集成分支 `WhiCCX0/magpie-dumate@integration/all-prs`（0.5.2）为底，并入全部未合并 PR
与 issue 修复：

- **合并社区集成分支**：PR #2 / #4（macOS 路径 + `/models` 实时目录）、#7（别名去重）、
  #8 / #10 / #16（每日积分包 / 今日用量 / 最近到期）、#12（请求变换三件套：身份头 /
  预算钳制 / 模型路由与上限学习）；issues #1 / #3 / #6 / #9 / #11 / #13 / #14 / #15。
- **#24 模型权限过滤**（PR #26）：`config()` 先合并目录（含实时 `/models`）再按账号权限过滤；
  网关 403 `model_access_denied` 的模型立即从缓存剔除，不再持续撞 403 触发账号退避；
  用户自加模型（目录外 key）保留。
- **#19 桌面请求头**：聊天网关请求补齐 `X-Dumate-Client-Type: desktop`、`dumate-version`、
  `X-Requested-With`、`Origin` / `Referer`、`csrftoken`（从 `bce-user-info` 提取，取不到不发），
  与 `X-Dumate-Prd-Source` / `X-Dumate-Device-Id` 一起解决 glm-54 等模型 400
  `required headers invalid`。
- **#21 签到版本门禁**：0.3.1 已修（与 PR #23 等价，且版本号动态跟随桌面端，不再写死）。
- **#20 企业版接入**：新增 `enterpriseBase` 选项与第四种登录方式（企业工作台 Cookie）；
  企业令牌走 `{enterpriseBase}/api/dumate-enterprise/app/v1/user_token` 且 token 缓存按端点隔离；
  loader 发 `X-Dumate-Prd-Source: enterprise`；企业 seat 不参与个人签到，Usage 只显示企业名与提示。
  新增离线套件 `test-enterprise`。
- **#22 旧 ernie 模型名兼容**（PR #22 语义移植到新架构）：`ernie-4.5-turbo-vl-32k` 路由到
  `model-text`；自动路由（`model-text` / `dm-auto-model/text.L0`）默认关闭思考，显式思考设置保留。
- **测试**：27 个离线套件 192 项全过。为 `test-edge-cases` / `test-request-transform` /
  `test-budget-clamp` / `test-model-permissions` 增加环境隔离与自带模型快照，避免结果随本机账号
  目录漂移；修复合并后残留的 3 处 `UA` 常量引用；更新 C12（5 处 manual 重定向）与 T1 身份头断言。
- 版本号升至 0.6.0。

### 0.5.2（2026-12-03 实时目录里的模型不再被自家信任清单拒掉）

0.5.1 把网关 `/models` 的实时清单接成权威来源后，`dumate` 下多了 6 个只在网关侧存在的模型
（`gpt-5-6-sol` / `gpt-6-2-astra` 等）。但它们一调就被插件自己拒：

```
400 未知模型 gpt-6-2-astra：不在当前 DuMate 可信模型清单内
```

原因是 0.5.0 的「未知模型显式拒绝」信任清单只由 `FALLBACK_MODELS` + 本地目录快照 + 用户显式
模型组成，看不到实时清单。现在 `discoverModels()` 与 `listGatewayModels()` 都会登记最近一次
`/models` 的 id（`liveModelIds`），信任清单纳入它——**实时目录里列出来的模型就一定放行**，
真正的未知模型仍然 400。

顺带说明：`gpt-*` 那批是否真能调通取决于百度侧（它们出现在网关目录里，但是否对个人积分席位
开放另说）；本条只保证插件不再自己拦。若上游返回 400/403，会原样透出上游原因。

### 已知限制

- **上游"高需求"提示**（issue #9）：`We're currently experiencing high demand` 是网关对模型后端饱和的兜底文案，不是插件生成。插件不做自动重试（避免把一次饱和放大成多次计费请求），换模型或稍等重试即可。
- **卸载桌面端要清 userData**（issue #14）：Windows 卸载器不删 `%APPDATA%\qianfan-desktop-app`。残留的 `opencode.json` 已不能压住网关实时清单，但 `device_id.json` 这类文件仍留在原处；想彻底清理请手动删除该目录。

### 0.5.1（2026-12-03 上游 issue 回归：#3 多账号 / #13 设备头 / #14 残留目录）

- **#3 多账号互相顶号**：桌面登录只认 `activeProfileId` 指向的档案（原来兜底取
  `accountProfiles[0]`，账号 B 会拿到账号 A 的 id）；三种登录方式不再回退到供应商常量名，
  没有真实 `bceAccountId` 时派生稳定的 `acct-<hash>` seat id（同一登录稳定、不同登录不同），
  该前缀的 id 永远不会作为 `X-Dumate-Account-Id` 发出去（回落 `global`）。
- **#13 `qwen4-max` 400 `required headers invalid`**：补 `X-Dumate-Prd-Source: personal`
  与真实的 `X-Dumate-Device-Id`（读桌面端 `qianfan_desk_xdg/data/sts/device_id.json`；
  `DUMATE_DEVICE_ID` 可覆盖）。服务端验真，读不到就不发——绝不编造。
- **#14 残留桌面目录压住模型清单**：网关 `/models` 的实时清单成为权威来源并最后合并
  （旧的残留 `opencode.json` 只能补，不能盖），本地已推导的推理档位与窗口信息保留。
- 新增 `test-issue-fixes` 6 项离线回归；`test-budget-clamp` 的 0600/0700 断言在
  Windows 上按平台跳过（Windows 无 chmod 位，原断言必然假失败）。

### 0.5.0（2026-11-17 请求变换三件套：身份头 / 预算钳制 / 模型路由与上限学习）

三项能力移植自 [dumate2api](https://github.com/wearetheone777/dumate2api) 的实测结论，
全部收敛在 `budget.mjs` + loader 的统一请求变换（单次 JSON 解析/序列化）：

- **身份头**：补云端网关要求的 `X-Dumate-Client-Type: web` + `X-Dumate-Account-Id`
  （真实 accountId，缺失回落 `global`；调用方伪造的同名头被覆盖）。0.4.0 验收里
  `qwen4-max` 的 400 `required headers invalid` 是缺头假设，修复与否以 live 验收为准。
- **模型名路由**：可信清单直通；`[1M]` 只剥后缀；`glm-5→glm-53` 版本替代映射带
  `X-Magpie-Dumate-Route` 诊断头；未知模型显式 400 拒绝（不静默兜底）。
- **max_tokens 预算**：floor 抬升仅 `deepseek-v41-flash`（65536，实测思考耗尽预算的
  模型）；其余模型维持既有行为只做保护性钳制；`MAGPIE_DUMATE_BUDGET=off` 可关。
- **上限自学习**：官方 400 的 max_tokens 范围错误 → 解析真实上限 → 归一模型键原子落盘
  `caps.json`（0600/0700，TTL 7 天，损坏自愈，8KB 有界分析）；只学习不自动重试。
- 约束不变：推理白名单维持 `deepseek-v41-flash` 一家（0.4.0 的 live 证据仍有效）；
  Cookie→gateway token 链路零改动；`index.mjs` 保持零写文件。

### 0.4.0（2026-11-17 修复档位头从未被消费 + 用真实网关证据收紧推理白名单）

0.3.0 只让 `deepseek-v41-flash` 有推理档位，而且 magpie 宿主根本不通过正文传档位——
宿主把用户选的档位放在 `X-Magpie-Effort` 请求头里交给插件（正文不改写），0.3.0 从不读
这个头，等于界面选了也不生效。

- 🔴 **档位头从未被消费**：`auth.loader` 的 `fetch` 现在读取 `x-magpie-effort`
  （大小写不敏感）作为正文档位的兜底；正文显式 `reasoning_effort` 优先；消费后立即
  从头里删除，不外发。
- **白名单经过实测收紧到 1 个模型**：最初按历史会话的间接证据把 `glm-53` /
  `model-text` / `dm-auto-model/text.L0` 也加了档位，随后在 2026-11-17 用**真实网关**
  逐模型对照实测（同一 prompt、看 reasoning_tokens），全部被证据否决——最典型的是
  `glm-53`：默认 rt=276，带任何 `reasoning_effort` 反而 rt=0，声明档位会让用户
  越选越少思考。`kimi-k3` 首测 low<high 复测 low>high、`deepseek-v4-pro` 高档 ≤ 低档、
  `qwen4-max` 裸请求即 400，都不是可用档位。最终**只有 `deepseek-v41-flash` 保留
  四档**（实测 `none`→rt=0、`high`→72、`max`→103，语义成立）。完整证据表见
  「推理档位」章节。这是「没测到不许写成通过」纪律的一次实际执行：宁可只留一个
  验证过的模型，也不给用户一个看着可选、实际无效甚至相反的开关。
- **注册表字段不可信**：云端给全部 44 个条目下发 `thinking: {mode: "never"}`
  （glm-53 默认就在思考，实测为证），`importModels` 的白名单优先于这些字段。
- **回退表不声明档位**：`config` hook 的两个 fallback 入口（model-text / text.L0）
  不暴露死档位——同样的实测结论，UI 上不该出现选了也没用的选项。
- **checkin 补 `until`**：`done / claimed / inactive` 返回北京时间次日零点（RFC 3339），
  宿主据此排程下一次询问（上游 hook 契约字段，0.3.0 未返回）。
- **测试平台化**：`test-windows-paths` 的 W1-W4 断言 Windows 专属语义（APPDATA 参与
  路径推导、`\` 分隔符），非 Windows 平台如实 SKIP——修掉 W1/W2 在装了 DuMate 的
  Mac 上靠真实登录态「碰巧通过」的假阳性与 W3/W4 的假失败。
- 新增 10 个离线用例：模型清单 6（C13-C18）、loader 头消费 2（W5/W6）、checkin 2
  （K8/K9）；全部不联网不耗积分。C13/C17 是白名单漂移的双向哨兵。
- **收尾（代码审查 CR-001/CR-002）**：白名单改为单一事实源——`reasoning.mjs` 导出
  `REASONING` 表，`models.mjs` 导入使用，C19 结构性哨兵禁止再定义第二份副本
  （原先两处各写一份，加模型时漏改一边会静默失效）；`tests/tools/check-secrets.mjs`
  的自指豁免改为匹配实际存在的路径标签（原比较的标签从未被任何模式产出，是死守卫）。

### 0.3.1（2026-12-23 修复签到报「您当前版本无法参加此活动」）

- 🔴 **上游新增客户端版本门禁**：DuMate 自 2026-12-21 客户端升级到 1.0.103 后，次日（12-22）
  开始对每日签到活动校验客户端版本，低于门槛直接回 `code: 410105`「您当前版本无法参加此活动，
  请更新成最新版本」。插件写死的 `DuMate/1.0.82` 身份随之失效。
- 🔴 **真正的门禁字段是请求头 `dumate-version`，不是 User-Agent**：官方 `bceConsoleRequest`
  会为每个请求统一注入 `dumate-version`（应用版本号）与 `X-Dumate-Client-Type: desktop`
  （客户端 `app.asar` 模块 `30706` 实证）。只改 UA 实测仍 410105，补上这两个头后签到成功
  （`code: 0, result: true`，账本 `hasIssued` 转 true、累计天数 +1）。
- **版本号自动跟随桌面端，不再写死**：`readDesktopAppVersion()` 优先读
  `userData/dumate-install.json` 的 `version`（安装器每次自更新重写），其次取 `app.json`
  的 `fileAssociationSyncVersion` / `launchedVersions` 里的最高语义版本，最后兜底内置常量
  `1.0.103`（同步刷新 UA 为 1.0.103 对应的 `Chrome/150.0.7871.114 Electron/43.1.1`）。
  以后桌面端自升级，插件下次请求自动用新版本号。
- 版本号升至 0.3.1。


### 0.3.0（2026-11-13 修复 macOS 登录识别 + 导入真实模型清单）

本轮问题由公众号「HelloRanceLee」作者 **RanceLee** 在 2026-11-13 的
[文章](https://mp.weixin.qq.com/s?__biz=MzU2NzcwOTQyMQ==&mid=2247486099&idx=1&sn=94e83c5a14f73b6ec99cf1df29ffe188)
中发现并提出完整解决方案，参考实现见
[RanceLee233/dumate-rance](https://github.com/RanceLee233/dumate-rance)。逐条落地：

- 🔴 **只在 Windows 找登录态**：`desktopUserDataDir()` 原来只拼 `%APPDATA%`，macOS / Linux 上
  该变量为空 → 相对路径 → `auth.json` 永远读不到。改为 `paths.mjs` 按系统分流：
  darwin → `~/Library/Application Support/`、linux → `$XDG_CONFIG_HOME`、win32 保持原语义；
  `DUMATE_USER_DATA_DIR` 仍覆盖一切默认值。
- 🔴 **只有 2 个硬编码模型、缺上下文长度**：新增 `models.mjs`，按**激活账号**定位
  `qianfan_desk_xdg/<账号>/config/opencode/opencode.json`，读
  `provider.QianfanPersonalQuota.models`，只取 id / 名称 / limit / 模态；排除内部任务、
  mock、OCR、embedding、reranker 与文生图入口，重复 API id 去重。
- **账号选错**：`accountId` 原来固定取 `accountProfiles[0]`，改为优先取 `activeProfileId`
  对应的 profile；无激活信息时只在唯一账号目录下自动选，多账号不猜。
- **独立于 DuMate 卸载**：导入成功后把纯元数据快照写进 magpie 配置目录；源文件删除或损坏
  用最近一次有效清单，新装且无快照才回退包内带日期的 `models.default.json`。
- **区分显示名与真实 API id**：`glm-5` 这类别名在名称里标注 `(API: model-text)`。
- **V4.1 推理档位**：`reasoning.mjs` 让 `none` 显式关闭思考、`low` 归一为 `high`，
  `high / max` 保留；只作用于 `deepseek-v41-flash`，其他模型与非 JSON 请求不改写。
- **请求面收窄**：三个出站请求都用 `redirect: "manual"`（不跟随、保留 3xx）；loader 校验
  目标必须是官方 chat 端点，其他地址返回 400，避免 gateway token 被带到别处。
- 🔴 **全量测试抓到并修掉一处自身回归**：最初按参考实现写的是 `redirect: "error"`，
  `test-concurrency` 的坏凭据用例立刻从 401 变成 502（`expected 401 got 502`）——
  百度把失效会话 302 到登录页，硬拒绝重定向后连 HTML 都读不到，`signIn=expired` 丢失。
  改为 `manual` + 3xx 判定后恢复；`test-model-catalog` 的 C12 静态哨兵防止再退回去。
- **凭据隔离**：源配置里的 `apiKey` / `headers` / `plugins` / 本地代理地址一个都不导入；
  快照回读时再过一遍同一把过滤器，被塞进来的额外字段也带不出去。
- **新增 2 个离线套件**：`test-macos-paths`（10 项）与 `test-model-catalog`（11 项），
  覆盖三平台路径、覆盖优先级、激活账号、路径注入、元数据隔离、快照回退与推理档位。
- `package.json` 升到 0.3.0，`files` 补齐 4 个新模块——漏了会导致装上的插件缺文件。
- **验证边界**：本机 Windows 只做了离线注入测试与真实清单导入（22 个对话入口），
  **没有**真实 Mac 环境、没有验证卸载客户端后的长期续期，因此不宣称 macOS 真机通过或可安全卸载。

### 0.2.1（2026-10-26 对照官方插件规范整改 + 准备公开）

按 magpie 官方插件文档与社区插件（`magpie-plugin-msmoli`、`opencode-zcode-auth`）的实际写法对齐：

- `auth.checkin` 返回值语义修正：`POST` 成功但积分未到账时，原来返回 `claimed`（等于宣称一件
  无法证明的事），现改为 `inactive`；登录失效时补 `signIn: "expired"`，magpie 才会标记账号并
  提示重新登录，而不是反复重试同一个死会话。
- `usage` 失败时保留 `signIn: "expired"`：原实现把额度查询的错误一律 `.catch(() => null)` 吞掉，
  登录失效于是被降级成"额度接口不可用"，magpie 会继续重试一个永远不会成功的会话。
- 对外消息统一过 `cardText()` 消毒：清掉控制字符与 bidi 覆盖符。远程返回的错误文本会进账号卡片、
  magpie 日志和终端，一行伪造的换行就能造出假日志。
- `checkin` 加 25 秒预算：magpie 把所有 provider 的签到放在同一个 2 分钟上下文里逐个账号问，
  单个账号不能吃掉别人的份额。
- `package.json` 补 `magpie.maxConcurrency: 4`（官方建议字段，1–1000）。
- 未登录提示从英文 `not signed in` 改为中文可操作提示。
- 脱敏：移除源码里硬编码的本机路径（改为 `homedir()` 推导 + 环境变量覆盖）、
  去掉积分审计里的真实余额锚点、新增 `.gitignore` 排除测试产物（含真实积分流水）与凭据文件。

### 0.2.0（2026-10-26 夜间检修，11 项修复）

- 🔴 浏览器登录方式重做：原指引依赖 `document.cookie` 无法获取 httpOnly 凭据（必需项为 `bce-sessionid`），改为 DevTools Network 面板复制请求头 Cookie，粘贴后自动验证。
- 🔴 插件结构合规：config hook 改 async 函数式，补 provider.models hook（修复后 provider 正常注册 2 个模型）。
- 补 auth.refresh：桌面端 seat 自动跟随 DuMate 客户端重新登录后的新 Cookie，不再死锁。
- 签到积分改为前后差额实时计算（原硬编码 500）。
- Cookie 失效时百度返回 200+HTML 登录页，现正确识别为 signIn=expired 引导重登（原误报 502）。
- quota 包 `expireDate=null`（永不过期）不再产生 1970-01-01 的假过期时间。
- getAuth() 抛错 / cookies 形态异常时 usage/checkin/loader 优雅降级，不再崩 magpie quota 刷新。
- 安装说明补齐「`magpie` 不在 PATH」这一最常见失败：绿色版默认不进 PATH，给出完整路径调用与写 PATH 两种做法。
  （不要为了省事把 exe 改名成 `magpie.exe`：GUI 的 WebView2 用户数据目录按 exe 文件名生成，
  改名会让 `%APPDATA%\magpie-windows-amd64.exe` 被弃用，登录态与缓存看起来"消失"。）
- 测试体系：34 个套件（22 个离线套件、不联网零积分；另 12 个联网套件真实调用网关），
  含 11 个已修 bug 的回归哨兵、性能基线、安全审查、隐私审计、确定性验证、文档一致性守门。
  套件数量由 `test-docs-audit` 断言把守；用例数随迭代变化，以 runner 输出为准。
