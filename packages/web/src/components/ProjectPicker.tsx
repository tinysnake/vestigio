import { ChevronDown, Check, Globe, Layers, Search, Trash2 } from "lucide-react";
import * as React from "react";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneInput } from "@/components/ui/input";
import { fuzzyScore, projectLabel } from "@/lib/format";
import { toneCn } from "@/lib/tone-cn";
import type { AdminOverview } from "@/lib/api";

export type ScopeSelection =
  | { kind: "all" }
  | { kind: "global" }
  | { kind: "project"; projectId: string };

export function selectionKey(selection: ScopeSelection): string {
  return selection.kind === "all" ? "all" : selection.kind === "global" ? "global" : selection.projectId;
}

export function selectionFromKey(key: string): ScopeSelection {
  if (!key || key === "all") return { kind: "all" };
  if (key === "global") return { kind: "global" };
  return { kind: "project", projectId: key };
}

export function selectionScopeKey(selection: ScopeSelection): string | undefined {
  if (selection.kind === "all") return undefined;
  if (selection.kind === "global") return "scope:global";
  return `project:${selection.projectId}`;
}

export function selectionLabel(selection: ScopeSelection): string {
  if (selection.kind === "all") return "全部记忆";
  if (selection.kind === "global") return "全局";
  return projectLabel(selection.projectId);
}

type PickerItem =
  | { key: "all"; kind: "all"; label: string; sub: string; count: number }
  | { key: "global"; kind: "global"; label: string; sub: string; count: number }
  | { key: string; kind: "project"; label: string; sub: string; count: number; projectId: string };

