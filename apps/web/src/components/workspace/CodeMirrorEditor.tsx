import { api, looksLikeBibtex, parseBibtex } from "@freeleaf/shared";
import type { BibEntry } from "@freeleaf/shared";
import { autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { Check, MessageSquarePlus, X } from "lucide-react";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, StreamLanguage } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers, tooltips } from "@codemirror/view";
import { yCollab, ySyncFacet } from "y-codemirror.next";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";

import { useAuth } from "../../lib/auth";
import { useBibliography } from "../../lib/bibliography";
import { useWorkspace } from "../../lib/workspace";
import { Spinner } from "../ui/Spinner";
import { useToast } from "../ui/Toast";
import { acronymCompletionSource, extractAcronyms, hasAcronymBlock, sanitizeAcronymKey } from "./acronymCompletion";
import { citeCompletionSource, findEnclosingCiteKeysArg } from "./citeCompletion";
import { envCompletionSource } from "./envCompletion";
import {
  includegraphicsFileCompletionSource,
  includegraphicsOptionsCompletionSource,
} from "./includegraphicsCompletion";
import { latexSyntaxHighlighting } from "./latexHighlight";
import { packageCompletionSource } from "./packageCompletion";
import { extractLabels, findLabelOccurrences, refCompletionSource } from "./refCompletion";
import { PACKAGE_LINE_RE } from "./packageCompletion";
import type { DuplicateChoice } from "./DuplicateDialog";
import { DuplicateDialog } from "./DuplicateDialog";
import { isBraceBalanced } from "./braceBalance";
import { lintLatex } from "./polishingLint";
import type { LintFinding } from "./polishingLint";
import { escapeLatexText, findTabularEnvironments, serializeTabular } from "./tableDesigner";
import type { TabularMatch } from "./tableDesigner";
import { looksLikeHtmlTable, parseHtmlTableToGridModel } from "./tablePaste";
import { tableDesignerGutter } from "./tableDesignerGutter";
import { packageDocsGutter } from "./packageDocsGutter";
import {
  computePolishingLintDecorations,
  polishingLintField,
  setPolishingLintDecorations,
} from "./polishingLintExtension";
import { spellcheckExclusion } from "./spellcheckExclusion";
import {
  acceptAllSuggestions,
  acceptSuggestionAt,
  CLEAR_SUGGESTION_ATTRS,
  colorForUserId,
  computeSuggestionSpans,
  ensureSuggestionTag,
  rejectAllSuggestions,
  rejectSuggestionAt,
} from "./suggestions";
import type { SuggestionKind, SuggestionSpan } from "./suggestions";
import { isSuggestableEdit, planSuggestionRewrite } from "./suggestionRewrite";
import {
  computeSuggestionDecorations,
  setSuggestionDecorations,
  suggestionDecorationsField,
  suggestionHoverTooltip,
} from "./suggestionsExtension";
import {
  commentAnchorsField,
  computeCommentAnchorDecorations,
  findCommentAnchorAt,
  setCommentAnchorDecorations,
} from "./commentAnchorsExtension";
import type { CommentAnchor } from "./commentAnchorsExtension";
import {
  computeRevisionDiffDecorations,
  revisionDiffField,
  setRevisionDiffDecorations,
} from "./revisionDiffExtension";
import styles from "./CodeMirrorEditor.module.css";

type ConnectionStatus = "connecting" | "live" | "disconnected";

interface PresenceUser {
  clientId: number;
  name: string;
  color: string;
}

/** Shared host for `tooltips({ parent: ... })` below — a single, lazily
 * created, zero-size element pinned to the viewport via `position: fixed`,
 * reused across every editor instance rather than handing CodeMirror
 * `document.body` directly. CodeMirror's tooltip container inherits the
 * view's *entire* theme class list (so tooltip content picks up the right
 * fonts/colors) — including our own `theme`'s `"&": { height: "100%" }`
 * rule below, meant only for the real `.cm-editor` root. Attached straight
 * to `document.body`, that rule resolved to 100% of the *page's* height,
 * silently doubling the whole document's scroll height on every load (a
 * real, reproduced bug, not a hypothetical). `width/height: 0` here makes
 * that inherited `height: 100%` resolve to 0 instead — harmless, since
 * `overflow: visible` still lets each tooltip's own absolutely-positioned
 * content render whereever CodeMirror places it, same as before. */
function getTooltipParent(): HTMLElement {
  const existing = document.getElementById("cm-tooltip-host");
  if (existing) return existing;
  const el = document.createElement("div");
  el.id = "cm-tooltip-host";
  el.style.cssText = "position: fixed; inset: 0 auto auto 0; width: 0; height: 0; overflow: visible;";
  document.body.appendChild(el);
  return el;
}

const theme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13.5px",
    backgroundColor: "var(--bg-surface)",
    color: "var(--text-primary)",
  },
  ".cm-content": {
    fontFamily: "var(--font-mono)",
    caretColor: "var(--accent)",
    padding: "12px 0",
  },
  ".cm-gutters": {
    backgroundColor: "var(--bg-surface)",
    color: "var(--text-tertiary)",
    border: "none",
  },
  ".cm-activeLine": { backgroundColor: "var(--bg-hover)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--bg-hover)" },
  "&.cm-focused .cm-cursor": { borderLeftColor: "var(--accent)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "var(--accent-soft-border) !important",
  },
  ".cm-scroller": { overflow: "auto" },
  ".cm-suggestionTooltip": {
    position: "relative",
    backgroundColor: "var(--bg-surface-raised)",
    border: "1px solid var(--border-default)",
    borderRadius: "8px",
    boxShadow: "var(--shadow-lg)",
    padding: "9px 11px",
    fontFamily: "var(--font-sans)",
    fontSize: "12px",
    minWidth: "180px",
    maxWidth: "280px",
  },
  // A small downward-pointing caret so the tooltip visually connects to the
  // marked text it's describing (the tooltip itself always renders above it).
  ".cm-suggestionTooltip::after": {
    content: "''",
    position: "absolute",
    left: "16px",
    bottom: "-5px",
    width: "9px",
    height: "9px",
    backgroundColor: "var(--bg-surface-raised)",
    borderRight: "1px solid var(--border-default)",
    borderBottom: "1px solid var(--border-default)",
    transform: "rotate(45deg)",
  },
  ".cm-suggestionTooltipKind": {
    fontSize: "10.5px",
    fontWeight: 650,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: "var(--text-tertiary)",
  },
  ".cm-suggestionTooltipAuthor": {
    display: "flex",
    alignItems: "center",
    gap: "5px",
    marginTop: "3px",
    color: "var(--text-primary)",
    whiteSpace: "nowrap",
  },
  ".cm-suggestionTooltipDot": {
    display: "inline-block",
    width: "7px",
    height: "7px",
    borderRadius: "50%",
    flexShrink: "0",
  },
  ".cm-suggestionTooltipActions": {
    display: "flex",
    gap: "6px",
    marginTop: "8px",
  },
  ".cm-suggestionTooltipAccept, .cm-suggestionTooltipReject": {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    fontSize: "11.5px",
    fontWeight: 650,
    padding: "4px 10px",
    borderRadius: "999px",
    border: "1px solid transparent",
    cursor: "pointer",
    transition: "filter 100ms var(--ease, ease)",
  },
  ".cm-suggestionTooltipAccept:hover, .cm-suggestionTooltipReject:hover": {
    filter: "brightness(1.08)",
  },
  ".cm-suggestionTooltipAccept": {
    color: "#fff",
    backgroundColor: "#16a34a",
  },
  ".cm-suggestionTooltipReject": {
    color: "var(--text-primary)",
    backgroundColor: "transparent",
    borderColor: "color-mix(in srgb, #dc2626 55%, var(--border-default))",
  },
  ".cm-lintFinding": {
    textDecoration: "underline wavy",
    textDecorationColor: "#f59e0b",
    textUnderlineOffset: "3px",
  },
  ".cm-matchingBracket": {
    backgroundColor: "var(--accent-soft)",
    color: "var(--accent)",
    fontWeight: "700",
  },
  // A brace with no match at all — same visual language TextField.module.css
  // uses for an invalid field, so an unbalanced brace reads as an error.
  ".cm-nonmatchingBracket": {
    backgroundColor: "var(--danger-50)",
    color: "var(--danger-600)",
    fontWeight: "700",
  },
  ".cm-commentAnchor": {
    backgroundColor: "color-mix(in srgb, #eab308 25%, transparent)",
  },
  // Deliberately no background: a resolved comment's marked text keeps its
  // decoration (for live position tracking — see computeCommentAnchorDecorations's
  // doc comment) but shouldn't stay visually highlighted.
  ".cm-commentAnchorResolved": {},
  // Revision-diff linking (revisionDiffExtension.ts) — fixed amber/red,
  // distinct from suggestion marks' per-author hues, so the two independent
  // systems never look ambiguous when they overlap. Insert used to be green,
  // which read identically to the editor's own text-selection highlight
  // (--accent-soft-border, drawn from the same green --accent palette) —
  // switched to amber so a revision insertion stays visually distinct from
  // "this text is just selected". Amber-600 (#d97706), not the lighter
  // #eab308/#f59e0b already used by cm-commentAnchor/cm-searchMatch/
  // cm-lintFinding, so an added-text region doesn't read as one of those too.
  ".cm-revisionInsert": {
    backgroundColor: "color-mix(in srgb, #d97706 20%, transparent)",
    textDecoration: "underline",
    textDecorationColor: "#d97706",
  },
  ".cm-revisionDelete": {
    backgroundColor: "color-mix(in srgb, #ef4444 18%, transparent)",
    textDecoration: "line-through",
    textDecorationColor: "#ef4444",
    opacity: 0.75,
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, #eab308 30%, transparent)",
  },
  ".cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, #f59e0b 55%, transparent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--bg-surface)",
    color: "var(--text-primary)",
  },
  ".cm-panel.cm-search": {
    padding: "6px 8px",
    borderTop: "1px solid var(--border-default)",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  },
  ".cm-panel.cm-search label": {
    fontSize: "12px",
    color: "var(--text-secondary)",
  },
  ".cm-textfield": {
    background: "var(--bg-inset)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "4px",
    padding: "3px 6px",
    fontSize: "13px",
  },
  ".cm-button": {
    background: "var(--bg-inset)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "4px",
    padding: "3px 8px",
    fontSize: "12px",
    cursor: "pointer",
  },
  ".cm-button:hover": {
    borderColor: "var(--accent)",
  },
  // CodeMirror's own autocomplete popup ships unthemed (dark-on-light)
  // defaults — in dark mode that left every non-selected row's text the
  // same near-white as the popup's own background, effectively invisible.
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor: "var(--bg-surface-raised)",
    border: "1px solid var(--border-default)",
    borderRadius: "6px",
    boxShadow: "var(--shadow-lg)",
  },
  ".cm-tooltip-autocomplete ul li": {
    color: "var(--text-primary) !important",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--accent-soft) !important",
    color: "var(--text-primary) !important",
  },
  ".cm-completionLabel": { color: "inherit" },
  ".cm-completionDetail": {
    color: "var(--text-tertiary)",
    fontStyle: "normal",
  },
  ".cm-completionMatchedText": {
    color: "var(--accent)",
    textDecoration: "none",
    fontWeight: 650,
  },
});

