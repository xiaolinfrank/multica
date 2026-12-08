package starmemory

import (
	"fmt"
	"strings"
	"unicode"
)

const (
	thinShellStartMarker        = "<!-- BAYCLAW-STAR-MEMORY-START -->"
	thinShellEndMarker          = "<!-- BAYCLAW-STAR-MEMORY-END -->"
	thinShellMachineStartMarker = "<!-- BAYCLAW-STAR-MEMORY-MACHINE -->"
	thinShellMachineEndMarker   = "<!-- /BAYCLAW-STAR-MEMORY-MACHINE -->"
)

// RenderThinShell renders the compact cross-agent instruction block injected
// into coding agent instruction files.
func RenderThinShell(machine string) string {
	host := sanitizeShellMachine(MachineName(strings.TrimSpace(machine)))
	return fmt.Sprintf(`%s
%s
**Current machine**: %s — Memory entries record their writing `+"`machine:`"+` and `+"`source:`"+` in frontmatter; do not confuse another machine's local paths with this machine.
%s

# Star Memory（星舵共享记忆）

共享记忆通过 `+"`memory_*`"+` MCP 工具在多 Agent、多会话之间持续积累工程经验，默认分身 profile 为 `+"`%s`"+`。

## 核心工作流
1. **启动与检索（Search before work）**：开始实质性开发、排障或架构判断前，按需调用 `+"`memory_open_profile`"+`（默认 `+"`profile_id: \"%s\"`"+`）查看人设与索引，并先用 `+"`memory_search`"+` + `+"`memory_read`"+` 召回已有经验。引用真实读到的 `+"`concept_id`"+` 与标题；无命中时如实说明，不得编造。多角色场景可用 `+"`memory_list_profiles`"+` / `+"`memory_create_profile`"+` 管理独立分身。
2. **自动沉淀与事后告知（Auto-distill + notify-after）**：遇到值得复用的踩坑、关键决策、排障模式或流程清单时，先 `+"`memory_search`"+` 检查是否已有条目（有则更新避免重复），再用 `+"`memory_write`"+`（必填 `+"`concept_id`"+` 与 `+"`type`"+`，如 `+"`Project`/`Decision`/`Pitfall`/`Reference`/`SOP`"+`）写入提炼结论，并配一条 `+"`memory_append_log`"+`，随后简短告知用户写入的 `+"`concept_id`"+`、标题与一句话要点。只沉淀可复用经验，不粘贴原始对话流水账。
3. **目录分类**：
   - `+"`projects/<name>`"+`：单项目专属背景、架构决策、踩坑记录与里程碑。
   - `+"`expertise/<topic>`"+`：跨项目可复用的通用工程模式与方法论。
   - `+"`playbook.md`"+`：高频重复执行的 SOP 与检查清单。
4. **机器与来源意识**：阅读历史条目时核对 frontmatter 中的 `+"`machine:`"+` 与 `+"`source:`"+`，切勿把其他机器的本机路径或环境配置误认为当前机器 `+"`%s`"+` 的状态。
5. **安全与不可逆边界**：严禁写入密码、API Key、私有 Token、证书或任何敏感凭据；调用 `+"`memory_delete_profile`"+` 等不可逆删除操作前，必须先获得用户明确确认。
%s
`,
		thinShellStartMarker,
		thinShellMachineStartMarker,
		"`"+host+"`",
		thinShellMachineEndMarker,
		DefaultProfileID,
		DefaultProfileID,
		host,
		thinShellEndMarker,
	)
}

func sanitizeShellMachine(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		switch {
		case r == '`', r == '\r', r == '\n', unicode.IsControl(r):
			b.WriteByte(' ')
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.Join(strings.Fields(b.String()), " ")
	if cleaned == "" {
		return "unknown"
	}
	return cleaned
}
