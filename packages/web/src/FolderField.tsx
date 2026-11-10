// Choosing a project folder: recent ones as chips, or browse this computer's folders.

import { useEffect, useState } from "react";
import { api, type ApiError, type Folder } from "./api.ts";
import { base, hueFor, initials } from "./util.ts";

export function FolderField({ recent, value, onChange, onError }: { recent: string[]; value: string; onChange: (path: string) => void; onError: (message: string) => void }) {
  const [folder, setFolder] = useState<Folder>();
  const browse = (p?: string) =>
    api
      .folders(p)
      .then((f) => {
        setFolder(f);
        onChange(f.path);
      })
      .catch((e: ApiError) => onError(e.message));

  useEffect(() => {
    if (!recent.length && !value) void browse();
  }, []);

  return (
    <>
      {recent.length > 0 && (
        <div className="field">
          <span className="label">Recent folders</span>
          <div className="recent">
            {recent.map((r) => (
              <button key={r} type="button" className={r === value ? "on" : ""} onClick={() => (onChange(r), setFolder(undefined))} title={r}>
                <span className="session-avatar tiny" style={{ background: hueFor(r) }}>
                  {initials(r)}
                </span>
                {base(r)}
              </button>
            ))}
            <button type="button" onClick={() => browse(value || undefined)}>
              Browse…
            </button>
          </div>
        </div>
      )}
      <div className="field">
        <span className="label">Folder</span>
        <div className="folder-path">{value || "Choose a folder"}</div>
      </div>
      {folder && (
        <div className="folder-list">
          {folder.parent && (
            <button type="button" onClick={() => browse(folder.parent!)}>
              ↑ Up
            </button>
          )}
          {folder.dirs.map((d) => (
            <button type="button" key={d.path} onClick={() => browse(d.path)}>
              {d.name}
            </button>
          ))}
          {folder.dirs.length === 0 && <div className="muted pad">No folders inside.</div>}
        </div>
      )}
    </>
  );
}
