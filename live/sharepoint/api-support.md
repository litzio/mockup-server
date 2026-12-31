# SharePoint Online 목록 API

`npm run live -- sharepoint`로 실행한다. 사이트는 `http://127.0.0.1:9083/sites/demo`다. 별빛 지도 사이트의 Issues 540건과 Tasks 96건은 합성 데이터다. 시작 시각을 기준으로 기한을 만들고, 사용자 네 명과 진행·완료·기한 초과·빈 담당자·댓글·답글 예시를 넣었다. 재시작이나 [관리 API](../README.md)로 초기화한다.

## HTTPS 주소를 검사하는 클라이언트 연결

목록 주소는 `https://contoso.sharepoint.com/sites/demo/_api/web/GetList('/sites/demo/Lists/Issues')/items`, 시험 토큰은 `mock-sharepoint-token`이다. 시험 프로세스에서만 fetch를 감싼다. 출처가 다르면 거부하고 리디렉션을 따르지 않는다. 다음 쪽은 사이트 상대 경로로 돌려주므로 원래 출처에서 해석할 수 있다.

```js
const original = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  if (url.origin !== 'https://contoso.sharepoint.com' || url.username || url.password) {
    throw new Error('Unexpected test origin');
  }
  return original('http://127.0.0.1:9083' + url.pathname + url.search, { ...init, redirect: 'manual' });
};
try {
  // 이 블록 안에서 클라이언트 호출과 비동기 저장 결과 확인을 모두 마친다.
} finally {
  globalThis.fetch = original;
}
```

## 지원 범위

2026-12-31 Microsoft의 [기본 REST 작업](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/complete-basic-operations-using-sharepoint-rest-endpoints), [목록과 ETag](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/working-with-lists-and-list-items-with-rest), [OData 쿼리](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/use-odata-query-operations-in-sharepoint-rest-requests)를 확인했다. 아래는 [HTTP 시험](../tests/sharepoint.test.mjs)에서 다루는 부분이다. 인증, 샘플과 페이지 상한은 모의 규칙이다.

경로는 `/sites/demo/_api` 기준이다. `L`은 `/web/GetList('/sites/demo/Lists/Issues')` 또는 같은 목록을 가리키는 lists 경로, `I`는 `L/items(1)`을 뜻한다. 잘못된 본문·쿼리 값은 400, 인증 실패는 401, 권한·요청 확인 값 오류는 403, 없는 리소스는 404다. 지원하지 않는 경로·메서드·쿼리 이름은 404 `UNSUPPORTED_REQUEST`다.

