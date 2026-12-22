import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SETTINGS, rewriteAssetUrls } from "@essaydown/core";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import "./App.css";
import type { DocumentStore } from "@essaydown/editor";
import ModeBar from "./modes/ModeBar";
import { DEFAULT_MODE, isMacPlatform, modeForKey, type Mode } from "./modes/modes";
import { useStoreUndoKeys } from "./modes/undo-keys";
import OutlinePanel from "./outline/OutlinePanel";
import OutlineTree from "./outline/OutlineTree";
import ReorderPanel from "./reorder/ReorderPanel";
import RewritePanel from "./rewrite/RewritePanel";
import SettingsDialog from "./settings/SettingsDialog";
import { loadSettings, type HasCoachKeyResult, type SettingsIO } from "./settings/settings-sync";
import ConfirmDelete from "./workspace/ConfirmDelete";
import { decideClose } from "./workspace/close-guard";
import ContextMenu, { type ContextMenuTarget } from "./workspace/ContextMenu";
import DocumentPane, { loadDocument, type DocumentPaneHandle, type LoadedDocument } from "./workspace/DocumentPane";
import type { FlushResult } from "./workspace/document-sync";
import ExportDialog from "./workspace/ExportDialog";
import type { ExportIO, ExportOutcome } from "./workspace/export-sync";
import FileTree from "./workspace/FileTree";
import { basenameOf, dirnameOf, joinRelative, stemOf } from "./workspace/paths";
import { renameFailure, type SidecarNotice, type SidecarRefusal } from "./workspace/sidecar-sync";
import SidecarRescue from "./workspace/SidecarRescue";
import { readLastWorkspace, writeLastWorkspace } from "./workspace/storage";
import { buildTree, type TreeEntry } from "./workspace/tree";

/**
 * The line a switch, an Open Folder… or a rename shows when the open document is not on disk: the
 * pane, its banner and its error stay, and nothing moves until the user resolves it
 * (DECISIONS #review-2-r0 U1).
 */
