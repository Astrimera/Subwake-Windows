import { useRoomDisclosure } from "../lib/useRoomDisclosure";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/format";
import { IconCheck, IconChevronDown } from "./Icons";

export interface CustomSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface CustomSelectProps {
  id?: string;
  value: string;
  options: ReadonlyArray<CustomSelectOption>;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  menuClassName?: string;
  ariaLabel?: string;
  ariaDescribedBy?: string;
  popoverOwner?: string;
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: "down" | "up";
}

export function CustomSelect({
  id,
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
  className,
  menuClassName,
  ariaLabel,
  ariaDescribedBy,
  popoverOwner,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const { shown, closingProps } = useRoomDisclosure(open ? true : null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value]
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;
  const displayLabel = selectedOption?.label ?? placeholder ?? value;

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 6;
    const margin = 10;
    const width = Math.min(Math.max(rect.width, 160), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const estimatedHeight = Math.min(300, Math.max(44, options.length * 36 + 12));
    const openUp = spaceBelow < Math.min(estimatedHeight, 180) && spaceAbove > spaceBelow;

    if (openUp) {
      setCoords({
        bottom: vh - rect.top + gap,
        left,
        width,
        maxHeight: Math.max(120, Math.min(300, spaceAbove)),
        placement: "up",
      });
    } else {
      setCoords({
        top: rect.bottom + gap,
        left,
        width,
        maxHeight: Math.max(120, Math.min(300, spaceBelow)),
        placement: "down",
      });
    }
  }, [options.length]);

  useLayoutEffect(() => {
    if (!open) {
      if (!shown) setCoords(null);
      return;
    }
    updatePosition();
  }, [open, shown, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const initial =
      selectedIndex >= 0 && !options[selectedIndex]?.disabled
        ? selectedIndex
        : options.findIndex((o) => !o.disabled);
    setActiveIndex(initial);
  }, [open, options, selectedIndex]);

  useEffect(() => {
    if (!open || activeIndex < 0 || !menuRef.current) return;
    const el = menuRef.current.querySelector<HTMLElement>(
      `[data-option-index="${activeIndex}"]`
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        (triggerRef.current && target && triggerRef.current.contains(target)) ||
        (menuRef.current && target && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleResize = () => setOpen(false);
    const handleBlur = () => setOpen(false);

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, [open]);

  const moveHighlight = useCallback(
    (delta: number) => {
      if (options.length === 0) return;
      let idx = activeIndex;
      for (let step = 0; step < options.length; step += 1) {
        idx = (idx + delta + options.length) % options.length;
        if (!options[idx]?.disabled) {
          setActiveIndex(idx);
          return;
        }
      }
    },
    [activeIndex, options]
  );

  const commitOption = useCallback(
    (opt: CustomSelectOption) => {
      if (opt.disabled) return;
      if (opt.value !== value) {
        onChange(opt.value);
      }
      setOpen(false);
      triggerRef.current?.focus();
    },
    [onChange, value]
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveHighlight(1);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        moveHighlight(-1);
      }
    } else if (event.key === "Home" && open) {
      event.preventDefault();
      const first = options.findIndex((o) => !o.disabled);
      if (first >= 0) setActiveIndex(first);
    } else if (event.key === "End" && open) {
      event.preventDefault();
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (!options[i]?.disabled) {
          setActiveIndex(i);
          break;
        }
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (activeIndex >= 0 && options[activeIndex]) {
        commitOption(options[activeIndex]);
      }
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === "Tab" && open) {
      setOpen(false);
    }
  };

  const menuNode =
    shown && coords && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            {...closingProps}
            role="listbox"
            aria-label={ariaLabel}
            data-cy-popover={popoverOwner}
            data-placement={coords.placement}
            className={cn("cy-select-menu", menuClassName)}
            style={{
              position: "fixed",
              top: coords.top,
              bottom: coords.bottom,
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
            }}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === activeIndex;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  data-option-index={idx}
                  className={cn(
                    "cy-select-option",
                    isSelected && "is-selected",
                    isHighlighted && "is-highlighted",
                    opt.disabled && "is-disabled"
                  )}
                  onMouseEnter={() => {
                    if (!opt.disabled) setActiveIndex(idx);
                  }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                  }}
                  onClick={() => commitOption(opt)}
                >
                  <span className="cy-select-option-body">
                    <span className="cy-select-option-label">{opt.label}</span>
                    {opt.description ? (
                      <span className="cy-select-option-desc">{opt.description}</span>
                    ) : null}
                  </span>
                  {isSelected ? (
                    <IconCheck size={13} className="cy-select-option-check" />
                  ) : null}
                </button>
              );
            })}
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        disabled={disabled}
        className={cn("cy-select-trigger", open && "is-open", className)}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        onKeyDown={handleKeyDown}
      >
        <span className={cn("cy-select-trigger-value", !selectedOption && "is-placeholder")}>
          {displayLabel}
        </span>
        <IconChevronDown size={13} className="cy-select-trigger-caret" />
      </button>
      {menuNode}
    </>
  );
}
