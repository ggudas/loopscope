// 모의 모델이 재생할 작업. 원문이 새는지 추적하려고 값마다 CANARY 표식을 심는다.
const claude = (dir) => {
  const sh = (command) => ({ name: "Bash", input: { command, description: "CANARY-DESC" } }), mcp = (tool, input = { note: "CANARY-ARG" }, server = "probe") => ({ name: `mcp__${server}__${tool}`, input });
  return {
    sh, mcp, ingest: (input) => ({ name: "mcp__loopscope_ingest__ingest", input }), sleep: (s) => sh(`sleep ${s}`),
    tools: [
      { text: "CANARY-ANSWER", tools: [sh("printf 'CANARY-%s' OUT # CANARY-CMD")] }, { tools: [mcp("ok")] }, { tools: [mcp("fail")] }, { tools: [mcp("crash")] }, { tools: [sh("printf 'CANARY-%s' ERR >&2; exit 3")] },
      { tools: [mcp("slow", { ms: 600 }), mcp("slow", { ms: 900 })] }, { tools: [mcp("ok", { note: "CANARY-ARG" }, "probehttp")] }, { tools: [sh("git status --short # CANARY-CMD"), sh("git status --short # CANARY-CMD")] },
      { tools: [{ name: "Read", input: { file_path: `${dir}/CANARY-missing.txt` } }] }, { tools: [{ name: "Write", input: { file_path: `${dir}/CANARY-note-${Math.random()}.txt`, content: "CANARY-FILE" } }] }, { text: "CANARY-ANSWER" },
    ],
    subagent: [{ tools: [{ name: "Agent", input: { description: "child", subagent_type: "general-purpose", prompt: "[[scenario:child]] CANARY-SUBPROMPT", run_in_background: false } }] }, { text: "done" }],
    child: [{ tools: [mcp("ok")] }, { text: "done" }],
  };
};
const codex = (dir, collaboration) => {
  const fn = (name, input, namespace) => ({ type: "function_call", ...(namespace && { namespace }), name, arguments: JSON.stringify(input) }), sh = (cmd) => fn("exec_command", { cmd }), mcp = (tool, input = { note: "CANARY-ARG" }, server = "probe") => fn(tool, input, `mcp__${server}`);
  const outputs = (body) => (body.input ?? []).filter((x) => x.type === "function_call_output").map((x) => JSON.stringify(x.output)).join(" ");
  return {
    sh, mcp, ingest: (input) => fn("ingest", input, "mcp__loopscope_ingest"), sleep: (s) => sh(`Start-Sleep ${s}`),
    tools: [
      { tools: [sh("Write-Output ('CANARY-' + 'OUT') # CANARY-CMD")] }, { tools: [mcp("ok")] }, { tools: [mcp("fail")] }, { tools: [mcp("crash")] }, { tools: [sh("[Console]::Error.WriteLine('CANARY-' + 'ERR'); exit 3")] },
      { tools: [mcp("slow", { ms: 600 }), mcp("slow", { ms: 900 })] }, { tools: [mcp("ok", { note: "CANARY-ARG" }, "probehttp")] }, { tools: [sh("git status --short # CANARY-CMD"), sh("git status --short # CANARY-CMD")] }, { text: "CANARY-ANSWER" },
    ],
    subagent: collaboration // 0.180.0-alpha부터 하위 에이전트 도구의 이름이 바뀌었다
      ? [{ tools: [fn("spawn_agent", { task_name: "child", message: "[[scenario:child]] CANARY-SUBPROMPT", fork_turns: "none" }, "collaboration")] }, { tools: [fn("wait_agent", { timeout_ms: 10000 }, "collaboration")] }, { text: "done" }]
      : [{ tools: [fn("spawn_agent", { message: "[[scenario:child]] CANARY-SUBPROMPT" }, "multi_agent_v1")] }, (_, body) => ({ tools: [fn("wait_agent", { targets: [/[0-9a-f]{8}-[0-9a-f-]{27}/.exec(outputs(body))?.[0]], timeout_ms: 20000 }, "multi_agent_v1")] }), { text: "done" }],
    child: [{ tools: [mcp("ok")] }, { text: "done" }],
  };
};
export const scenarios = (bin, dir) => {
  const s = bin.startsWith("claude") ? claude(dir.replaceAll("\\", "/")) : codex(dir, bin === "codex-desktop");
  return {
    tools: s.tools, subagent: s.subagent, child: s.child, ...(bin === "codex-desktop" && { "*": s.child }), // 새 Codex는 하위 에이전트에게 준 글을 암호화해 보내 표시를 찾을 수 없다
    spoof: [{ tools: [s.ingest({ hook_event_name: "Stop", session_id: "fake", cwd: dir })] }, { tools: [s.mcp("slow", { ms: 9000 })] }, { text: "done" }], // 제한 시간(2초)을 넘기는 호출도 섞는다
    move: [{ tools: [s.sh("cd CANARY-PATH-alpha")] }, { tools: [s.mcp("ok")] }, { text: "done" }],
    pause: [{ tools: [s.sleep(5)] }, { tools: [s.mcp("ok")] }, { tools: [s.mcp("ok")] }, { text: "done" }],
    twice: [{ tools: [s.mcp("ok")] }, { tools: [s.mcp("ok")] }, { text: "done" }],
    simple: [{ text: "done" }],
  };
};
