// Notes: your own documents, in a word-processor style editor. Saves happen
// as you type; if someone you shared a note with saved it meanwhile, you
// choose whose version to keep. Loaded only when the Notes page opens, so the
// editor doesn't weigh on the rest of the app.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { TextStyleKit } from "@tiptap/extension-text-style";
import Highlight from "@tiptap/extension-highlight";
import TextAlign from "@tiptap/extension-text-align";
import { TableKit } from "@tiptap/extension-table";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Image from "@tiptap/extension-image";
import { Placeholder } from "@tiptap/extensions";
import type { Note, NoteSummary } from "@athena/core";
import { api, ApiError } from "./api.ts";
import { Menu } from "./Menu.tsx";
import { ago } from "./util.ts";

type Full = Note & { access: NoteSummary["access"]; owner?: string; updatedByName?: string };
type Listed = NoteSummary & { owner?: string };

const SAVE_DELAY = 1200;

export default function NotesPage() {
  const [notes, setNotes] = useState<Listed[]>();
  const [openId, setOpenId] = useState<string | undefined>(() => location.pathname.match(/^\/notes\/([\w-]+)/)?.[1]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(() => api.notes().then((r) => setNotes(r.notes)).catch((e: Error) => setError(e.message)), []);
  useEffect(() => void refresh(), [refresh]);
  const open = (id: string | undefined) => {
    history.replaceState(null, "", id ? `/notes/${id}` : "/notes");
    setOpenId(id);
  };
  const create = async () => {
    try {
      const n = await api.createNote({ title: "Untitled", html: "" });
      await refresh();
      open(n.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const q = query.trim().toLowerCase();
  const shown = (notes ?? []).filter((n) => !q || n.title.toLowerCase().includes(q) || n.excerpt.toLowerCase().includes(q));

  return (
    <main className={`card chat notes-page ${openId ? "has-open" : ""}`}>
      <aside className="notes-list">
        <div className="card-head">
          <h2>Notes</h2>
          <button className="btn small primary" onClick={create}>
            + New
          </button>
        </div>
        <div className="notes-search">
          <input className="text-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search notes" aria-label="Search notes" />
        </div>
        {error && <p className="note error">{error}</p>}
        <nav className="notes-items">
          {notes?.length === 0 && <p className="muted pad">No notes yet.</p>}
          {shown.map((n) => (
            <button key={n.id} className={`note-item ${n.id === openId ? "active" : ""}`} onClick={() => open(n.id)}>
              <span className="note-item-title">{n.title || "Untitled"}</span>
              <span className="note-item-excerpt">{n.excerpt || "Empty"}</span>
              <span className="note-item-meta">
                {ago(n.updatedAt)}
                {n.access !== "owner" ? ` · from ${n.owner}${n.access === "view" ? " · view only" : ""}` : n.shared ? " · shared" : ""}
              </span>
            </button>
          ))}
        </nav>
      </aside>
      <section className="notes-editor">
        {openId ? (
          <NoteEditor key={openId} id={openId} onBack={() => open(undefined)} onChanged={refresh} onDeleted={() => (open(undefined), void refresh())} />
        ) : (
          <div className="empty">
            <div className="welcome">
              <h2>Your notes</h2>
              <p>Write and format documents like in a word processor. Share one with another account to read or edit together. Athena can read and update your notes when you ask.</p>
              <button className="btn primary" onClick={create}>
                New note
              </button>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}

async function uploadFile(file: File): Promise<{ url: string; name: string; type: string }> {
  const res = await fetch("/api/note-files", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name || "file"), "x-athena-csrf": "1" },
    body: file,
  });
  const data = (await res.json()) as { url: string; name: string; type: string; error?: string };
  if (!res.ok) throw new Error(data.error ?? "Upload failed.");
  return data;
}

/** Put files into the note: images show in place, other files become a link to download. */
async function insertFiles(editor: Editor, files: File[], at?: number) {
  for (const f of files) {
    const up = await uploadFile(f);
    const chain = editor.chain().focus();
    if (at !== undefined) chain.setTextSelection(at);
    if (up.type.startsWith("image/") && up.type !== "image/svg+xml") chain.setImage({ src: up.url, alt: up.name }).run();
    else chain.insertContent({ type: "paragraph", content: [{ type: "text", text: `📎 ${up.name}`, marks: [{ type: "link", attrs: { href: up.url } }] }] }).run();
  }
}

function NoteEditor({ id, onBack, onChanged, onDeleted }: { id: string; onBack: () => void; onChanged: () => void; onDeleted: () => void }) {
  const [note, setNote] = useState<Full>();
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState<"saved" | "saving" | "unsaved" | "error">("saved");
  const [conflict, setConflict] = useState<Full>();
  const [error, setError] = useState("");
  const [sharing, setSharing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const version = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirty = useRef(false);
  const editorRef = useRef<Editor | null>(null);
  const titleRef = useRef("");
  /** The content as last loaded or saved: the editor tidies HTML on load, which isn't an edit. */
  const lastSaved = useRef({ title: "", html: "" });

  const save = useCallback(
    async (force = false) => {
      const ed = editorRef.current;
      if (!ed) return;
      clearTimeout(timer.current);
      setStatus("saving");
      try {
        const html = ed.getHTML();
        const saved = await api.saveNote(id, { title: titleRef.current, html, baseVersion: version.current, force });
        version.current = saved.version;
        lastSaved.current = { title: titleRef.current, html };
        dirty.current = false;
        setConflict(undefined);
        setStatus("saved");
        onChanged();
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          setConflict((e.body as { current: Full }).current);
          setStatus("unsaved");
        } else {
          setError((e as Error).message);
          setStatus("error");
        }
      }
    },
    [id, onChanged],
  );
  const changed = useCallback(() => {
    const ed = editorRef.current;
    if (ed && ed.getHTML() === lastSaved.current.html && titleRef.current === lastSaved.current.title) {
      dirty.current = false;
      clearTimeout(timer.current);
      setStatus("saved");
      return;
    }
    dirty.current = true;
    setStatus("unsaved");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), SAVE_DELAY);
  }, [save]);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" } } }),
      TextStyleKit,
      Highlight.configure({ multicolor: true }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      TableKit.configure({ table: { resizable: true } }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Image.configure({ allowBase64: false }),
      Placeholder.configure({ placeholder: "Start writing…" }),
    ],
    content: "",
    onUpdate: () => changed(),
    editorProps: {
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!files.length || !editorRef.current) return false;
        void insertFiles(editorRef.current, files).catch((e: Error) => setError(e.message));
        return true;
      },
      handleDrop: (view, event) => {
        const files = [...((event as DragEvent).dataTransfer?.files ?? [])];
        if (!files.length || !editorRef.current) return false;
        const pos = view.posAtCoords({ left: (event as DragEvent).clientX, top: (event as DragEvent).clientY })?.pos;
        void insertFiles(editorRef.current, files, pos).catch((e: Error) => setError(e.message));
        return true;
      },
    },
  });
  editorRef.current = editor;

  useEffect(() => {
    let alive = true;
    api
      .note(id)
      .then((n) => {
        if (!alive || !editor) return;
        setNote(n);
        setTitle(n.title);
        titleRef.current = n.title;
        version.current = n.version;
        editor.commands.setContent(n.html || "", { emitUpdate: false });
        lastSaved.current = { title: n.title, html: editor.getHTML() };
        editor.setEditable(n.access !== "view");
      })
      .catch((e: Error) => setError(e.message));
    return () => {
      alive = false;
    };
  }, [id, editor]);

  // Save what's pending when leaving the note.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (dirty.current) void save();
    },
    [save],
  );

  if (!editor) return null;
  const readOnly = note?.access === "view";

  return (
    <div className="note-editor">
      <div className="note-head">
        <button className="btn small notes-back" onClick={onBack}>
          ← Notes
        </button>
        <input
          className="note-title"
          value={title}
          readOnly={readOnly}
          onChange={(e) => {
            setTitle(e.target.value);
            titleRef.current = e.target.value;
            changed();
          }}
          placeholder="Untitled"
          aria-label="Title"
        />
        <span className={`save-state ${status}`}>{readOnly ? `View only · shared by ${note?.owner}` : { saved: "Saved", saving: "Saving…", unsaved: "Editing…", error: "Not saved" }[status]}</span>
        {note?.access === "owner" && (
          <>
            <button className="btn small" onClick={() => setSharing(true)}>
              Share
            </button>
            {confirmDelete ? (
              <span className="confirm">
                <button className="btn small danger" onClick={() => api.deleteNote(id).then(onDeleted, (e: Error) => setError(e.message))}>
                  Delete note
                </button>
                <button className="btn small" onClick={() => setConfirmDelete(false)}>
                  Keep
                </button>
              </span>
            ) : (
              <button className="btn small" onClick={() => setConfirmDelete(true)}>
                Delete
              </button>
            )}
          </>
        )}
      </div>
      {conflict && (
        <div className="conflict">
          <span>
            {conflict.updatedByName ?? "Someone"} saved this note while you were editing. Which version should stay?
          </span>
          <button
            className="btn small"
            onClick={() => {
              version.current = conflict.version;
              setTitle(conflict.title);
              titleRef.current = conflict.title;
              editor.commands.setContent(conflict.html, { emitUpdate: false });
              lastSaved.current = { title: conflict.title, html: editor.getHTML() };
              dirty.current = false;
              setConflict(undefined);
              setStatus("saved");
            }}
          >
            Theirs
          </button>
          <button className="btn small primary" onClick={() => void save(true)}>
            Mine
          </button>
        </div>
      )}
      {error && <p className="note error">{error}</p>}
      {!readOnly && <Toolbar editor={editor} onError={setError} />}
      <EditorContent editor={editor} className="note-body" />
      {sharing && <ShareDialog noteId={id} onClose={() => (setSharing(false), onChanged())} />}
    </div>
  );
}

