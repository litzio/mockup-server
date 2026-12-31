import { fail } from './http.mjs';

function invalid() {
  fail(400, 'Malformed or unsupported XML');
}

function characters(text) {
  if (/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text)) invalid();
  return text;
}

function decode(value, extraEntities) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(?:#(x[0-9a-fA-F]+|\d+);|([a-zA-Z][a-zA-Z0-9]*);)?/g, (_, code, name) => {
    if (name && Object.hasOwn(named, name)) return named[name];
    if (name && extraEntities && Object.hasOwn(extraEntities, name)) return String.fromCodePoint(extraEntities[name]);
    if (!code) invalid();
    const n = code.startsWith('x') ? parseInt(code.slice(1), 16) : Number(code);
    if (n > 0x10FFFF) invalid();
    return characters(String.fromCodePoint(n));
  });
}

// Read XML fragments without external entities, DTDs or processing instructions.
export function fragment(source, extraEntities) {
  if (typeof source !== 'string' || source.length > 1000000) invalid();
  characters(source);
  const root = { children: [] }, stack = [root];
  let index = 0;
  function consume(pattern) {
    pattern.lastIndex = index;
    const token = pattern.exec(source);
    if (!token) invalid();
    index = pattern.lastIndex;
    return token[1];
  }
  while (index < source.length) {
    const node = stack.at(-1);
    if (source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      if (end < 0 || source.slice(index + 4, end + 1).includes('--')) invalid();
      index = end + 3;
    } else if (source.startsWith('<![CDATA[', index)) {
      const end = source.indexOf(']]>', index + 9);
      if (end < 0) invalid();
      node.children.push(source.slice(index + 9, end));
      index = end + 3;
    } else if (source.startsWith('</', index)) {
      if (stack.length === 1 || consume(/<\/([a-zA-Z_][\w.:-]*)\s*>/y) !== stack.pop().name) invalid();
    } else if (source[index] === '<') {
      const name = consume(/<([a-zA-Z_][\w.:-]*)/y);
      const attrs = Object.create(null);
      while (true) {
        const before = index;
        consume(/\s*/y);
        if (source[index] === '>' || source.startsWith('/>', index)) break;
        if (before === index) invalid();
        const key = consume(/([a-zA-Z_][\w.:-]*)\s*=\s*/y);
        if (Object.hasOwn(attrs, key)) invalid();
        const value = consume(/("[^"<]*"|'[^'<]*')/y);
        attrs[key] = decode(value.slice(1, -1), extraEntities);
      }
      const child = { name, attrs, children: [] };
      node.children.push(child);
      if (source[index] === '>') {
        if (stack.length > 128) invalid();
        stack.push(child);
        index++;
      } else index += 2;
    } else {
      const text = consume(/([^<]+)/y);
      if (text.includes(']]>')) invalid();
      node.children.push(decode(text, extraEntities));
    }
  }
  if (stack.length !== 1) invalid();
  return root.children;
}
