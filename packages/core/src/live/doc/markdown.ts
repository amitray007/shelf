import { type AnyExtension, Extension, type JSONContent } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';

const EMPTY_PARAGRAPH = '&nbsp;';

const TaskMarker = Extension.create({
  name: 'markdownTaskMarker',
  markdownTokenName: 'checkbox',
  parseMarkdown: (token, helpers) => helpers.createTextNode(token.checked ? '[x] ' : '[ ] '),
});

const TaskItem = Extension.create({
  name: 'markdownTaskItem',
  priority: 1000,
  markdownTokenName: 'list_item',
  parseMarkdown(token, helpers) {
    const [marker, first, ...rest] = token.tokens ?? [];
    if (marker?.type !== 'checkbox') return [];
    const label =
      first?.type === 'text' || first?.type === 'paragraph'
        ? [{ ...first, tokens: [marker, ...(first.tokens ?? [])] }]
        : [{ type: 'text', tokens: [marker] }, ...(first ? [first] : [])];
    return helpers.parseChildren([{ ...token, tokens: [...label, ...rest] }]);
  },
});

// Tiptap reads the items of an ordered list as plain text.
const NumberedList = Extension.create({
  name: 'markdownNumberedList',
  priority: 1000,
  markdownTokenName: 'list',
  parseMarkdown: (token, helpers) =>
    token.ordered && !token.typeMarker
      ? helpers.createNode(
          'orderedList',
          { start: Number(token.start) },
          helpers.parseChildren(token.items ?? []),
        )
      : [],
});

// Tiptap drops a fence that keeps its indentation, as fences in ordered lists do.
const IndentedCode = Extension.create({
  name: 'markdownIndentedCode',
  priority: 1000,
  markdownTokenName: 'code',
  parseMarkdown: (token, helpers) =>
    helpers.createNode(
      'codeBlock',
      { language: token.lang || null },
      token.text ? [helpers.createTextNode(token.text)] : [],
    ),
});

// Table cells and headings can only hold a line break as an HTML tag.
const LineBreakTag = Extension.create({
  name: 'markdownLineBreakTag',
  markdownTokenizer: {
    name: 'lineBreakTag',
    level: 'inline',
    start: '<br',
    tokenize(source) {
      const raw = /^<br\s*\/?>/iu.exec(source)?.[0];
      return raw === undefined ? undefined : { type: 'br', raw };
    },
  },
});

const bareUrl = /(?:https?:\/\/|www\.)[^\s<]*[^\s<?!.,:*_~'")\]]/giu;
const escapedInText = /[\\`*_[\]~&]/u;

// Escapes inside a bare URL become part of its address when Markdown links it.
function linkBareUrls(node: JSONContent): JSONContent[] {
  const { text } = node;
  if (text === undefined || node.marks?.some(({ type }) => type === 'link' || type === 'code'))
    return [node];
  const parts: JSONContent[] = [];
  let end = 0;
  for (const { 0: url, index } of text.matchAll(bareUrl)) {
    if (!escapedInText.test(url)) continue;
    if (index > end) parts.push({ ...node, text: text.slice(end, index) });
    const href = /^www\./iu.test(url) ? `http://${url}` : url;
    parts.push({
      ...node,
      text: url,
      marks: [...(node.marks ?? []), { type: 'link', attrs: { href } }],
    });
    end = index + url.length;
  }
  if (end < text.length) parts.push({ ...node, text: text.slice(end) });
  return parts;
}

