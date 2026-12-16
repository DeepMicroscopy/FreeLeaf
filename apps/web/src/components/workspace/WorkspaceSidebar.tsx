import { Files, Image as ImageIcon, ListTree, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useState } from "react";

import { useIsMobile } from "../../lib/useMediaQuery";
import { useWorkspace } from "../../lib/workspace";
import { FiguresTablesPanel, OutlinePanel } from "./DocumentNavPanels";
import { FileTree } from "./FileTree";
import styles from "./WorkspaceSidebar.module.css";

type SidebarTab = "files" | "outline" | "figures";

function collapsedStorageKey(projectId: string): string {
  return `freeleaf.sidebar.collapsed.${projectId}`;
}

function readCollapsed(projectId: string): boolean {
  try {
    return localStorage.getItem(collapsedStorageKey(projectId)) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(projectId: string, collapsed: boolean): void {
  try {
    localStorage.setItem(collapsedStorageKey(projectId), collapsed ? "1" : "0");
  } catch {
    // Private browsing / quota — losing the "remember my dock state"
    // convenience isn't worth surfacing an error for.
  }
}

/** Left panel tab strip (Plan.md §9 Phase 11): Files (the existing file
 * tree), Outline, and Figures & Tables — the latter two scan whichever
 * `.tex` file is currently open in the editor (via `useWorkspace`'s
 * `currentFileText`) and are unrelated to which top-level route
 * (Editor/Library/Settings/History) is active, so they're plain empty
 * states outside the Editor tab.
 *
 * Collapsible to a narrow icon rail on desktop (persisted per project) —
 * not on mobile, where `ProjectWorkspace` already mounts this inside a
 * slide-out drawer with its own open/close affordance, so a second,
 * independent collapse mechanism here would be redundant. */
export function WorkspaceSidebar() {
  const { projectId } = useWorkspace();
  const isMobile = useIsMobile();
  const [tab, setTab] = useState<SidebarTab>("files");
  const [collapsed, setCollapsed] = useState(() => !isMobile && readCollapsed(projectId));

  function setCollapsedPersisted(next: boolean) {
    setCollapsed(next);
    writeCollapsed(projectId, next);
  }

  function openTab(next: SidebarTab) {
    setTab(next);
    setCollapsedPersisted(false);
  }

  if (!isMobile && collapsed) {
    return (
      <div className={styles.rail}>
        <button className={styles.railButton} onClick={() => setCollapsedPersisted(false)} title="Show sidebar">
          <PanelLeftOpen size={16} aria-hidden="true" />
        </button>
        <div className={styles.railTabs}>
          <button className={styles.railButton} onClick={() => openTab("files")} title="Files">
            <Files size={16} aria-hidden="true" />
          </button>
          <button className={styles.railButton} onClick={() => openTab("outline")} title="Outline">
            <ListTree size={16} aria-hidden="true" />
          </button>
          <button className={styles.railButton} onClick={() => openTab("figures")} title="Figures & Tables">
            <ImageIcon size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={[styles.root, !isMobile ? styles.rootDesktop : ""].join(" ")}>
      {!isMobile && (
        <div className={styles.header}>
          <button className={styles.collapseButton} onClick={() => setCollapsedPersisted(true)} title="Hide sidebar">
            <PanelLeftClose size={15} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className={styles.content}>
        {tab === "files" && <FileTree />}
        {tab === "outline" && <OutlinePanel />}
        {tab === "figures" && <FiguresTablesPanel />}
      </div>
      <nav className={styles.tabStrip}>
        <button
          className={[styles.tab, tab === "files" ? styles.tabActive : ""].join(" ")}
          onClick={() => setTab("files")}
          title="Files"
        >
          <Files size={15} aria-hidden="true" />
          Files
        </button>
        <button
          className={[styles.tab, tab === "outline" ? styles.tabActive : ""].join(" ")}
          onClick={() => setTab("outline")}
          title="Outline"
        >
          <ListTree size={15} aria-hidden="true" />
          Outline
        </button>
        <button
          className={[styles.tab, tab === "figures" ? styles.tabActive : ""].join(" ")}
          onClick={() => setTab("figures")}
          title="Figures & Tables"
        >
          <ImageIcon size={15} aria-hidden="true" />
          Figures
        </button>
      </nav>
    </div>
  );
}
