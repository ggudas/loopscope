import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
// 명령을 여러 번 띄우는 시험은 하나에 5초쯤 걸리고, PC가 바쁘면 1분을 넘기도 한다. 제한은 멈춘 시험을 끊으려고 둔다. 시험을 준비하고 치우는 데에도 같은 제한을 둔다.
// 휴대폰 알림은 언제나 가짜 EchoLoop으로 보낸다. 이 PC에 깔린 진짜 EchoLoop을 찾아 실제 메시지를 보내지 않게 한다.
export default defineConfig({ test: { include: ["test/*.test.ts"], testTimeout: 180_000, hookTimeout: 60_000, pool: "threads", env: { LOOPSCOPE_ECHOLOOP: resolve(import.meta.dirname, "test/fixtures/fake-echoloop.mjs") } } });