function switchWaits(result: FlushResult): string | null {
  if (result === "conflict") return "Not switched: choose Reload or Keep mine on 'Changed on disk' first.";
  if (result === "failed") return "Not switched: this document is not saved yet.";
  return null;
}

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * The real `/` page (task 2.4; DECISIONS #review-1-r0 F11 names this as the first Phase 2 task to
 * replace the Vite scaffold). A left file tree sidebar over the IPC surface tasks 2.2/2.3 built
 * (`open_folder`, `list_tree`, `read_doc`, `new_file`, `rename_file`, `delete_to_trash`,
 * `reveal_in_folder`), and a main pane holding the open document. Since task 2.5 that pane is the
 * rendered editor with autosave and external-change handling (`./workspace/DocumentPane.tsx`), and
 * every folder the app opens is watched (`watch_folder`, `fs:changed`).
 *
 * "Last folder and file restored on launch" (the description's own words) is `localStorage`
 * (`./workspace/storage.ts`): the IPC surface has no persistence command for it and does not need
 * one, since `open_folder` + `list_tree` + `read_doc` are already enough to replay a restore.
 */
function App() {
  const [root, setRoot] = useState<string | null>(null);
  const [entries, setEntries] = useState<readonly TreeEntry[]>([]);
  const [openPath, setOpenPath] = useState<string | null>(null);
  // One value per open, numbered so the pane remounts on every open and never on a rename, which
  // changes `openPath` alone.
  const [openDoc, setOpenDoc] = useState<{ id: number; loaded: LoadedDocument } | null>(null);
  const opens = useRef(0);
  const showDocument = useCallback((path: string, loaded: LoadedDocument): void => {
    opens.current += 1;
    setOpenPath(path);
    setOpenDoc({ id: opens.current, loaded });
  }, []);
  const pane = useRef<DocumentPaneHandle>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [tooltipPath, setTooltipPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Beside `error`, never over it: a failed save's message stays while the switch waits.
  const [waiting, setWaiting] = useState<string | null>(null);
  // The open document's sidecar is one the app cannot read, so no save is complete (task 6.12): shown
  // as the error, with the action that sets the file aside.
  const [refusal, setRefusal] = useState<SidecarRefusal | null>(null);
  const refusedMessage = useRef<string | null>(null);
  const showRefusal = useCallback((next: SidecarRefusal | null): void => {
    const previous = refusedMessage.current;
    refusedMessage.current = next?.message ?? null;
    setRefusal(next);
    // The error the pane reported for a refusal goes with it; any other error stays.
    if (next === null) setError((current) => (current === previous ? null : current));
  }, []);
  // The app does not have what the open document's sidecar holds (task 6.20): said from the open on,
  // until the file is the app's own.
  const [unread, setUnread] = useState<SidecarNotice | null>(null);
  const unreadMessage = useRef<string | null>(null);
  const showUnread = useCallback((next: SidecarNotice | null): void => {
    const previous = unreadMessage.current;
    unreadMessage.current = next?.message ?? null;
    setUnread(next);
    // As for a refusal: a save's error that said the same goes when it is no longer true.
    if (unreadMessage.current !== previous) setError((current) => (current === previous ? null : current));
  }, []);
  const offered = refusal ?? unread?.refusal ?? null;
  // What came of that action; the copy's name is only known afterwards.
  const [sidecarNote, setSidecarNote] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  // The missing-image warning (lesson [4.0]): shown beside the export, never thrown as an error.
  const [exportWarning, setExportWarning] = useState<string | null>(null);
  // PRD §6.3: a mode is a view of the one document store, so it lives here and never in the store.
  const [mode, setModeState] = useState<Mode>(DEFAULT_MODE);
  // Produce's own Esc (§6.3): the mode active just before Produce, so Esc has somewhere to go
  // back to. Updated only on the way *into* Produce, never read until a later Esc inside it.
  const previousModeRef = useRef<Mode>(DEFAULT_MODE);
  const setMode = useCallback((next: Mode): void => {
    setModeState((current) => {
      if (next === "produce" && current !== "produce") previousModeRef.current = current;
      return next;
    });
  }, []);
  // The open document's store, which the Outline's sidebar tree and question list edit beside the
  // editor (task 3.2); null when no document is open.
  const [store, setStore] = useState<DocumentStore | null>(null);
  const mac = useMemo(() => isMacPlatform(navigator.platform), []);
  // Undo and redo outside the editor, for every mode (task 6.11).
  useStoreUndoKeys(openDoc === null ? null : store, mac);
  // Settings' `typewriterScroll` (task 2.7), read here only for Produce mode's own behaviour
  // (task 3.3); the dialog still owns the setting's load/save, and reports a toggle back up here.
  const [typewriterScroll, setTypewriterScroll] = useState(DEFAULT_SETTINGS.typewriterScroll);

  const settingsIO: SettingsIO = useMemo(
    () => ({
      getSettings: () => invoke<string | null>("get_settings"),
      setSettings: (contents) => invoke("set_settings", { contents }),
      hasCoachKey: () => invoke<HasCoachKeyResult>("has_coach_key"),
      log: (message) => console.warn(message),
    }),
    [],
  );

  // `typewriterScroll`'s initial value (task 3.3): the dialog loads its own copy when opened, but
  // Produce mode needs to know the setting before the dialog is ever opened in this session.
  useEffect(() => {
    let cancelled = false;
    void loadSettings(settingsIO).then((settings) => {
      if (!cancelled) setTypewriterScroll(settings.typewriterScroll);
    });
    return () => {
      cancelled = true;
    };
  }, [settingsIO]);

  // The settings dialog's own trigger (task 2.7's description: Cmd/Ctrl+,), global so it opens
  // regardless of which pane has focus.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // The mode bar's chords (task 3.1, Cmd/Ctrl+1–4), global for the same reason. The editor binds
  // none of them, so the keydown reaches the document whichever view has focus.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      const next = modeForKey(event, mac);
      if (next === null) return;
      event.preventDefault();
      setMode(next);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mac, setMode]);

  // Produce mode's own Esc (§6.3, task 3.3): back to whichever mode was active just before
  // Produce. Scoped to Produce alone, so Esc does nothing to the other three modes here.
  useEffect(() => {
    if (mode !== "produce") return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMode(previousModeRef.current);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mode, setMode]);

  // The close barrier (DECISIONS #review-2-r0 U2): a close request (the title bar, Alt+F4, Cmd+W)
  // waits for the pending save instead of dropping the keystrokes inside the autosave debounce.
  // `onCloseRequested` destroys the window after the handler unless it is prevented, and the Rust
  // side prevents the native close whenever this listener exists, so the handler always prevents
  // and destroys only once the disk holds the editor's document (`core:window:allow-destroy`).
  useEffect(() => {
    const appWindow = getCurrentWindow();
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void appWindow
      .onCloseRequested(async (event) => {
        event.preventDefault();
        try {
          const decision = decideClose((await pane.current?.flush()) ?? "clean");
          if (decision.action === "destroy") {
            await appWindow.destroy();
            return;
          }
          setWaiting(decision.waits);
        } catch (closeError) {
          setError(describeError(closeError));
        }
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // `openFolderDialog` (the "Open Folder" button) and the launch-restore effect both open a folder
  // this same way; the restore effect also opens the last file afterwards, which this alone does
  // not do.
  const setWorkspace = useCallback(async (path: string): Promise<string | null> => {
    try {
      const canonical = await invoke<string>("open_folder", { path });
      setRoot(canonical);
      await invoke("watch_folder", { path: "" });
      const tree = await invoke<TreeEntry[]>("list_tree");
      setEntries(tree);
      setError(null);
      return canonical;
    } catch (openError) {
      setError(describeError(openError));
      return null;
    }
  }, []);

  const openFile = useCallback(
    async (path: string): Promise<void> => {
      try {
        const waits = switchWaits((await pane.current?.flush()) ?? "clean");
        setWaiting(waits);
        if (waits !== null) return;
        showDocument(path, await loadDocument(path));
        setError(null);
        if (root !== null) writeLastWorkspace({ folder: root, file: path });
      } catch (readError) {
        setError(describeError(readError));
      }
    },
    [root, showDocument],
  );

  // Restore the last folder and file on launch (task 2.4's description). A StrictMode double
  // render re-runs this effect; both `open_folder` and `list_tree` are idempotent given the same
  // path, and `cancelled` keeps the first run's state updates from landing after the second run's.
  useEffect(() => {
    let cancelled = false;
    const last = readLastWorkspace();
    if (last === null) return;
    (async () => {
      try {
        const canonical = await invoke<string>("open_folder", { path: last.folder });
        if (cancelled) return;
        setRoot(canonical);
        await invoke("watch_folder", { path: "" });
        const tree = await invoke<TreeEntry[]>("list_tree");
        if (cancelled) return;
        setEntries(tree);
        const openable = last.file !== null && tree.some((e) => e.path === last.file && !e.cloudOnly);
        if (openable && last.file !== null) {
          const loaded = await loadDocument(last.file);
          if (cancelled) return;
          showDocument(last.file, loaded);
        }
      } catch (restoreError) {
        if (!cancelled) setError(describeError(restoreError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showDocument]);

  const refreshTree = useCallback(async (): Promise<TreeEntry[]> => {
    const tree = await invoke<TreeEntry[]>("list_tree");
    setEntries(tree);
    return tree;
  }, []);

  const openFolderDialog = useCallback(async (): Promise<void> => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string") return; // the user cancelled the native dialog
    const waits = switchWaits((await pane.current?.flush()) ?? "clean");
    setWaiting(waits);
    if (waits !== null) return;
    const canonical = await setWorkspace(selected);
    if (canonical === null) return;
    writeLastWorkspace({ folder: canonical, file: null });
    setOpenPath(null);
    setOpenDoc(null);
  }, [setWorkspace]);

  const createNewFile = useCallback(async (): Promise<void> => {
    try {
      const path = await invoke<string>("new_file");
      await refreshTree();
      await openFile(path);
    } catch (newFileError) {
      setError(describeError(newFileError));
    }
  }, [openFile, refreshTree]);

  const commitRename = useCallback(
    async (oldPath: string, newName: string): Promise<void> => {
      setRenamingPath(null);
      const trimmed = newName.trim();
      if (trimmed === "" || trimmed === basenameOf(oldPath)) return;
      const newPath = joinRelative(dirnameOf(oldPath), trimmed);
      const move = (rewritten?: string): Promise<void> =>
        invoke<void>("rename_file", { oldPath, newPath, rewritten }).catch((moveError: unknown) => {
          throw new Error(renameFailure(oldPath, describeError(moveError)));
        });
      try {
        const openPane = openPath === oldPath ? pane.current : null;
        if (openPane !== null) {
          // The open document saves, moves and has its image URLs rewritten inside its sync's chain,
          // so no autosave lands between a read of the old path and the write of its rewrite, nor
          // recreates the old name after the move (DECISIONS #review-2-r3, task 3.11).
          const outcome = await openPane.rename(newPath, () => move());
          setWaiting(outcome.moved ? null : switchWaits(outcome.result));
          if (!outcome.moved) return;
          // The pane reported a failed post-move write itself; it stays on screen.
          if (outcome.result !== "failed") setError(null);
        } else {
          // The rewritten bytes are computed before the first move, so a failed read changes nothing.
          const source = await invoke<string>("read_doc", { path: oldPath });
          const next = rewriteAssetUrls(source, stemOf(oldPath), stemOf(newPath));
          await move(next === source ? undefined : next);
          setError(null);
        }
        await refreshTree();
        if (openPath === oldPath) {
          setOpenPath(newPath);
          if (root !== null) writeLastWorkspace({ folder: root, file: newPath });
        }
        if (selectedPath === oldPath) setSelectedPath(newPath);
      } catch (renameError) {
        setError(describeError(renameError));
      }
    },
    [openPath, refreshTree, root, selectedPath],
  );

  const deleteEntry = useCallback(
    async (path: string): Promise<void> => {
      setDeleteTarget(null);
      try {
        await invoke("delete_to_trash", { path });
        await refreshTree();
        setError(null);
        if (openPath === path) {
          setOpenPath(null);
          setOpenDoc(null);
          if (root !== null) writeLastWorkspace({ folder: root, file: null });
        }
      } catch (deleteError) {
        setError(describeError(deleteError));
      }
    },
    [openPath, refreshTree, root],
  );

  // §6.1's Undo-open: close the non-canonical file without saving it, and forget it as the file to
  // restore on launch, so declining the rewrite never leads to one.
  const undoOpen = useCallback((): void => {
    setOpenPath(null);
    setOpenDoc(null);
    if (root !== null) writeLastWorkspace({ folder: root, file: null });
  }, [root]);

  const replaceSidecar = useCallback(async (confirmed: SidecarRefusal): Promise<void> => {
    const outcome = await pane.current?.replaceSidecar(confirmed);
    if (outcome === undefined) return;
    setSidecarNote(outcome.message);
    if (outcome.replaced) setWaiting(null);
  }, []);

  const revealInFolder = useCallback(async (path: string): Promise<void> => {
    try {
      await invoke("reveal_in_folder", { path });
    } catch (revealError) {
      setError(describeError(revealError));
    }
  }, []);

  // task 4.3: File → Export. `flush` reuses the open pane's own checked outcome (DECISIONS
  // #review-2-r0 U1), exactly as `commitRename`'s open-pane branch does above.
  const exportIO: ExportIO = useMemo(
    () => ({
      flush: async () => (await pane.current?.flush()) ?? "clean",
      readDoc: (path) => invoke<string>("read_doc", { path }),
      runExport: ({ path, outPath, format, contents, title }) =>
        invoke<ExportOutcome>("export", { path, outPath, format, contents, title }),
      reveal: (path) => invoke("reveal_in_folder", { path }),
    }),
    [],
  );

  const nodes = buildTree(entries);
  const cloudOnlyByPath = new Map(entries.map((e) => [e.path, e.cloudOnly]));

  return (
    <div className={unread === null ? "app-shell" : "app-shell app-shell-noticed"} data-testid="app-shell" data-mode={mode} data-typewriter={typewriterScroll ? "true" : "false"}>
      <aside className="sidebar" data-testid="sidebar">
        <div className="sidebar-toolbar">
          <button
            type="button"
            data-testid="open-folder"
            onClick={() => {
              void openFolderDialog();
            }}
          >
            Open Folder…
          </button>
          <button
            type="button"
            data-testid="new-file"
            disabled={root === null}
            onClick={() => {
              void createNewFile();
            }}
          >
            New File
          </button>
          <button
            type="button"
            data-testid="export-document"
            disabled={openPath === null}
            onClick={() => setExportOpen(true)}
          >
            Export…
          </button>
        </div>
        {root === null ? (
          <p className="sidebar-empty" data-testid="sidebar-empty">
            No folder open
          </p>
        ) : (
          <FileTree
            nodes={nodes}
            openPath={openPath}
            selectedPath={selectedPath}
            renamingPath={renamingPath}
            tooltipPath={tooltipPath}
            onSelect={setSelectedPath}
            onOpen={(path) => {
              void openFile(path);
            }}
            onToggleTooltip={setTooltipPath}
            onContextMenu={(path, x, y) => setContextMenu({ path, cloudOnly: cloudOnlyByPath.get(path) ?? false, x, y })}
            onCommitRename={(path, name) => {
              void commitRename(path, name);
            }}
            onCancelRename={() => setRenamingPath(null)}
            onStartRename={setRenamingPath}
          />
        )}
        {mode === "outline" && store !== null && openDoc !== null && <OutlineTree store={store} />}
      </aside>
      <main className="workspace-main" data-testid="main">
        <ModeBar mode={mode} onSelect={setMode} mac={mac} />
        {mode === "outline" && store !== null && openDoc !== null && <OutlinePanel store={store} />}
        {openPath === null || openDoc === null || root === null ? (
          <p className="workspace-empty" data-testid="workspace-empty">
            No file open
          </p>
        ) : (
          <DocumentPane
            key={openDoc.id}
            ref={pane}
            root={root}
            path={openPath}
            initial={openDoc.loaded}
            onUndoOpen={undoOpen}
            onError={setError}
            onRefused={showRefusal}
            onUnread={showUnread}
            onStore={setStore}
            mode={mode}
            typewriterScroll={typewriterScroll}
            onJumpToOutline={() => setMode("outline")}
          />
        )}
      </main>
      {mode === "rewrite" && store !== null && openDoc !== null && <RewritePanel store={store} />}
      {mode === "reorder" && store !== null && openDoc !== null && <ReorderPanel store={store} />}
      {contextMenu !== null && (
        <ContextMenu
          target={contextMenu}
          onRename={setRenamingPath}
          onDelete={setDeleteTarget}
          onReveal={(path) => {
            void revealInFolder(path);
          }}
          onClose={() => setContextMenu(null)}
        />
      )}
      {deleteTarget !== null && (
        <ConfirmDelete
          path={deleteTarget}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={(path) => {
            void deleteEntry(path);
          }}
        />
      )}
      {(error !== null || waiting !== null || refusal !== null || unread !== null) && (
        <div className={unread === null ? "workspace-error" : "workspace-error workspace-error-standing"} data-testid="error">
          {error !== refusal?.message && error !== unread?.message && error}
          {offered !== null && openPath !== null && (
            <SidecarRescue
              refusal={offered}
              atOpen={refusal === null}
              note={refusal === null || unread?.message === refusal.message ? null : unread?.message}
              docPath={openPath}
              onReplace={(confirmed) => void replaceSidecar(confirmed)}
            />
          )}
          {offered === null && unread !== null && <div data-testid="sidecar-unread">{unread.message}</div>}
          {waiting !== null && <div data-testid="switch-waits">{waiting}</div>}
        </div>
      )}
      {sidecarNote !== null && (
        <div className="export-warning sidecar-note" data-testid="sidecar-note" role="status">
          {sidecarNote}
          <button type="button" data-testid="sidecar-note-dismiss" onClick={() => setSidecarNote(null)}>
            Dismiss
          </button>
        </div>
      )}
      {settingsOpen && (
        <SettingsDialog io={settingsIO} onClose={() => setSettingsOpen(false)} onTypewriterScrollChange={setTypewriterScroll} />
      )}
      {exportOpen && openPath !== null && (
        <ExportDialog io={exportIO} docPath={openPath} onClose={() => setExportOpen(false)} onWarning={setExportWarning} />
      )}
      {exportWarning !== null && (
        <div className="export-warning" data-testid="export-warning" role="status">
          {exportWarning}
          <button type="button" data-testid="export-warning-dismiss" onClick={() => setExportWarning(null)}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
