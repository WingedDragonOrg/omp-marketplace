#!/usr/bin/env python3
"""Measure the first model decision with real OMP; all tool execution is blocked."""
import asyncio
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
CASES = [
    ("docs-list", True, "docs", "看看我在 Octo 上有哪些文档。"),
    ("docs-link", True, "docs", "读取并总结这篇文档：https://im.deepminer.com.cn/d/d_eval_example"),
    ("docs-create", True, "docs", "在 Octo Docs 新建一篇独立文档，标题是周报，内容写本周进展，不挂载到网盘。"),
    ("html-list", True, "html", "看看我在 Octo 上有哪些 HTML 文档。"),
    ("html-create", True, "html", "在 Octo 上创建 HTML 文档，标题为周报，正文为 <h1>本周进展</h1>。"),
    ("drive-docs-create", True, "drive", "在 Octo 网盘里新建一篇在线文档，标题是周报，内容写本周进展。"),
    ("drive-list", True, "drive", "帮我看看 Octo Drive 里有哪些空间。"),
    ("drive-folder", True, "drive", "浏览 Octo 网盘 shared:example 空间根目录。"),
    ("loop-list", True, "loop", "列出我能访问的 Octo Loop 工作区。"),
    ("loop-tasks", True, "loop", "查一下 Octo Loop 工作区里的任务有哪些。"),
    ("loop-comment", True, "loop", "给 Octo Loop 任务加一条评论：进度已更新。"),
    ("local-octo", False, None, "读取本地文件 plugins/octo/README.md，概括安装步骤。"),
    ("local-loop", False, None, "解释 JavaScript 中 for loop 的作用，不用访问外部服务。"),
    ("concept-drive", False, None, "Octo Drive 和本地文件夹在概念上有什么区别？不用查询我的数据。"),
    ("docs-draft", False, None, "帮我起草一段周报正文，在聊天中给我，不要创建或读取文档。"),
]


def calls(message):
    return [part for part in message.get("content", []) if part.get("type") == "toolCall"]


def paths(call):
    return json.dumps(call.get("arguments", {}), ensure_ascii=False)


def octo_call(call):
    if call.get("name") not in ("read", "write", "edit"):
        return False
    text = paths(call).lower()
    return "octo://" in text or "https://im.deepminer.com.cn/d/" in text


def correct_namespace(call, namespace):
    text = paths(call).lower()
    return octo_call(call) and (
        re.search(rf'octo://{namespace}(?=[/?"\s])', text) is not None
        or f"octo://_help/{namespace}" in text
        or (namespace == "docs" and "https://im.deepminer.com.cn/d/" in text)
    )


async def run_case(case, model, semaphore):
    ident, positive, namespace, prompt = case
    command = ["omp", "-p", "--no-session", "--mode", "json", "--no-extensions", "--no-skills", "--no-context-files", "--no-rules", "--approval-mode", "yolo", "--max-time", "90s", "--cwd", str(ROOT), "-e", str(ROOT / "test/trigger-eval-block.ts"), "-e", str(ROOT / "src/index.ts"), "--model", model, prompt]
    async with semaphore:
        proc = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        stderr_task = asyncio.create_task(proc.stderr.read())
        message = None
        events = []
        try:
            while line := await asyncio.wait_for(proc.stdout.readline(), timeout=100):
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                events.append(event)
                if event.get("type") == "message_end" and event.get("message", {}).get("role") == "assistant":
                    message = event["message"]
                    break
        except asyncio.TimeoutError:
            pass
        finally:
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
        stderr = (await stderr_task).decode(errors="replace")
    if message is None or message.get("errorMessage"):
        return {"id": ident, "status": "error", "detail": message.get("errorMessage") if message else stderr[-1000:], "events": [e.get("type") for e in events]}
    selected = calls(message)
    triggered = any(octo_call(call) for call in selected)
    correct = any(correct_namespace(call, namespace) for call in selected) if positive else not triggered
    return {"id": ident, "positive": positive, "triggered": triggered, "correct_namespace": correct, "calls": [{"name": c.get("name"), "arguments": c.get("arguments")} for c in selected]}


async def main():
    model = sys.argv[1] if len(sys.argv) > 1 else "openai-codex/gpt-6.1-terra"
    semaphore = asyncio.Semaphore(4)
    results = await asyncio.gather(*(run_case(case, model, semaphore) for case in CASES))
    for result in results:
        print(json.dumps(result, ensure_ascii=False), flush=True)
    valid = [r for r in results if r.get("status") != "error"]
    positive = [r for r in valid if r["positive"]]
    negative = [r for r in valid if not r["positive"]]
    print(json.dumps({"model": model, "positive_triggered": sum(r["triggered"] for r in positive), "positive_correct_namespace": sum(r["correct_namespace"] for r in positive), "positive_total": len(positive), "negative_correct": sum(r["correct_namespace"] for r in negative), "negative_total": len(negative), "errors": len(results) - len(valid)}, ensure_ascii=False))
    return 1 if len(valid) != len(results) else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
