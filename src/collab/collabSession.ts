import { TFile, TAbstractFile, MarkdownView, Notice, debounce } from 'obsidian';
import { createEncoder, toUint8Array, writeVarUint } from 'lib0/encoding';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { writeUpdate } from 'y-protocols/sync';
import { messageSync, WebsocketProvider } from 'y-websocket';
import { reconcileYText } from '../lib/reconcile';
import { touchFileMtime } from '../lib/vaultFs';
import { normalizeServerUrl } from '../lib/serverUrl';
import { toWireRelPath } from '../lib/syncPaths';
import { derivePathToken } from '../lib/crypto';
import { makeEncryptingWebSocket } from './encryptedSocket';
import { detectFileType } from '../sync/filetypes/detectFileType';
import type { SyncSession } from '../lib/types';
import type LANotePlugin from '../main';
import { findHostedOrJoinedRoomForPath, getBackgroundSyncDebouncer, syncRoom } from '../room/roomLookup';
import { teardownSyncSession } from '../room/sessionTeardown';
import { configureEditorForFile, detachStaleEditorBinding, leavesForPath } from './editorBinding';
import { updateStatusBar } from './statusBar';

/** Tears down any activeSyncs entry whose file isn't open in any leaf right now. */
export function cleanupClosedFiles(plugin: LANotePlugin) {
  const openPaths = new Set<string>();
  plugin.app.workspace.iterateAllLeaves((leaf) => {
    if (leaf.view instanceof MarkdownView && leaf.view.file) {
      openPaths.add(leaf.view.file.path);
    }
  });

  for (const [path, sync] of plugin.activeSyncs.entries()) {
    if (!openPaths.has(path)) {
      console.log(`[LANote] Cleaning up closed file: ${path} (doc clientID=${sync.doc.clientID})`);
      // Map bookkeeping is immediate; the graceful awareness-clear +
      // disconnect happens in the background so this handler (which can
      // fire often) doesn't block on it.
      teardownSyncSession(plugin, path, sync);
    }
  }
  updateStatusBar(plugin);
}

/**
 * Tears down path's active session (if any) because its file is gone, not
 * just closed -- unlike cleanupClosedFiles/reconnectAll, skips the final
 * flush (disconnectGracefully's flushSnapshot) since flushing here would
 * re-upload the deleted file's content and undo the deletion.
 */
export function abandonActiveSync(plugin: LANotePlugin, path: string): void {
  const sync = plugin.activeSyncs.get(path);
  if (!sync) return;
  teardownSyncSession(plugin, path, sync, { flush: false });
}

/** Tears down path's active session and closes every leaf showing it, because another peer deleted it. */
export function abandonAndCloseFile(plugin: LANotePlugin, path: string): void {
  new Notice(`LANote: "${path}" was deleted on another device. Closing.`);
  abandonActiveSync(plugin, path);
  for (const view of leavesForPath(plugin, path)) view.leaf.detach();
}

export function reconnectAll(plugin: LANotePlugin) {
  // Clear all retry timers
  for (const timeout of plugin.retryTimeouts.values()) clearTimeout(timeout);
  plugin.retryTimeouts.clear();

  const files = new Map<string, TFile>();
  plugin.app.workspace.iterateAllLeaves((leaf) => {
    if (leaf.view instanceof MarkdownView && leaf.view.file) files.set(leaf.view.file.path, leaf.view.file);
  });
  for (const [path, file] of files) {
    const sync = plugin.activeSyncs.get(path);
    const match = findHostedOrJoinedRoomForPath(plugin, path);
    const runtime = match && plugin.roomRuntimes.get(match.room.id);
    if (runtime && sync?.roomRuntime === runtime && sync.provider) {
      // Keep the editor's CRDT and any unsent edits across a socket restart.
      sync.provider.disconnect();
      sync.awareness.setLocalState(sync.awareness.getLocalState());
      sync.provider.connect();
    } else {
      if (sync) void teardownSyncSession(plugin, path, sync);
      void syncFile(plugin, file);
    }
  }
  updateStatusBar(plugin);
}

