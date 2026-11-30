import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function blockEvaluationTools(pi: ExtensionAPI): void {
  pi.on("tool_call", async () => ({ block: true, reason: "Trigger evaluation: tool execution is disabled." }));
}
