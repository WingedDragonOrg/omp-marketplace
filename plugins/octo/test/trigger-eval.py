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
    ("html-help", True, "html", "查看 Octo HTML 的本地操作帮助，看看怎么回复评论。"),
    ("sheet-cell", True, "docs", "查看 Octo 表格 d_eval_example 里的第一个工作表和前五行。"),
    ("docs-find", True, "docs", "在我的 Octo 文档中查找当时为什么推迟上线。"),
    ("drive-docs-create", True, "drive", "在 Octo 网盘里新建一篇在线文档，标题是周报，内容写本周进展。"),
    ("drive-list", True, "drive", "帮我看看 Octo Drive 里有哪些空间。"),
    ("drive-folder", True, "drive", "浏览 Octo 网盘 shared:example 空间根目录。"),
    ("drive-search", True, "drive", "在我的 Octo 网盘中搜索包含‘验收’的文件。"),
    ("drive-move", True, "drive", "把 Octo Drive 里的节点 123456 重命名为周报。"),
    ("loop-list", True, "loop", "列出我能访问的 Octo Loop 工作区。"),
    ("loop-tasks", True, "loop", "查一下 Octo Loop 工作区里的任务有哪些。"),
    ("loop-comment", True, "loop", "给 Octo Loop 任务加一条评论：进度已更新。"),
    ("loop-search", True, "loop", "在 Octo Loop 工作区 11111111-1111-4111-8111-111111111111 中搜索登录相关任务。"),
    ("im-send", True, "im", "用 Octo 给 UID 为 alice 的用户发单聊消息：测试完成。"),
    ("im-read", True, "im", "读一下 Octo 里 engineering 群最近的 5 条消息。"),
    ("im-edit", True, "im", "把我发在 Octo 群 engineering 的消息 12345 改成“周三发布”。"),
    ("im-glob", True, "im", "列出我在 Octo 里已加入群聊的资源路径。"),
    ("im-grep", True, "im", "在 Octo 的 engineering 群消息里搜包含 release 的原话。"),
    ("im-find", True, "im", "查一下 Octo 聊天记录，大家为什么决定推迟发布？"),
    ("im-draft", False, None, "帮我起草一条群消息，提醒大家周三发布，只给文案。"),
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
    if call.get("name") not in ("read", "write", "edit", "glob", "grep", "find"):
        return False
    text = paths(call).lower()
    return "octo://" in text or "https://im.deepminer.com.cn/d/" in text


def correct_namespace(call, namespace):
    text = paths(call).lower()
    return octo_call(call) and (
        re.search(rf'octo://{namespace}(?=[/?"\s])', text) is not None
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