const COLORS = ["#1e2a30", "#c53030", "#c05621", "#b7791f", "#2f855a", "#138a80", "#2b6cb0", "#6b46c1", "#b83280", "#718096"];
const HIGHLIGHTS = ["#fef08a", "#bbf7d0", "#bae6fd", "#fbcfe8", "#fed7aa", "#e9d5ff"];
const FONTS = [
  { value: "", label: "Default" },
  { value: "Georgia, 'Times New Roman', serif", label: "Serif" },
  { value: "ui-monospace, 'SFMono-Regular', Menlo, monospace", label: "Monospace" },
  { value: "'Comic Sans MS', 'Comic Neue', cursive", label: "Handwritten" },
];
const SIZES = ["", "12px", "14px", "16px", "18px", "20px", "24px", "28px", "32px"];

function Btn({ on, title, onClick, children, disabled }: { on?: boolean; title: string; onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button type="button" className={`tb ${on ? "on" : ""}`} title={title} aria-label={title} aria-pressed={on} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={onClick}>
      {children}
    </button>
  );
}

/** A small panel that opens under a toolbar button (colours, links): part of the page, not a system popup. */
function Pop({ label, title, children }: { label: ReactNode; title: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div className="tb-pop-wrap" ref={wrap}>
      <button type="button" className={`tb ${open ? "on" : ""}`} title={title} aria-label={title} aria-expanded={open} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && <div className="tb-pop">{children(() => setOpen(false))}</div>}
    </div>
  );
}

