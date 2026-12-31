# Jira Data Center 9.12

목표는 Jira Software 9.12.28이다. 2026-12-31에 Atlassian의 [9.12.0 REST 참조](https://docs.atlassian.com/software/jira/docs/api/REST/9.12.0/), [JQL 필드](https://confluence.atlassian.com/jirasoftwareserver0912/advanced-searching-fields-reference-1346049670.html), [JQL 함수](https://confluence.atlassian.com/jiracoreserver/advanced-searching-functions-reference-939937722.html)를 확인했다. 아래 표는 문서의 메서드와 주요 필드 중 구현한 범위다. 모의 테스트 통과는 실제 서버 호환성을 보증하지 않는다.

## 실행과 데이터

`npm run live -- jira`로 시작한다. `mock-user-a`, `mock-password` 또는 `Bearer mock-jira-token`으로 [로그인·PAT·관리 API](../README.md)를 사용할 수 있다.

기존 합성 사용자 3명, MOCK 8건, EMPTY 0건은 기존 응답 파일에서 읽는다. 기본 실행은 DEMO 320건을 더한다. 현재 사용자가 담당하거나 보고한 이슈에 진행 중, 기한 지남, 7일 이내 기한, 해결 사례를 섞었다. 시작 시각을 기준으로 날짜를 만들며 초기화해도 같은 시각을 사용한다. 한국어·영어 본문, 하위 이슈, 연결, 댓글, 첨부, 이력은 합성 예시다. `--v2-data`로 시작하면 프로젝트 목록과 개인 검색 결과가 기존과 같다.

## 지원 요청

표의 경로 앞에는 `/rest/api/2`를 붙인다. `{key}`에는 키 또는 숫자 ID를 쓸 수 있다. 인증 실패는 401, XSRF 실패는 403, 없는 리소스는 404, 잘못된 필드나 값은 400이다. 지원하지 않는 경로·쿼리는 404 `UNSUPPORTED_REQUEST`다.

| 메서드와 경로 | 매개변수와 응답 | 모의 범위와 오류 |
| --- | --- | --- |
| GET `/myself`, `/project`, `/status`, `/priority`, `/issuetype` | 사용자 한 명 또는 각 목록 | 정해진 합성 카탈로그 |
| GET `/user/picker`, `/projects/picker` | query, maxResults → users 또는 projects와 total | 부분 일치. 사용자 showAvatar는 false만 허용 |
| GET `/jql/autocompletedata/suggestions` | fieldName=labels, fieldValue → results | 현재 이슈의 라벨. 다른 필드는 400 |
| GET·POST `/search` | 쿼리 또는 JSON jql, startAt, maxResults, fields, expand → issues, total, startAt, maxResults | 아래 JQL 범위. 잘못된 식은 400과 errorMessages, errors |
| GET `/issue/{key}` | fields, expand=changelog → id, key, self, fields와 요청한 이력 | 필드 선택 시 없는 값은 null. 이력에는 변경자와 변경 전후 값이 남음 |
| POST `/issue` | fields에 project(key/id), issuetype(name/id), summary와 편집 필드 → 201 id, key, self | Sub-task에는 같은 프로젝트의 일반 이슈 parent(key/id) 필요 |
| PUT·DELETE `/issue/{key}` | PUT은 fields 편집, DELETE는 삭제. 성공 204 | 하위 이슈가 남아 있으면 삭제 409. 첨부와 관계도 제거 |
| PUT `/issue/{key}/assignee` | name 또는 name이 null인 객체 → 204 | 알 수 없는 사용자 400 |
| GET·POST `/issue/{key}/transitions` | GET은 transitions, POST는 transition.id로 변경 후 204 | Open, In Progress, Done, Closed 간 정해진 전이. 불가능한 전이 409. 완료 시 resolution과 resolutiondate 설정 |
| GET·POST `/issue/{key}/comment`, GET·PUT·DELETE `/issue/{key}/comment/{id}` | 목록(startAt, maxResults), 단건. 쓰기는 body 문자열. 생성 201, 편집 200, 삭제 204 | 빈 댓글 400. 변경 이력과 본문 검색에 반영 |
| POST `/issue/{key}/attachments`, GET `/secure/attachment/{id}/{filename}` (API 접두어 제외) | multipart file과 XSRF 헤더 → 첨부 배열. content URL로 다운로드 | 누락된 파일 400. 메모리에만 보관 |
| GET·POST `/issue/{key}/worklog`, GET·PUT·DELETE `/issue/{key}/worklog/{id}` | 목록(startAt, maxResults), 단건. timeSpentSeconds 필수, comment, started 선택 | 초 단위 양수. 생성 201, 편집 200, 삭제 204 |

편집 가능한 필드는 summary, description, assignee, reporter, priority, duedate, labels다. 사용자 참조는 name/key, 우선순위는 name/id로 지정한다. 변경 후 updated, 검색과 이력에서 다시 확인할 수 있다. 조회에는 편집 필드와 project, issuetype, status, created, updated, resolution, resolutiondate, parent, subtasks, issuelinks, attachment를 쓸 수 있다.

## JQL과 페이지의 모의 규칙

- 검색 필드는 편집 필드, project, key, issuetype, status, statusCategory, resolution, created, updated, resolutiondate, text다. `=`, `!=`, `IN`, `NOT IN`, `IS EMPTY`, `IS NOT EMPTY`와 날짜·키 비교, 괄호, NOT, AND, OR, 여러 열 ORDER BY를 해석한다. 빈 값은 !=와 NOT IN으로 선택되지 않는다.
- `~`는 대소문자를 무시한 부분 일치다. summary, description, text(제목·설명·댓글)를 지원한다. 전문 검색 엔진과 사용자 정의 필드는 범위 밖이다.
- 따옴표 없는 EMPTY와 NULL은 `=`, `IS` 뒤에서는 빈 값, `!=`, `IS NOT` 뒤에서는 값이 있는 항목을 찾는다. `project = "EMPTY"`처럼 따옴표를 붙이면 문자열이다.
- `currentUser()`, `startOfDay()`, `endOfDay("+7d")`, `"-2w"` 등 주·일·시·분 상대 날짜를 지원한다. 날짜는 UTC 기준이다. 우선순위는 등급순, 키는 번호순으로 비교한다.
- 시작 위치는 0, 페이지 기본값은 50, 상한은 100이다. `--v2-data`에서만 프로젝트를 지정하지 않은 currentUser() 검색과 필드 선택 후 100건을 요청한 빈 결과의 상한이 2다. fields는 쉼표 목록 또는 JSON 배열이다.

[HTTP 시험](../tests/jira.test.mjs)과 [기존 시험 실행기](../tests/v2.mjs)가 조회, 실패 응답, 변경 결과를 확인한다. 실제 권한 체계, 워크플로 설정, 제품 패치별 응답 차이는 확인하지 않았다.
