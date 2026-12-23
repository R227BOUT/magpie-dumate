# 集成分支说明（社区维护）

> **历史存档**：本集成分支的全部改动已于 2026-12-23 整合进上游 `main` 的 v0.6.0
> （`75184fe`），上游 `main` 现已包含本文所列全部 PR/issue 修复；本文仅作来源说明保留，
> 「上游 main 保持不动」「版本 0.5.1」均为当时的记录。

本分支把上游全部未合并的 PR 与 issue 修复合成一条可用的线，用于自用与验证；
上游 `main` 保持不动。

- 基线：`R227BOUT/magpie-dumate@1d950b3`（0.3.0）
- 版本：0.5.1
- 离线回归：`node tests/run-tests.mjs --quick` → 25 套件 176 pass / 0 fail

## 合并的 PR

| PR | 作者 | 内容 | 合并时处理 |
|---|---|---|---|
| #2 | charlesshaocong-dev | macOS 桌面登录 + `/models` 实时目录 | 保留目录读取；其重复的 `desktopUserDataDir()` 丢弃（main 已迁到 `paths.mjs`） |
| #4 | ikashana | `provider.models()` 读实时目录 | 与其后加入的 live 目录合并为一套过滤规则 `INTERNAL_MODEL_RE` |
| #7 | MK-320 | 别名去重 | `collapseAliases()` 包住 fallback + 账号目录 |
| #8 | reidentify | 最近到期日期行 | 保留为独立文本窗口，不计入余额 |
| #10 | ChenXiaoming233 | 每日积分记账 | Points 窗口 `unit=credits` |
| #16 | PanXinglin | 每日积分包 / 今日用量 | 与 #8/#10 合并；窗口计数断言改为按窗口名判断 |
| #12 | hg199074jin | 0.4.0+0.5.0 请求变换三件套 | 与 #2/#7 的目录逻辑合并；测试标签 C13–C19 顺延为 C14–C20 |

## 覆盖的 issue

| issue | 处理 |
|---|---|
| #1 macOS 桌面路径 | 0.3.0 已修（`paths.mjs`） |
| #3 多账号互相顶号 | 只认活跃档案；无真实 id 时派生 `acct-<hash>` seat id，绝不发成网关 accountId |
| #6 同一上游两个入口 | 合并阶段按上游 id 去重 |
| #9 上游"高需求"提示 | 服务端饱和，插件不自动重试；写入 README 已知限制 |
| #11 maxTokens 384000 400 | 预算钳制 `DEFAULT_CAP=131072` + 400 上限学习 |
| #13 qwen4-max 缺设备头 | `X-Dumate-Prd-Source: personal` + 真实 `X-Dumate-Device-Id`（读不到不发） |
| #14 残留目录压住清单 | 网关 `/models` 实时清单最后合并，残留只能补不能盖 |
| #15 每日积分包 | 合并 PR #16 |

## 与上游验收口径的差异

- `test-budget-clamp` 的 `0600/0700` 断言在 Windows 上恒失败（无 chmod 位）→ 按平台跳过。
- `test-delivery-review` 的正则假设 LF 换行，Windows `core.autocrlf=true` 下恒失败 → 改为 CRLF 容忍，并加 `.gitattributes`（`eol=lf`）从根上避免。
- 推理档位白名单仍只有 `deepseek-v41-flash`：对 `kimi-k31` 补测到 body 级 `reasoning_effort` 有真实 4 倍差（见上游 PR #12 评论），但现有 `reasoning.mjs` 的归一是 deepseek 专用语义（把 low 归一成 high、加 `thinking`/`enable_thinking`），直接纳入会破坏 kimi 的透传路径，故留给上游按模型分别归一后再开。
