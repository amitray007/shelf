import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { TextBIcon } from '@phosphor-icons/react/TextB';
import { TextItalicIcon } from '@phosphor-icons/react/TextItalic';
import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { type FormEvent, useRef, useState } from 'react';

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
  const title = item === 'link' ? 'Insert link' : 'Insert image';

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
      if (empty)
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
        <Input id="doc-insert-url" name="url" ref={input} required />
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

export function DocToolbar({ editor }: { editor: Editor }) {
  const [insert, setInsert] = useState<Insert>();
  const marks = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
    }),
  });

  return (
    <fieldset aria-label="Document formatting" className="doc-toolbar">
      <DropdownMenu>
        <DropdownMenu.Trigger render={<Button size="sm" variant="secondary" />}>
          Block <CaretDownIcon aria-hidden size={14} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start">
          <DropdownMenu.Item onClick={() => editor.chain().focus().setParagraph().run()}>
            Paragraph
          </DropdownMenu.Item>
          {[1, 2, 3].map((level) => (
            <DropdownMenu.Item
              key={level}
              onClick={() =>
                editor
                  .chain()
                  .focus()
                  .toggleHeading({ level: level as 1 | 2 | 3 })
                  .run()
              }
            >
              Heading {level}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Item onClick={() => editor.chain().focus().toggleBulletList().run()}>
            Bulleted list
          </DropdownMenu.Item>
          <DropdownMenu.Item onClick={() => editor.chain().focus().toggleOrderedList().run()}>
            Numbered list
          </DropdownMenu.Item>
          <DropdownMenu.Item onClick={() => editor.chain().focus().toggleCodeBlock().run()}>
            Code block
          </DropdownMenu.Item>
          <DropdownMenu.Item
            onClick={() =>
              editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
            }
          >
            Table
          </DropdownMenu.Item>
          <DropdownMenu.Item onClick={() => setInsert('image')}>Image</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      <Button
        aria-label="Bold"
        aria-pressed={marks.bold}
        icon={TextBIcon}
        shape="square"
        size="sm"
        variant={marks.bold ? 'secondary' : 'ghost'}
        onClick={() => editor.chain().focus().toggleBold().run()}
      />
      <Button
        aria-label="Italic"
        aria-pressed={marks.italic}
        icon={TextItalicIcon}
        shape="square"
        size="sm"
        variant={marks.italic ? 'secondary' : 'ghost'}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      />
      <Button size="sm" variant="ghost" onClick={() => setInsert('link')}>
        Link
      </Button>
      {insert && <InsertDialog close={() => setInsert(undefined)} editor={editor} item={insert} />}
    </fieldset>
  );
}
