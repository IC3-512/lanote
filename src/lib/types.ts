import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { WebsocketProvider } from 'y-websocket';
import { type RoomKeys } from './crypto';
import type { ConfigSyncEngine } from '../sync/configSync';

export type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';

export interface RoomRuntime {
  kind: 'hosted' | 'joined';
  roomKeys: RoomKeys;
  configSyncEngine: ConfigSyncEngine;
}

export interface SyncSession {
  doc: Y.Doc;
  awareness: Awareness;
  provider?: WebsocketProvider;
  // Identifies when a note can reconnect using its existing document.
  roomRuntime?: RoomRuntime;
  // Disk-writeback listener from initializeCollab() -- doc.destroy() doesn't
  // remove Y.Text-level observers, so this must be unobserved explicitly
  // (disposeSyncSession()).
  ytextObserver?: (event: Y.YTextEvent, transaction: Y.Transaction) => void;
  // One Y.UndoManager per bound editor leaf; only self-destroys with the
  // whole Y.Doc, so must be destroyed explicitly if the session outlives a bind.
  undoManagers: Set<Y.UndoManager>;
  // True once initializeCollab() has decided and applied how this session
  // hydrates. configureEditorForFile() must not bind before this -- binding
  // against a still-empty ytext would let a hydrated snapshot landing later
  // get CRDT-merged against that premature reconcile as an unrelated edit.
  initialized: boolean;
  // Saves pending changes during teardown, after removal from activeSyncs.
  flushSnapshot?: () => void;
}
