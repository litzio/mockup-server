# Confluence Data Center 9.2.17

`npm run live -- confluence`로 실행한다. 기본 주소는 `http://127.0.0.1:9082`다. 가짜 계정은 `mock.user-a`, 비밀번호는 `mock-password`, PAT는 `mock-confluence-token`이다. [로그인·세션·PAT와 관리 요청](../README.md)은 Jira와 구현을 공유한다. 두 서버의 로그인과 저장 데이터는 독립적이다.

기존 개인 공간 `~mock.user-a`와 MOCK, EMPTY, 페이지 30001~30003과 40001은 기존 응답 파일에서 읽는다. `~mock-user-a`, 20001~20003과 22001~22003도 기존 별칭으로 조회할 수 있다. 기본 실행은 여기에 ATLAS 공간과 예시 페이지 36건을 더한다. 이 중 현재 사용자가 24건, 가상의 `mock.user-b`가 12건을 작성했다. 계층과 라벨이 있고 작성일과 수정일은 시작 시각부터 하루씩 거슬러 올라간다. `--v2-data`를 붙이면 기존 데이터만 남는다.

## 요청과 응답

2026-12-31에 아래 Atlassian REST 참조를 확인했다. 경로는 `/rest/api` 기준이다. 표의 필드 조합과 제약은 [HTTP 시험](../tests/confluence.test.mjs)과 [기존 조회 시험](../tests/v2.mjs)으로 확인한 모의 범위다.