export interface JumpTarget {
  line: number;
  token: number;
}

export interface CodeMirrorEditorHandle {
  /** Opens CodeMirror's built-in find/replace panel (Plan.md §9 Phase 11) —
   * exposed imperatively so a toolbar button outside the editor can trigger
   * it, same pattern as `CompilePaneHandle`. */
  openSearch: () => void;
  /** Bulk-resolves every pending suggestion currently in the document (the
   * Reviewing-mode toolbar's "Accept all"/"Reject all" buttons) — see
   * suggestions.ts. */
  acceptAllSuggestions: () => void;
  rejectAllSuggestions: () => void;
  /** Selects `[from, to)` and centers it in the viewport — drives the
   * Reviewing-mode "N of M" suggestion browser's Prev/Next buttons. */
  scrollToSuggestion: (from: number, to: number) => void;
  /** Resolves exactly one suggestion by position — the browser's
   * Accept/Reject buttons acting on whichever one is currently focused
   * (re-reads the live span at that position, same no-op-if-stale
   * discipline as the hover tooltip's own Accept/Reject). */
  acceptSuggestionAt: (from: number, to: number, kind: SuggestionKind) => void;
  rejectSuggestionAt: (from: number, to: number, kind: SuggestionKind) => void;
  /** Fix-it assistant (fixItRules.ts) — each of these re-derives its target
   * position fresh from the *live* document at call time (same discipline
   * as the Table Designer's save: never trust a possibly-stale snapshot of
   * the text for where to edit), so a concurrent edit elsewhere can't cause
   * a wrong-position write. All three dispatch as normal tagged
   * `userEvent: "input"` edits, so they still become suggestions while
   * Reviewing, same as every other programmatic edit in this app. */
  /** Inserts `\usepackage{pkg}` after the last existing `\usepackage`/
   * `\RequirePackage` line, or after `\documentclass{...}` if there is
   * none, or at the very top as a last resort. Always succeeds. */
  applyAddPackage: (pkg: string) => boolean;
  /** Replaces the first literal occurrence of `oldFilename` with
   * `newFilename`. False if `oldFilename` no longer appears anywhere. */
  applyMissingFileFix: (oldFilename: string, newFilename: string) => boolean;
  /** Re-scans the live document for `\label{key}` occurrences (same order
   * `findLabelOccurrences` used to build the picker list) and replaces the
   * `occurrenceIndex`-th one's *entire* `\label{key}` text with
   * `replacement` (`""` to delete it outright, `\label{newKey}` to
   * rename). False if that occurrence no longer exists. */
  applyLabelFix: (key: string, occurrenceIndex: number, replacement: string) => boolean;
  /** Escapes the first unescaped `&` on the given 1-indexed line (i.e. not
   * already preceded by `\`) by inserting a `\` before it. False if the
   * line has no unescaped `&` left (already fixed, or the line shifted). */
  applyEscapeAmpersand: (lineNumber: number) => boolean;
  /** Acronym autocomplete's "+ New acronym…" entry (acronymCompletion.ts):
   * inserts `\acro{key}[short]{long}` into the existing `\begin{acronym}`
   * block (creating `\usepackage{acronym}` and the block itself, right after
   * `\begin{document}`, if neither exists yet), then drops the finished
   * `\ac{key}` into the exact `[from, to)` range the completion was
   * triggered from. False if that range no longer looks like what was typed
   * (e.g. a concurrent edit moved it). */
  applyNewAcronymEntry: (payload: { from: number; to: number; key: string; short: string | null; long: string }) => boolean;
}

interface CodeMirrorEditorProps {
  projectId: string;
  fileId: string;
  readOnly: boolean;
  onContentChanged?: () => void;
  onCompileShortcut?: () => void;
  onJumpToPdf?: (line: number) => void;
  onActivity?: () => void;
  onKeystroke?: () => void;
  onCursorLineChange?: (line: number) => void;
  jumpTarget?: JumpTarget;
  /** Reviewing mode / reviewer role (Plan.md §9 Phase 8 extension): while
   * true, local text edits are intercepted and turned into tracked
   * suggestions (author-colored, accept/reject-able) instead of direct
   * writes — see suggestionRewrite.ts/suggestions.ts. Suggestions already in
   * the document are always shown/decorated regardless of this flag; it
   * only controls whether *new* edits become suggestions. */
  suggestMode?: boolean;
  /** Whether hovering a suggestion shows Accept/Reject buttons (owner/editor
   * — decides what to do with a suggestion) or just author/time info
   * (reviewer — proposes changes but doesn't resolve them). */
  canModerateSuggestions?: boolean;
  /** Fires with the current count of pending suggestions in the document
   * whenever it changes — drives the Reviewing-mode toolbar's "N pending
   * suggestions" label and enables/disables its Accept/Reject-all buttons. */
  onSuggestionCountChange?: (count: number) => void;
  /** Fires with the full current suggestion span list alongside the count
   * above — drives the Reviewing-mode suggestion browser's Prev/Next (needs
   * each span's position/kind to jump to and act on, not just how many). */
  onSuggestionSpansChange?: (spans: SuggestionSpan[]) => void;
  /** Polishing mode's static lint checks (Plan.md §9 Phase 8) — see
   * polishingLint.ts. */
  polishingEnabled?: boolean;
  onLintFindings?: (findings: LintFinding[]) => void;
  /** Table Designer (Plan.md §9 Phase 10) — called when the user clicks the
   * gutter icon on a `\begin{tabular}`-family line. `applyEdit` re-checks
   * the target range still matches what was parsed before writing, so a
   * concurrent edit elsewhere in the file can't cause it to clobber the
   * wrong content — it returns false (and does nothing) if the range has
   * changed since the designer was opened. */
  onOpenTableDesigner?: (match: TabularMatch, applyEdit: (newText: string) => boolean) => void;
  /** Called when the user clicks the gutter book icon on a `\usepackage`/
   * `\RequirePackage` line, with the resolved package name. */
  onOpenPackageDoc?: (packageName: string) => void;
  /** Marked-text ranges to highlight for existing comments (Plan.md §9
   * Phase 8 extension). */
  commentAnchors?: CommentAnchor[];
  /** Called when the user right-clicks a non-empty selection and picks "Add
   * comment" from the popup menu — `from`/`to` are document character
   * offsets, `line` the 1-based line the selection starts on. */
  onAddComment?: (anchor: { from: number; to: number; text: string; line: number }) => void;
  /** Called when the user plain-clicks (no modifier) inside a comment's
   * highlighted marked-text range — doesn't intercept the click, so the
   * cursor still lands there normally; just also reports which comment it
   * was so the caller can scroll it into view in the Comments pane. */
  onCommentAnchorClick?: (commentId: string) => void;
  /** Fires with the file's full current text shortly after it changes
   * (debounced) and once right after the initial Yjs sync — the sidebar's
   * Outline/Figures & Tables tabs (Plan.md §9 Phase 11) scan this rather
   * than reaching into the editor's own Yjs document. */
  onDocTextChange?: (text: string) => void;
  /** Revision-diff linking (files_api.py's ProjectFile.diff_baseline) —
   * raw text content of the linked "previous copy" file to permanently
   * diff the live document against (revisionDiffExtension.ts). Null means
   * no baseline linked; decorations are cleared. */
  revisionBaseline?: string | null;
  /** Acronym autocomplete's "+ New acronym…" entry (acronymCompletion.ts):
   * fires with the range the `\ac{...` completion was triggered from, plus
   * whether a `\begin{acronym}` block already exists and the keys already
   * defined in it, so the caller's dialog can prefill/validate before
   * confirming via `applyNewAcronymEntry`. */
  onRequestNewAcronym?: (payload: {
    prefillKey: string;
    from: number;
    to: number;
    hasBlock: boolean;
    existingKeys: string[];
  }) => void;
}