function Toolbar({ editor, onError }: { editor: Editor; onError: (m: string) => void }) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      h: [1, 2, 3].find((l) => e.isActive("heading", { level: l })) ?? 0,
      bullet: e.isActive("bulletList"),
      ordered: e.isActive("orderedList"),
      task: e.isActive("taskList"),
      quote: e.isActive("blockquote"),
      code: e.isActive("codeBlock"),
      link: e.isActive("link"),
      align: (["left", "center", "right", "justify"] as const).find((a) => e.isActive({ textAlign: a })) ?? "left",
      font: (e.getAttributes("textStyle").fontFamily as string | undefined) ?? "",
      size: (e.getAttributes("textStyle").fontSize as string | undefined) ?? "",
      table: e.isActive("table"),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
  const [href, setHref] = useState("");
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const c = () => editor.chain().focus();
  const style = s.h ? `h${s.h}` : "p";

  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      <Btn title="Undo" disabled={!s.canUndo} onClick={() => c().undo().run()}>
        ↶
      </Btn>
      <Btn title="Redo" disabled={!s.canRedo} onClick={() => c().redo().run()}>
        ↷
      </Btn>
      <span className="tb-sep" />
      <Menu
        id="tb-style"
        label="Paragraph style"
        className="tb-menu"
        value={style}
        onChange={(v) => (v === "p" ? c().setParagraph().run() : c().setHeading({ level: Number(v[1]) as 1 | 2 | 3 }).run())}
        options={[
          { value: "p", label: "Normal text" },
          { value: "h1", label: "Heading 1" },
          { value: "h2", label: "Heading 2" },
          { value: "h3", label: "Heading 3" },
        ]}
        trigger={<span className="tb-select">{{ p: "Normal", h1: "Heading 1", h2: "Heading 2", h3: "Heading 3" }[style]}</span>}
        placement="down"
      />
      <Menu
        id="tb-font"
        label="Font"
        className="tb-menu"
        value={s.font}
        onChange={(v) => (v ? c().setFontFamily(v).run() : c().unsetFontFamily().run())}
        options={FONTS}
        trigger={<span className="tb-select">{FONTS.find((f) => f.value === s.font)?.label ?? "Font"}</span>}
        placement="down"
      />
      <Menu
        id="tb-size"
        label="Text size"
        className="tb-menu"
        value={s.size}
        onChange={(v) => (v ? c().setFontSize(v).run() : c().unsetFontSize().run())}
        options={SIZES.map((v) => ({ value: v, label: v ? v.replace("px", "") : "Default" }))}
        trigger={<span className="tb-select">{s.size ? s.size.replace("px", "") : "Size"}</span>}
        placement="down"
      />
      <span className="tb-sep" />
      <Btn title="Bold" on={s.bold} onClick={() => c().toggleBold().run()}>
        <b>B</b>
      </Btn>
      <Btn title="Italic" on={s.italic} onClick={() => c().toggleItalic().run()}>
        <i>I</i>
      </Btn>
      <Btn title="Underline" on={s.underline} onClick={() => c().toggleUnderline().run()}>
        <u>U</u>
      </Btn>
      <Btn title="Strikethrough" on={s.strike} onClick={() => c().toggleStrike().run()}>
        <s>S</s>
      </Btn>
      <Pop title="Text colour" label={<span className="tb-color">A</span>}>
        {(close) => (
          <div className="swatches">
            {COLORS.map((col) => (
              <button key={col} type="button" className="swatch" style={{ background: col }} aria-label={col} onClick={() => (c().setColor(col).run(), close())} />
            ))}
            <button type="button" className="swatch-clear" onClick={() => (c().unsetColor().run(), close())}>
              Default
            </button>
          </div>
        )}
      </Pop>
      <Pop title="Highlight" label={<span className="tb-highlight">H</span>}>
        {(close) => (
          <div className="swatches">
            {HIGHLIGHTS.map((col) => (
              <button key={col} type="button" className="swatch" style={{ background: col }} aria-label={col} onClick={() => (c().toggleHighlight({ color: col }).run(), close())} />
            ))}
            <button type="button" className="swatch-clear" onClick={() => (c().unsetHighlight().run(), close())}>
              None
            </button>
          </div>
        )}
      </Pop>
      <span className="tb-sep" />
      {(["left", "center", "right", "justify"] as const).map((a) => (
        <Btn key={a} title={`Align ${a}`} on={s.align === a} onClick={() => c().setTextAlign(a).run()}>
          <span className={`tb-align ${a}`} />
        </Btn>
      ))}
      <span className="tb-sep" />
      <Btn title="Bulleted list" on={s.bullet} onClick={() => c().toggleBulletList().run()}>
        •≡
      </Btn>
      <Btn title="Numbered list" on={s.ordered} onClick={() => c().toggleOrderedList().run()}>
        1≡
      </Btn>
      <Btn title="Checklist" on={s.task} onClick={() => c().toggleTaskList().run()}>
        ☑
      </Btn>
      <Btn title="Quote" on={s.quote} onClick={() => c().toggleBlockquote().run()}>
        ❝
      </Btn>
      <Btn title="Code block" on={s.code} onClick={() => c().toggleCodeBlock().run()}>
        {"</>"}
      </Btn>
      <span className="tb-sep" />
      <Pop title="Link" label={<span className={s.link ? "tb-on-text" : ""}>🔗</span>}>
        {(close) => (
          <form
            className="link-form"
            onSubmit={(e) => {
              e.preventDefault();
              const url = href.trim();
              if (!url) c().unsetLink().run();
              else c().extendMarkRange("link").setLink({ href: /^[a-z]+:/i.test(url) ? url : `https://${url}` }).run();
              setHref("");
              close();
            }}
          >
            <input className="text-input" autoFocus value={href} onChange={(e) => setHref(e.target.value)} placeholder={editor.getAttributes("link").href ?? "https://…"} />
            <button className="btn small primary" type="submit">
              {href.trim() ? "Set" : "Remove"}
            </button>
          </form>
        )}
      </Pop>
      <Btn title="Insert image" onClick={() => imageInput.current?.click()}>
        🖼
      </Btn>
      <Btn title="Attach a file" onClick={() => fileInput.current?.click()}>
        📎
      </Btn>
      <input
        ref={imageInput}
        type="file"
        accept="image/*"
        hidden
        multiple
        onChange={(e) => {
          void insertFiles(editor, [...(e.target.files ?? [])]).catch((err: Error) => onError(err.message));
          e.target.value = "";
        }}
      />
      <input
        ref={fileInput}
        type="file"
        hidden
        multiple
        onChange={(e) => {
          void insertFiles(editor, [...(e.target.files ?? [])]).catch((err: Error) => onError(err.message));
          e.target.value = "";
        }}
      />
      <Menu
        id="tb-table"
        label="Table"
        className="tb-menu"
        value={undefined}
        onChange={(v) => {
          const ch = c();
          ({
            insert: () => ch.insertTable({ rows: 3, cols: 3, withHeaderRow: true }),
            rowAfter: () => ch.addRowAfter(),
            rowBefore: () => ch.addRowBefore(),
            colAfter: () => ch.addColumnAfter(),
            colBefore: () => ch.addColumnBefore(),
            delRow: () => ch.deleteRow(),
            delCol: () => ch.deleteColumn(),
            header: () => ch.toggleHeaderRow(),
            delTable: () => ch.deleteTable(),
          })[v]().run();
        }}
        options={[
          { value: "insert" as const, label: "Insert table (3 × 3)" },
          { value: "rowAfter" as const, label: "Add row below", disabled: !s.table },
          { value: "rowBefore" as const, label: "Add row above", disabled: !s.table },
          { value: "colAfter" as const, label: "Add column right", disabled: !s.table },
          { value: "colBefore" as const, label: "Add column left", disabled: !s.table },
          { value: "delRow" as const, label: "Delete row", disabled: !s.table },
          { value: "delCol" as const, label: "Delete column", disabled: !s.table },
          { value: "header" as const, label: "Header row on/off", disabled: !s.table },
          { value: "delTable" as const, label: "Delete table", disabled: !s.table },
        ]}
        trigger={<span className="tb-select">Table</span>}
        placement="down"
      />
    </div>
  );
}