| 메서드와 경로 | 입력과 결과 | 근거와 모의 선택 |
| --- | --- | --- |
| GET `/user/current` | 알려진 사용자 또는 익명 사용자, 모두 200 | [사용자](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-user/). 이 경로에 한해 인증 실패도 기존 익명 응답을 유지 |
| GET `/space`, `/space/{key}` | 목록은 type(global, personal), spaceKey로 선택. 상세는 공간 한 개 | [공간](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-space/). 키는 대소문자를 구분 |
| GET `/space/{key}/content/page`, `/content` | 공간의 현재 페이지 또는 spaceKey, title, type(page·comment·attachment), status로 선택한 목록 | [콘텐츠](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-content-resource/). 기본 type은 page |
| GET `/content/{id}` | status(current·trashed·any), expand로 상세 선택 | 기본은 current. 기본 필드와 본문 단독 요청은 기존 응답 모양을 유지 |
| GET `/content/{id}/child/{type}` | page, comment, attachment 중 하나를 지정해 직계 하위 목록 조회. 첨부는 filename, mediaType으로 선택 | [하위 콘텐츠](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-child-content/). 첨부 목록은 다른 목록과 같이 200으로 정함 |
| POST `/content` | type=page, title, space.key, body 필수. 부모는 ancestors에 id 한 개. type=comment는 container.id와 body로 작성. 생성 200 | 페이지 제목은 공간 안에서 고유하다. 같은 제목은 409. 댓글은 페이지에만 작성 |
| PUT `/content/{id}` | version.number를 1 올리고 title, body 또는 ancestors 변경. [페이지 편집 예시](https://developer.atlassian.com/server/confluence/confluence-rest-api-examples/#update-a-page)처럼 현재 space.key도 함께 전송 가능. 댓글은 본문 편집. 응답 200 | 버전 충돌은 409로 정했다. 빈 ancestors는 최상위로 이동한다. 일반 편집에서 다른 공간을 지정하거나 자손으로 이동하면 400 |
| DELETE `/content/{id}` | 현재 페이지를 휴지통으로 이동 200. 댓글은 즉시 삭제 204. status=trashed는 영구 삭제 204 | 함께 삭제한 하위 항목도 함께 복원한다. 따로 버린 자식이 남은 부모의 영구 삭제는 409로 막는다 |
| PUT `/content/{id}` (복원) | 휴지통에 있는 페이지에 status=current와 다음 version.number를 전송. 버전 충돌은 409 | [콘텐츠 상태 변경](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-content-resource/)에 따라 제목, 공간, 본문, 부모를 함께 보내도 복원 시에는 변경하지 않는다 |
| GET·POST `/content/{id}/label`, DELETE 같은 경로의 `/{name}` 또는 `?name=…` | prefix=global 목록. POST는 name과 선택적 prefix를 담은 객체의 배열. 삭제 204 | [라벨](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-content-labels/). 전역 라벨만 지원하고 같은 이름은 한 번만 등록 |
| POST `/content/{id}/child/attachment`, GET 응답의 `_links.download` | multipart의 file과 `X-Atlassian-Token: nocheck`가 필요하다. 결과 목록 200, 다운로드는 원본 바이트 | [첨부](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-attachments/). no-check도 허용한다. 누락 403, 같은 페이지의 파일명 중복 409. 파일 버전은 미지원 |
| GET `/content/search`, `/search` | cql 필수. 전자는 콘텐츠 목록, 후자는 content를 포함한 검색 결과와 totalSize. 후자의 expand에는 `content.` 접두어 필요 | [검색](https://developer.atlassian.com/server/confluence/rest/v9217/api-group-search/). 현재 상태만 즉시 검색 |

목록의 start는 0부터, limit은 기본 25와 범위 1~200으로 정했다. 응답은 results, start, limit, size와 _links를 제공한다. 콘텐츠의 expand는 `space,history,version,body.storage,ancestors,container,metadata.labels` 중 필요한 값만 쉼표로 지정한다. 생략하면 space, history, version을 포함하며 공간별 페이지 목록은 space만 포함한다.

잘못된 본문, 버전 형식, 쿼리 값과 CQL은 400, 인증 실패는 401, 권한과 XSRF 오류는 403, 없는 콘텐츠는 404다. 미지원 경로·메서드·쿼리 이름은 404 `UNSUPPORTED_REQUEST`다.

## 본문과 검색의 모의 규칙

- [저장 형식](https://confluence.atlassian.com/conf92/confluence-storage-format-1477576006.html)을 따라 `body.storage`에 `{"representation":"storage","value":"<p>안내</p>"}`를 쓴다. XHTML 조각의 태그 짝, 속성, 문자 참조, 목록·표·문단 구조를 검사한다. `ac:`와 `ri:` 요소, CDATA를 허용한다. DTD와 외부 엔터티는 거절한다. 전체 XHTML 규격 검증과 매크로 실행은 범위 밖이다.
- [XHTML 1.0 문자 참조](https://www.w3.org/TR/xhtml1/dtds.html#h-A2)에서 정의한 `&nbsp;`, `&mdash;`, `&ndash;` 등의 이름을 대소문자까지 구분한다. 저장한 본문은 그대로 반환하고 text 검색은 풀어 쓴 글자로 비교한다. 모르는 이름은 400이다. SharePoint 열 XML은 기존의 다섯 가지 기본 이름만 허용한다.
- [CQL 검색](https://developer.atlassian.com/server/confluence/advanced-searching-using-cql/)과 [필드](https://developer.atlassian.com/server/confluence/cql-field-reference/)를 참고했다. title, text(제목과 본문), space, type, label, parent, ancestor, container, id, lastmodified에 `=`, `!=`, IN, NOT IN을 쓴다. title과 text의 `~`, `!~`는 대소문자를 무시한 부분 일치로 정했다.
- creator는 작성자의 username 또는 [`currentUser()`](https://developer.atlassian.com/server/confluence/cql-function-reference/#current-user)를 `=`, `!=`, IN, NOT IN으로 비교한다. 예를 들어 `space = ATLAS AND creator = currentUser() AND created >= now("-7d")`로 내가 최근 만든 문서를 찾는다. 편집해도 creator와 created는 유지한다.
- 작성일 created와 수정일 lastmodified의 날짜 비교는 UTC 기준이다. `created >= 2026/01/01`, `lastmodified >= "2026-01-01 09:00"`, `now("-1d")`, `startOfDay()`, `endOfDay()`를 쓸 수 있다. created는 `=`, `!=`, `>`, `>=`, `<`, `<=`를 지원한다.
- 괄호와 NOT을 지원한다. 괄호가 없으면 [CQL 연산자 우선순위](https://developer.atlassian.com/server/confluence/advanced-searching-using-cql/#setting-precedence-of-operators)에 따라 AND와 OR을 왼쪽부터 결합한다. ORDER BY는 created, lastmodified, title, id로 정렬한다.

실제 권한, 검색 색인과 저장 형식 변환은 확인하지 않았다. 모의 테스트 통과는 실제 서버 호환성을 보증하지 않는다.
