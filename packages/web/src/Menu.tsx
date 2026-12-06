// Athena's own pop-up menu. Native <select> menus open the operating system's
// picker (on Android, a full-screen system dialog); this one stays in the page,
// styled like the rest of Athena.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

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
  const [up, setUp] = useState(placement === "up");
  const [alignEnd, setAlignEnd] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    addEventListener("pointerdown", onDown);
    return () => removeEventListener("pointerdown", onDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || placement !== "auto" || !wrap.current) return;
    const r = wrap.current.getBoundingClientRect();
    setUp(r.top > innerHeight - r.bottom);
  }, [open, placement]);
  // Menus opened from the right half anchor to their right edge, so they never run off a phone screen.
  useLayoutEffect(() => {
    if (open && wrap.current) setAlignEnd(wrap.current.getBoundingClientRect().left > innerWidth / 2);
  }, [open]);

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
      {open && (
        <div className={`menu-pop ${up ? "up" : "down"} ${alignEnd ? "end" : ""}`}>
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
        </div>
      )}
    </div>
  );
}
