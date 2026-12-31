# 1단계 실험 코드

[검증 결과](../../docs/phase1-findings.md)와 [설계 검토](../../docs/design-review.md)의 측정을 다시 재현하는 코드다. 제품 코드가 아니며 외부 패키지를 쓰지 않는다. Node.js 24에서 확인했다.

## 안전하게 실행하기

- 사용자 설정(`~/.claude`, `~/.codex`)과 EchoLoop 훅을 불러오지 않는다. 실행마다 격리된 설정 폴더를 만든다.
- 모델 API는 모의 서버로 바꾸므로 비용이 들지 않는다. 아래 "실제 모델"에 적은 명령만 로그인된 계정과 사용량을 쓴다.
- 원본 캡처는 프로젝트가 아니라 임시 폴더에 저장한다. 실제 모델로 실행하면 이메일 같은 계정 정보가 원본에 남으므로, 다 본 뒤 지운다.

## 준비

PowerShell에서 이 폴더로 이동한 뒤 설정한다. 데스크톱 버전 경로는 앱이 업데이트되면 바뀐다.

```powershell
$env:LOOPSCOPE_RAW = "$env:TEMP\loopscope-phase1"
```

```powershell
$env:CLAUDE_DESKTOP = "<데스크톱 앱의 claude.exe 경로>"
```

```powershell
$env:CODEX_DESKTOP = "<데스크톱 앱의 codex.exe 경로>"
```

## 종단 시험

설계 검토에서 정한 구조를 그대로 만들어 정확도, 시각, 프로젝트 제한, 개인정보를 한 번에 확인한다. 다른 실행 결과가 없어도 된다. 1\~2분 걸린다.

```powershell
node --no-warnings e2e.mjs claude-cli codex-cli
```

데스크톱용 실행 파일도 함께 보려면 뒤에 `claude-desktop codex-desktop`을 붙인다. 아래 시험도 같은 이름을 받는다.

## 구조별 시험

모두 단독으로 실행할 수 있고 1분 안팎에 끝난다. `check-coexist.mjs`는 Claude Code만, `check-codex-otel.mjs`는 Codex만 다룬다.

| 스크립트 | 확인하는 것 |
|---|---|
| `check-project.mjs` | 세션을 시작한 폴더로 프로젝트를 정하는 규칙 |
| `check-scope.mjs [실행 파일...]` | 프로젝트 설정과 사용자 설정에 둔 훅이 각각 어느 폴더에서 동작하는지, 키 헤더가 오는지 |
| `check-failure.mjs [실행 파일...]` | 수집용 서버가 없거나, 늦거나, 죽거나, 멈췄을 때 원래 작업에 생기는 일 |
| `check-coexist.mjs [실행 파일...]` | EchoLoop처럼 답장을 기다리고 승인에 대신 답하는 훅과 함께 쓸 때. 텔레그램에는 연결하지 않는다 |
| `check-watchdog.mjs` | 멈춘 서버를 감시 스레드가 끝내고, 정상인 서버는 그대로 두는지 |
| `check-codex-otel.mjs [실행 파일...]` | Codex OTel을 프로젝트별로 켤 수 있는지, 출력 길이 제한이 무엇을 줄이는지 |
| `bench-hooks.mjs <실행 파일> --n=20 none mcp-intake` | 최종 구조의 지연. 다른 작업 없이 단독으로 실행한다 |
| `run-codex-app.mjs <실행 파일> <tools\|interrupt> --intake` | Codex 앱과 같은 통신 방식에서 대화 두 개를 함께 기록 |

Codex 0.180.0-alpha는 아직 뜨는 중인 MCP 서버를 그 턴의 도구에서 뺀다. 여러 시험을 한꺼번에 돌리면 이 때문에 준비한 도구 호출이 실행되지 않을 수 있으니, 실패하면 단독으로 다시 돌려 본다. `e2e.mjs`는 이런 실행을 스스로 다시 돌리고 횟수를 출력한다.

## 개별 시험

먼저 시나리오를 실행해 원본을 모은다.

```powershell
node run-claude.mjs claude-cli tools
```

```powershell
node run-codex.mjs codex-cli tools
```

시나리오는 `tools`, `subagent`, `denied`, `retry`, `apifail`, `timeout`, `simple`이 공통이다. Claude에는 `interrupt`와 `background`, Codex에는 `longrun`과 `subagent2`(0.180.0-alpha 이후)가 더 있다. Codex 중단은 `run-codex-app.mjs codex-cli interrupt`로 실행한다.

모은 원본은 아래 스크립트로 분석한다.

| 스크립트 | 확인하는 것 |
|---|---|
| `inspect.mjs <실행 이름> [timeline\|fields\|otel\|mcp\|api]` | 이벤트 순서와 필드 |
| `correlate.mjs <실행 이름>` | 훅, OTel, MCP 서버의 식별자 일치 |
| `evaluate.mjs` | 훅만, OTel만, 둘 다 썼을 때의 정확도와 중복 처리 |
| `privacy.mjs` | 원본에 실린 민감값과 필터 후 저장 결과 |
| `privacy-mutate.mjs` | 모든 필드를 비밀처럼 생긴 값으로 바꿔도 막히는지 |
| `bench-hooks.mjs <실행 파일> [--n=10] [--rounds=1] [방식...]` | 훅 방식별 지연과 유실. 다른 작업 없이 단독으로 실행한다 |

### 수명 주기

`check-lifecycle.mjs`는 재개, 압축, 백그라운드 실행 결과가 필요하다. `<세션 ID>`는 `keep` 실행의 `runs/<실행 이름>/hooks` 안에 있는 `session_id`다. Git Bash에서는 `/compact`가 경로로 바뀌므로 PowerShell에서 실행한다.

```powershell
node run-claude.mjs claude-cli background
```

```powershell
node run-claude.mjs claude-cli simple --keep --label=keep
```

```powershell
node run-claude.mjs claude-cli simple --label=resumed --resume=<세션 ID>
```

```powershell
node run-claude.mjs claude-cli simple --label=compacted --resume=<세션 ID> --prompt=/compact
```

```powershell
node run-codex.mjs codex-cli simple --home=keep --label=keep
```

```powershell
node run-codex.mjs codex-cli simple --home=keep --label=resumed --resume=<세션 ID>
```

```powershell
node run-codex.mjs codex-cli tools --compact --label=compact
```

```powershell
node check-lifecycle.mjs
```

### 실제 모델

계정 사용량이 든다. 한 턴에 도구를 7회 정도 호출한다. Claude Code는 로그인 정보가 필요해 사용자 폴더를 그대로 쓰므로, 실행한 뒤 `~/.claude/projects`에 시험 폴더 이름의 빈 폴더가 남는다. 지워도 된다.

```powershell
node run-claude.mjs claude-cli real --real
```

```powershell
node run-codex-real.mjs codex-cli --tight
```

## 2단계에서 이어 쓸 코드

- `lib/filter.mjs`: 두 제품의 원본을 공통 이벤트로 바꾸는 허용 목록 필터
- `lib/merge.mjs`: 중복과 역순에 영향받지 않는 집계 규칙
- `lib/intake.mjs`: 프로젝트 판정, 키 확인, 두 제품의 훅 설정 내용
- `lib/ingest-mcp.mjs`: 위 둘을 묶은 세션별 수집용 서버
- `e2e.mjs`: 두 제품의 새 버전이 나왔을 때 다시 돌릴 호환성 검사
