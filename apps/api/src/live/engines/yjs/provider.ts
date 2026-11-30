import { HocuspocusProvider, type onCloseParameters } from '@hocuspocus/provider';

export const YJS_EPOCH_CHANGED_CLOSE_CODE = 4001;

// Shelf's gateway accepts exactly one frame until ticket authorization completes.
export class AuthFirstYjsProvider extends HocuspocusProvider {
  override onClose(parameters?: onCloseParameters): void {
    super.onClose();
    // A restored epoch must start with a new document and a new ticket.
    if (parameters?.event.code === YJS_EPOCH_CHANGED_CLOSE_CODE) {
      this.configuration.websocketProvider.disconnect();
    }
  }

  override startSync(): void {
    if (this.isAuthenticated) super.startSync();
  }

  override authenticatedHandler(scope: string): void {
    super.authenticatedHandler(scope);
    this.startSync();
  }
}