export async function syncFile(plugin: LANotePlugin, file: TFile) {
  const path = file.path;
  // Excalidraw and Canvas are merged element-wise via the background sync
  // path, not this whole-file Y.Text session -- forcing either open via
  // "Open as Markdown" would otherwise character-diff structured JSON.
  const fileType = detectFileType(path);
  if (fileType === 'excalidraw' || fileType === 'canvas') return;

  const match = findHostedOrJoinedRoomForPath(plugin, path);
  if (!match) return;
  const runtime = plugin.roomRuntimes.get(match.room.id);
  // Room settings exist but the runtime isn't built yet (e.g. still
  // starting) -- the reconnectAll() that follows startSharing()/joinRoom()
  // will pick this file up once it is.
  if (!runtime) return;
  const { roomKeys, configSyncEngine } = runtime;
  const sharedFolder = match.room.sharedFolder;

  if (plugin.activeSyncs.has(path)) {
    configureEditorForFile(plugin, file);
    updateStatusBar(plugin);
    return;
  }

  const wireRelPath = toWireRelPath(sharedFolder, path);
  const pathToken = await derivePathToken(roomKeys.pathKey, wireRelPath);
  if (file.path !== path || plugin.activeSyncs.has(path) || plugin.roomRuntimes.get(match.room.id) !== runtime
    || findHostedOrJoinedRoomForPath(plugin, path)?.room.id !== match.room.id) return;

  console.log(`[LANote] Starting sync for ${path}`);
  // A deletion recorded during this session must take precedence over its snapshots.
  const sessionStartedAt = Date.now();
  const doc = new Y.Doc();
  const ytext = doc.getText('content');

  const awareness = new Awareness(doc);
  awareness.setLocalStateField('user', {
    name: plugin.settings.nickname,
    color: plugin.settings.cursorColor,
    colorLight: plugin.settings.cursorColor + '33'
  });

  const fileRoomToken = `${roomKeys.roomId}:${pathToken}`;
  const serverUrl = normalizeServerUrl(plugin.settings.signalingUrl);

  const provider = new WebsocketProvider(serverUrl, fileRoomToken, doc, {
    connect: false,
    awareness,
    params: { room: roomKeys.roomId },
    WebSocketPolyfill: makeEncryptingWebSocket(roomKeys) as any
  });

  const sync: SyncSession = { doc, awareness, provider, roomRuntime: runtime, undoManagers: new Set<Y.UndoManager>(), initialized: false };
  plugin.activeSyncs.set(path, sync);
  updateStatusBar(plugin);

  // Prevent duplicate initializations and wait for WebSocket sync OR offline fallback
  let initializing = false;
  let resuming = false;
  // True as long as this closure's session is still the one main.ts considers
  // active for this path -- a rapid file switch can tear down/replace it while
  // we're mid-await, and we must not go on to mutate/bind a torn-down session.
  const isCurrentSync = () => file.path === path && plugin.activeSyncs.get(path) === sync;

  // Debounced encrypted snapshot push -- the client-side replacement for the
  // old plaintext server's own autosave, since a zero-knowledge relay never
  // sees CRDT state to persist it itself.
  const HYDRATE_ORIGIN = 'lanote-hydrate';
  let snapshotPending = false;
  const doPushSnapshot = async (final = false) => {
    const canPush = () => file.path === path
      && (isCurrentSync() || (final && !plugin.activeSyncs.has(path)));
    if (!sync.initialized || !snapshotPending || !canPush()) return;

    // Capture the final state before teardown destroys the doc.
    const finalSnapshot = final ? {
      update: Y.encodeStateAsUpdate(doc),
      bytes: new TextEncoder().encode(ytext.toString()).buffer,
    } : undefined;
    try {
      const tombstones = await configSyncEngine.getRemoteTombstones();
      const deletedAt = tombstones[pathToken];
      if (deletedAt !== undefined && deletedAt >= sessionStartedAt) return;
      if (!canPush() || (!final && !provider.wsconnected)) return;

      const update = finalSnapshot?.update ?? Y.encodeStateAsUpdate(doc);
      const bytes = finalSnapshot?.bytes ?? new TextEncoder().encode(ytext.toString()).buffer;
      snapshotPending = false;
      // Closed notes sync from the file body, while a live session hydrates from the CRDT snapshot.
      await Promise.all([
        configSyncEngine.putRoomStateSnapshot(wireRelPath, update),
        configSyncEngine.uploadFile(wireRelPath, bytes, Date.now()),
      ]);
    } catch (e) {
      snapshotPending = true;
      console.warn(`[LANote] Failed to save live state for ${wireRelPath}:`, e);
    }
  };
  const snapshotDebouncer = debounce(() => {
    if (!isCurrentSync() || !provider.wsconnected) return;
    void doPushSnapshot();
  }, 3000, true);
  sync.flushSnapshot = () => { void doPushSnapshot(true); };
  doc.on('update', (_update: Uint8Array, origin: unknown) => {
    if (origin === HYDRATE_ORIGIN) return;
    snapshotPending = true;
    snapshotDebouncer();
  });

  // An empty Y.Text can have history if a collaborator cleared the note.
  const hasHistory = () => doc.store.clients.size > 0;
  const initializeCollab = async (viaLiveConnection: boolean) => {
    if (sync.initialized || initializing || !isCurrentSync()) return;
    initializing = true;
    try {
      // Give a live peer a chance to supply the document before falling
      // back to the snapshot or disk. A peer can also reply during either read.
      if (viaLiveConnection && !provider.synced && !hasHistory()) {
        await new Promise(resolve => setTimeout(resolve, 600));
      }
      if (!isCurrentSync()) return;

      if (!hasHistory()) {
        try {
          const snapshot = await configSyncEngine.getRoomStateSnapshot(wireRelPath);
          if (isCurrentSync() && !hasHistory() && snapshot) Y.applyUpdate(doc, snapshot, HYDRATE_ORIGIN);
        } catch (e) {
          console.warn(`[LANote] Failed to hydrate room state for ${wireRelPath}:`, e);
        }
        if (!isCurrentSync()) return;
        if (!hasHistory()) {
          const currentLocalContent = await plugin.app.vault.read(file);
          if (!isCurrentSync()) return;
          if (!hasHistory()) reconcileYText(ytext, currentLocalContent);
        }
      }

      sync.initialized = true;
      configureEditorForFile(plugin, file);

      // Store the observer on the session so teardown can detach it.
      sync.ytextObserver = (_event, transaction) => {
        if (transaction.local || !isCurrentSync()) return;
        let isOpen = false;
        plugin.app.workspace.iterateAllLeaves((leaf) => {
          if (leaf.view instanceof MarkdownView && leaf.view.file?.path === path) isOpen = true;
        });
        if (!isOpen) {
          plugin.app.vault.modify(file, ytext.toString()).catch(e => console.error(e));
        }
      };
      ytext.observe(sync.ytextObserver);
    } catch (e) {
      console.warn(`[LANote] Failed to initialize live sync for ${wireRelPath}:`, e);
    } finally {
      initializing = false;
    }
  };

  provider.on('sync', (isSynced: boolean) => {
    if (!isSynced || !isCurrentSync()) return;
    if (resuming && provider.ws?.readyState === WebSocket.OPEN) {
      resuming = false;
      // The relay cannot request our state like a Yjs server would. Send the
      // merged document after receiving the peer's reply so it gets our edits too.
      const encoder = createEncoder();
      writeVarUint(encoder, messageSync);
      writeUpdate(encoder, Y.encodeStateAsUpdate(doc));
      provider.ws.send(toUint8Array(encoder));
    }
    void initializeCollab(true);
  });

  // ── Real connection status tracking ──
  provider.on('status', ({ status }: { status: string }) => {
    if (!isCurrentSync()) return;
    console.log(`[LANote] Provider status for ${file.path}: ${status}`);

    if (status === 'connected') {
      resuming = sync.initialized;
      if (snapshotPending) snapshotDebouncer();
      plugin.connectionStatus = 'connected';
      // Clear any pending retry for this file
      const t = plugin.retryTimeouts.get(file.path);
      if (t) { clearTimeout(t); plugin.retryTimeouts.delete(file.path); }

      // Trigger background shared-folder sync if not already syncing
      syncRoom(plugin, match.room.id, true);

      // Start hydration even when there is no peer to answer the handshake.
      void initializeCollab(true);
    } else if (status === 'connecting') {
      plugin.connectionStatus = 'connecting';
    } else if (status === 'disconnected') {
      plugin.connectionStatus = 'disconnected';
      scheduleRetry(plugin, file, 0);
      // If we fail to connect, initialize offline immediately -- no grace
      // period here, since we're offline and no live peer could race in.
      void initializeCollab(false);
    }
    updateStatusBar(plugin);
  });
  provider.connect();
}