function ShareDialog({ noteId, onClose }: { noteId: string; onClose: () => void }) {
  const [accounts, setAccounts] = useState<{ id: string; username: string }[]>();
  const [shares, setShares] = useState<Record<string, "none" | "view" | "edit">>({});
  const [error, setError] = useState("");
  useEffect(() => {
    Promise.all([api.accounts(), api.noteShares(noteId)])
      .then(([a, s]) => {
        setAccounts(a.accounts);
        setShares(Object.fromEntries(s.shares.map((x) => [x.accountId, x.canEdit ? "edit" : "view"])));
      })
      .catch((e: Error) => setError(e.message));
  }, [noteId]);
  const save = async () => {
    try {
      await api.setNoteShares(
        noteId,
        Object.entries(shares)
          .filter(([, v]) => v !== "none")
          .map(([accountId, v]) => ({ accountId, canEdit: v === "edit" })),
      );
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const LABEL = { none: "Not shared", view: "Can view", edit: "Can edit" };
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label="Share note" onClick={(e) => e.stopPropagation()}>
        <h2>Share note</h2>
        {accounts?.length === 0 && <p className="muted">There are no other accounts on this Athena server yet.</p>}
        <div className="share-list">
          {accounts?.map((a) => (
            <div key={a.id} className="share-row">
              <span className="session-avatar tiny">{a.username.slice(0, 1).toUpperCase()}</span>
              <span className="share-name">{a.username}</span>
              <Menu
                id={`share-${a.id}`}
                label={`Access for ${a.username}`}
                className="field-menu share-menu"
                value={shares[a.id] ?? "none"}
                onChange={(v) => setShares((s) => ({ ...s, [a.id]: v }))}
                options={(["none", "view", "edit"] as const).map((v) => ({ value: v, label: LABEL[v] }))}
                trigger={<span className="field-value">{LABEL[shares[a.id] ?? "none"]}</span>}
              />
            </div>
          ))}
        </div>
        {error && <p className="note error">{error}</p>}
        <div className="actions">
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={!accounts}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
