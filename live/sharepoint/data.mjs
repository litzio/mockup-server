import { fail, object, required } from '../http.mjs';
import { fragment } from '../xml.mjs';

export const sitePath = '/sites/demo';
export const siteUrl = 'https://contoso.sharepoint.com' + sitePath;
export const web = { Id: 'b36e0000-0000-4000-8000-000000000001', Title: '별빛 지도', Url: siteUrl, ServerRelativeUrl: sitePath };
export const people = [
  ['hana', '하나 별', 'Atlas'], ['leo', 'Leo Vale', 'Design'], ['mira', 'Mira Moon', 'Maps'], ['dan', '단 하늘', 'Atlas'],
].map(([alias, Title, Department], index) => {
  const Email = alias + '@example.com', LoginName = 'i:0#.f|membership|' + Email;
  return { Id: index + 1, Title, Email, EMail: Email, Name: LoginName, LoginName, Department, PrincipalType: 1 };
});

const field = (name, type, extra = {}) => ({
  InternalName: name, EntityPropertyName: name, Title: name, TypeAsString: type,
  Required: false, Hidden: false, ReadOnlyField: false, ...extra,
});
const states = ['Open', 'In Progress', 'Done', 'On Hold'];

function initialFields() {
  return [
    field('ID', 'Counter', { ReadOnlyField: true }),
    field('Title', 'Text', { Title: '제목', Required: true }),
    field('Status', 'Choice', { Title: '상태', Choices: states, FillInChoice: false }),
    field('AssignedTo', 'User', { Title: '담당자', SelectionMode: 0 }),
    field('StartDate', 'DateTime', { DisplayFormat: 0 }),
    field('DueDate', 'DateTime', { Title: '마감일', DisplayFormat: 0 }),
    field('Details', 'Note', { RichText: true }),
    field('Priority', 'Choice', { Choices: ['High', 'Normal', 'Low'] }),
    field('Estimate', 'Number'), field('Flagged', 'Boolean'),
    field('Created', 'DateTime', { ReadOnlyField: true }),
    field('Modified', 'DateTime', { ReadOnlyField: true }),
    field('Author', 'User', { ReadOnlyField: true }),
    field('Editor', 'User', { ReadOnlyField: true }),
    field('InternalFlag', 'Boolean', { Hidden: true, ReadOnlyField: true }),
  ];
}

export function fieldFromXml(parameters) {
  const { SchemaXml, Options } = object(parameters, ['SchemaXml', 'Options']);
  if (Options !== undefined && Options !== 24) fail(400, 'Unsupported field options');
  const nodes = fragment(required(SchemaXml, 'SchemaXml').trim());
  if (nodes.length !== 1 || nodes[0].name !== 'Field') fail(400, 'Expected Field');
  const { attrs, children } = nodes[0];
  const { Name, Type, DisplayName, StaticName, Format, RichText, FillInChoice, MaxLength, NumLines } =
    object(attrs, ['Name', 'Type', 'DisplayName', 'StaticName', 'Format', 'RichText', 'FillInChoice', 'MaxLength', 'NumLines']);
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(required(Name, 'Name')) || (StaticName && StaticName !== Name)
    || !['Text', 'Note', 'Number', 'Boolean', 'DateTime', 'Choice'].includes(Type)) fail(400, 'Invalid field');
  if ((MaxLength && (Type !== 'Text' || MaxLength !== '255')) || (NumLines && (Type !== 'Note' || NumLines !== '6'))
    || (RichText && (Type !== 'Note' || !['TRUE', 'FALSE'].includes(RichText)))
    || (FillInChoice && (Type !== 'Choice' || !['TRUE', 'FALSE'].includes(FillInChoice)))
    || (Format && (Type !== 'DateTime' || !['DateOnly', 'DateTime'].includes(Format)))) fail(400, 'Invalid field attributes');
  const result = field(Name, Type, { Title: DisplayName ?? Name });
  if (Type === 'DateTime') result.DisplayFormat = Format === 'DateOnly' ? 0 : 1;
  if (Type === 'Note') result.RichText = RichText === 'TRUE';
  if (Type === 'Choice') {
    if (children.length !== 1 || children[0].name !== 'CHOICES') fail(400, 'Missing choices');
    result.Choices = children[0].children.map(child => {
      if (child.name !== 'CHOICE' || child.children.length !== 1) fail(400, 'Invalid choice');
      return required(child.children[0], 'choice');
    });
    result.FillInChoice = FillInChoice === 'TRUE';
  } else if (children.length) {
    if (Type !== 'Boolean' || children.length !== 1 || children[0].name !== 'Default'
      || children[0].children.length !== 1 || children[0].children[0] !== '0') fail(400, 'Unsupported field content');
    result.DefaultValue = '0';
  }
  return result;
}

export function commentRow(id, text, createdDate, user = people[0]) {
  return { id: String(id), text, createdDate, author: { id: user.Id, name: user.Title }, replyCount: 0, replies: [] };
}

export function seedSharePoint(started) {
  const at = days => new Date(started + days * 86400000).toISOString();
  return ['Issues', 'Tasks'].map((Title, index) => {
    const count = index ? 96 : 540;
    const rows = [];
    for (let Id = 1; Id <= count; Id++) {
      const due = Id % 29 - 12;
      const modified = at(-((count - Id) % 60));
      const comments = Array.from({ length: Id === 1 ? 7 : Id % 4 }, (_, i) =>
        commentRow(i + 1, '지도 검토 ' + (i + 1), modified, people[i % 3]));
      if (Id === 1) {
        comments[0].replies.push(commentRow(20, '확인했습니다.', modified));
        comments[0].replyCount = 1;
      }
      rows.push({
        data: { Id, ID: Id, Title: (Id % 2 ? '별자리 관측 ' : 'Atlas update ') + Id,
          Status: states[Id % 4], AssignedToId: Id % 11 === 0 ? null : 1 + Id % 3,
          StartDate: at(due - 7), DueDate: at(due), Details: '<div>Sample ' + Id + '<br>설명</div>',
          Priority: ['High', 'Normal', 'Low'][Id % 3], Estimate: Id % 8, Flagged: Id % 7 === 0,
          Created: at(-90), Modified: modified, AuthorId: 2, EditorId: 1 },
        version: 1, comments, attachments: new Map(),
      });
    }
    const path = sitePath + '/Lists/' + Title;
    return {
      meta: { Id: '23f00000-0000-4000-8000-00000000000' + (index + 1), Title, BaseType: 0, Hidden: false,
        LastItemModifiedDate: at(-index), RootFolder: { ServerRelativeUrl: path } },
      fields: initialFields(), rows, nextId: count + 1,
    };
  });
}