function scheduleRetry(plugin: LANotePlugin, file: TFile, attempt: number) {
  // Don't retry if file was closed
  if (!plugin.activeSyncs.has(file.path)) return;

  const MAX_ATTEMPTS = 5;
  const DELAYS = [3000, 6000, 12000, 24000, 60000];

  if (attempt >= MAX_ATTEMPTS) {
    const url = normalizeServerUrl(plugin.settings.signalingUrl);
    const isLocal = url.includes('localhost') || url.includes('127.0.0.1');
    if (isLocal) {
      new Notice(`LANote: Cannot connect to ${url}. Make sure the server is running (e.g. \`docker compose up -d\`).`, 8000);
    } else {
      new Notice(`LANote: Cannot connect to ${url}. Check the server is running.`, 8000);
    }
    return;
  }

  const delay = DELAYS[attempt] ?? 60000;
  const t = setTimeout(() => {
    const sync = plugin.activeSyncs.get(file.path);
    if (!sync) return;

    console.log(`[LANote] Retry ${attempt + 1}/${MAX_ATTEMPTS} for ${file.path}`);
    if (sync.provider) {
      sync.provider.connect();
    }
  }, delay);

  plugin.retryTimeouts.set(file.path, t);
}

/**
 * Debounced disk-change reconciler for one file path, created lazily and
 * cached on plugin.diskDebouncers (mirrors getBackgroundSyncDebouncer's
 * per-key debouncer cache in room/roomLookup.ts).
 */