function buildItems(overview: AdminOverview | null, query: string): PickerItem[] {
  const projects = [...(overview?.projects ?? [])].sort((a, b) => b.memories - a.memories || a.project_id.localeCompare(b.project_id));
  const labelCounts = new Map<string, number>();
  for (const project of projects) {
    const label = projectLabel(project.project_id);
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  const q = query.trim();
  const scored: { item: PickerItem; score: number }[] = [];
  for (const project of projects) {
    const label = projectLabel(project.project_id);
    const duplicate = (labelCounts.get(label) ?? 0) > 1;
    const item: PickerItem = {
      key: project.project_id,
      kind: "project",
      label,
      sub: duplicate ? project.project_id : "",
      count: project.memories,
      projectId: project.project_id,
    };
    if (q.length === 0) {
      scored.push({ item, score: 0 });
      continue;
    }
    const labelScore = fuzzyScore(q, label);
    const pathScore = fuzzyScore(q, project.project_id);
    const best = labelScore === null ? pathScore : pathScore === null ? labelScore : Math.min(labelScore, pathScore);
    if (best !== null) scored.push({ item, score: best });
  }
  scored.sort((a, b) => (q.length === 0 ? 0 : a.score - b.score) || b.item.count - a.item.count);
  const allItem: PickerItem = { key: "all", kind: "all", label: "全部记忆", sub: "", count: overview?.counts.all ?? 0 };
  const globalItem: PickerItem = { key: "global", kind: "global", label: "全局", sub: "", count: overview?.counts.global ?? 0 };
  const matchesFixed = (text: string) => q.length === 0 || fuzzyScore(q, text) !== null;
  const items: PickerItem[] = [];
  if (matchesFixed("全部记忆 全部 all")) items.push(allItem);
  if (matchesFixed("全局 global")) items.push(globalItem);
  for (const entry of scored) items.push(entry.item);
  return items;
}

export function ProjectPicker({
  overview,
  selection,
  onSelect,
  onDeleteProject,
}: {
  overview: AdminOverview | null;
  selection: ScopeSelection;
  onSelect: (selection: ScopeSelection) => void;
  onDeleteProject: (projectId: string) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const searchRef = React.useRef<HTMLInputElement | null>(null);
  const items = React.useMemo(() => buildItems(overview, query), [overview, query]);
  const currentKey = selectionKey(selection);
  const currentLabel = selection.kind === "all" ? "全部记忆" : selection.kind === "global" ? "全局" : projectLabel(selection.projectId);
  const currentSub =
    selection.kind === "project" &&
    (overview?.projects ?? []).filter((p) => projectLabel(p.project_id) === currentLabel).length > 1
      ? selection.projectId
      : "";

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  React.useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  const choose = (item: PickerItem) => {
    if (item.kind === "all") onSelect({ kind: "all" });
    else if (item.kind === "global") onSelect({ kind: "global" });
    else onSelect({ kind: "project", projectId: item.projectId });
    setOpen(false);
    setQuery("");
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(items.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = items[activeIndex];
      if (item !== undefined) choose(item);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      setQuery("");
    }
  };

  return (
    <div ref={rootRef} className="relative" onKeyDown={open ? onKeyDown : undefined}>
      <ToneButton
        variant="secondary"
        size="sm"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value);
          if (!open) requestAnimationFrame(() => searchRef.current?.focus());
        }}
        className="h-9 max-w-[260px] gap-2 rounded-[var(--tone-radius-md)] px-3"
      >
        {selection.kind === "all" ? <Layers size={14} /> : selection.kind === "global" ? <Globe size={14} /> : null}
        <span className="flex min-w-0 flex-col items-start leading-tight">
          <span className="max-w-[180px] truncate text-[13px] font-medium">{currentLabel}</span>
          {currentSub ? <span className="max-w-[180px] truncate text-[11px] text-[var(--tone-ink-muted)]">{currentSub}</span> : null}
        </span>
        <ChevronDown size={14} className={toneCn("shrink-0 text-[var(--tone-ink-muted)]", open && "rotate-180")} />
      </ToneButton>
      {open ? (
        <div
          className="absolute left-0 top-[calc(100%+6px)] z-40 flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated,var(--tone-bg-card))] shadow-[var(--tone-shadow-floating,0_12px_32px_rgba(0,0,0,0.12))]"
          role="dialog"
          aria-label="选择项目"
        >
          <div className="border-b border-[var(--tone-border-subtle)] p-2">
            <ToneInput
              ref={searchRef}
              size="sm"
              placeholder="搜索项目名或路径"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              leadingIcon={<Search size={14} />}
              aria-label="搜索项目"
            />
          </div>
          <ul className="max-h-[340px] overflow-y-auto p-1.5" role="listbox" aria-label="项目">
            {items.length === 0 ? (
              <li className="px-2 py-3 text-[12px] text-[var(--tone-ink-muted)]">没有匹配的项目</li>
            ) : (
              items.map((item, index) => {
                const selected = item.kind === "project" ? currentKey === item.projectId : currentKey === item.kind;
                return (
                  <li key={item.key} role="option" aria-selected={selected}>
                    <div
                      className={toneCn(
                        "group flex cursor-pointer items-center gap-2 rounded-[var(--tone-radius-md)] px-2 py-1.5",
                        index === activeIndex ? "bg-[var(--tone-bg-hover)]" : "bg-transparent",
                      )}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => choose(item)}
                    >
                      <span className={toneCn("flex h-4 w-4 shrink-0 items-center justify-center", selected ? "text-[var(--tone-ink)]" : "text-transparent")}>
                        <Check size={14} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-medium text-[var(--tone-ink)]">{item.label}</span>
                        {item.sub ? <span className="truncate text-[11px] text-[var(--tone-ink-muted)]">{item.sub}</span> : null}
                      </span>
                      {item.kind === "project" ? (
                        <button
                          type="button"
                          className="hidden shrink-0 rounded p-1 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger-ink,var(--tone-ink))] group-hover:inline-flex"
                          title="删除项目"
                          aria-label={`删除项目 ${item.label}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setOpen(false);
                            onDeleteProject(item.projectId);
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      ) : null}
                      <ToneBadge tone="neutral" size="sm" icon={null}>
                        {item.count}
                      </ToneBadge>
                    </div>
                  </li>
                );
              })
            )}
          </ul>
          <div className="border-t border-[var(--tone-border-subtle)] px-3 py-1.5 text-[11px] text-[var(--tone-ink-muted)]">
            ↑↓ 选择 · Enter 确认 · Esc 关闭
          </div>
        </div>
      ) : null}
    </div>
  );
}
