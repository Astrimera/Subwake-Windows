import type React from "react";

export function handleRadioKeyDown<T extends string | number>(
  e: React.KeyboardEvent<HTMLButtonElement>,
  options: ReadonlyArray<{ value: T }>,
  currentIndex: number,
  onSelect: (value: T) => void
) {
  if (
    e.key !== "ArrowLeft" &&
    e.key !== "ArrowRight" &&
    e.key !== "ArrowUp" &&
    e.key !== "ArrowDown" &&
    e.key !== "Home" &&
    e.key !== "End"
  ) {
    return;
  }
  e.preventDefault();
  const count = options.length;
  let nextIdx = currentIndex;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (currentIndex + 1) % count;
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (currentIndex - 1 + count) % count;
  else if (e.key === "Home") nextIdx = 0;
  else if (e.key === "End") nextIdx = count - 1;
  const target = options[nextIdx];
  if (target) {
    onSelect(target.value);
    const parent = e.currentTarget.parentElement;
    const buttons = parent?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons?.[nextIdx]?.focus();
  }
}