export function getDiskSyncDebouncer(plugin: LANotePlugin, path: string): (file: TFile) => void {
  let fn = plugin.diskDebouncers.get(path);
  if (!fn) {
    fn = debounce(async (f: TFile) => {
      const sync = plugin.activeSyncs.get(f.path);
      if (!sync) return;

      // While open, ySync applies every keystroke into ytext synchronously --
      // no disk round-trip needed, and this handler's async read can go
      // stale mid-typing, forcing ytext back to older content. Only
      // reconcile from disk for sessions that aren't the focused pane.
      let isOpen = false;
      plugin.app.workspace.iterateAllLeaves((leaf) => {
        if (leaf.view instanceof MarkdownView && leaf.view.file?.path === f.path) isOpen = true;
      });
      if (isOpen) return;

      const diskContent = await plugin.app.vault.read(f);
      const currentYText = sync.doc.getText('content');
      if (currentYText.toString() !== diskContent) {
        reconcileYText(currentYText, diskContent);
      }
    }, 50, true);
    plugin.diskDebouncers.set(path, fn);
  }
  return fn;
}

type RoomMatch = ReturnType<typeof findHostedOrJoinedRoomForPath>;

/** Uploads the new path before tombstoning the old one, so peers never see the file missing (a move, not a deletion). */
async function propagateRename(plugin: LANotePlugin, file: TFile, oldPath: string, matchNew: RoomMatch, matchOld: RoomMatch): Promise<void> {
  try {
    if (!matchNew) return;
    // Fresh mtime: a reused, still-tombstoned path would otherwise look like a stale leftover.
    const { data, mtime } = await touchFileMtime(plugin.app, file.path);
    await plugin.roomRuntimes.get(matchNew.room.id)?.configSyncEngine
      .uploadFile(toWireRelPath(matchNew.room.sharedFolder, file.path), data, mtime);
  } finally {
    // Even if the upload failed: background sync retries it, the old path must not come back.
    if (matchOld) await plugin.roomRuntimes.get(matchOld.room.id)?.configSyncEngine.deleteRemoteFile(oldPath);
  }
}

/**
 * A live session's relay room token is derived from the file's path, and
 * Obsidian mutates the TFile's .path in place on rename without firing
 * active-leaf-change -- without this, a session live under oldPath would
 * keep talking to that stale token forever. Tears down and rebuilds just
 * this file's session, not via reconnectAll(): that would burst-disconnect
 * every open file over one rename.
 */
export function handleFileRename(plugin: LANotePlugin, file: TAbstractFile, oldPath: string): void {
  const matchNew = findHostedOrJoinedRoomForPath(plugin, file.path);
  if (matchNew) getBackgroundSyncDebouncer(plugin, matchNew.room.id)();
  const matchOld = findHostedOrJoinedRoomForPath(plugin, oldPath);
  if (matchOld && matchOld.room.id !== matchNew?.room.id) getBackgroundSyncDebouncer(plugin, matchOld.room.id)();

  if (file instanceof TFile) {
    void propagateRename(plugin, file, oldPath, matchNew, matchOld)
      .catch(e => console.warn(`[LANote] Failed to propagate rename of ${oldPath}:`, e));
  }

  const staleSync = plugin.activeSyncs.get(oldPath);
  if (staleSync && file instanceof TFile) {
    // Detach the editor from staleSync's Y.Doc before it's destroyed below.
    for (const view of leavesForPath(plugin, file.path)) detachStaleEditorBinding(plugin, view);
    // flush: false -- flushing would re-upload to the old (just-tombstoned) path and undo the tombstone.
    teardownSyncSession(plugin, oldPath, staleSync, { flush: false });
    syncFile(plugin, file);
  }
}
