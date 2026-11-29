import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Tooltip, TooltipProvider } from '@cloudflare/kumo/components/tooltip';
import { CheckIcon } from '@phosphor-icons/react/Check';
import { DownloadSimpleIcon } from '@phosphor-icons/react/DownloadSimple';
import { LayoutIcon } from '@phosphor-icons/react/Layout';
import { PlayIcon } from '@phosphor-icons/react/Play';
import { PlusIcon } from '@phosphor-icons/react/Plus';
import { TrashIcon } from '@phosphor-icons/react/Trash';
import { slideLayouts, type SlideLayout } from '@shelf/core/live/slides';
import type { Editor } from '@tiptap/core';
import type { RefObject } from 'react';

import { DocToolbar } from '../doc/toolbar.js';

const layoutNames: Record<SlideLayout, string> = {
  title: 'Title',
  'title-and-body': 'Title and body',
  'two-column': 'Two columns',
  image: 'Image',
  chart: 'Chart',
  section: 'Section',
};

const ignoreHeight = () => undefined;

export function DeckToolbar({
  editor,
  editable,
  layout,
  add,
  remove,
  changeLayout,
  present,
  presentButton,
  exportHtml,
  exportPptx,
}: {
  editor: Editor;
  editable: boolean;
  layout: SlideLayout | undefined;
  add(): void;
  remove(): void;
  changeLayout(layout: SlideLayout): void;
  present(): void;
  presentButton: RefObject<HTMLButtonElement | null>;
  exportHtml(): void;
  exportPptx: (() => void) | undefined;
}) {
  return (
    <div className="slides-actions">
      <TooltipProvider>
        {editable && (
          <Tooltip
            side="bottom"
            content="Add slide"
            render={
              <Button
                aria-label="Add slide"
                icon={PlusIcon}
                onClick={add}
                shape="square"
                size="sm"
                variant="ghost"
              />
            }
          />
        )}
        {editable && layout && (
          <>
            <DropdownMenu>
              <Tooltip
                side="bottom"
                content="Slide layout"
                render={
                  <DropdownMenu.Trigger
                    render={
                      <Button
                        aria-label={`Layout: ${layoutNames[layout]}`}
                        icon={LayoutIcon}
                        shape="square"
                        size="sm"
                        variant="ghost"
                      />
                    }
                  />
                }
              />
              <DropdownMenu.Content align="start">
                {slideLayouts.map((option) => (
                  <DropdownMenu.Item key={option} onClick={() => changeLayout(option)}>
                    {layoutNames[option]}
                    {option === layout && <CheckIcon aria-label="Current layout" size={16} />}
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu>
            <Tooltip
              side="bottom"
              content="Delete slide"
              render={
                <Button
                  aria-label="Delete slide"
                  icon={TrashIcon}
                  onClick={remove}
                  shape="square"
                  size="sm"
                  variant="ghost"
                />
              }
            />
          </>
        )}
        {editable && layout && (
          <div className="slides-format">
            <DocToolbar editor={editor} measure={ignoreHeight} />
          </div>
        )}
        <div className="slides-deck-tools">
          <Tooltip
            side="bottom"
            content="Present slides"
            render={
              <Button
                disabled={!layout}
                icon={PlayIcon}
                onClick={present}
                ref={presentButton}
                size="sm"
                variant="secondary"
              >
                Present
              </Button>
            }
          />
          <DropdownMenu>
            <Tooltip
              side="bottom"
              content="Export deck"
              render={
                <DropdownMenu.Trigger
                  disabled={!layout}
                  render={
                    <Button
                      aria-label="Export deck"
                      icon={DownloadSimpleIcon}
                      shape="square"
                      size="sm"
                      variant="ghost"
                    />
                  }
                />
              }
            />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item onClick={exportHtml}>Export HTML</DropdownMenu.Item>
              {exportPptx && (
                <DropdownMenu.Item onClick={exportPptx}>Export PPTX</DropdownMenu.Item>
              )}
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>
      </TooltipProvider>
    </div>
  );
}
