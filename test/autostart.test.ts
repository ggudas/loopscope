import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, test } from "vitest";

// 실제 등록 대신 시험용 키를 쓴다. reg.exe는 한 번 부를 때마다 0.1초가 넘게 걸리므로 호출을 줄인다. 나머지는 cli.test.ts에서 본다.
const BASE = `HKCU\\Software\\LoopScope-unit-${process.pid}`, HOME = "C:\\한글 폴더"; process.env.LOOPSCOPE_RUN_BASE = BASE;
const { autostartCommand, isAutostartOld, setAutostart } = await import("../src/autostart.ts"), reg = (...args: string[]) => spawnSync("reg.exe", args);

describe.runIf(process.platform === "win32")("자동 실행 등록", () => {
  afterAll(() => { reg("delete", BASE, "/f"); });
  // 소스를 깊은 폴더에 두면 명령이 260자를 넘어 등록 자체를 할 수 없다
  test.skipIf(autostartCommand(HOME).length > 260)("Node의 위치가 바뀐 등록을 알아보고, 다시 등록하면 지금 위치가 된다", { timeout: 30_000 }, () => {
    reg("add", `${BASE}\\Run`, "/v", "LoopScope", "/d", autostartCommand(HOME).replace(process.execPath, "C:\\old\\node.exe"), "/f");
    expect(isAutostartOld(HOME)).toBe(true); setAutostart(true, HOME); expect(isAutostartOld(HOME)).toBe(false);
  });
  test("명령이 너무 길면 등록하지 않는다", () => { expect(() => setAutostart(true, `C:\\${"a".repeat(260)}`)).toThrow("260자"); });
});
