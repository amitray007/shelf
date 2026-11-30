import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { Toolbar } from '@cloudflare/kumo/components/toolbar';
import { Tooltip, TooltipProvider } from '@cloudflare/kumo/components/tooltip';
import { ChartBarIcon } from '@phosphor-icons/react/ChartBar';
import { CodeBlockIcon } from '@phosphor-icons/react/CodeBlock';
import { ImageIcon } from '@phosphor-icons/react/Image';
import { LinkIcon } from '@phosphor-icons/react/Link';
import { LinkBreakIcon } from '@phosphor-icons/react/LinkBreak';
import { ListBulletsIcon } from '@phosphor-icons/react/ListBullets';
import { ListNumbersIcon } from '@phosphor-icons/react/ListNumbers';
import { ParagraphIcon } from '@phosphor-icons/react/Paragraph';
import { QuotesIcon } from '@phosphor-icons/react/Quotes';
import { TableIcon } from '@phosphor-icons/react/Table';
import { TextBIcon } from '@phosphor-icons/react/TextB';
import { TextItalicIcon } from '@phosphor-icons/react/TextItalic';
import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { TextHOneIcon } from '@phosphor-icons/react/TextHOne';
import { TextHThreeIcon } from '@phosphor-icons/react/TextHThree';
import { TextHTwoIcon } from '@phosphor-icons/react/TextHTwo';
import { type ComponentProps, type FormEvent, useEffect, useRef, useState } from 'react';

import { Modal } from '../../../dashboard/dialogs.js';

type Insert = 'link' | 'image';

function InsertDialog({
  editor,
  item,
  close,
}: {
  editor: Editor;
  item: Insert;
  close: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false);
  const link: unknown = editor.getAttributes('link').href;
  const href = item === 'link' && typeof link === 'string' ? link : undefined;
  const title = item === 'image' ? 'Insert image' : href ? 'Edit link' : 'Add link';

  function insert(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const url = URL.parse(String(data.get('url')), location.origin);
    if (
      !url ||
      !['https:', 'http:'].includes(url.protocol) ||
      (item === 'image' && url.origin !== location.origin)
    ) {
      setError(true);
      return;
    }
    const chain = editor.chain().focus();
    if (item === 'link') {
      const { empty } = editor.state.selection;
      if (href) chain.extendMarkRange('link').setLink({ href: url.href }).run();
      else if (empty)
        chain
          .insertContent({
            type: 'text',
            text: url.href,
            marks: [{ type: 'link', attrs: { href: url.href } }],
          })
          .run();
      else chain.setLink({ href: url.href }).run();
    } else {
      chain.setImage({ src: url.href, alt: String(data.get('alt') ?? '') }).run();
    }
    close();
  }

  return (
    <Modal
      open
      title={title}
      description={
        item === 'image'
          ? 'Use an image hosted on this Shelf installation.'
          : 'Enter the address to link to.'
      }
      onOpenChange={close}
      initialFocus={input}
      size="sm"
    >
      <form className="doc-insert-form" onSubmit={insert}>
        <label htmlFor="doc-insert-url">Address</label>
        <Input defaultValue={href} id="doc-insert-url" name="url" ref={input} required />
        {item === 'image' && (
          <>
            <label htmlFor="doc-insert-alt">Alternative text</label>
            <Input id="doc-insert-alt" name="alt" />
          </>
        )}
        {error && (
          <p role="alert">Enter a valid {item === 'image' ? 'Shelf image' : 'web'} address.</p>
        )}
        <Button type="submit">{title}</Button>
      </form>
    </Modal>
  );
}

function InsertChartDialog({ editor, close }: { editor: Editor; close: () => void }) {
  const input = useRef<HTMLInputElement>(null);

  function insert(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    editor
      .chain()
      .focus()
      .insertContent({
        type: 'chart',
        attrs: {
          slot: String(data.get('slot')),
          spec: {
            mark: 'bar',
            encoding: {
              x: { field: String(data.get('category')), type: 'nominal' },
              y: { field: String(data.get('value')), type: 'quantitative' },
            },
          },
        },
      })
      .run();
    close();
  }

  return (
    <Modal
      open
      title="Insert chart"
      description="Use fields from an existing data slot."
      onOpenChange={close}
      initialFocus={input}
      size="sm"
    >
      <form className="doc-insert-form" onSubmit={insert}>
        <label htmlFor="doc-chart-slot">Slot name</label>
        <Input
          id="doc-chart-slot"
          name="slot"
          pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,127}"
          ref={input}
          required
        />
        <label htmlFor="doc-chart-category">Category field</label>
        <Input id="doc-chart-category" name="category" required />
        <label htmlFor="doc-chart-value">Value field</label>
        <Input id="doc-chart-value" name="value" required />
        <Button type="submit">Insert chart</Button>
      </form>
    </Modal>
  );
}

const blocks = [
  { label: 'Heading 1', icon: TextHOneIcon, node: 'heading', level: 1 },
  { label: 'Heading 2', icon: TextHTwoIcon, node: 'heading', level: 2 },
  { label: 'Heading 3', icon: TextHThreeIcon, node: 'heading', level: 3 },
  { label: 'Quote', icon: QuotesIcon, node: 'blockquote' },
  { label: 'Code', icon: CodeBlockIcon, node: 'codeBlock' },
  { label: 'Paragraph', icon: ParagraphIcon, node: 'paragraph' },
] as const;

