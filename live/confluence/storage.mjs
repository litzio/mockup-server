import { fail, object, required } from '../http.mjs';
import { fragment } from '../xml.mjs';

const blocks = new Set(('p h1 h2 h3 h4 h5 h6 div pre blockquote ul ol li dl dt dd hr table caption colgroup col '
  + 'thead tbody tfoot tr th td').split(' '));
const inline = new Set(('a b i u s em strong span code tt br sub sup img ins del small big cite abbr kbd '
  + 'var samp q address time strike').split(' '));
const childTypes = {
  ul: ['li'], ol: ['li'], dl: ['dt', 'dd'], tr: ['td', 'th'], colgroup: ['col'],
  table: ['caption', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr'], thead: ['tr'], tbody: ['tr'], tfoot: ['tr'],
};
const needsParent = new Set(Object.values(childTypes).flat());

function check(node, parent = '', inParagraph = false) {
  const children = childTypes[parent];
  if (typeof node === 'string') {
    if (node.trim() && (!parent || children)) fail(400, 'Unexpected text in storage');
    return;
  }
  const { name, attrs } = node;
  if ((!inline.has(name) && !blocks.has(name) && !/^(ac|ri):[\w.-]+$/.test(name))
    || (children ? !children.includes(name) : needsParent.has(name)) || (inParagraph && blocks.has(name))) {
    fail(400, 'Unsupported storage element: ' + name);
  }
  if (['br', 'hr', 'img', 'col'].includes(name) && node.children.length) fail(400, 'Expected empty element');
  if (Object.keys(attrs).some(key => !/^(?:(?:ac|ri|xml|xmlns):)?[a-zA-Z_][\w.-]*$/.test(key))) {
    fail(400, 'Invalid storage attribute');
  }
  for (const child of node.children) check(child, name, inParagraph || name === 'p' || /^h[1-6]$/.test(name));
}

export function storage(body) {
  const { storage } = object(body, ['storage']);
  const { value, representation } = object(storage, ['value', 'representation']);
  if (representation !== 'storage') fail(400, 'Expected storage representation');
  const nodes = fragment(required(value, 'storage.value'));
  if (!nodes.some(node => typeof node !== 'string')) fail(400, 'Expected XHTML content');
  for (const node of nodes) check(node);
  return value;
}
