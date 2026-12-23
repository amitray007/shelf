import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  type ReviewVisitorIdentity,
  readReviewVisitorIdentity,
  saveReviewVisitorIdentity,
} from './identity.js';
import { usePhone } from '../sheet/phone.js';
import { SheetScrim } from '../sheet/sheet-panel.js';
import { useSheet } from '../sheet/use-sheet.js';
import { readModeratorDisplayName, saveModeratorDisplayName } from './moderator-identity.js';

function ReviewNameDialog({
  description,
  initialName,
  onCancel,
  onSubmitName,
  required = true,
  title,
}: {
  readonly description: string;
  readonly initialName: string;
  readonly onCancel: () => void;
  readonly onSubmitName: (name: string) => void;
  readonly required?: boolean;
  readonly title: string;
}) {
  const [name, setName] = useState(initialName);
  const inputRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const phone = usePhone();
  useSheet(formRef, true, onCancel);
  useEffect(() => {
    inputRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onCancel();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [onCancel]);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (required && name.trim().length === 0) return;
    onSubmitName(name);
  };
  return createPortal(
    <div
      // oxlint-disable-next-line jsx-a11y/role-supports-aria-props -- The dialog backdrop keeps its existing presentation semantics.
      aria-labelledby="review-visitor-title"
      className="review-dialog-backdrop"
      role="presentation"
    >
      <SheetScrim onClose={onCancel} open />
      <form
        aria-modal="true"
        className="review-dialog"
        data-sheet={phone ? '' : undefined}
        onSubmit={submit}
        ref={formRef}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The existing panel controls visibility and focus without native dialog behavior.
        role="dialog"
      >
        <h2 id="review-visitor-title">{title}</h2>
        <p>{description}</p>
        <label className="review-field">
          <span>Display name</span>
          <input
            aria-label="Display name"
            // oxlint-disable-next-line jsx-a11y/autocomplete-valid -- nickname is the HTML autocomplete token for this field.
            autoComplete="nickname"
            maxLength={128}
            onChange={(event) => setName(event.target.value)}
            ref={inputRef}
            required={required}
            value={name}
          />
        </label>
        <div className="review-dialog-actions">
          <button className="review-button review-button-quiet" onClick={onCancel} type="button">
            Cancel
          </button>
          <button className="review-button review-button-primary" type="submit">
            Continue
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

export function VisitorNameDialog({
  onCancel,
  onSaved,
}: {
  readonly onCancel: () => void;
  readonly onSaved: (identity: ReviewVisitorIdentity) => void;
}) {
  return (
    <ReviewNameDialog
      description="Your name is shown beside comments you leave on this shared link."
      initialName={readReviewVisitorIdentity().displayName}
      onCancel={onCancel}
      onSubmitName={(name) => {
        const identity = readReviewVisitorIdentity();
        onSaved(saveReviewVisitorIdentity({ ...identity, displayName: name }));
      }}
      title="Choose a name for this review"
    />
  );
}

export function ModeratorNameDialog({
  onCancel,
  onSaved,
}: {
  readonly onCancel: () => void;
  readonly onSaved: (displayName: string) => void;
}) {
  return (
    <ReviewNameDialog
      description="Shown beside your comments instead of “Shelf team”. Leave empty to use the default."
      initialName={readModeratorDisplayName()}
      onCancel={onCancel}
      onSubmitName={(name) => onSaved(saveModeratorDisplayName(name))}
      required={false}
      title="Choose your commenting name"
    />
  );
}
