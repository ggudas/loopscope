// 원본 식별자를 가명으로 바꾼다. 비밀값이 이 PC의 설정 파일에만 있으므로 기록만으로는 되돌릴 수 없다.
import { createHmac, randomBytes } from "node:crypto";

export type Pseudonym = (kind: "s" | "t" | "a" | "c" | "r" | "e", value: unknown) => string | null;

export function pseudonymizer(secret: Buffer): Pseudonym {
  return (kind, value) => typeof value === "string" && value !== ""
    ? `${kind}_${createHmac("sha256", secret).update(`${kind}:${value}`).digest("hex").slice(0, kind === "e" ? 24 : 16)}`
    : null;
}
export const randomEventId = () => `e_${randomBytes(12).toString("hex")}`;
export const randomStepKey = () => `i_${randomBytes(9).toString("hex")}`; // 뒤에 여섯 자리 순번을 붙여 단계의 ID로 쓴다
export const randomProjectId = () => `p_${randomBytes(4).toString("hex")}`;