// An end-anchored pattern such as /[ \n]+$/ takes quadratic time on a long run that text follows.
export function trimEndOf(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

const blockStart = /^(?:#{1,6}(?:\s|$)|[-+](?:\s|$)|=+\s*$|[|:\s]*-[-|:\s]*$)/u;

function escapeBlockStart(line: string): string {
  const text = line.trimStart();
  const indent = line.slice(0, line.length - text.length);
  return (blockStart.test(text) ? `${indent}\\${text}` : line).replace(
    /^(\s*(?:\d+|[a-z]{1,2}|[ivxlcdm]+))(?=[.)](?:\s|$))/iu,
    '$1\\',
  );
}

// A blank line would end the block, so blank lines become line breaks on the lines around them.
function joinBlankLines(markdown: string): string[] {
  const lines: string[][] = [];
  let blanks = 0;
  for (const line of markdown.split('\n')) {
    if (!trimEndOf(line, ' ')) {
      blanks += 1;
      continue;
    }
    const previous = lines.at(-1);
    if (blanks === 0) lines.push([line]);
    else if (previous === undefined) lines.push(['<br>'.repeat(blanks), line]);
    else {
      previous.push(trimEndOf(previous.pop() ?? '', ' '), '<br>'.repeat(blanks + 1), line);
    }
    blanks = 0;
  }
  return lines.map((parts) => parts.join(''));
}

function renderParagraph(markdown: string): string {
  if (!markdown.trim()) return EMPTY_PARAGRAPH;
  return joinBlankLines(trimEndOf(markdown, ' \n'))
    .map(escapeBlockStart)
    .join('\n')
    .replace(/^(?: {4}|\t)/u, (indent) => `&#${indent.codePointAt(0)};${indent.slice(1)}`);
}

function renderHeading(markdown: string): string {
  return markdown
    .trimEnd()
    .split('\n')
    .map((line) => trimEndOf(line, ' '))
    .join('<br>')
    .replace(/(\s)(#+)$/u, '$1\\$2');
}

function renderCode(node: JSONContent): string {
  const text = (node.content ?? []).map((child) => child.text ?? '').join('');
  let longest = 2;
  for (const run of text.match(/`+/gu) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${String(node.attrs?.language ?? '')}\n${text}\n${fence}`;
}

function renderImage({ attrs }: JSONContent): string {
  const alt = trimEndOf(String(attrs?.alt ?? ''), '\\')
    .replace(/[[\]]/gu, '\\$&')
    .replace(/\s+/gu, ' ');
  const src = String(attrs?.src ?? '');
  const target = /[\s()<>]/u.test(src)
    ? `<${src.replace(/[\n<>]/gu, (char) => encodeURIComponent(char))}>`
    : src;
  const title = String(attrs?.title ?? '')
    .replace(/["\\]/gu, '\\$&')
    .replace(/\s+/gu, ' ');
  return title ? `![${alt}](${target} "${title}")` : `![${alt}](${target})`;
}

function isEmptyParagraph(node: JSONContent | undefined): boolean {
  return node?.type === 'paragraph' && !node.content?.length;
}

/** Writes Markdown that parses back to the same content. */
class LiveMarkdownManager extends MarkdownManager {
  override renderNodeToMarkdown(
    ...[node, ...context]: Parameters<MarkdownManager['renderNodeToMarkdown']>
  ): string {
    if (node.type === 'codeBlock') return renderCode(node);
    if (node.type === 'image') return renderImage(node);
    // "---" under text reads as a heading underline, and between slides as a separator.
    if (node.type === 'horizontalRule') return '***';
    if (node.type === 'paragraph' || node.type === 'heading') {
      const content = node.content?.flatMap(linkBareUrls);
      if (!content?.length)
        return node.type === 'heading'
          ? '#'.repeat(Number(node.attrs?.level ?? 1))
          : super.renderNodeToMarkdown(node, ...context);
      const markdown = super.renderNodeToMarkdown({ ...node, content }, ...context);
      return node.type === 'heading' ? renderHeading(markdown) : renderParagraph(markdown);
    }
    const markdown = super.renderNodeToMarkdown(node, ...context);
    return node.type === 'listItem' && isEmptyParagraph(node.content?.[0])
      ? markdown.replace(/^(\S+ )(?!&nbsp;)/u, `$1${EMPTY_PARAGRAPH}`)
      : markdown;
  }
}

export function createLiveMarkdown(extensions: AnyExtension[]): MarkdownManager {
  const created = new LiveMarkdownManager({
    extensions: [...extensions, TaskMarker, TaskItem, NumberedList, IndentedCode, LineBreakTag],
  });
  // Tiptap's ordered-list tokenizer splits numbered code lines and shifts code indentation.
  created.instance.use({
    extensions: [
      {
        name: 'numberedList',
        level: 'block',
        tokenizer(source) {
          return /^ {0,3}\d/u.test(source) ? this.lexer.options.tokenizer?.list(source) : undefined;
        },
      },
    ],
  });
  return created;
}

function isBlank(node: JSONContent): boolean {
  return (
    node.type === 'hardBreak' || (node.type === 'text' && /^(?:\s|&nbsp;)*$/u.test(node.text ?? ''))
  );
}

function textBlock(block: JSONContent, inline: JSONContent[]): JSONContent[] {
  const start = inline.findIndex((node) => !isBlank(node));
  if (start === -1) return [];
  const content = inline.slice(start, inline.findLastIndex((node) => !isBlank(node)) + 1);
  const first = content[0];
  if (first?.text) content[0] = { ...first, text: first.text.trimStart() };
  const last = content.at(-1);
  if (last?.text) content[content.length - 1] = { ...last, text: last.text.trimEnd() };
  return [{ ...block, content }];
}

function splitImages(block: JSONContent, inline: JSONContent[]): JSONContent[] {
  const blocks: JSONContent[] = [];
  let text: JSONContent[] = [];
  for (const node of inline) {
    if (node.type === 'image') {
      blocks.push(...textBlock(block, text), node);
      text = [];
    } else {
      text.push(node);
    }
  }
  return [...blocks, ...textBlock(block, text)];
}

// The schema has block images only, list items that start with a paragraph, and no empty quotes.
export function fitDocSchema(node: JSONContent): JSONContent[] {
  const { content } = node;
  if (content === undefined) return [node];
  if (node.type === 'paragraph' || node.type === 'heading') {
    if (content.some(({ type }) => type === 'image')) return splitImages(node, content);
    return [content.every(isBlank) ? { ...node, content: [] } : node];
  }
  const children = content.flatMap(fitDocSchema);
  const needsParagraph =
    node.type === 'listItem'
      ? children[0]?.type !== 'paragraph'
      : node.type === 'blockquote' && children.length === 0;
  if (needsParagraph) children.unshift({ type: 'paragraph' });
  return [{ ...node, content: children }];
}
