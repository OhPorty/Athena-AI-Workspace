// Athena's own pop-up menu. Native <select> menus open the operating system's
// picker (on Android, a full-screen system dialog); this one stays in the page,
// styled like the rest of Athena. The open list is drawn on the page itself, placed
// against the window, so no dialog or panel it opens from can cut it off.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Space kept between the list and the window's edge, and between the list and what opened it. */
const EDGE = 12;
const GAP = 8;

export interface MenuOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  disabled?: boolean;
}

export function Menu<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
  trigger,
  title,
  className = "",
  footer,
  placement = "auto",
}: {
  id: string;
  /** For screen readers: what is being chosen. */
  label: string;
  value: T | undefined;
  options: MenuOption<T>[];
  onChange: (v: T) => void;
  /** What the closed menu shows. */
  trigger: ReactNode;
  title?: string;
  className?: string;
  /** Extra content under the options (e.g. a custom value field). Gets a close function. */
  footer?: (close: () => void) => ReactNode;
  placement?: "auto" | "up" | "down";
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<CSSProperties>({});
  const wrap = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!wrap.current?.contains(t) && !pop.current?.contains(t)) setOpen(false);
    };
    addEventListener("pointerdown", onDown);
    return () => removeEventListener("pointerdown", onDown);
  }, [open]);

  // Where the list goes: below or above what opened it, whichever has the room (or as asked), no taller than that
  // room (it scrolls), and from the right half anchored to its right edge so it never runs off a phone screen. Again
  // whenever the window changes size or anything under it scrolls, so it stays with what opened it.
  useLayoutEffect(() => {
    if (!open) return;
    const placeIt = () => {
      if (!wrap.current) return;
      const r = wrap.current.getBoundingClientRect();
      const below = innerHeight - r.bottom - GAP - EDGE;
      const above = r.top - GAP - EDGE;
      const up = placement === "up" || (placement === "auto" && above > below);
      const style: CSSProperties = { position: "fixed", maxHeight: Math.max(120, up ? above : below) };
      if (up) style.bottom = innerHeight - r.top + GAP;
      else style.top = r.bottom + GAP;
      if (r.left > innerWidth / 2) style.right = Math.max(EDGE, innerWidth - r.right);
      else style.left = Math.max(EDGE, r.left);
      // A menu that stands in for a form field is as wide as the field.
      if (wrap.current.classList.contains("field-menu")) {
        style.width = Math.min(r.width, innerWidth - 2 * EDGE);
        style.maxWidth = "none";
      }
      setPlace(style);
    };
    placeIt();
    addEventListener("resize", placeIt);
    addEventListener("scroll", placeIt, true);
    return () => {
      removeEventListener("resize", placeIt);
      removeEventListener("scroll", placeIt, true);
    };
  }, [open, placement]);

  useEffect(() => {
    if (open) list.current?.querySelectorAll<HTMLElement>("[role=option]")[active]?.focus();
  }, [open, active]);

  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const openMenu = () => {
    const current = options.findIndex((o) => o.value === value);
    setActive(current >= 0 ? current : (enabled[0] ?? 0));
    setOpen(true);
  };
  const pick = (o: MenuOption<T>) => {
    if (o.disabled) return;
    onChange(o.value);
    setOpen(false);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const pos = enabled.indexOf(active);
      const next = enabled[(pos + (e.key === "ArrowDown" ? 1 : enabled.length - 1)) % enabled.length];
      if (next !== undefined) setActive(next);
    }
  };

  return (
    <div className={`menu ${className}`} ref={wrap} onKeyDown={onKey}>
      <button
        id={id}
        type="button"
        className="menu-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={title}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        {trigger}
      </button>
      {open &&
        // Keys pressed in the list reach the menu's own handler (React passes them up through the portal).
        createPortal(
          <div className="menu-pop" ref={pop} style={place}>
            <ul role="listbox" aria-label={label} ref={list}>
              {options.map((o, i) => (
                <li
                  key={o.value}
                  role="option"
                  tabIndex={-1}
                  aria-selected={o.value === value}
                  aria-disabled={o.disabled}
                  className={`${o.value === value ? "selected" : ""} ${i === active ? "active" : ""} ${o.disabled ? "disabled" : ""}`}
                  onClick={() => pick(o)}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), pick(o))}
                  onPointerEnter={() => !o.disabled && setActive(i)}
                >
                  <span className="menu-check">{o.value === value ? "✓" : ""}</span>
                  <span className="menu-label">
                    {o.label}
                    {o.hint && <span className="menu-hint">{o.hint}</span>}
                  </span>
                </li>
              ))}
            </ul>
            {footer?.(() => setOpen(false))}
          </div>,
          document.body,
        )}
    </div>
  );
}
