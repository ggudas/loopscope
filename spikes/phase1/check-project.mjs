// 세션을 시작한 폴더로 프로젝트를 정하는 규칙의 시험. 임시 폴더에 .git 모양만 만들어 쓰며 git과 두 제품을 실행하지 않는다.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join, parse } from "node:path"; import { findProject } from "./lib/intake.mjs";
const hub = mkdtempSync(join(tmpdir(), "loopscope-project-")), at = (...p) => join(hub, ...p), dir = (...p) => { mkdirSync(at(...p), { recursive: true }); return at(...p); };
const repo = (name) => dir(name, ".git") && at(name), tree = (where, main) => { dir(...where); writeFileSync(at(...where, ".git"), `gitdir: ${main}/.git/worktrees/x\n`); return at(...where); };
const alpha = repo("alpha"), other = repo("other"); dir("alpha", "packages", "api"); dir("alpha-beta"); dir("notes"); dir("other", "src");
const outside = tree(["wt"], alpha.replaceAll("\\", "/")), inside = tree(["alpha", ".claude", "worktrees", "x"], alpha.replaceAll("\\", "/")), relativeTree = tree(["wt-rel"], "../alpha"), otherTree = tree(["wt-other"], other.replaceAll("\\", "/")); dir("wt", "packages", "api");
dir("alpha", "vendor", "lib"); writeFileSync(at("alpha", "vendor", "lib", ".git"), "gitdir: ../../.git/modules/lib\n");
const A = [{ root: alpha, alias: "alpha" }], H = [{ root: hub, alias: "hub" }], S = [{ root: at("alpha", "packages", "api"), alias: "api" }];
const cases = [
  ["저장소 뿌리", alpha, A, "alpha"], ["하위 폴더", at("alpha", "packages", "api"), A, "alpha"], ["대소문자가 다른 경로", alpha.toUpperCase(), A, "alpha"], ["아직 없는 하위 폴더", at("alpha", "new"), A, "alpha"], ["서브모듈", at("alpha", "vendor", "lib"), A, "alpha"],
  ["저장소 밖의 워크트리", outside, A, "alpha"], ["저장소 안의 워크트리", inside, A, "alpha"], ["상대 경로로 적힌 워크트리", relativeTree, A, "alpha"], ["하위 폴더만 등록했을 때 워크트리의 같은 폴더", at("wt", "packages", "api"), S, "api"], ["하위 폴더만 등록했을 때 저장소 뿌리", alpha, S, null],
  ["이름이 비슷한 이웃 폴더", at("alpha-beta"), A, null], ["다른 저장소", other, A, null], ["다른 저장소의 워크트리", otherTree, A, null], ["등록하지 않은 상위 폴더", hub, A, null],
  ["상위 폴더 등록: 그 폴더 자체", hub, H, "hub"], ["상위 폴더 등록: 저장소가 아닌 하위 폴더", at("notes"), H, "hub"], ["상위 폴더 등록: 안에 든 다른 저장소", at("other", "src"), H, null], ["상위 폴더와 저장소를 모두 등록", at("alpha", "packages"), [...H, ...A], "alpha"],
  ["드라이브 뿌리", parse(hub).root, A, null], ["빈 값", "", A, null], ["문자열이 아닌 값", { a: 1 }, A, null],
];
let bad = 0; for (const [label, start, projects, want] of cases) { const got = findProject(start, projects); if (got !== want) { bad++; console.log(`실패  ${label}: 받음 ${got} / 기대 ${want}`); } }
rmSync(hub, { recursive: true, force: true }); console.log(`프로젝트 판정 규칙: ${cases.length - bad}/${cases.length} 통과`); process.exit(bad ? 1 : 0);
