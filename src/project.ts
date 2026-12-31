// 세션이 어느 프로젝트에 속하는지 시작한 폴더로 정한다.
import { readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const norm = (path: string) => process.platform === "linux" ? resolve(path) : resolve(path).toLowerCase(); // Windows 경로는 대소문자를 구분하지 않는다

// 워크트리의 .git은 폴더가 아니라 "gitdir: <본 저장소>/.git/worktrees/<이름>"이 적힌 파일이다.
// git을 실행하지 않고 이 파일만 읽는다. 서브모듈은 바깥 저장소의 일부로 본다.
function repository(dir: string): { main?: string } | null {
  try {
    const git = join(dir, ".git");
    if (statSync(git).isDirectory()) return {};
    const main = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/\r\n]+\s*$/.exec(readFileSync(git, "utf8"))?.[1];
    return main ? { main: resolve(dir, main) } : null;
  } catch { return null; }
}

// 위로 올라가며 처음 만나는 등록 폴더를 찾는다. 등록하지 않은 저장소의 뿌리를 만나면 멈추므로,
// 여러 저장소를 담은 상위 폴더를 등록해도 그 안의 다른 저장소가 딸려 오지 않는다. 워크트리는 본 저장소의 같은 위치로 본다.
export function findProject<T extends { root: string }>(start: unknown, projects: readonly T[]): T | null {
  if (typeof start !== "string" || start === "") return null;
  const roots = new Map(projects.map((p) => [norm(p.root), p]));
  const up = (from: string, follow: boolean): T | null => {
    for (let dir = resolve(from); ; dir = dirname(dir)) {
      const hit = roots.get(norm(dir));
      if (hit) return hit;
      const repo = repository(dir);
      if (repo) return repo.main && follow ? up(join(repo.main, relative(dir, resolve(from))), false) : null;
      if (dirname(dir) === dir) return null;
    }
  };
  return up(start, true);
}
export const samePath = (a: string, b: string) => norm(a) === norm(b);

// 폴더가 속한 저장소의 뿌리. 워크트리 안이면 본 저장소를 준다. 저장소가 아니면 null.
export function repositoryRoot(folder: string): string | null {
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    const repo = repository(dir);
    if (repo) return repo.main ?? dir;
    if (dirname(dir) === dir) return null;
  }
}
