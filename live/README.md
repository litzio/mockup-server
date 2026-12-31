# 로컬에서 변경 결과 확인하기

Node.js 24 표준 모듈만 사용한다. 명령마다 서버 한 개가 `127.0.0.1`에서 열린다. 콘솔에는 주소와 예시 계정, 비밀번호, Bearer 값이 표시된다. 실제 자격 증명과 실제 데이터를 입력하지 않는다.

| 제품 | 명령 | 기본 포트 | 초기 데이터와 API |
| --- | --- | --- | --- |
| Jira | `npm run live -- jira` | 9081 | [Jira 지원표](jira/api-support.md) |
| Confluence | `npm run live -- confluence` | 9082 | [Confluence 지원표](confluence/api-support.md) |
| SharePoint Online | `npm run live -- sharepoint` | 9083 | [지원표와 HTTPS 클라이언트 시험](sharepoint/api-support.md) |

`--port=9100`으로 포트를 바꾸고 `--context=/jira`로 경로를 붙일 수 있다. Jira와 Confluence의 `--v2-data`는 기존 합성 데이터만 불러온다. 같은 API와 쓰기 기능을 사용한다. 기본 실행은 여기에 예시 프로젝트와 공간을 더한다.

```js
import { startLive } from './live/server.mjs';

const server = await startLive({ service: 'jira', port: 0 });
try {
  const response = await fetch(server.base + '/rest/api/2/myself', {
    headers: { Authorization: 'Bearer ' + server.pat },
  });
  console.log(await response.json());
} finally {
  await server.close();
}
```

테스트 기본값은 임의 포트다. `examples: false`는 `--v2-data`와 같다. `now`는 밀리초를 반환하는 시계, `delay`는 밀리초를 받는 비동기 함수로 교체할 수 있다. `npm ci` 후 `npm run test:live`로 새 시험과 기존의 해당 조회 시험을 실행한다. 모의 테스트 통과는 실제 서버 호환성을 보증하지 않는다.

## 관리 요청

제품 context 밖의 동일 포트에서만 사용한다. 모두 모의 서버가 정한 동작이다. 인증이 없으므로 로컬 개발 전용이다. 재시작하면 모든 변경이 사라진다.

| 메서드와 경로 | 입력과 결과 |
| --- | --- |
| POST `/__admin/reset` | 데이터, 인증, 오류, 기록을 초기화한다. |
| POST `/__admin/expire` | 로그인 세션을 만료시킨다. Atlassian PAT는 유지하고 SharePoint의 예시 Bearer는 만료시킨다. |
| POST `/__admin/fault` | 다음 인증된 제품 요청 한 번에 JSON `{"status":429,"retryAfter":3}` 또는 `{"delayMs":1500}`을 적용한다. 401·403·404·409·412·429·500 중 하나와 지연(0~60000ms)을 조합할 수 있다. 429의 Retry-After는 기본 1초다. 잘못된 설정은 400이다. |
| GET `/__admin/requests` | 최근 100건의 메서드, 정해진 경로 이름, 상태 코드만 제공한다. 요청 본문, URL, 인증 헤더, 쿠키를 기록하지 않는다. |
| GET `/__admin/scenarios`, PUT `/__admin/scenarios/product-read/state`, POST `/__admin/scenarios/reset` | 기존 조회 시험용이다. `{"state":"forbidden"}`처럼 지정한다. forbidden, not-found, server-error, delay(1500ms), Jira 개인 검색의 empty-search를 지원한다. reset은 조회 상태만 Started로 바꾼다. |

알 수 없는 경로·메서드·쿼리 이름 및 중복 쿼리는 404 `UNSUPPORTED_REQUEST`로 구분한다. 본문은 8 MiB까지 받는다.

## Atlassian 인증

2026-12-31에 [Jira REST 9.12.0](https://docs.atlassian.com/software/jira/docs/api/REST/9.12.0/#auth/1/session)과 [Atlassian PAT 안내](https://confluence.atlassian.com/enterprise/using-personal-access-tokens-1026032365.html)를 확인했다. 공식 참조는 Jira 세션과 쿠키, multipart의 XSRF 헤더, PAT 생성·Bearer 사용·만료·수량 제한이다.

| 메서드와 경로 | 지원 입력과 응답 | 모의 서버가 정한 동작 |
| --- | --- | --- |
| GET·POST `/login.jsp` (Jira), `/login.action` (Confluence) | 로그인 화면과 username, password 폼 제출 | 단일 예시 계정. 실패 401 |
| POST·GET·DELETE `/rest/auth/1/session` | JSON username, password → 200 session과 JSESSIONID 쿠키. GET은 사용자 이름, DELETE는 로그아웃 204 | Confluence에도 같은 세션 경로를 제공하는 것은 모의 규칙이다. 쿠키에 Expires와 Max-Age가 없다. 서버에서 1시간 후 만료한다. 유효하지 않으면 401 |
| POST `/rest/pat/latest/tokens` | name 필수, expirationDuration 선택(일). Bearer 인증 지원 | 쿠키로 발급하는 동작은 공식 문서에 없어 허용으로 정했다. 201 응답에서만 rawToken을 노출한다. 1~365일 또는 무기한, 기본 PAT와 만료된 PAT 포함 10개까지다. 위반은 400 |
| GET `/rest/pat/latest/tokens`, DELETE `/rest/pat/latest/tokens/{id}` | 목록 조회, 폐기 204. 없는 id는 404 | 목록 형식과 삭제 경로는 모의 규칙이다. 폐기·만료 즉시 Bearer 요청은 401 |

로그인 외에 쿠키로 GET 이외의 메서드를 호출하거나 파일을 첨부할 때는 `X-Atlassian-Token: no-check`가 필요하다. 누락하면 403이다. 모든 쿠키 쓰기에 적용하는 것은 모의 규칙이다. Authorization이 있으면 쿠키로 재시도하지 않는다. [인증·관리 시험](tests/server.test.mjs)을 참고한다.
