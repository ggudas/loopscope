import { describe, expect, test } from "vitest";
import { parse } from "smol-toml";
import { QUERY_SERVER, SERVER, createConfig } from "../src/config.ts";
import { editSettings, otelConflicts, stripSettings } from "../src/install/claude.ts";
import { approvalKeys, editConfigToml, editHooksJson, hooksFile, stripConfigToml, stripHooksJson } from "../src/install/codex.ts";
import { countHooks } from "../src/install/files.ts";

const config = createConfig(47600), node = "C:\\Program Files\\nodejs\\node.exe", args = ["D:\\x y\\dist\\intake.js", "codex", "C:\\Users\\홍길동\\.loopscope"], ask = ["D:\\x y\\dist\\mcp.js", ...args.slice(1)], servers = { [SERVER]: args, [QUERY_SERVER]: ask };
const J = (v: unknown, indent: string | number = 2, eol = "\n") => JSON.stringify(v, null, indent).replaceAll("\n", eol) + eol;
const echo = { hooks: { Stop: [{ hooks: [{ type: "command", command: "node echo-stop.js", asyncRewake: true }] }], PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command: "node echo-permission.js" }] }] } };

describe("Claude 설정", () => {
  const user = { model: "opus", ...echo, permissions: { allow: ["Bash(git *)"], deny: ["Read(.env)"] }, env: { FOO: "1" }, theme: "dark" };
  test("기존 훅과 권한, 환경 변수를 그대로 두고 덧붙인다", () => {
    const out = JSON.parse(editSettings(J(user), config).text);
    expect(countHooks(out, SERVER)).toEqual({ ours: 13, others: 2 });
    expect(out.hooks.Stop[0]).toEqual(echo.hooks.Stop[0]); expect(out.hooks.Stop).toHaveLength(2); expect(out.permissions).toEqual({ allow: ["Bash(git *)"], deny: ["Read(.env)", `mcp__${SERVER}`] });
    expect(out.env).toMatchObject({ FOO: "1", OTEL_LOGS_EXPORTER: "otlp" }); expect(Object.keys(out)).toEqual(Object.keys(user));
  });
  test.each([["기존 설정", J(user)], ["탭 들여쓰기와 CRLF", J(user, "\t", "\r\n")], ["빈 객체", "{}\n"], ["훅만 있음", J(echo, 4)], ["끝 줄바꿈 없음", JSON.stringify(user, null, 2)], ["BOM", "\uFEFF" + J(user)]])("넣었다가 빼면 같은 내용이다: %s", (_, before) => {
    const { text, added } = editSettings(before, config); expect(stripSettings(text, added)).toBe(before);
  });
  test("우리 것이 없는 파일은 형식까지 그대로 둔다", () => { for (const odd of ['{"hooks":{"Stop":[]},  "env":{} }', "{ }", '{\n   "hooks" : { }\n}']) { expect(stripSettings(odd, [])).toBe(odd); expect(stripHooksJson(odd)).toBe(odd); } });
  test("연결한 뒤 사용자가 바꾼 값은 남긴다", () => {
    const { text, added } = editSettings(J(user), config), later = JSON.parse(text); later.model = "sonnet"; later.hooks.Stop.push({ hooks: [{ type: "command", command: "later" }] }); later.env.BAR = "2";
    const out = JSON.parse(stripSettings(J(later), added)); expect(out).toEqual({ ...user, model: "sonnet", hooks: { ...echo.hooks, Stop: [...echo.hooks.Stop, { hooks: [{ type: "command", command: "later" }] }] }, env: { FOO: "1", BAR: "2" } });
  });
  test("원래 켜 두었던 텔레메트리 스위치는 지우지 않는다", () => { const before = J({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_METRICS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "https://corp.example" } }), { text, added } = editSettings(before, config); expect(JSON.parse(text).env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://corp.example"); expect(stripSettings(text, added)).toBe(before); });
  test("이미 로그를 다른 곳으로 보내고 있으면 멈춘다", () => {
    for (const env of [{ OTEL_LOGS_EXPORTER: "otlp" }, { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://corp.example" }, { OTEL_METRICS_EXPORTER: "otlp" }]) { expect(otelConflicts(env)).toHaveLength(1); expect(() => editSettings(J({ env }), config)).toThrow(/텔레메트리/); }
    expect(otelConflicts({ OTEL_LOGS_EXPORTER: "none", OTEL_METRICS_EXPORTER: "" })).toEqual([]);
  });
  test("깨진 파일이나 예상 밖의 구조는 고치지 않는다", () => { for (const bad of ["{ 깨짐", "[]", J({ hooks: [] }), J({ hooks: { Stop: "x" } }), J({ permissions: "x" })]) expect(() => editSettings(bad, config)).toThrow(/고치지 않았습니다/); });
});

describe("Codex 설정", () => {
  const toml = `# 내 설정\nmodel = "gpt-6"\n\n[mcp_servers.echoloop]\ncommand = "node"\n\n[projects.'D:\\work']\ntrust_level = "trusted"\n\n[hooks.state."x:hooks[0]"]\ntrusted_hash = "abc"\n\n[[skills.config]]\nname = "a"\n`;
  const add = (before: string | null) => editConfigToml(before, config, node, servers), entry = (k: string) => `\n[hooks.state.'${k}']\ntrusted_hash = "sha256:1"\n`;
  test("원래 내용은 한 글자도 바꾸지 않고 끝에 붙인다", () => {
    const { text } = add(toml), root = parse(text) as Record<string, never>; expect(text.startsWith(toml)).toBe(true);
    expect(root.mcp_servers).toMatchObject({ echoloop: { command: "node" }, [SERVER]: { command: node, args, startup_timeout_sec: 10 }, [QUERY_SERVER]: { command: node, args: ask, startup_timeout_sec: 10 } }); expect(root.otel).toMatchObject({ exporter: { "otlp-http": { protocol: "json" } }, tool_result: { max_bytes: 512 }, log_sse_deltas: false });
  });
  test.each([["기존 설정", toml], ["CRLF", toml.replaceAll("\n", "\r\n")], ["빈 파일", ""]])("넣었다가 빼면 같은 내용이다: %s", (_, before) => { const { text, added } = add(before); expect(stripConfigToml(text, added)).toBe(before); });
  test("Codex가 뒤에 다른 표를 더했어도 우리 것만 뺀다", () => {
    const { text, added } = add(toml), more = `\n[mcp_servers.${SERVER}.tools.ingest]\napproval_mode = "approve"\n\n[mcp_servers.${QUERY_SERVER}.tools.get_turn]\napproval_mode = "approve"\n\n# 새 프로젝트\n[projects.'D:\\new']\ntrust_level = "trusted"\n`, out = parse(stripConfigToml(text + more, added));
    expect(out).toEqual(parse(toml + `\n[projects.'D:\\new']\ntrust_level = "trusted"\n`)); expect(stripConfigToml(text + more, added)).toContain("# 새 프로젝트");
  });
  test("훅 승인 기록이 바로 뒤에 붙어도 남긴다", () => {
    const { text, added } = add(toml), state = `\n[hooks.state.'C:\\Users\\a\\.codex\\hooks.json:pre_tool_use:0:0']\ntrusted_hash = "sha256:1"\n\n[hooks.state."y:hooks[1]"] # 메모 ]\ntrusted_hash = "sha256:2"\n`;
    expect(stripConfigToml(text + state, added)).toBe(toml + state); expect(stripConfigToml(text + state.trimStart(), added)).toBe(toml + state);
    const middle = text.replace("\n[otel]\n", `\n${state.trimStart()}\n[otel]\n`); expect(stripConfigToml(middle, added)).toBe(toml + state); // Codex는 우리 표 사이에 끼워 넣기도 한다
  });
  test("우리 훅의 승인 기록은 함께 지우고 다른 훅의 기록은 남긴다", () => {
    const keys = approvalKeys(editHooksJson(J(echo), config).text), { text, added } = add(toml), other = entry(`${hooksFile()}:stop:0:0`);
    expect(keys).toHaveLength(13); expect(keys).toContain(`${hooksFile()}:stop:1:0`); expect(keys).toContain(`${hooksFile()}:pre_tool_use:0:0`); expect(keys).toContain(`${hooksFile()}:permission_request:1:0`);
    const out = stripConfigToml(text + keys.map(entry).join("") + other, added, keys); expect(parse(out)).toEqual(parse(toml + other)); expect(stripConfigToml(text + keys.map(entry).join(""), added, keys)).toBe(toml);
    const plain = add('model = "a"\n'); expect(stripConfigToml(plain.text + "\n[hooks.state]\n" + keys.map(entry).join(""), plain.added, keys)).toBe('model = "a"\n'); // Codex가 만든 빈 머리표도 남기지 않는다
  });
  test("기록만 연결했던 설정에 조회용 서버를 더해도 훅 승인 기록은 그대로다", () => {
    const keys = approvalKeys(editHooksJson(J(echo), config).text), old = editConfigToml(toml, config, node, { [SERVER]: args }), used = old.text + keys.map(entry).join(""), { text, added } = add(stripConfigToml(used, old.added)), was = parse(used) as { mcp_servers: object };
    expect(parse(text)).toEqual({ ...was, mcp_servers: { ...was.mcp_servers, [QUERY_SERVER]: { command: node, args: ask, startup_timeout_sec: 10 } } }); expect(stripConfigToml(text, added, keys)).toBe(toml);
  });
  test("여러 줄 문자열 안의 표 모양에 속으면 고치지 않고 멈춘다", () => { const { text, added } = add(`note = """\n[otel.tool_result]\n본문\n"""\n`); expect(() => stripConfigToml(text + "x = 1\n", added)).toThrow(/직접 지워/); });
  test("[otel]에 다른 값이 있으면 함께 쓰고, 뺄 때 그 값은 남긴다", () => {
    const before = `[otel]\nenvironment = "home"\nlog_user_prompt = false\n`, { text, added } = add(before); expect(parse(text)).toMatchObject({ otel: { environment: "home", exporter: { "otlp-http": {} } } }); expect(stripConfigToml(text, added)).toBe(before);
    const fresh = add(toml), changed = fresh.text.replace("log_sse_deltas = false", `log_sse_deltas = false\nenvironment = "later"`); expect(parse(stripConfigToml(changed, fresh.added))).toEqual(parse(toml + `[otel]\nenvironment = "later"\n`));
  });
  test("다른 곳으로 보내고 있거나 겹치면 멈춘다", () => { for (const otel of [`[otel]\nexporter = { otlp-http = { endpoint = "https://corp.example", protocol = "json" } }`, `[otel]\nexporter = "none"`, `[otel.tool_result]\nmax_bytes = 100`, `otel = { environment = "x" }`]) expect(() => add(otel + "\n")).toThrow(); });
  test("깨진 TOML은 고치지 않는다", () => expect(() => add("a = = b")).toThrow(/고치지 않았습니다/));
  test("훅은 맨 뒤에 붙이고, 뺄 때 다른 훅의 순서를 지킨다", () => { const before = J(echo, 4, "\r\n"), { text } = editHooksJson(before, config), out = JSON.parse(text); expect(out.hooks.Stop[0]).toEqual(echo.hooks.Stop[0]); expect(countHooks(out, SERVER).ours).toBe(13); expect(stripHooksJson(text)).toBe(before); });
});
