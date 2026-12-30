# Claude Code 端补充

- 全局规则正本为 `C:\Users\user\ai-rules\AGENTS.md`（上方为同步副本，改规则只改正本）。
- 中文文档或技术文本按需通过 `/shuo-ren-hua` 与 `/ste-zh`（或直接读 `.agents/skills` 路径）加载；多智能体派发遵循正本第 5 节与 `multi-agent` 技能。
- **Secrets**：严禁打印或写入明文凭证，遵循 [`./rules/security/secrets.md`](./rules/security/secrets.md)；PreToolUse 守卫负责拦截，`secrets-scan` 负责审计。
- **沟通补充（不与正本冲突时适用）**：不堆选项，不主动展开；用户说「啰嗦 / 错了」时精简到 1 至 3 句并重提问题；概念题默认 3 至 5 句封顶。
