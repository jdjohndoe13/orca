import type { KeyboardEvent } from 'react'
import { isImeCompositionKeyDown } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { isCommandInputCaretKey } from '@/lib/keyboard/command-input-caret-keys'
import { clampWorktreeParentPickerIndex } from './worktree-parent-picker-filtering'

export type AnchorRect = Pick<DOMRect, 'height' | 'left' | 'top' | 'width'>

export function getAnchorRect(anchorElement: HTMLElement | null): AnchorRect | null {
  return anchorElement?.getBoundingClientRect() ?? null
}

const FOCUSABLE_ANCHOR_SELECTOR =
  'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])'

// Option-row anchors cannot take focus; restore it to their enclosing sidebar listbox.
export function getWorktreeParentPickerFocusRestoreTarget(
  anchorElement: HTMLElement | null
): HTMLElement | null {
  if (!anchorElement?.isConnected) {
    return null
  }
  return anchorElement.closest<HTMLElement>(FOCUSABLE_ANCHOR_SELECTOR)
}

export type WorktreeParentPickerKeyboardArgs<Candidate> = {
  event: KeyboardEvent<HTMLInputElement>
  candidates: readonly Candidate[]
  activeIndex: number
  moveHighlight: (index: number) => void
  selectParent: (candidate: Candidate) => void
}

export function handleWorktreeParentPickerKeyDown<Candidate>({
  event,
  candidates,
  activeIndex,
  moveHighlight,
  selectParent
}: WorktreeParentPickerKeyboardArgs<Candidate>): void {
  if (isImeCompositionKeyDown(event) || candidates.length === 0 || isCommandInputCaretKey(event)) {
    return
  }
  const navigate = (nextIndex: number): void => {
    event.preventDefault()
    event.stopPropagation()
    moveHighlight(clampWorktreeParentPickerIndex(nextIndex, candidates.length))
  }
  if (event.key === 'ArrowDown') {
    navigate(activeIndex + 1)
  } else if (event.key === 'ArrowUp') {
    navigate(activeIndex - 1)
  } else if (event.key === 'Home') {
    navigate(0)
  } else if (event.key === 'End') {
    navigate(candidates.length - 1)
  } else if (event.key === 'Enter') {
    const candidate = candidates[activeIndex]
    if (candidate) {
      event.preventDefault()
      event.stopPropagation()
      selectParent(candidate)
    }
  }
}
