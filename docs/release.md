# 공개하는 방법

[소개](../README.md) · [검증 결과](validation.md)

2026-12-31에 소스를 [GitHub](https://github.com/ggudas/loopscope)에, 소개 페이지와 데모를 [GitHub Pages](https://ggudas.github.io/loopscope/)에 공개했다. npm 패키지는 바로 올릴 수 있게 준비만 해 두었다. 한 번 올린 버전은 되돌리기 어려우므로 계정 주인이 정하고 올린다.

## 1. 고친 소스 올리기

```powershell
git add .
git status
git commit -m "고친 내용"
git push
```

- `git status`에 `node_modules`와 `dist`가 없는지 본다. `.gitignore`가 빼 준다.
- 커밋에는 이름과 이메일이 남아 누구나 볼 수 있다. 이 저장소에는 GitHub이 주는 `noreply` 주소를 쓴다. 다른 폴더에 새로 받으면 `git config user.email`부터 다시 적는다. 주소는 GitHub의 이메일 설정에 나온다.
- 올리면 [`test.yml`](../.github/workflows/test.yml)이 Windows에서 단위 시험과 빌드를 돌린다. 실제 제품이 필요한 종단 시험은 돌리지 않는다.

## 2. npm에 올리기

1. **이름이 비어 있는지 본다.** `npm view loopscope`가 404로 끝나면 비어 있다. 이미 있으면 `package.json`의 `name`을 `@계정/loopscope`로 바꾼다. 설치한 뒤의 명령은 그대로 `loopscope`다.
2. **올릴 수 있게 푼다.** 실수로 올리지 않게 막아 둔 `package.json`의 `"private": true` 줄을 지운다.
3. **들어갈 파일을 본다.** 빌드한 파일과 README, LICENSE만 나와야 한다.

   ```powershell
   npm pack --dry-run
   ```

4. **올린다.** 이름을 `@계정/loopscope`로 바꿨으면 뒤에 `--access public`을 붙인다.

   ```powershell
   npm login
   npm publish
   ```

올린 버전은 고칠 수 없고, 72시간이 지나면 지우기도 어렵다. 고칠 때는 `package.json`과 `src/config.ts`의 버전을 함께 올려 다시 올린다. 두 값이 다르면 시험이 실패한다.

올린 뒤에는 [README](../README.md)의 ‘설치’와 [trace 문서](trace.md)의 설치 명령을 `npm install -g loopscope`와 `npm install loopscope`로 바꾼다. 소개 페이지는 `private`이 없어지면 저절로 바뀐다.

## 3. 소개 페이지와 데모 고치기

소스를 올려도 페이지는 저절로 바뀌지 않는다.

1. **만들어서 본다.** 결과는 `site/dist/index.html`이고, 파일을 바로 열어도 된다.

   ```powershell
   npm run site
   ```

2. **올린다.** 고친 소스를 GitHub에 올린 뒤 [Actions의 `pages`](https://github.com/ggudas/loopscope/actions/workflows/pages.yml)에서 **Run workflow**를 누른다. 1분쯤 걸린다.
3. **올라간 주소를 시험한다.** 이 PC에 빌드한 제품이 있어야 한다.

   ```powershell
   node test/e2e/site.mjs --at=https://ggudas.github.io/loopscope/
   ```

서버에서 도는 코드는 없다. 데모에는 가상 기록만 들어 있고, 쓰는 동안 자기 파일 말고는 요청하지 않는다. 페이지를 내리려면 [저장소 설정의 **Pages**](https://github.com/ggudas/loopscope/settings/pages)에서 **Unpublish site**를 고른다.

## 공개하기 전에 볼 것

- **단위 시험과 종단 시험을 모두 통과했는지.** 명령은 [검증 결과](validation.md#시험을-다시-돌리는-방법)에 있다.
- **그림과 데모가 가상 기록인지.** 실제 화면을 찍어 넣지 않는다. 그림은 `node test/e2e/shots.mjs`로 다시 찍는다.
- **문서의 수치가 잰 그대로인지.** 새로 재면 [검증 결과](validation.md)와 README, 소개 페이지(`site/src/page.tsx`)를 함께 고친다.
- **실제 프로젝트의 이름과 경로, 계정이 없는지.** 0.6.0에서는 올라갈 파일을 모두 찾아보았고 없었다. 그 뒤에 고친 것은 다시 본다. 실제 설정에서 확인한 내용을 적을 때 폴더 이름을 쓰지 않는다.
