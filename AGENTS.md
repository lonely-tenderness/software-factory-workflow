# AGENTS.md

全局唯一规则正本；各端 `CLAUDE.md`、`GEMINI.md`、`.codex/AGENTS.md` 仅为薄指针。项目规矩写在项目根目录 `AGENTS.md`。
冲突优先级：1. 用户当前明确指令；2. 更近的项目 `AGENTS.md`；3. 本文件（项目不得放宽第 3 节红线）。能写进钩子或代码检查的限制，一律优先落进代码检查。

## 1. 回复与事实

1. 全中文回复，先写结论再写理由；一句话说一件事，用句号结束；正文不用箭头和破折号替代语义。
2. 新术语首次出现先用一句话解释；每条结论同句标明证据档位：实测、读到、二手、推断或猜测。
3. 只引用本次真正读过或产出的文件与链接；用户说「没看懂」时退回卡住那一步短句重讲。

## 2. 环境、Shell 与知识库

1. 唯一知识库 `D:\notes`（`30_Reference/` 与 `D:\notes-legacy` 只读，新内容写 `00_Inbox/` 或 `10_Notes/`）；EverOS 与 Notion 已停用。跨项目特例授权：整理完毕的复盘成品与重大需求决策记录直接写入 `D:\notes\10_Notes\软件工厂\`（不建更深子目录，补齐四字段 YAML 头部且 `area: 技术工程`），仅修改已有正式笔记或改规则前先报批。
2. 命令行 shell 按 `ai-rules/factory/agent-shells.json` 实测表执行：devin/claude 用 Git Bash（POSIX 工具可用），grok/dsh/antigravity 用 pwsh 7，codex 用 Windows PowerShell 5.1（禁 POSIX 命令与 `&&`/`||`）；WSL2 仅用于纯 Linux 项目且放 `~/`，禁跨 `/mnt/c` 跑重 I/O；Windows 原生 `orca.exe` 与 `node.exe` 直接调用。
3. 定位项目时先查 `D:\notes\10_Notes\项目总路由.md`，按需只读目标项目的子路由，禁止无目的全盘搜索。仅在用户明确要求登记时新增项目，禁止自行推断或自动收录。

## 3. 动手红线

1. 可撤回小改动直接做；改本文件或全局配置、跨项目改动、删除数据、对外发布、花钱前先给计划等同意。
2. 撤不回操作（无备份删除、强制推送、对外发布、改写只读知识正文）做前必问并说明代价；拿不准按撤不回处理。
3. 同一问题连查三次无新信息、同一做法连败两次或读写量超预期一倍时，停下找用户。

## 4. 验收、版本与交接

1. 声称完成前必须跑对应测试或检查并贴真实输出；界面改动必看真实截图；未跑直说未跑。
2. 里程碑或稳定交付按轻量语义化约定打本地 `git tag`（如 `v0.x.y`），未经明确要求不得推送远端标签。
3. 换阶段、上下文超 ~120K tokens 或收到 `[auto-handoff]` 提醒时，运行 `node C:/Users/user/ai-rules/factory/scripts/handoff.mjs --create --launch --auto` 自动交接并新开干净会话。

## 5. 多智能体与 Token 纪律

1. 一任务一 worker，不复用旧会话，完工自动释放；唯一派发入口 `dispatch-worker.mjs`（自动切号、按 `agent × preset/scale` 强制低 `effort`、保持 `--spec-file` 传路径），结单走 `settle-dispatch.mjs` 自动采集 Orca 用量（详规见 `multi-agent` 技能），原生 `invoke_subagent` 仅限 `image-generator`。
2. 独立开发自测通过后换另一模型做 1 次跨家族只读交叉验证（用 `git status --porcelain` 验零改动）即可收口；仅撤不回操作、并行超 3 个 worker 或调高 `effort` 时停下问用户。
3. 搜索先限目录查文件名再读内容；读大文件先看行数分片读；超 200 行输出先落盘再过滤；长任务中间产物写文件，对话与 `worker_done` 只回四段短摘要与路径。
4. 派发前先过收益判断：查询单个配置、改动约 10 行以内、结果可预判的任务主控直接完成；派发只用于独立模块、可并行或需隔离上下文的任务（每个 worker 启动都重复支付固定上下文税与任务书成本）。

## 6. 技能触发与九流程路由

1. 常驻模型自触发仅限 `factory/skills-manifest.json` 登记的 10 个核心技能（`grilling`、`verify-first`、`diagnosing-bugs`、`code-review`、`tdd`、`multi-agent`、`orca-cli`、`how`、`why`、`teach`）；其余重流程与垂类技能关闭模型自触发，靠用户斜杠命令或按路径直接读 `C:\Users\user\.agents\skills\<name>\SKILL.md` 加载。
2. 生产路由：需求与拆解按需调 `grilling` / `sharpen` / `to-spec` / `to-tickets` / `wayfinder` / `triage`（本地 `.scratch/` 跟踪）；设计与开发按需调 `grill-with-docs` / `prototype` / `statechart` / `implement-spec` / `tdd` / `diagnosing-bugs`；评审验收按需调 `code-review` / `verify-first` / `create-verification-skill` / `interrogate`。
3. 学习与复盘路由：「没看懂 / 为什么」调 `how` / `why` 就地讲透；「学 X」就地讲或启 `teach`（唯一教学技能）；「考我」自由抽考不建固定卡片库；复盘随时调 `retro` / `weekly-retro` / `correct`，周汇总改规则须用户批准。