| 메서드와 경로 | 매개변수와 응답 | 근거와 모의 선택 |
| --- | --- | --- |
| GET·POST `/login.aspx` (서버 루트) | username, password 폼으로 FedAuth 발급 | 예시 계정 hana@example.com, mock-password. 세션 1시간. 강제 만료 후 쿠키는 403, Bearer는 401 |
| GET `/site`, `/web`, `/web/currentuser` | $select로 사이트 정보와 사용자 Id 등 선택 | 한 사이트만 제공 |
| POST `/contextinfo` | 빈 본문 → FormDigestValue, FormDigestTimeoutSeconds | 인증별 1800초. 시험을 위해 Bearer와 쿠키 모두 쓰기에 X-RequestDigest 필수 |
| GET `/web/lists`, `L` | 목록 또는 상세, RootFolder 확장, Title·ItemCount·Id·LastItemModifiedDate | GetList, lists/getbytitle('Issues'), lists(guid'…'), lists('…')를 같은 목록으로 연결 |
| GET `L/fields`, POST `L/fields/CreateFieldAsXml` | $filter=Hidden eq false 또는 $select=InternalName. 생성은 parameters.SchemaXml, Options=24 | [열 추가](https://learn.microsoft.com/en-us/dotnet/api/microsoft.sharepoint.client.fieldcollection.addfieldasxml?view=sharepoint-csom)의 개념을 적용. XML 하위 집합과 REST 응답은 모의 규칙이다. Text, Note, Choice, DateTime(DateOnly 포함), Boolean, Number. 중복 409 |
| GET `L/items`, `I` | 목록은 value 배열과 다음 쪽 링크. 상세는 선택한 필드와 ETag | 아래 쿼리 참고. 단건은 선택·확장만 가능 |
| POST `L/items`, MERGE·DELETE `I` | 생성은 Title 필수, 201. 일부 필드 변경과 삭제는 204. POST에 X-HTTP-Method도 가능 | IF-MATCH 불일치 412. * 또는 생략은 현재 버전 덮어쓰기. 사람은 AssignedToId로 지정 |
| GET·POST `I/Comments` | $expand=replies, $top, $skiptoken. text로 작성 201 | 댓글 모양과 5건 상한, OData__CommentCount는 모의 규칙 |
| POST `/web/ensureuser`, `/SP.UI.ApplicationPages.ClientPeoplePickerWebServiceInterface.clientPeoplePickerSearchUser` | logonName → Id, queryParams의 QueryString·MaximumEntitySuggestions → value 안의 JSON | [EnsureUser](https://learn.microsoft.com/en-us/dotnet/api/microsoft.sharepoint.client.web.ensureuser?view=sharepoint-csom), [사람 검색](https://learn.microsoft.com/en-us/openspecs/sharepoint_protocols/ms-csomspt/6e434266-64d7-4a33-ab6f-ce04f63b1cea). 합성 디렉터리에서만 찾는다. REST 응답은 모의 규칙 |
| GET `/search/query` | querytext, selectproperties, rowlimit, startrow, trimduplicates=false → RelevantResults의 Table.Rows | [검색](https://learn.microsoft.com/en-us/sharepoint/dev/general-development/sharepoint-search-rest-api-overview). 목록 제목과 목록 contentclass OR 조건만 처리 |
| GET `I/AttachmentFiles`, POST `I/AttachmentFiles/add(FileName='a.txt')`, GET `I/AttachmentFiles('a.txt')/$value`, DELETE `I/AttachmentFiles('a.txt')` | 목록, 원본 바이트 업로드·조회, 삭제 | [파일과 첨부](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/working-with-folders-and-files-with-rest). 이름 중복 409 |
| GET `/web/GetFolderByServerRelativeUrl('/sites/demo/Shared Documents')/Files`, POST 같은 경로 뒤 `/add(url='a.txt',overwrite=true)` | 목록과 파일 업로드. overwrite=false에서 중복 409 | Shared Documents 한 폴더, 덮어쓸 때마다 주 버전 증가 |
| GET `/web/GetFileByServerRelativeUrl('/sites/demo/Shared Documents/a.txt')` | 메타데이터 또는 뒤에 /$value, /versions, /versions(1)/$value | [버전 목록](https://learn.microsoft.com/en-us/previous-versions/office/sharepoint-visio/jj246487%28v%3Doffice.15%29). 1부터 번호를 매기고 과거 바이트를 반환하는 모의 규칙 |
| POST `/$batch` | multipart/mixed 안의 GET과 변경 묶음 → 부분별 HTTP 응답 | [일괄 요청](https://learn.microsoft.com/en-us/sharepoint/dev/sp-add-ins/make-batch-requests-with-the-rest-apis). 같은 사이트의 web JSON 요청 20개 이내. 파일 제외. 일부 실패해도 성공한 변경은 유지 |

## 쿼리와 응답의 세부 규칙

- 목록과 항목 컬렉션은 `$select`, `$expand`, `$filter`, `$orderby`, `$top`, `$skiptoken`을 지원한다. 사람의 Title, Name, EMail, Department 등은 `$expand=AssignedTo`와 `$select=AssignedTo/Title`처럼 지정한다.
- 필터는 eq, ne, lt, le, gt, ge, and, or, 괄호, startswith, substringof를 지원한다. 여러 열을 asc/desc로 정렬할 수 있다. 최대 500건이며 다음 쪽은 `odata.nextLink`를 따른다.
- DateTime 열에는 `$filter=Modified ge datetime'2026-01-01T00:00:00Z'`처럼 [Microsoft의 Edm.DateTime URI 표기](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-odata/61934eae-311a-4af4-b8f8-82c112248651)를 쓴다. Z와 시차를 반영해 시각을 비교한다. 시간대가 없으면 UTC로 정했다. 잘못된 날짜와 다른 형식의 열에 쓴 datetime은 400이다.
- Accept의 `application/json;odata=nometadata`는 데이터만, `odata=minimalmetadata`는 목록·항목의 odata.metadata와 항목의 odata.etag도 제공한다. 상세 ETag 헤더는 두 경우 모두 제공한다. 이 표현 범위는 모의 선택이다. verbose는 406이다.

실제 조직 로그인, OAuth 발급과 사이트 권한, 검색 색인 및 실제 SharePoint Online의 응답은 검증하지 않았다. 모의 테스트 통과는 실제 서버 호환성을 보증하지 않는다.