type Block = (typeof blocks)[number];

function blockShortcut(block: Block, modifier: string) {
  if ('level' in block) return `${modifier}+Alt+${block.level}`;
  if (block.node === 'blockquote') return `${modifier}+Shift+B`;
  if (block.node === 'codeBlock') return `${modifier}+Alt+C`;
  return `${modifier}+Alt+0`;
}

function setBlock(editor: Editor, block: Block) {
  const chain = editor.chain().focus();
  if (editor.isActive('blockquote')) chain.lift('blockquote');
  if ('level' in block) return chain.setHeading({ level: block.level }).run();
  if (block.node === 'blockquote') return chain.setParagraph().setBlockquote().run();
  if (block.node === 'codeBlock') return chain.setCodeBlock().run();
  return chain.setParagraph().run();
}

function FormatButton({
  label,
  shortcut,
  ...button
}: ComponentProps<typeof Toolbar.Button> & { label: string; shortcut?: string }) {
  return (
    <Tooltip
      side="bottom"
      content={shortcut ? `${label} (${shortcut})` : label}
      render={<Toolbar.Button {...button} aria-label={label} shape="square" />}
    />
  );
}

export function DocToolbar({
  editor,
  measure,
}: {
  editor: Editor;
  measure: (height: number) => void;
}) {
  const [insert, setInsert] = useState<Insert | 'chart'>();
  const modifier = /Mac|iPhone|iPad/u.test(navigator.platform) ? '⌘' : 'Ctrl';
  const marks = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      bullet: current.isActive('bulletList'),
      ordered: current.isActive('orderedList'),
      link: current.isActive('link'),
      block: blocks.findIndex((block) =>
        current.isActive(block.node, 'level' in block ? { level: block.level } : undefined),
      ),
    }),
  });
  const activeBlock = blocks[marks.block] ?? blocks[5];

  useEffect(() => {
    const element = editor.view.dom;
    function openLink(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setInsert('link');
    }
    element.addEventListener('keydown', openLink);
    return () => element.removeEventListener('keydown', openLink);
  }, [editor]);

  return (
    <>
      <TooltipProvider>
        <Toolbar
          aria-label="Document formatting"
          className="doc-toolbar"
          ref={(element) => {
            if (!element) return;
            const observer = new ResizeObserver(() => measure(element.offsetHeight));
            measure(element.offsetHeight);
            observer.observe(element);
            return () => observer.disconnect();
          }}
        >
          <DropdownMenu>
            <Tooltip
              side="bottom"
              content={`Block type: ${activeBlock.label} (${blockShortcut(activeBlock, modifier)})`}
              render={
                <DropdownMenu.Trigger
                  render={
                    <Toolbar.Button
                      aria-label={`Block type: ${activeBlock.label}`}
                      icon={activeBlock.icon}
                      shape="square"
                    />
                  }
                />
              }
            />
            <DropdownMenu.Content align="start">
              {blocks.map((block) => (
                <DropdownMenu.Item key={block.label} onClick={() => setBlock(editor, block)}>
                  <block.icon aria-hidden size={16} />
                  {block.label}
                  <span className="doc-menu-shortcut">{blockShortcut(block, modifier)}</span>
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu>
          <FormatButton
            label="Bold"
            shortcut={`${modifier}+B`}
            aria-pressed={marks.bold}
            icon={TextBIcon}
            onClick={() => editor.chain().focus().toggleBold().run()}
          />
          <FormatButton
            label="Italic"
            shortcut={`${modifier}+I`}
            aria-pressed={marks.italic}
            icon={TextItalicIcon}
            onClick={() => editor.chain().focus().toggleItalic().run()}
          />
          <FormatButton
            label="Bulleted list"
            shortcut={`${modifier}+Shift+8`}
            aria-pressed={marks.bullet}
            icon={ListBulletsIcon}
            onClick={() => editor.chain().focus().toggleBulletList().run()}
          />
          <FormatButton
            label="Numbered list"
            shortcut={`${modifier}+Shift+7`}
            aria-pressed={marks.ordered}
            icon={ListNumbersIcon}
            onClick={() => editor.chain().focus().toggleOrderedList().run()}
          />
          <FormatButton
            label={marks.link ? 'Edit link' : 'Add link'}
            shortcut={`${modifier}+K`}
            icon={LinkIcon}
            onClick={() => setInsert('link')}
          />
          {marks.link && (
            <FormatButton
              label="Remove link"
              icon={LinkBreakIcon}
              onClick={() => editor.chain().focus().extendMarkRange('link').unsetLink().run()}
            />
          )}
          <FormatButton
            label="Insert table"
            icon={TableIcon}
            onClick={() =>
              editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
            }
          />
          <FormatButton label="Insert image" icon={ImageIcon} onClick={() => setInsert('image')} />
          <FormatButton
            label="Insert chart"
            icon={ChartBarIcon}
            onClick={() => setInsert('chart')}
          />
        </Toolbar>
      </TooltipProvider>
      {insert === 'chart' ? (
        <InsertChartDialog close={() => setInsert(undefined)} editor={editor} />
      ) : (
        insert && <InsertDialog close={() => setInsert(undefined)} editor={editor} item={insert} />
      )}
    </>
  );
}
