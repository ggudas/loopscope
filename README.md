# LoopScope · AI 코딩 세션 모니터

**AI 코딩이 어디서 오래 걸렸는지 보여 준다.** Codex와 Claude Code가 쓴 도구와 걸린 시간, 오류, 토큰을 내 PC에만 기록한다. 같은 기록을 웹 화면에서 보거나, 쓰던 AI에게 말로 물어볼 수 있다. 대화 내용과 명령어는 저장하지 않는다.

[소개 페이지](https://ggudas.github.io/loopscope/)　·　[눌러 보는 데모](https://ggudas.github.io/loopscope/demo.html)　·　[화면](docs/screens.md)　·　[수집 구조와 데이터 계약](docs/architecture.md)　·　[직접 만든 도구 재기](docs/trace.md)　·　[휴대폰 알림](docs/alerts.md)　·　[검증 결과](docs/validation.md)

![세션 S-42의 둘째 턴에서 docs.search가 두 번 실패하고 세 번째에 성공한 시간축](docs/screen-timeline.png)

가상 기록을 넣고 찍은 실제 화면이다. 세션은 대화 하나, 턴은 요청 하나에 답이 끝날 때까지를 말한다. 이 턴은 12.4초가 걸렸고, 직접 만든 문서 검색 도구 `docs.search`가 두 번 실패하는 데 8.4초를 썼다. 같은 입력으로 다시 부른 것도 표시된다. 무엇을 입력했는지와 왜 실패했는지는 저장하지 않으므로 알 수 없다.

## 먼저 구경하기

설치하지 않고 브라우저에서 [데모](https://ggudas.github.io/loopscope/demo.html)를 눌러 볼 수 있다. 가상 기록만 들어 있고, 페이지의 파일을 받는 것 말고는 아무 요청도 하지 않는다.

내 PC에서 보려면 Windows와 Git, Node.js 24.2 이상이 필요하다. 소스를 받아 아래처럼 실행하면 같은 가상 기록이 든 화면이 열린다. Codex와 Claude Code에는 연결하지 않고, 내 설정과 기록도 건드리지 않는다.

```powershell
git clone https://github.com/ggudas/loopscope.git
cd loopscope
npm install
npm run build
npm run demo
```

## 설치

아직 npm에 올리지 않아서 소스에서 설치한다. 위에서 빌드한 폴더에서 아래를 실행하면 `loopscope` 명령이 생긴다.

```powershell
npm link
```

기록할 폴더를 등록하고 두 제품에 연결한다. `connect`는 바꿀 내용을 먼저 보여 주고 물어본 뒤에 고친다.

```powershell
loopscope init D:\work\my-project
loopscope connect
loopscope start
```

그다음 두 가지를 한다.

1. **Codex 훅을 승인한다.** 터미널에서 `codex`를 열고 `/hooks`에서 LoopScope 훅 13개를 승인해야 기록된다. 13개보다 많이 나오면 다른 플러그인의 훅이 함께 나온 것이다. 모두 승인됐는지는 `loopscope doctor`가 알려 준다.
2. **켜져 있던 ChatGPT(Codex) 앱과 VS Code를 완전히 종료했다가 다시 연다.** 그 전에는 Codex 도구의 성공 여부와 실행 시간이 빠진다.

등록한 폴더에서 새로 연 세션부터 기록된다. Node.js를 업데이트해서 위치가 바뀌면 `npm link`와 `loopscope connect`를 다시 실행한다.

## 쓰기

### 화면으로 보기

```powershell
loopscope open
```

최근 세션과 턴별 시간축, 도구 통계, 사용량, 이상 징후, 연결 상태를 본다. 화면은 이 PC에서만 열린다. 한 번 들어온 브라우저에서는 `http://127.0.0.1:47600`으로 바로 열 수 있다.

### AI에게 물어보기

`connect`는 조회용 MCP 서버도 함께 등록한다. 등록한 폴더에서 새로 연 대화에 이렇게 물어보면 된다.

- 방금 작업이 왜 오래 걸렸어?
- 방금 실패한 도구가 뭐야?
- 최근 일주일 동안 오류가 가장 많은 도구를 알려줘.
- 지난주에 토큰을 얼마나 썼어?
- 이상한 점이 있었어?

에이전트는 그 대화를 연 폴더의 기록만 읽고, **읽은 요약은 그 대화의 AI 모델에 전달된다.** Claude Code는 처음 물을 때 도구를 써도 되는지 확인한다. 에이전트가 기록을 읽지 않게 하려면 `loopscope connect --record-only`로 다시 연결한다.

### 휴대폰으로 알림 받기

[EchoLoop](docs/alerts.md)을 쓰고 있으면 이상 징후, 오래 걸린 작업의 끝, 하루 토큰 한도, 하루와 한 주의 보고 가운데 고른 것을 받을 수 있다. 켜기 전에는 아무것도 보내지 않는다.

### 직접 만든 MCP 서버 재기

서버 코드의 검색이나 DB 조회를 [`trace()`](docs/trace.md)로 감싸면 도구 호출 하나의 시간이 안에서 어떻게 나뉘는지 시간축에 함께 나온다. 지금은 Node.js로 만든 서버만 잴 수 있다.

### 명령

| 하고 싶은 일 | 명령 |
|---|---|
| 기록을 화면으로 보기 | `loopscope open` |
| 오늘의 기록을 터미널에서 보기 | `loopscope status` |
| 한 주의 토큰, 실패, 이상 징후 요약 | `loopscope report` |
| 기록되지 않는 이유 찾기 | `loopscope doctor` |
| 다른 폴더도 기록하기 | `loopscope on <폴더>` |
| 잠시 멈추기, 전부 멈추기 | `loopscope off <별칭>`, `loopscope off --all` |
| 프로젝트의 기록 지우기 | `loopscope delete <별칭>` |
| 기록은 하되 에이전트가 읽지는 못하게 하기 | `loopscope connect --record-only` |
| 휴대폰 알림 켜기, 끄기 | `loopscope alert on`, `loopscope alert off` |
| 로그인할 때 자동으로 켜기, 그만두기 | `loopscope autostart on`, `loopscope autostart off` |
| 가상 기록으로 구경하기 | `loopscope demo` |
| 연결 지우기 | `loopscope disconnect` |

자동으로 켜기는 Windows 설정의 시작프로그램 목록에서도 끌 수 있다. 목록에는 `콘솔 창 호스트`로 보일 수 있다.

## 저장하는 것과 저장하지 않는 것

| 저장한다 | 저장하지 않는다 |
|---|---|
| 세션과 턴이 시작하고 끝난 때와 결과 | 내가 쓴 글과 AI의 답변 |
| 도구의 이름, 걸린 시간, 성공과 실패, 오류의 종류 | 명령어와 실행 결과, 도구에 넘긴 값 |
| 모델 이름과 토큰의 수, Claude Code가 알려 주는 추정 비용 | 파일의 내용과 위치 |
| 명령의 종류(테스트, 빌드, Git 등)와 같은 입력을 되풀이했는지 | 계정, API 키, 원래의 세션 ID |

- 등록한 폴더에서 한 작업만 기록한다. 등록하기 전이나 기록을 꺼 둔 동안의 작업은 남기지 않는다. 폴더의 위치는 설정 파일과 설치 기록에만 적는다.
- 세부 기록은 14일, 날짜별 합계는 13개월 동안 남는다. 프로젝트의 기록을 지우면 합계도 함께 지운다.
- 기록은 이 PC에만 있다. 밖으로 나가는 것은 두 가지고 둘 다 끌 수 있다. AI에게 물어본 답의 요약은 그 대화의 모델에, 켜 둔 휴대폰 알림은 메신저에 전달된다.

## 알아 둘 점

- Windows PC 한 대와 Edge에서만 시험했다. macOS와 Linux는 시험하지 않았고, 자동으로 켜기는 Windows에서만 된다.
- 근거가 없는 값은 짐작하지 않고 미확인으로 남긴다. 실패한 까닭도 알려 주지 못한다. 어디를 볼지 알려 줄 뿐이다.
- 추정 비용은 구독 요금제의 청구액이 아니다. Codex는 비용을 알려 주지 않는다.
- 이전 대화와 원격 환경에서 도는 세션은 기록하지 않는다.

## 동작 방식

```mermaid
flowchart LR
  A["Codex"] -->|훅| H["세션별 수집용 서버<br/>프로젝트 확인 · 필터"]
  B["Claude Code"] -->|훅| H
  H --> S["수집기"]
  A -. OTel .-> S
  B -. OTel .-> S
  T["직접 만든 MCP 서버<br/>trace"] -->|단계의 이름과 시간| S
  S --> D[("SQLite")]
  D --> W["웹 화면"]
  D --> M["읽기 전용 MCP"]
  M -->|물어봤을 때만 요약| C["Codex 또는 Claude Code"]
  S -->|켰을 때만| E["EchoLoop<br/>휴대폰 알림"]
```

MCP 서버를 등록하기만 해서는 다른 도구의 호출이 보이지 않는다. 그래서 수집은 훅과 OpenTelemetry(OTel)가 맡고, MCP는 물어볼 때만 쓴다. 훅은 세션마다 하나씩 떠 있는 수집용 서버를 부르고, 원문은 그 안에서 버린다. 수집기와 웹 화면은 이 PC의 루프백 주소에서만 열리고 요청마다 키를 확인한다. [Codex 훅 문서](https://learn.chatgpt.com/docs/hooks) · [Claude Code 훅 문서](https://code.claude.com/docs/en/hooks)

TypeScript, Node.js, SQLite, React와 Vite로 만들었다. 설치해서 쓸 때 따라오는 라이브러리는 fastify와 smol-toml 둘이다.

## 기술 과제와 결과

| 과제 | 푼 방법 | 잰 결과 |
|---|---|---|
| 두 제품이 보내는 신호의 형식과 빈 곳이 다르다 | 훅과 OTel을 함께 받아 세션, 턴, 호출 하나로 맞추고, 어느 신호를 믿을지 항목마다 정했다 | 실행 파일 네 개에서 시험 항목 22개씩, 88개 모두 통과 |
| 신호가 겹치고, 뒤바뀌고, 빠진다 | 이벤트마다 정해지는 ID로 한 번만 저장하고, 순서와 상관없이 같은 결과가 나오게 계산한다 | 1만 건을 뒤섞어 다시 보내도 결과가 같다. 수집기를 다섯 번 강제로 꺼도 훅 4,200건이 모두 한 번씩 저장됐다 |
| 기록하느라 작업이 느려지면 안 된다 | 도구를 쓸 때마다 프로그램을 띄우는 대신 떠 있는 서버를 부른다 | 도구 1회에 더해진 시간이 중앙값 6\~11ms, PC가 바쁠 때 17ms 이하. 프로그램을 띄우면 0.6\~1.2초 |
| 일이 몰려도 화면이 따라와야 한다 | 바뀐 호출만 다시 쓰고 색인으로 찾는다 | 초당 100건에서 화면에 나타나기까지 P95 0.36초, PC가 바쁠 때 0.83초 |
| 원문이 어디에도 남으면 안 된다 | 정해 둔 항목과 형식만 통과시키는 필터를 두 번 거친다 | 표식을 심은 작업을 돌리고 저장 파일, 화면, MCP 답을 찾아 0건 |
| 살펴볼 곳을 스스로 찾아 줘야 한다 | 연속 실패, 반복 호출, 긴 대기 같은 규칙 아홉 가지로 찾는다. 까닭은 단정하지 않는다 | 규칙과 알림의 코드를 35곳에서 일부러 망가뜨렸을 때 시험이 모두 잡아냈다 |

Windows 11 PC 한 대에서, 실제 제품의 실행 파일에 모델만 정해 둔 답을 돌려주는 모의 서버를 붙여 쟀다. 조건과 실패한 측정, 표본 수는 [검증 결과](docs/validation.md)에 있다. **실제 작업이 전체로 얼마나 길어지는지와, 이 화면이 원인을 찾는 시간을 얼마나 줄이는지는 아직 재지 않았다.**

## 개발

```powershell
npm test
```

단위 시험을 돌린다. 실제 제품과 브라우저를 쓰는 종단 시험은 [따로 적었다](docs/validation.md#시험을-다시-돌리는-방법). 소개 페이지와 데모는 `npm run site`로 만들고, 결과는 `site/dist/index.html`이다. 올리는 순서는 [공개하는 방법](docs/release.md)에 있다.

개발 기록은 [1단계 측정 결과](docs/phase1-findings.md), [설계 검토와 결정](docs/design-review.md), [검증 결과와 개발 순서](docs/validation.md)에 있다.

## 라이선스

[Apache-2.0](LICENSE)