export const CodeMirrorEditor = forwardRef<CodeMirrorEditorHandle, CodeMirrorEditorProps>(function CodeMirrorEditor(
  {
    projectId,
    fileId,
    readOnly,
    onContentChanged,
    onCompileShortcut,
    onJumpToPdf,
    jumpTarget,
    onActivity,
    onKeystroke,
    onCursorLineChange,
    suggestMode,
    canModerateSuggestions,
    onSuggestionCountChange,
    onSuggestionSpansChange,
    polishingEnabled,
    onLintFindings,
    onOpenTableDesigner,
    onOpenPackageDoc,
    commentAnchors,
    onAddComment,
    onCommentAnchorClick,
    onDocTextChange,
    revisionBaseline,
    onRequestNewAcronym,
  },
  ref,
) {
  const { user } = useAuth();
  const { entries, addEntries, findNearDuplicate, findByKey, waitForSync } = useBibliography();
  const { files } = useWorkspace();
  const { show } = useToast();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const providerRef = useRef<WebsocketProvider | null>(null);
  const userRef = useRef(user);
  userRef.current = user;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  // Stable across reconnects (a Compartment is just a slot key, not state
  // itself) — lets the read-only toggle below reconfigure the existing
  // EditorState in place instead of needing a fresh one.
  const readOnlyCompartment = useRef(new Compartment()).current;
  // Drives the pointer-cursor affordance while Ctrl/Cmd is held (see
  // CodeMirrorEditor.module.css's .modifierHeld) — hints that clicking jumps
  // to the PDF (SyncTeX forward search), since otherwise there's no visual
  // indication the shortcut exists. Reset on window blur too, so alt-tabbing
  // away mid-hold doesn't leave the cursor stuck looking clickable after the
  // key is physically released elsewhere.
  const [modifierHeld, setModifierHeld] = useState(false);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") setModifierHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") setModifierHeld(false);
    };
    const onBlur = () => setModifierHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  useImperativeHandle(ref, () => ({
    openSearch: () => {
      if (viewRef.current) openSearchPanel(viewRef.current);
    },
    acceptAllSuggestions: () => {
      if (ytextRef.current) acceptAllSuggestions(ytextRef.current, suggestionSpansRef.current);
    },
    rejectAllSuggestions: () => {
      if (ytextRef.current) rejectAllSuggestions(ytextRef.current, suggestionSpansRef.current);
    },
    scrollToSuggestion: (from: number, to: number) => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        selection: { anchor: from, head: to },
        effects: EditorView.scrollIntoView(from, { y: "center" }),
      });
      view.focus();
    },
    acceptSuggestionAt: (from: number, to: number, kind: SuggestionKind) => {
      if (ytextRef.current) acceptSuggestionAt(ytextRef.current, from, to, kind);
    },
    rejectSuggestionAt: (from: number, to: number, kind: SuggestionKind) => {
      if (ytextRef.current) rejectSuggestionAt(ytextRef.current, from, to, kind);
    },
    applyAddPackage: (pkg: string) => {
      const view = viewRef.current;
      if (!view) return false;
      const lines = view.state.doc.toString().split("\n");
      let anchorLine = -1; // 1-indexed CodeMirror line number to insert after
      for (let i = 0; i < lines.length; i++) {
        if (PACKAGE_LINE_RE.test(lines[i])) anchorLine = i + 1;
      }
      if (anchorLine === -1) {
        for (let i = 0; i < lines.length; i++) {
          if (/\\documentclass(\[[^[\]]*\])?\{[^{}]*\}/.test(lines[i])) {
            anchorLine = i + 1;
            break;
          }
        }
      }
      // `acronym`'s default behavior prints every `\acro`-defined entry as a
      // list right where `\begin{acronym}` sits — surprising for a package
      // added just to make `\ac{}` work, so default to suppressing it.
      const insertText = pkg === "acronym" ? "\\usepackage[nolist]{acronym}" : `\\usepackage{${pkg}}`;
      if (anchorLine === -1) {
        view.dispatch({ changes: { from: 0, to: 0, insert: `${insertText}\n` }, userEvent: "input" });
      } else {
        const pos = view.state.doc.line(anchorLine).to;
        view.dispatch({ changes: { from: pos, to: pos, insert: `\n${insertText}` }, userEvent: "input" });
      }
      return true;
    },
    applyMissingFileFix: (oldFilename: string, newFilename: string) => {
      const view = viewRef.current;
      if (!view) return false;
      const text = view.state.doc.toString();
      const idx = text.indexOf(oldFilename);
      if (idx === -1) return false;
      view.dispatch({
        changes: { from: idx, to: idx + oldFilename.length, insert: newFilename },
        userEvent: "input",
      });
      return true;
    },
    applyLabelFix: (key: string, occurrenceIndex: number, replacement: string) => {
      const view = viewRef.current;
      if (!view) return false;
      const occurrences = findLabelOccurrences(view.state.doc.toString(), key);
      const target = occurrences[occurrenceIndex];
      if (!target) return false;
      view.dispatch({ changes: { from: target.from, to: target.to, insert: replacement }, userEvent: "input" });
      return true;
    },
    applyEscapeAmpersand: (lineNumber: number) => {
      const view = viewRef.current;
      if (!view || lineNumber < 1 || lineNumber > view.state.doc.lines) return false;
      const line = view.state.doc.line(lineNumber);
      const idx = [...line.text].findIndex((ch, i) => ch === "&" && line.text[i - 1] !== "\\");
      if (idx === -1) return false;
      const pos = line.from + idx;
      view.dispatch({ changes: { from: pos, to: pos, insert: "\\" }, userEvent: "input" });
      return true;
    },
    applyNewAcronymEntry: ({ from, to, key, short, long }) => {
      const view = viewRef.current;
      if (!view) return false;
      const doc = view.state.doc;
      if (from < 0 || to > doc.length || from > to) return false;

      const text = doc.toString();
      // The `acronym` package's key becomes part of a `\csname...\endcsname`
      // macro name — a pure-expansion context that escaped-symbol commands
      // like `\&` don't survive — so it must be plain alphanumerics.
      // Anything the user typed that doesn't survive that (e.g. "H&E")
      // becomes the bracketed *display* form instead, which has no such
      // restriction. Dedupe against existing keys the same sanitized way.
      let sanitizedKey = sanitizeAcronymKey(key);
      const existingSanitizedKeys = extractAcronyms(text).map((a) => a.key);
      if (existingSanitizedKeys.includes(sanitizedKey)) {
        let n = 2;
        while (existingSanitizedKeys.includes(`${sanitizedKey}${n}`)) n++;
        sanitizedKey = `${sanitizedKey}${n}`;
      }
      const escLong = escapeLatexText(long);
      const displayText = escapeLatexText(short || key);
      const acroLine =
        displayText !== sanitizedKey
          ? `\\acro{${sanitizedKey}}[${displayText}]{${escLong}}`
          : `\\acro{${sanitizedKey}}{${escLong}}`;
      const changes: { from: number; to: number; insert: string }[] = [];

      const endMatch = /\\end\{acronym\}/.exec(text);
      if (endMatch) {
        const line = doc.lineAt(endMatch.index);
        // Match the indent of the line right above `\end{acronym}` (the
        // last existing `\acro{...}` entry, if any) rather than `\end`'s own
        // indent — `\end{acronym}` itself sits at column 0, so copying it
        // would leave every entry after the first one un-indented.
        const prevLine = line.number > 1 ? doc.line(line.number - 1) : null;
        const indentMatch = prevLine ? /^[ \t]*/.exec(prevLine.text) : null;
        const indent = indentMatch && indentMatch[0] ? indentMatch[0] : "\t";
        changes.push({ from: line.from, to: line.from, insert: `${indent}${acroLine}\n` });
      } else {
        if (!/\\usepackage(\[[^[\]]*\])?\{acronym\}/.test(text)) {
          const lines = text.split("\n");
          let anchorLine = -1;
          for (let i = 0; i < lines.length; i++) if (PACKAGE_LINE_RE.test(lines[i])) anchorLine = i + 1;
          if (anchorLine === -1) {
            for (let i = 0; i < lines.length; i++) {
              if (/\\documentclass(\[[^[\]]*\])?\{[^{}]*\}/.test(lines[i])) {
                anchorLine = i + 1;
                break;
              }
            }
          }
          const pkgLine = "\\usepackage[nolist]{acronym}";
          if (anchorLine === -1) {
            changes.push({ from: 0, to: 0, insert: `${pkgLine}\n` });
          } else {
            const pos = doc.line(anchorLine).to;
            changes.push({ from: pos, to: pos, insert: `\n${pkgLine}` });
          }
        }
        const block = `\\begin{acronym}\n\t${acroLine}\n\\end{acronym}\n`;
        const beginDocMatch = /\\begin\{document\}/.exec(text);
        if (beginDocMatch) {
          const line = doc.lineAt(beginDocMatch.index);
          changes.push({ from: line.to, to: line.to, insert: `\n${block}` });
        } else {
          changes.push({ from: doc.length, to: doc.length, insert: `\n${block}` });
        }
      }

      const afterChar = doc.sliceString(to, to + 1);
      changes.push({ from, to, insert: sanitizedKey + (afterChar === "}" ? "" : "}") });

      view.dispatch({ changes, userEvent: "input" });
      return true;
    },
  }));
  const changeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const docTextChangeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onContentChangedRef = useRef(onContentChanged);
  onContentChangedRef.current = onContentChanged;
  const onCompileShortcutRef = useRef(onCompileShortcut);
  onCompileShortcutRef.current = onCompileShortcut;
  const onJumpToPdfRef = useRef(onJumpToPdf);
  onJumpToPdfRef.current = onJumpToPdf;
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;
  const onKeystrokeRef = useRef(onKeystroke);
  onKeystrokeRef.current = onKeystroke;
  const onCursorLineChangeRef = useRef(onCursorLineChange);
  onCursorLineChangeRef.current = onCursorLineChange;
  const suggestModeRef = useRef(suggestMode);
  suggestModeRef.current = suggestMode;
  const canModerateSuggestionsRef = useRef(canModerateSuggestions);
  canModerateSuggestionsRef.current = canModerateSuggestions;
  const ytextRef = useRef<Y.Text | null>(null);
  const suggestionSpansRef = useRef<SuggestionSpan[]>([]);
  const onSuggestionCountChangeRef = useRef(onSuggestionCountChange);
  onSuggestionCountChangeRef.current = onSuggestionCountChange;
  const onSuggestionSpansChangeRef = useRef(onSuggestionSpansChange);
  onSuggestionSpansChangeRef.current = onSuggestionSpansChange;
  const recomputeSuggestionsRef = useRef(() => {});
  recomputeSuggestionsRef.current = () => {
    const view = viewRef.current;
    const ytext = ytextRef.current;
    if (!view || !ytext) return;
    const spans = computeSuggestionSpans(ytext);
    suggestionSpansRef.current = spans;
    view.dispatch({ effects: setSuggestionDecorations.of(computeSuggestionDecorations(spans, ytext.toString())) });
    onSuggestionCountChangeRef.current?.(spans.length);
    onSuggestionSpansChangeRef.current?.(spans);
  };
  const polishingEnabledRef = useRef(polishingEnabled);
  polishingEnabledRef.current = polishingEnabled;
  const onLintFindingsRef = useRef(onLintFindings);
  onLintFindingsRef.current = onLintFindings;
  const recomputePolishingLintRef = useRef(() => {});
  recomputePolishingLintRef.current = () => {
    const view = viewRef.current;
    if (!view) return;
    const findings = polishingEnabledRef.current ? lintLatex(view.state.doc.toString()) : [];
    view.dispatch({
      effects: setPolishingLintDecorations.of(computePolishingLintDecorations(findings, view.state.doc.length)),
    });
    onLintFindingsRef.current?.(findings);
  };
  const commentAnchorsRef = useRef(commentAnchors);
  commentAnchorsRef.current = commentAnchors;
  const recomputeCommentAnchorsRef = useRef(() => {});
  recomputeCommentAnchorsRef.current = () => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.field(commentAnchorsField);
    const decorations = computeCommentAnchorDecorations(commentAnchorsRef.current ?? [], view.state.doc.length, current);
    view.dispatch({ effects: setCommentAnchorDecorations.of(decorations) });
  };
  const onCommentAnchorClickRef = useRef(onCommentAnchorClick);
  onCommentAnchorClickRef.current = onCommentAnchorClick;
  const onAddCommentRef = useRef(onAddComment);
  onAddCommentRef.current = onAddComment;
  const onDocTextChangeRef = useRef(onDocTextChange);
  onDocTextChangeRef.current = onDocTextChange;
  const revisionBaselineRef = useRef(revisionBaseline);
  revisionBaselineRef.current = revisionBaseline;
  const recomputeRevisionDiffRef = useRef(() => {});
  recomputeRevisionDiffRef.current = () => {
    const view = viewRef.current;
    const baseline = revisionBaselineRef.current;
    if (!view) return;
    const decorations =
      baseline == null ? Decoration.none : computeRevisionDiffDecorations(baseline, view.state.doc.toString());
    view.dispatch({ effects: setRevisionDiffDecorations.of(decorations) });
  };
  const onRequestNewAcronymRef = useRef(onRequestNewAcronym);
  onRequestNewAcronymRef.current = onRequestNewAcronym;
  const [commentMenu, setCommentMenu] = useState<{ x: number; y: number; from: number; to: number; text: string; line: number } | null>(null);
  // A floating "Accept all / Reject all" for every suggestion within the
  // current selection — lets a moderator resolve a whole paragraph's
  // suggestions at once instead of one at a time via the single-suggestion
  // hover tooltip. Tracks the live selection (see the updateListener below),
  // so it appears/repositions/disappears as the selection itself changes —
  // no separate dismiss-on-outside-click handler needed the way commentMenu
  // has one, since changing or collapsing the selection already clears it.
  const [suggestionRangeMenu, setSuggestionRangeMenu] = useState<{ x: number; y: number; spans: SuggestionSpan[] } | null>(
    null,
  );
  const onOpenTableDesignerRef = useRef(onOpenTableDesigner);
  onOpenTableDesignerRef.current = onOpenTableDesigner;
  const onOpenPackageDocRef = useRef(onOpenPackageDoc);
  onOpenPackageDocRef.current = onOpenPackageDoc;
  const handlePackageDocsGutterClickRef = useRef((_packageName: string) => {});
  handlePackageDocsGutterClickRef.current = (packageName: string) => {
    onOpenPackageDocRef.current?.(packageName);
  };
  const handleTableGutterClickRef = useRef((_lineNumber: number) => {});
  handleTableGutterClickRef.current = (lineNumber: number) => {
    const view = viewRef.current;
    if (!view || !onOpenTableDesignerRef.current) return;
    const currentText = view.state.doc.toString();
    const match = findTabularEnvironments(currentText).find((m) => m.beginLine === lineNumber);
    if (!match) return;
    onOpenTableDesignerRef.current(match, (newText: string) => {
      const liveView = viewRef.current;
      if (!liveView) return false;
      // Re-verify the target range is unchanged since the designer opened —
      // if something else edited it meanwhile (this file has no lock, and
      // Yjs merges concurrent edits), refuse rather than clobber it.
      if (liveView.state.sliceDoc(match.from, match.to) !== match.raw) return false;
      // Tagged as real input, same reasoning as the BibTeX paste-insert above
      // — a Table Designer save must also become a suggestion while
      // suggesting, not a way to bypass it.
      liveView.dispatch({ changes: { from: match.from, to: match.to, insert: newText }, userEvent: "input" });
      return true;
    });
  };
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const imageFilePathsRef = useRef<string[]>([]);
  // `\includegraphics` candidates, not "files the browser can preview as an
  // <img>" (that's what `type === "image"` is for, e.g. ImagePreviewPane) —
  // the two overlap but aren't the same set. pdflatex/xelatex's graphicx can
  // embed a `.pdf` figure directly (the standard way to include a vector
  // plot exported from matplotlib/R/Inkscape, extremely common in LaTeX
  // documents), but a `.pdf` is classified `type: "other"` on the backend
  // since it can't be rendered via a plain `<img>` tag the way the preview
  // pane needs — so it's added back in here, specifically for completion,
  // without reclassifying it and breaking that preview routing.
  imageFilePathsRef.current = files
    .filter((f) => f.type === "image" || f.path.toLowerCase().endsWith(".pdf"))
    .map((f) => f.path);
  const addEntriesRef = useRef(addEntries);
  addEntriesRef.current = addEntries;
  const findNearDuplicateRef = useRef(findNearDuplicate);
  findNearDuplicateRef.current = findNearDuplicate;
  const findByKeyRef = useRef(findByKey);
  findByKeyRef.current = findByKey;
  const waitForSyncRef = useRef(waitForSync);
  waitForSyncRef.current = waitForSync;

  const [dupModal, setDupModal] = useState<{
    existing: BibEntry;
    incoming: { key: string; fields: Record<string, string> };
    resolve: (choice: DuplicateChoice) => void;
  } | null>(null);
  const showDuplicateModalRef = useRef<
    (existing: BibEntry, incoming: { key: string; fields: Record<string, string> }) => Promise<DuplicateChoice>
  >(null!);
  if (!showDuplicateModalRef.current) {
    showDuplicateModalRef.current = (existing, incoming) =>
      new Promise<DuplicateChoice>((resolve) => {
        setDupModal({
          existing,
          incoming,
          resolve: (choice) => {
            setDupModal(null);
            resolve(choice);
          },
        });
      });
  }

  // Paste/drop of BibTeX content (Plan.md §9 Phase 6): resolve each entry —
  // exact key already present -> just cite it (no double add); same title +
  // first author under a *different* key -> ask via modal; otherwise add and
  // cite the new key. Then insert \cite{key1, key2, ...} at the position the
  // cursor was at when the paste/drop happened.
  const resolveAndCiteRef = useRef(async (_text: string, _view: EditorView, _atPos: number) => {});
  resolveAndCiteRef.current = async (text: string, view: EditorView, atPos: number) => {
    const parsed = parseBibtex(text);
    if (parsed.length === 0) {
      show("No BibTeX entries found in that content.", "error");
      return;
    }

    const resolvedKeys: string[] = [];
    for (const entry of parsed) {
      // Exact key already present -> unambiguous, just cite it. Must be
      // checked *before* the content-based near-duplicate check: an exact
      // re-paste otherwise matches itself as a "near duplicate" and pops
      // the modal needlessly.
      if (findByKeyRef.current(entry.key)) {
        resolvedKeys.push(entry.key);
        continue;
      }
      const near = findNearDuplicateRef.current(entry);
      if (near) {
        const choice = await showDuplicateModalRef.current(near, entry);
        if (choice === "skip") continue;
        if (choice === "existing") {
          resolvedKeys.push(near.key);
          continue;
        }
        // "add" falls through to adding it as a new entry below.
      }
      const { added, conflicts } = addEntriesRef.current([entry]);
      if (added.length > 0) resolvedKeys.push(added[0]);
      else if (conflicts.length > 0) resolvedKeys.push(entry.key); // race: someone else took the key between our check and now
    }

    if (resolvedKeys.length === 0) return;

    // A compile triggered right after this (an immediate Cmd+S being the
    // realistic case — auto-compile's own debounce is generous enough on
    // its own) asks the collab server to flush this .bib file's *current*
    // state directly from the API container, which can otherwise win the
    // race against the entry we just added above still being in flight
    // over this tab's own WebSocket — see waitForSync's doc comment.
    await waitForSyncRef.current();

    // Pasting while the cursor already sits inside an existing \cite{}'s
    // key list (anywhere in it, not just at the very end — \cite{ba|r})
    // should extend *that* command rather than insert a second \cite{}
    // right next to it. The new key(s) always land at the end of the
    // existing list, not at the literal cursor offset within it: pasting
    // while the cursor happens to be in the middle of an existing key name
    // means "also cite this", not "split this key in half".
    const enclosing = findEnclosingCiteKeysArg(view.state.doc.toString(), atPos);
    if (enclosing) {
      const insertText = (enclosing.keysArg.trim() ? "," : "") + resolvedKeys.join(",");
      view.dispatch({
        changes: { from: enclosing.to, to: enclosing.to, insert: insertText },
        selection: { anchor: enclosing.to + insertText.length },
        userEvent: "input.paste",
      });
      show(`Added reference${resolvedKeys.length === 1 ? "" : "s"}: ${resolvedKeys.join(", ")}`);
      return;
    }

    const citeText = `\\cite{${resolvedKeys.join(", ")}}`;
    view.dispatch({
      changes: { from: atPos, to: atPos, insert: citeText },
      selection: { anchor: atPos + citeText.length },
      // Tagged as real input (not a silent programmatic edit) so this
      // becomes a tracked suggestion too when suggesting — a pasted
      // citation is exactly as much "what the user just typed" as anything
      // else, and a reviewer must never be able to bypass suggestions by
      // pasting BibTeX instead of typing.
      userEvent: "input.paste",
    });
    show(`Added reference${resolvedKeys.length === 1 ? "" : "s"}: ${resolvedKeys.join(", ")}`);
  };

  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [presence, setPresence] = useState<PresenceUser[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setStatus("connecting");
    setPresence([]);

    let provider: WebsocketProvider | null = null;
    let ydoc: Y.Doc | null = null;
    let tokenRefreshInterval: ReturnType<typeof setInterval> | null = null;
    let handleVisibility: (() => void) | null = null;
    let handleWake: (() => void) | null = null;

    (async () => {
      const [{ data }, { data: settingsData }] = await Promise.all([
        api.GET("/api/projects/{project_id}/files/{file_id}/collab-token", {
          params: { path: { project_id: projectId, file_id: fileId } },
        }),
        api.GET("/api/projects/{project_id}/settings", { params: { path: { project_id: projectId } } }),
      ]);
      if (!data || cancelled) return;
      const citeAutocompleteEnabled = settingsData?.cite_autocomplete_enabled ?? true;

      ydoc = new Y.Doc();
      const ytext = ydoc.getText("content");
      ytextRef.current = ytext;
      provider = new WebsocketProvider(data.ws_url, fileId, ydoc, {
        params: { token: data.token },
      });
      providerRef.current = provider;

      // The collab token is deliberately short-lived (60s — "only needs to
      // live long enough to open the WS connection", see collab_api.py) but
      // y-websocket bakes it into `params` once and reuses that same object
      // for every automatic reconnect it ever makes, for the lifetime of
      // this provider — it never refetches. Left alone, any reconnect more
      // than ~60s after the page loaded (a laptop sleep/wake being the most
      // reliable way to trigger one) fails forever: the server correctly
      // rejects the stale token, and y-websocket has no way to know a fresh
      // one exists, so it just retries the same dead token indefinitely.
      //
      // `provider.url` is a *getter* that re-encodes `provider.params` on
      // every read (see y-websocket's source), so mutating `params.token`
      // in place is enough — the next reconnect attempt (automatic or
      // forced below) picks up whatever token is currently in there.
      const refreshCollabToken = async () => {
        if (cancelled) return;
        const { data: fresh } = await api.GET("/api/projects/{project_id}/files/{file_id}/collab-token", {
          params: { path: { project_id: projectId, file_id: fileId } },
        });
        if (fresh && !cancelled && provider) provider.params.token = fresh.token;
      };
      tokenRefreshInterval = setInterval(() => void refreshCollabToken(), 40_000);

      // Belt-and-suspenders for the common real-world trigger (laptop
      // sleep/wake, or a backgrounded/throttled tab): as soon as the page
      // is visible/back online again, get a fresh token immediately and,
      // if the socket isn't already connected, force a reconnect right
      // away rather than waiting on y-websocket's own ~30s stale-connection
      // detection before it even tries.
      handleWake = () => {
        void refreshCollabToken().then(() => {
          if (!cancelled && provider && !provider.wsconnected) {
            provider.disconnect();
            provider.connect();
          }
        });
      };
      handleVisibility = () => {
        if (document.visibilityState === "visible") handleWake?.();
      };
      document.addEventListener("visibilitychange", handleVisibility);
      window.addEventListener("online", handleWake);

      const { color, colorLight } = colorForUserId(userRef.current?.id ?? "anonymous");
      provider.awareness.setLocalStateField("user", {
        name: userRef.current?.display_name || "Anonymous",
        color,
        colorLight,
      });

      const updatePresence = () => {
        // Keyed by color (deterministic per user id via colorForUserId), not
        // clientId — a real person can transiently show up under more than
        // one Yjs clientId for the same tab right after a page load: a
        // network-triggered reconnect (see handleWake above) opens a new
        // WebsocketProvider with a fresh random clientId, and the old
        // clientId's awareness entry only disappears once the server
        // processes that socket's close — a few seconds, not instant.
        // (This used to also happen on every auth/membership-settling
        // reconnect right after mount — see the awareness- and read-only-
        // sync effects below, split out specifically to stop that —  but
        // collapsing same-color entries here is still worth keeping for the
        // network-reconnect case.) The same person's stale and live
        // presence both hash to the same color, so only one avatar for them
        // ever shows, the same "one person, one dot" outcome multi-tab
        // usage from a single real user should have anyway.
        const seen = new Map<string, PresenceUser>();
        provider!.awareness.getStates().forEach((state, clientId) => {
          if (clientId === ydoc!.clientID) return;
          const info = (state as { user?: { name?: string; color?: string } }).user;
          if (!info) return;
          const color = info.color ?? "#999";
          if (!seen.has(color)) seen.set(color, { clientId, name: info.name ?? "Anonymous", color });
        });
        setPresence(Array.from(seen.values()));
      };
      provider.awareness.on("change", updatePresence);

      provider.on("status", ({ status: s }: { status: string }) => {
        if (cancelled) return;
        setStatus(s === "connected" ? "live" : "disconnected");
      });

      const onFirstSync = (isSynced: boolean) => {
        if (!isSynced || cancelled) return;
        provider!.off("sync", onFirstSync);

        const state = EditorState.create({
          doc: ytext.toString(),
          extensions: [
            lineNumbers(),
            // Without this, CodeMirror appends tooltip DOM (autocomplete
            // popups, hover tooltips) inside `.cm-editor` itself, which sits
            // under two nested `overflow: hidden` ancestors (SplitPane's
            // `.pane` and this component's own `.editorHost`) — the popup
            // gets clipped to the editor pane's bounds instead of floating
            // over the neighboring PDF-preview pane. Parenting escapes both
            // — see getTooltipParent's doc comment for why that parent is a
            // dedicated zero-size element and not document.body itself.
            tooltips({ parent: getTooltipParent() }),
            history(),
            StreamLanguage.define(stex),
            latexSyntaxHighlighting,
            // Only braces, not ()/[] — LaTeX's actual nesting/grouping
            // construct is {}; parens are just prose text and [] (optional
            // args) isn't meaningfully nested the same way, so matching
            // them too would just be noise.
            bracketMatching({ brackets: "{}" }),
            autocompletion({
              override: [
                ...(citeAutocompleteEnabled
                  ? [
                      citeCompletionSource(() => entriesRef.current),
                      refCompletionSource(() => extractLabels(ytext.toString())),
                    ]
                  : []),
                // Environment/package/\includegraphics completion are
                // general LaTeX authoring aids, not citation features —
                // always on, independent of the "Autocomplete suggestions"
                // project setting (which is specifically about
                // \cite{}/\ref{}).
                envCompletionSource(),
                packageCompletionSource(),
                includegraphicsFileCompletionSource(() => imageFilePathsRef.current),
                includegraphicsOptionsCompletionSource(),
                acronymCompletionSource(
                  () => extractAcronyms(ytext.toString()),
                  (prefillKey, from, to) => {
                    const text = ytext.toString();
                    onRequestNewAcronymRef.current?.({
                      prefillKey,
                      from,
                      to,
                      hasBlock: hasAcronymBlock(text),
                      existingKeys: extractAcronyms(text).map((a) => a.key),
                    });
                  },
                ),
              ],
            }),
            keymap.of([
              {
                key: "Mod-s",
                run: () => {
                  onCompileShortcutRef.current?.();
                  return true;
                },
              },
              ...defaultKeymap,
              ...historyKeymap,
              ...completionKeymap,
              ...searchKeymap,
              // Without this, Tab isn't bound to anything inside the
              // editor at all (CodeMirror leaves it unbound by default, for
              // accessibility — a screen-reader/keyboard-only user still
              // needs Tab to be able to leave the editor), so it falls
              // through to the browser's own default "move focus to the
              // next tabbable element" — which, sitting right next to
              // SplitPane's resize handle, is exactly what looked like
              // "Tab selects the pane separator instead of indenting."
              indentWithTab,
            ]),
            search({ top: true }),
            theme,
            EditorView.lineWrapping,
            readOnlyCompartment.of(EditorState.readOnly.of(readOnlyRef.current)),
            // Native browser spell-checking (English, per the user's own
            // browser/OS dictionary — no bundled word list). Left on in
            // every editing mode, not just Polishing, since it's a passive
            // background aid like any other text editor's. spellcheckExclusion
            // marks LaTeX markup (commands, math, comments, file
            // paths/keys) spellcheck="false" so only prose gets checked.
            //
            // autocorrect/autocapitalize explicitly off — unlike spellcheck
            // (which only underlines), these actually *rewrite* what's
            // typed, and Safari enables both by default on a contenteditable
            // region with no opt-out needed (Chrome/Firefox don't do this on
            // desktop, which is why this was never noticed before). A real
            // production report traced to this: typing ordinary punctuation
            // in Reviewing mode fragmented into several separate suggestion
            // spans with an untagged gap between some of them, which then
            // survived "Reject all" as leftover garbled text — consistent
            // with Safari silently issuing its own replacement edit (a
            // second, separate transaction) right after the original
            // keystroke, which this editor's suggestion-tagging code never
            // accounts for (it tags exactly what each transaction reports,
            // and two transactions for what's really one user action can
            // land adjacent-but-not-exactly-tiled, or leave a character
            // untouched by either). Turning the browser's rewriting off
            // removes the extra transaction at the source; even outside
            // Reviewing mode, autocorrect silently changing LaTeX source
            // (e.g. smart-quoting a literal `"`) would be its own bug.
            EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "off", autocapitalize: "off" }),
            spellcheckExclusion,
            EditorView.domEventHandlers({
              paste: (event, view) => {
                const text = event.clipboardData?.getData("text/plain") ?? "";
                if (looksLikeBibtex(text)) {
                  event.preventDefault();
                  const pos = view.state.selection.main.head;
                  void resolveAndCiteRef.current(text, view, pos);
                  return true;
                }
                // Excel/Word both populate text/html on copy with a real
                // <table> carrying the formatting the plain-text clipboard
                // entry throws away — convert it into a real tabular
                // instead of dumping unstructured tab-separated text.
                const html = event.clipboardData?.getData("text/html") ?? "";
                if (looksLikeHtmlTable(html)) {
                  const model = parseHtmlTableToGridModel(html);
                  if (model) {
                    event.preventDefault();
                    const sel = view.state.selection.main;
                    const latex = serializeTabular("tabular", model);
                    view.dispatch({
                      changes: { from: sel.from, to: sel.to, insert: latex },
                      selection: { anchor: sel.from + latex.length },
                      // Same suggestion-tagging discipline as the BibTeX
                      // paste-insert above — a reviewer can't bypass
                      // suggestions by pasting a table instead of typing one.
                      userEvent: "input.paste",
                    });
                    show(`Inserted a ${model.rows.length}×${model.columns.length} table.`);
                    return true;
                  }
                }
                return false;
              },
              drop: (event, view) => {
                const file = event.dataTransfer?.files?.[0];
                if (!file) return false;
                event.preventDefault();
                const pos = view.state.selection.main.head;
                void file.text().then((text) => {
                  if (!looksLikeBibtex(text)) {
                    show("That file doesn't look like BibTeX.", "error");
                    return;
                  }
                  void resolveAndCiteRef.current(text, view, pos);
                });
                return true;
              },
              keydown: () => {
                onKeystrokeRef.current?.();
                return false;
              },
              mousedown: (event, view) => {
                if (event.metaKey || event.ctrlKey) {
                  if (!onJumpToPdfRef.current) return false;
                  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                  if (pos == null) return false;
                  event.preventDefault();
                  onJumpToPdfRef.current(view.state.doc.lineAt(pos).number);
                  return true;
                }
                // Plain click inside a comment's highlighted marked text —
                // report which comment it is, but don't intercept the
                // click, so the cursor still lands there normally too.
                if (onCommentAnchorClickRef.current) {
                  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                  if (pos != null) {
                    const commentId = findCommentAnchorAt(view.state, pos);
                    if (commentId) onCommentAnchorClickRef.current(commentId);
                  }
                }
                return false;
              },
              contextmenu: (event, view) => {
                if (!onAddCommentRef.current) return false;
                const { from, to } = view.state.selection.main;
                if (from === to) return false;
                event.preventDefault();
                setCommentMenu({
                  x: event.clientX,
                  y: event.clientY,
                  from,
                  to,
                  text: view.state.sliceDoc(from, to),
                  line: view.state.doc.lineAt(from).number,
                });
                return true;
              },
            }),
            yCollab(ytext, provider!.awareness, { undoManager: false }),
            EditorView.updateListener.of((update) => {
              if (!update.selectionSet) return;
              onCursorLineChangeRef.current?.(update.state.doc.lineAt(update.state.selection.main.head).number);

              if (!canModerateSuggestionsRef.current) {
                setSuggestionRangeMenu(null);
                return;
              }
              const sel = update.state.selection.main;
              if (sel.from === sel.to) {
                setSuggestionRangeMenu(null);
                return;
              }
              const spans = suggestionSpansRef.current.filter((s) => s.from < sel.to && s.to > sel.from);
              if (spans.length === 0) {
                setSuggestionRangeMenu(null);
                return;
              }
              const coords = update.view.coordsAtPos(sel.head);
              if (!coords) return;
              setSuggestionRangeMenu({ x: coords.left, y: coords.top - 44, spans });
            }),
            suggestionDecorationsField,
            suggestionHoverTooltip(
              () => suggestionSpansRef.current,
              () => ytextRef.current!,
              () => canModerateSuggestionsRef.current ?? false,
            ),
            commentAnchorsField,
            polishingLintField,
            revisionDiffField,
            tableDesignerGutter((lineNumber) => handleTableGutterClickRef.current(lineNumber)),
            packageDocsGutter((packageName) => handlePackageDocsGutterClickRef.current(packageName)),
          ],
        });

        viewRef.current?.destroy();
        viewRef.current = new EditorView({
          state,
          parent: hostRef.current!,
          // Reviewing mode / reviewer role: rewrite local edits into tracked
          // suggestions instead of direct writes before they ever reach
          // yCollab's own mirroring — see suggestionRewrite.ts for why a
          // deletion becomes "keep the text, tag it" rather than an actual
          // removal, and CodeMirrorEditor.module.css / suggestionsExtension.ts
          // for how that's then rendered and resolved.
          dispatchTransactions: (trs, view) => {
            // The exact same origin object y-codemirror.next's ySync plugin
            // uses for its own local-edit-mirroring transactions. Any Y.Text
            // mutation made directly below (not through CodeMirror's own
            // dispatch, e.g. ensureSuggestionTag's ytext.format() calls)
            // must be wrapped in ytext.doc.transact(fn, syncConf) with this
            // same reference — see ensureSuggestionTag's doc comment for why
            // a mismatched origin causes the ySync plugin's remote-change
            // observer to reentrantly re-dispatch our own already-applied
            // edit back into this very view, corrupting the document.
            const syncConf = view.state.facet(ySyncFacet);
            // Every transaction here gets its own view.update([tr]) call
            // rather than one batched view.update(trs)/view.update(rewritten)
            // over the whole array. y-codemirror.next's YSyncPluginValue only
            // inspects update.transactions[0] to decide whether an update
            // originated from its own remote-mirroring dispatch (tagged with
            // ySyncAnnotation) and should therefore NOT be mirrored back into
            // Y.Text. A single dispatchTransactions call can receive both a
            // remote-mirrored transaction and a genuine local one together
            // (two tabs/collaborators editing concurrently) — batching them
            // into one view.update() means that check, seeing the remote one
            // at index 0, skips mirroring the *entire* batch, silently
            // dropping the local transaction's own insert/delete from Y.Text
            // while CodeMirror's own view still shows it. The next keystroke
            // then mirrors against a CodeMirror document that's already
            // ahead of Y.Text by the dropped characters, inserting at a
            // shifted position and corrupting the text. Splitting into one
            // view.update() per transaction keeps each one's mirroring
            // decision correct no matter how they're batched or ordered.
            if (!suggestModeRef.current) {
              // Real bug: Yjs's Y.Text auto-inherits the *preceding* run's
              // rich-text attributes for a plain insert with none of its
              // own (the same Quill-delta-compatible behavior
              // ensureSuggestionTag's own doc comment already relies on,
              // in the opposite direction) — so typing right after (or
              // inside) a suggestion made earlier while Reviewing would
              // silently inherit its `sugg` tag even after switching back
              // to Writing, making new edits look like they're still being
              // tracked. yCollab mirrors a plain CodeMirror transaction
              // into Y.Text synchronously within view.update() (same
              // assumption the suggest-mode branch below already makes,
              // calling ensureSuggestionTag right after its own
              // view.update()), so by this point the insertion already
              // landed — explicitly clear any inherited suggestion attrs
              // on exactly what was just typed. Uses `toB` (the position in
              // *this transaction's own resulting document*) directly
              // rather than re-deriving it from `fromA`/`toA`, unlike
              // planSuggestionRewrite below — that function computes a
              // *different* resulting document (deletions suppressed, so
              // its own position bookkeeping is necessary); this branch
              // applies each `tr` unchanged, so CodeMirror's own `toB` is
              // already exactly right.
              //
              // Gated to `tr.isUserEvent("input")` — i.e. only this client's
              // own local typing — because dispatchTransactions also sees
              // transactions that mirror a *remote* collaborator's edit into
              // this view (no userEvent annotation at all; see
              // isSuggestableEdit). A remote insert can legitimately carry a
              // `sugg` tag (that collaborator is Reviewing while this client
              // is merely in Writing mode) and clearing it here would strip
              // their real suggestion the instant it arrives, then broadcast
              // that stripped state back out to everyone else — this was a
              // real, confirmed bug: with a second tab/collaborator simply
              // *connected* (not even editing), every suggestion made
              // elsewhere got silently un-tagged the moment it synced here.
              const yt = ytextRef.current;
              for (const tr of trs) {
                view.update([tr]);
                if (!yt || !tr.docChanged || !tr.isUserEvent("input")) continue;
                tr.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
                  if (inserted.length > 0) {
                    yt.doc!.transact(() => {
                      yt.format(fromB, inserted.length, CLEAR_SUGGESTION_ATTRS);
                    }, syncConf);
                  }
                });
              }
              return;
            }
            const authorId = userRef.current?.id ?? "anonymous";
            const authorName = userRef.current?.display_name || "Anonymous";
            // Snapshot once per dispatch (not per transaction): still-pending
            // insertions get actually deleted rather than double-tagged when
            // removed before anyone accepts them — see splitDeletionRange's
            // doc comment in suggestionRewrite.ts.
            const pendingInsertions = ytextRef.current
              ? computeSuggestionSpans(ytextRef.current)
                  .filter((s) => s.kind === "ins")
                  .map((s) => ({ from: s.from, to: s.to }))
              : [];
            for (const tr of trs) {
              // TEMP DEBUG — tracking down a suggestion-fragmentation report
              // that only reproduces with real keyboard input, not scripted
              // typing. Remove once root-caused.
              const rawChanges: unknown[] = [];
              tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
                rawChanges.push({ fromA, toA, fromB, toB, insert: inserted.toString() });
              });
              console.log(
                "[FL-SUGG-DEBUG] tr " +
                  JSON.stringify({
                    userEvent: tr.annotation(Transaction.userEvent) ?? null,
                    docChanged: tr.docChanged,
                    suggestable: isSuggestableEdit(tr),
                    rawChanges,
                  }),
              );
              let outTr: Transaction = tr;
              let formatOps: { kind: "ins" | "del"; from: number; to: number }[] = [];
              if (isSuggestableEdit(tr)) {
                const plan = planSuggestionRewrite(tr, pendingInsertions);
                console.log("[FL-SUGG-DEBUG] plan " + JSON.stringify(plan));
                if (plan.changes) {
                  const spec: TransactionSpec = { changes: plan.changes, scrollIntoView: tr.scrollIntoView };
                  if (plan.selectionAnchor != null) spec.selection = { anchor: plan.selectionAnchor };
                  // Without this, the rewritten transaction silently drops
                  // whatever userEvent the original carried (e.g.
                  // "input.complete"/"input.type") — CodeMirror's own
                  // autocompletion plugin decides whether to (re)trigger the
                  // completion popup partly by inspecting that annotation on
                  // the transactions it's updated with, so every
                  // Reviewing-mode edit silently stopped autocomplete from
                  // ever (re)opening, not just completions' own inserts.
                  const origUserEvent = tr.annotation(Transaction.userEvent);
                  if (origUserEvent) spec.userEvent = origUserEvent;
                  outTr = tr.startState.update(spec);
                  formatOps = plan.formatOps;
                }
              }
              view.update([outTr]);
              const yt = ytextRef.current;
              if (formatOps.length > 0 && yt) {
                const now = Date.now();
                for (const op of formatOps) {
                  ensureSuggestionTag(yt, op.from, op.to, op.kind, authorId, authorName, now, syncConf);
                  console.log(
                    "[FL-SUGG-DEBUG] post-tag " + JSON.stringify({ op, spans: computeSuggestionSpans(yt) }),
                  );
                }
              }
            }
          },
        });
        setLoading(false);
        recomputeSuggestionsRef.current();
        recomputePolishingLintRef.current();
        recomputeCommentAnchorsRef.current();
        recomputeRevisionDiffRef.current();
        onDocTextChangeRef.current?.(ytext.toString());

        // Only schedule auto-compile for changes *after* the initial content
        // sync — otherwise just opening the file would trigger a compile.
        ydoc!.on("update", () => {
          onActivityRef.current?.();
          if (changeTimerRef.current) clearTimeout(changeTimerRef.current);
          changeTimerRef.current = setTimeout(() => {
            // An unclosed brace is guaranteed to fail compilation — skip
            // this round rather than surface a confusing error for a
            // document the user is still actively typing into. The next
            // edit (e.g. the closing brace itself) re-schedules this same
            // timer, so compiling resumes automatically once it balances.
            if (!isBraceBalanced(ytext.toString())) return;
            onContentChangedRef.current?.();
          }, 1500);
          if (docTextChangeTimerRef.current) clearTimeout(docTextChangeTimerRef.current);
          docTextChangeTimerRef.current = setTimeout(() => {
            onDocTextChangeRef.current?.(ytext.toString());
            // Debounced here (not the zero-delay deferral below) — a
            // revision diff recompute walks the whole document same as
            // suggestions/polishing-lint do, but unlike those two it has no
            // re-entrancy constraint forcing it onto that tighter timer, so
            // it piggybacks on this already-existing 400ms one instead of
            // recomputing on every single keystroke.
            recomputeRevisionDiffRef.current();
          }, 400);
          // Deferred: this fires *during* yCollab's own transaction application
          // (Yjs's "update" event is emitted mid-transact, itself nested inside
          // a CodeMirror view.update() call), so dispatching another transaction
          // synchronously here hits CodeMirror's re-entrancy guard ("Calls to
          // EditorView.update are not allowed while an update is in progress").
          setTimeout(() => {
            recomputeSuggestionsRef.current();
            recomputePolishingLintRef.current();
          }, 0);
        });
      };
      provider.on("sync", onFirstSync);
    })();

    return () => {
      cancelled = true;
      if (changeTimerRef.current) clearTimeout(changeTimerRef.current);
      if (docTextChangeTimerRef.current) clearTimeout(docTextChangeTimerRef.current);
      if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
      if (handleVisibility) document.removeEventListener("visibilitychange", handleVisibility);
      if (handleWake) window.removeEventListener("online", handleWake);
      viewRef.current?.destroy();
      viewRef.current = null;
      ytextRef.current = null;
      providerRef.current = null;
      provider?.destroy();
      ydoc?.destroy();
    };
    // Deliberately just [projectId, fileId] — not readOnly/user?.id/
    // user?.display_name. Those legitimately change shortly after mount, as
    // auth/membership info finishes loading, and including them here used
    // to tear down this whole WebsocketProvider (destroying a socket that
    // can still be mid-CONNECTING) and open a new one just to reflect them.
    // Chrome/Firefox silently tolerate closing a CONNECTING socket; Safari
    // surfaces it as a loud "WebSocket is closed before the connection is
    // established" error and, per a production report, the document could
    // fail to load there at all. Neither value actually needs a fresh
    // socket: the two effects below update the live connection in place
    // instead (awareness field, read-only Compartment reconfigure).
  }, [projectId, fileId]);

  // Rebroadcasts this client's own presence (name/color) over the existing
  // connection whenever it changes — see the comment on the connection
  // effect above for why this is split out rather than folded into its
  // dependency array. `providerRef` may still be null here if `user`
  // changes while the token fetch above is in flight; that's fine, the
  // connection effect itself reads `userRef.current` (already up to date
  // by the time it actually sets the field) for the initial value.
  useEffect(() => {
    const provider = providerRef.current;
    if (!provider) return;
    const { color, colorLight } = colorForUserId(user?.id ?? "anonymous");
    provider.awareness.setLocalStateField("user", {
      name: user?.display_name || "Anonymous",
      color,
      colorLight,
    });
  }, [user?.id, user?.display_name]);

  // Reconfigures the read-only extension in place via its Compartment
  // instead of needing a fresh EditorState (and thus a fresh connection —
  // see the comment on the connection effect above).
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [readOnly, readOnlyCompartment]);

  // Applies a pending "jump to this line" request (from clicking in the PDF)
  // once the editor view is ready. Depends on `loading` too so a jump that
  // arrives together with a file switch (view not yet created) is retried
  // once the new view finishes its initial Yjs sync.
  useEffect(() => {
    if (loading || !jumpTarget || !viewRef.current) return;
    const view = viewRef.current;
    const lineNum = Math.max(1, Math.min(jumpTarget.line, view.state.doc.lines));
    const line = view.state.doc.line(lineNum);
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    view.focus();
  }, [jumpTarget, loading]);

  // Recomputes lint findings when Polishing mode is toggled on/off.
  useEffect(() => {
    if (loading) return;
    recomputePolishingLintRef.current();
  }, [polishingEnabled, loading]);

  // Recomputes comment-anchor highlights when the comment list changes
  // (loaded, added, resolved, deleted). Edits to the document itself don't
  // need a recompute — CodeMirror's own decoration mapping moves existing
  // marked ranges as the surrounding text changes.
  useEffect(() => {
    if (loading) return;
    recomputeCommentAnchorsRef.current();
  }, [commentAnchors, loading]);

  // Recomputes the revision-diff markup when the linked baseline changes
  // (set, cleared, or manually refreshed) without a content edit having
  // happened — the ydoc "update" listener above only covers the other
  // direction (content changed, baseline unchanged).
  useEffect(() => {
    if (loading) return;
    recomputeRevisionDiffRef.current();
  }, [revisionBaseline, loading]);

  // Dismisses the "Add comment" popup on outside click, Escape, or scroll.
  useEffect(() => {
    if (!commentMenu) return;
    const dismiss = () => setCommentMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const scroller = hostRef.current?.querySelector(".cm-scroller");
    document.addEventListener("mousedown", dismiss);
    document.addEventListener("keydown", onKeyDown);
    scroller?.addEventListener("scroll", dismiss);
    return () => {
      document.removeEventListener("mousedown", dismiss);
      document.removeEventListener("keydown", onKeyDown);
      scroller?.removeEventListener("scroll", dismiss);
    };
  }, [commentMenu]);

  // Dismisses the suggestion-range menu on Escape or scroll — no
  // outside-click handler needed (unlike commentMenu's), since clicking
  // anywhere in the editor changes or collapses the selection, which the
  // updateListener above already reacts to by clearing this.
  useEffect(() => {
    if (!suggestionRangeMenu) return;
    const dismiss = () => setSuggestionRangeMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const scroller = hostRef.current?.querySelector(".cm-scroller");
    document.addEventListener("keydown", onKeyDown);
    scroller?.addEventListener("scroll", dismiss);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      scroller?.removeEventListener("scroll", dismiss);
    };
  }, [suggestionRangeMenu]);

  return (
    <div className={styles.wrapper}>
      <div className={styles.statusBar}>
        <PresenceRow users={presence} />
        <ConnectionStatusPill status={status} />
      </div>
      <div
        className={[styles.editorHost, modifierHeld ? styles.modifierHeld : ""].join(" ")}
        ref={hostRef}
        title="Cmd/Ctrl+click text to jump to that spot in the PDF"
      />
      {loading && (
        <div className={styles.loadingOverlay}>
          <Spinner />
        </div>
      )}
      {dupModal && (
        <DuplicateDialog existing={dupModal.existing} incoming={dupModal.incoming} onResolve={dupModal.resolve} />
      )}
      {commentMenu && (
        <div
          className={styles.commentMenu}
          style={{ left: commentMenu.x, top: commentMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className={styles.commentMenuItem}
            onClick={() => {
              onAddCommentRef.current?.({
                from: commentMenu.from,
                to: commentMenu.to,
                text: commentMenu.text,
                line: commentMenu.line,
              });
              setCommentMenu(null);
            }}
          >
            <MessageSquarePlus size={14} aria-hidden="true" />
            Add comment
          </button>
        </div>
      )}
      {suggestionRangeMenu && (
        <div
          className={styles.suggestionRangeMenu}
          style={{ left: suggestionRangeMenu.x, top: suggestionRangeMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <span className={styles.suggestionRangeMenuCount}>
            {suggestionRangeMenu.spans.length} suggestion{suggestionRangeMenu.spans.length === 1 ? "" : "s"}
          </span>
          <button
            className={styles.suggestionRangeMenuAccept}
            onClick={() => {
              if (ytextRef.current) acceptAllSuggestions(ytextRef.current, suggestionRangeMenu.spans);
              setSuggestionRangeMenu(null);
            }}
          >
            <Check size={13} aria-hidden="true" />
            Accept all
          </button>
          <button
            className={styles.suggestionRangeMenuReject}
            onClick={() => {
              if (ytextRef.current) rejectAllSuggestions(ytextRef.current, suggestionRangeMenu.spans);
              setSuggestionRangeMenu(null);
            }}
          >
            <X size={13} aria-hidden="true" />
            Reject all
          </button>
        </div>
      )}
    </div>
  );
});

function ConnectionStatusPill({ status }: { status: ConnectionStatus }) {
  const label = { connecting: "Connecting…", live: "Live", disconnected: "Reconnecting…" }[status];
  return <span className={[styles.status, styles[status]].join(" ")}>{label}</span>;
}

function PresenceRow({ users }: { users: PresenceUser[] }) {
  if (users.length === 0) return null;
  return (
    <div className={styles.presence} title={users.map((u) => u.name).join(", ")}>
      {users.map((u) => (
        <span key={u.clientId} className={styles.presenceDot} style={{ backgroundColor: u.color }}>
          {u.name.slice(0, 1).toUpperCase()}
        </span>
      ))}
    </div>
  );
}
