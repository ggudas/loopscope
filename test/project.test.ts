import { mkdirSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { expect, test } from "vitest";
import { findProject } from "../src/project.ts";
import { tempDir } from "./helpers.ts";

// git을 실행하지 않고 .git 모양만 만들어 쓴다.
const hub = tempDir(), at = (...p: string[]) => join(hub, ...p), dir = (...p: string[]) => { mkdirSync(at(...p), { recursive: true }); return at(...p); };
const repo = (name: string) => { dir(name, ".git"); return at(name); }, tree = (where: string[], main: string) => { dir(...where); writeFileSync(at(...where, ".git"), `gitdir: ${main}/.git/worktrees/x\n`); return at(...where); };
const slash = (p: string) => p.replaceAll("\\", "/");
const alpha = repo("alpha"), other = repo("other");
for (const p of [["alpha", "packages", "api"], ["alpha-beta"], ["notes"], ["other", "src"], ["alpha", "vendor", "lib"]]) dir(...p);
const outside = tree(["wt"], slash(alpha)), inside = tree(["alpha", ".claude", "worktrees", "x"], slash(alpha)), relativeTree = tree(["wt-rel"], "../alpha"), otherTree = tree(["wt-other"], slash(other));
dir("wt", "packages", "api"); writeFileSync(at("alpha", "vendor", "lib", ".git"), "gitdir: ../../.git/modules/lib\n");
const A = [{ root: alpha, alias: "alpha" }], H = [{ root: hub, alias: "hub" }], S = [{ root: at("alpha", "packages", "api"), alias: "api" }];

test.each<[string, unknown, typeof A, string | null]>([
  ["저장소 뿌리", alpha, A, "alpha"], ["하위 폴더", at("alpha", "packages", "api"), A, "alpha"], ["대소문자가 다른 경로", alpha.toUpperCase(), A, process.platform === "linux" ? null : "alpha"], ["아직 없는 하위 폴더", at("alpha", "new"), A, "alpha"], ["서브모듈", at("alpha", "vendor", "lib"), A, "alpha"],
  ["저장소 밖의 워크트리", outside, A, "alpha"], ["저장소 안의 워크트리", inside, A, "alpha"], ["상대 경로로 적힌 워크트리", relativeTree, A, "alpha"],
  ["하위 폴더만 등록했을 때 워크트리의 같은 폴더", at("wt", "packages", "api"), S, "api"], ["하위 폴더만 등록했을 때 저장소 뿌리", alpha, S, null],
  ["이름이 비슷한 이웃 폴더", at("alpha-beta"), A, null], ["다른 저장소", other, A, null], ["다른 저장소의 워크트리", otherTree, A, null], ["등록하지 않은 상위 폴더", hub, A, null],
  ["상위 폴더 등록: 그 폴더 자체", hub, H, "hub"], ["상위 폴더 등록: 저장소가 아닌 하위 폴더", at("notes"), H, "hub"], ["상위 폴더 등록: 안에 든 다른 저장소", at("other", "src"), H, null], ["상위 폴더와 저장소를 모두 등록", at("alpha", "packages"), [...H, ...A], "alpha"],
  ["드라이브 뿌리", parse(hub).root, A, null], ["빈 값", "", A, null], ["문자열이 아닌 값", { a: 1 }, A, null],
])("%s", (_, start, projects, want) => expect(findProject(start, projects)?.alias ?? null).toBe(want));
