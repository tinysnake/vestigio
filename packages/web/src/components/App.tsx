import { Archive, ArchiveRestore, Pencil, RefreshCw, Search, Trash2, TriangleAlert } from "lucide-react";
import * as React from "react";
import { api, ApiError } from "@/lib/api";
import type { AdminMemorySummary, AdminOverview, MemoryDetail, WebScope } from "@/lib/api";
import { channelLabel, formatDateTime, kindLabel, projectLabel, relativeTime } from "@/lib/format";
import { toneCn } from "@/lib/tone-cn";
import { ProjectPicker, selectionFromKey, selectionKey, selectionLabel, type ScopeSelection } from "@/components/ProjectPicker";
import { DeleteMemoryDialog, DeleteProjectDialog, DismissStaleDialog, EditMemoryDialog } from "@/components/Dialogs";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneInput } from "@/components/ui/input";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTabs } from "@/components/ui/tabs";
import { toneToast } from "@/components/ui/toaster";

type StatusFilter = "all" | "pending" | "archived";
type DetailTab = "overview" | "sources" | "revisions" | "usage";

const DETAIL_TABS: { value: DetailTab; label: string }[] = [
  { value: "overview", label: "概览" },
  { value: "sources", label: "来源" },
  { value: "revisions", label: "修订" },
  { value: "usage", label: "使用" },
];

function scopeMatches(memoryScope: WebScope, selection: ScopeSelection): boolean {
  if (selection.kind === "all") return true;
  if (selection.kind === "global") return memoryScope.kind === "global";
  return memoryScope.kind === "project" && memoryScope.project_id === selection.projectId;
}

function readInitialScope(): ScopeSelection {
  if (typeof window === "undefined") return { kind: "all" };
  const params = new URLSearchParams(window.location.search);
  return selectionFromKey(params.get("scope") ?? "all");
}

function writeScopeToUrl(selection: ScopeSelection): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  const key = selectionKey(selection);
  if (key === "all") url.searchParams.delete("scope");
  else url.searchParams.set("scope", key);
  url.searchParams.delete("memory");
  window.history.replaceState(null, "", url.toString());
}

function isPending(memory: AdminMemorySummary): boolean {
  return memory.pending_stale_count > 0 || memory.state === "medium_ready";
}

function stateBadge(memory: { state: string; pending_stale_count?: number }) {
  if (memory.state === "published") return <ToneBadge tone="success" size="sm">已发布</ToneBadge>;
  if (memory.state === "archived") return <ToneBadge tone="neutral" size="sm">已归档</ToneBadge>;
  return <ToneBadge tone="warning" size="sm">待生成导航</ToneBadge>;
}

export function App() {
  const [overview, setOverview] = React.useState<AdminOverview | null>(null);
  const [overviewError, setOverviewError] = React.useState<string | null>(null);
  const [loadingOverview, setLoadingOverview] = React.useState(true);
  const [selection, setSelection] = React.useState<ScopeSelection>(() => readInitialScope());
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>("all");
  const [query, setQuery] = React.useState("");
  const [selectedUri, setSelectedUri] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<MemoryDetail | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [tab, setTab] = React.useState<DetailTab>("overview");
  const [dialog, setDialog] = React.useState<
    | { kind: "edit"; detail: MemoryDetail }
    | { kind: "dismiss"; detail: MemoryDetail; eventIds: string[] }
    | { kind: "deleteMemory"; detail: MemoryDetail }
    | { kind: "deleteProject"; projectId: string }
    | null
  >(null);
  const [busyUri, setBusyUri] = React.useState<string | null>(null);

  const loadOverview = React.useCallback(async () => {
    try {
      const next = await api.overview();
      setOverview(next);
      setOverviewError(null);
    } catch (error) {
      setOverviewError(error instanceof ApiError ? error.message : String(error));
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  React.useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const loadDetail = React.useCallback(async (uri: string | null, silent = false) => {
    if (uri === null) {
      setDetail(null);
      return;
    }
    if (!silent) setDetailLoading(true);
    try {
      const next = await api.memory(uri);
      setDetail(next);
    } catch (error) {
      if (!silent) toneToast.error("读取记忆失败", { description: error instanceof ApiError ? error.message : String(error) });
      setDetail(null);
    } finally {
      if (!silent) setDetailLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadDetail(selectedUri);
  }, [selectedUri, loadDetail]);

  const scopeSelection = React.useMemo<ScopeSelection>(() => selection, [selection]);

  const scopedMemories = React.useMemo(() => {
    const memories = overview?.memories ?? [];
    return memories.filter((memory) => scopeMatches(memory.scope, scopeSelection));
  }, [overview, scopeSelection]);

  const counts = React.useMemo(() => {
    const archived = scopedMemories.filter((memory) => memory.state === "archived").length;
    const pending = scopedMemories.filter((memory) => isPending(memory)).length;
    return { all: scopedMemories.length, pending, archived };
  }, [scopedMemories]);

  const visibleMemories = React.useMemo(() => {
    const text = query.trim().toLowerCase();
    const filtered = scopedMemories.filter((memory) => {
      if (statusFilter === "pending" && !isPending(memory)) return false;
      if (statusFilter === "archived" && memory.state !== "archived") return false;
      if (statusFilter === "all" && false) return false;
      if (text.length > 0) {
        const haystack = `${memory.title} ${memory.keywords.join(" ")} ${memory.uri}`.toLowerCase();
        if (!haystack.includes(text)) return false;
      }
      return true;
    });
    return [...filtered].sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "") || a.title.localeCompare(b.title));
  }, [scopedMemories, statusFilter, query]);

  // Keep the selection valid when the list changes.
  React.useEffect(() => {
    if (visibleMemories.length === 0) {
      if (selectedUri !== null) {
        setSelectedUri(null);
        setDetail(null);
      }
      return;
    }
    if (selectedUri === null || !visibleMemories.some((memory) => memory.uri === selectedUri)) {
      const fromUrl = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("memory") : null;
      const target = fromUrl !== null && visibleMemories.some((memory) => memory.uri === fromUrl) ? fromUrl : visibleMemories[0]!.uri;
      setSelectedUri(target);
    }
  }, [visibleMemories, selectedUri]);

  const selectScope = (next: ScopeSelection) => {
    setSelection(next);
    setStatusFilter("all");
    setSelectedUri(null);
    setDetail(null);
    writeScopeToUrl(next);
  };

  const selectMemory = (uri: string) => {
    setSelectedUri(uri);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("memory", uri);
      window.history.replaceState(null, "", url.toString());
    }
  };

  const refreshAll = async (uri?: string | null) => {
    await loadOverview();
    const target = uri === undefined ? selectedUri : uri;
    if (target !== null) await loadDetail(target, true);
  };

  const setArchived = async (memory: { uri: string; state: string }) => {
    setBusyUri(memory.uri);
    try {
      if (memory.state === "archived") {
        await api.restore(memory.uri);
        toneToast.success("已恢复记忆");
      } else {
        await api.archive(memory.uri);
        toneToast.success("已归档记忆", { description: "归档后会从搜索和注入中移除，可随时恢复" });
      }
      await refreshAll(memory.uri);
    } catch (error) {
      toneToast.error("操作失败", { description: error instanceof ApiError ? error.message : String(error) });
    } finally {
      setBusyUri(null);
    }
  };

  const deleteProjectDone = async (projectId: string) => {
    if (selection.kind === "project" && selection.projectId === projectId) {
      const next: ScopeSelection = { kind: "all" };
      setSelection(next);
      writeScopeToUrl(next);
    }
    setSelectedUri(null);
    setDetail(null);
    await loadOverview();
  };

  const selectedMemory = visibleMemories.find((memory) => memory.uri === selectedUri) ?? null;
  const currentScopeLabel = selectionLabel(selection);
  const noProjects = (overview?.projects.length ?? 0) === 0;

  return (
    <div className="tone-app flex h-screen min-h-0 flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)]">
      <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-4">
        <span className="select-none text-[15px] font-semibold tracking-tight">Vestigio</span>
        <ProjectPicker overview={overview} selection={selection} onSelect={selectScope} onDeleteProject={(projectId) => setDialog({ kind: "deleteProject", projectId })} />
        <div className="ml-auto w-[260px] max-w-[40vw]">
          <ToneInput
            size="sm"
            placeholder="搜索记忆"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            leadingIcon={<Search size={14} />}
            clearable
            onClear={() => setQuery("")}
            aria-label="搜索记忆"
          />
        </div>
      </header>

      {overviewError !== null ? (
        <div className="flex items-center gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-danger-soft)] px-4 py-2 text-[12px] text-[var(--tone-danger-ink)]">
          <TriangleAlert size={14} />
          <span className="flex-1">无法连接守护进程：{overviewError}</span>
          <ToneButton variant="ghost" size="xs" onClick={() => void loadOverview()}>
            重试
          </ToneButton>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[300px] shrink-0 flex-col border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-sidebar,var(--tone-bg-surface))]">
          <div className="flex shrink-0 flex-col gap-2 border-b border-[var(--tone-border-subtle)] px-3 py-3">
            <div className="flex items-center justify-between">
              <span className="truncate text-[13px] font-medium">{currentScopeLabel}</span>
              <ToneButton variant="ghost" size="icon-sm" title="刷新" aria-label="刷新" onClick={() => void refreshAll()}>
                <RefreshCw size={14} />
              </ToneButton>
            </div>
            <div className="flex gap-1" role="tablist" aria-label="记忆状态筛选">
              {(
                [
                  { key: "all", label: "全部", value: counts.all },
                  { key: "pending", label: "待处理", value: counts.pending },
                  { key: "archived", label: "已归档", value: counts.archived },
                ] as const
              ).map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === entry.key}
                  onClick={() => setStatusFilter(entry.key)}
                  className={toneCn(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-[12px] font-medium",
                    statusFilter === entry.key
                      ? "bg-[var(--tone-bg-selected,var(--tone-bg-hover))] text-[var(--tone-ink)]"
                      : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                  )}
                >
                  {entry.label}
                  <span className="text-[11px] text-[var(--tone-ink-muted)]">{entry.value}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {loadingOverview ? (
              <div className="flex items-center justify-center py-16"><ToneSpinner /></div>
            ) : overviewError !== null ? (
              <div className="px-2 py-8 text-center text-[12px] text-[var(--tone-ink-muted)]">守护进程未连接，列表不可用</div>
            ) : visibleMemories.length === 0 ? (
              <div className="px-2 py-8 text-center text-[12px] text-[var(--tone-ink-muted)]">
                {query.trim().length > 0
                  ? "没有匹配搜索的记忆"
                  : noProjects && selection.kind === "all"
                    ? "还没有任何记忆"
                    : statusFilter === "archived"
                      ? "这个作用域下没有归档记忆"
                      : statusFilter === "pending"
                        ? "这个作用域下没有待处理的记忆"
                        : "这个作用域下还没有记忆"}
              </div>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {visibleMemories.map((memory) => {
                  const selected = memory.uri === selectedUri;
                  return (
                    <li key={memory.uri}>
                      <button
                        type="button"
                        onClick={() => selectMemory(memory.uri)}
                        className={toneCn(
                          "flex w-full flex-col gap-1 rounded-[var(--tone-radius-md)] px-2.5 py-2 text-left",
                          selected ? "bg-[var(--tone-bg-selected,var(--tone-bg-hover))]" : "hover:bg-[var(--tone-bg-hover)]",
                        )}
                      >
                        <span className="line-clamp-2 text-[13px] font-medium leading-snug text-[var(--tone-ink)]">{memory.title}</span>
                        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--tone-ink-muted)]">
                          <span className="rounded bg-[var(--tone-bg-subtle)] px-1 py-0.5 font-mono">r{memory.revision}</span>
                          {memory.state === "archived" ? <span>已归档</span> : memory.state === "medium_ready" ? <span className="text-[var(--tone-warning-ink,var(--tone-ink))]">待生成导航</span> : null}
                          {memory.pending_stale_count > 0 ? (
                            <span className="text-[var(--tone-warning-ink,var(--tone-ink))]">{memory.pending_stale_count} 待处理</span>
                          ) : null}
                          <span className="ml-auto">{relativeTime(memory.updated_at)}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>

        <main className="min-w-0 flex-1 overflow-y-auto">
          {detailLoading ? (
            <div className="flex h-full items-center justify-center"><ToneSpinner size="lg" /></div>
          ) : detail === null ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[13px] text-[var(--tone-ink-muted)]">
              <div className="text-[15px] font-medium text-[var(--tone-ink-secondary)]">{selectedMemory === null ? "选择一条记忆查看详情" : "记忆不存在或已被删除"}</div>
              <div>在左侧列表选择一条记忆，查看它的内容、来源、修订和使用记录。</div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-[880px] flex-col gap-4 px-6 py-5">
              <div className="flex flex-col gap-2">
                <div className="flex items-start gap-3">
                  <h1 className="min-w-0 flex-1 text-[19px] font-semibold leading-snug tracking-tight">{detail.memory.title}</h1>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <ToneButton variant="secondary" size="sm" onClick={() => setDialog({ kind: "edit", detail })}>
                      <Pencil size={13} /> 编辑
                    </ToneButton>
                    <ToneButton variant="secondary" size="sm" loading={busyUri === detail.memory.uri} disabled={busyUri === detail.memory.uri} onClick={() => void setArchived(detail.memory)}>
                      {detail.memory.state === "archived" ? <><ArchiveRestore size={13} /> 恢复</> : <><Archive size={13} /> 归档</>}
                    </ToneButton>
                    <ToneButton variant="ghost" size="sm" className="text-[var(--tone-danger-ink)]" onClick={() => setDialog({ kind: "deleteMemory", detail })}>
                      <Trash2 size={13} /> 删除
                    </ToneButton>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {stateBadge({ state: detail.memory.state })}
                  <ToneBadge tone="neutral" size="sm" icon={null}>r{detail.memory.revision}</ToneBadge>
                  <ToneBadge tone="neutral" size="sm" icon={null}>
                    {detail.memory.scope.kind === "global" ? "全局" : projectLabel(detail.memory.scope.project_id)}
                  </ToneBadge>
                  {detail.pending_stale_events.length > 0 ? (
                    <ToneBadge tone="warning" size="sm">{detail.pending_stale_events.length} 个待处理过期标记</ToneBadge>
                  ) : null}
                  <span className="text-[11px] text-[var(--tone-ink-muted)]">更新于 {formatDateTime(detail.memory.updated_at)}</span>
                </div>
                <div className="truncate font-mono text-[11px] text-[var(--tone-ink-muted)]">{detail.memory.uri}</div>
              </div>

              {detail.memory.state === "medium_ready" ? (
                <div className="flex items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[12px] text-[var(--tone-ink-secondary)]">
                  <span className="flex-1">这个修订还没有生成导航文本，暂时不会被搜索和注入找到。</span>
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    onClick={async () => {
                      try {
                        const runs = await api.runNav(5);
                        if (runs.status !== "ok" && runs.completed === 0) toneToast.warning("未能生成导航文本", { description: "模型尚未配置，配置后可重试" });
                        else toneToast.success("导航文本已生成");
                        await refreshAll();
                      } catch (error) {
                        toneToast.error("生成导航文本失败", { description: error instanceof ApiError ? error.message : String(error) });
                      }
                    }}
                  >
                    立即生成导航
                  </ToneButton>
                </div>
              ) : null}

              <ToneTabs items={DETAIL_TABS} value={tab} onChange={setTab} ariaLabel="记忆详情" />

              {tab === "overview" ? (
                <div className="flex flex-col gap-4">
                  {detail.pending_stale_events.length > 0 ? (
                    <section className="flex flex-col gap-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] p-4">
                      <div className="flex items-center gap-2">
                        <TriangleAlert size={14} className="text-[var(--tone-warning-ink,var(--tone-ink))]" />
                        <h2 className="text-[13px] font-medium">待处理的过期标记</h2>
                      </div>
                      <div className="flex flex-col gap-2">
                        {detail.pending_stale_events.map((event) => (
                          <div key={event.event_id} className="flex items-start gap-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
                            <div className="min-w-0 flex-1 text-[12px]">
                              <div className="text-[var(--tone-ink)]">{event.reason}</div>
                              {event.excerpt ? <div className="mt-1 line-clamp-2 text-[11px] text-[var(--tone-ink-muted)]">{event.excerpt}</div> : null}
                              <div className="mt-1 text-[11px] text-[var(--tone-ink-muted)]">
                                {formatDateTime(event.created_at)} · {event.producer === "detector" ? "自动检测" : "代理报告"} · 观察于 r{event.observed_revision}
                              </div>
                            </div>
                            <ToneButton variant="secondary" size="xs" onClick={() => setDialog({ kind: "dismiss", detail, eventIds: [event.event_id] })}>
                              忽略
                            </ToneButton>
                          </div>
                        ))}
                      </div>
                      {detail.pending_stale_events.length > 1 ? (
                        <div>
                          <ToneButton variant="ghost" size="xs" onClick={() => setDialog({ kind: "dismiss", detail, eventIds: detail.pending_stale_events.map((event) => event.event_id) })}>
                            全部忽略…
                          </ToneButton>
                        </div>
                      ) : null}
                    </section>
                  ) : null}

                  <section className="flex flex-col gap-2">
                    <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">正文</h2>
                    <div className="whitespace-pre-wrap rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] p-4 text-[14px] leading-relaxed text-[var(--tone-ink)]">
                      {detail.memory.medium.body}
                    </div>
                  </section>

                  {detail.memory.nav !== null ? (
                    <section className="flex flex-col gap-2">
                      <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">导航文本</h2>
                      <div className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] px-4 py-3 text-[13px] leading-relaxed text-[var(--tone-ink)]">
                        {detail.memory.nav.text}
                      </div>
                    </section>
                  ) : null}

                  <section className="flex flex-col gap-2">
                    <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">关键词</h2>
                    {detail.memory.keywords.length === 0 ? (
                      <div className="text-[12px] text-[var(--tone-ink-muted)]">没有关键词</div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {detail.memory.keywords.map((keyword) => (
                          <span key={keyword} className="rounded-full bg-[var(--tone-bg-subtle)] px-2.5 py-1 text-[12px] text-[var(--tone-ink-secondary)]">{keyword}</span>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
                    <Stat label="被命中" value={`${detail.memory.hit_count} 次`} />
                    <Stat label="被读取" value={`${detail.memory.access_count} 次`} />
                    <Stat label="最近使用" value={relativeTime(detail.memory.last_access_at)} />
                    <Stat label="创建时间" value={formatDateTime(detail.memory.created_at).slice(0, 10)} />
                  </section>
                </div>
              ) : null}

              {tab === "sources" ? (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">当前修订的来源锚点（{detail.memory.medium.sources.length}）</h2>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {detail.memory.medium.sources.map((source, index) => (
                      <div key={`${source.provider}-${source.session_id}-${source.message_id}-${index}`} className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2 text-[12px]">
                          <span className="font-medium text-[var(--tone-ink)]">{source.provider}</span>
                          <span className="font-mono text-[11px] text-[var(--tone-ink-muted)]">session {source.session_id}</span>
                          <span className="font-mono text-[11px] text-[var(--tone-ink-muted)]">message {source.message_id}</span>
                          <span className="ml-auto text-[11px] text-[var(--tone-ink-muted)]">{formatDateTime(source.timestamp)}</span>
                        </div>
                        <div className="mt-1 text-[11px] text-[var(--tone-ink-muted)]">
                          {source.project_id ? <span>项目 {source.project_id} · </span> : null}
                          {source.parent_message_id ? <span>回复 {source.parent_message_id} · </span> : null}
                          {source.locator ? <span>{source.locator}</span> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {tab === "revisions" ? (
                <div className="flex flex-col gap-2">
                  <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">修订历史（{detail.revisions.length}）</h2>
                  {[...detail.revisions].sort((a, b) => b.revision - a.revision).map((revision) => (
                    <RevisionItem key={revision.revision} revision={revision} current={revision.revision === detail.memory.revision} />
                  ))}
                </div>
              ) : null}

              {tab === "usage" ? (
                <div className="flex flex-col gap-4">
                  <section className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
                    <Stat label="命中总数" value={`${detail.usage.hit} 次`} />
                    <Stat label="读取总数" value={`${detail.usage.access} 次`} />
                    <Stat label="注入回执" value={`${detail.receipts.length} 条`} />
                    <Stat label="最近使用" value={relativeTime(detail.memory.last_access_at)} />
                  </section>
                  <section className="flex flex-col gap-2">
                    <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">按渠道统计</h2>
                    {detail.usage.by_channel.length === 0 ? (
                      <div className="text-[12px] text-[var(--tone-ink-muted)]">还没有使用记录</div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {detail.usage.by_channel.map((entry) => (
                          <div key={`${entry.kind}-${entry.channel}`} className="flex items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] px-3 py-2 text-[12px]">
                            <span className="text-[var(--tone-ink)]">{kindLabel(entry.kind)}</span>
                            <span className="text-[var(--tone-ink-muted)]">{channelLabel(entry.channel)}</span>
                            <span className="ml-auto font-medium">{entry.count} 次</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                  <section className="flex flex-col gap-2">
                    <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">最近访问（{detail.recent_access.length}）</h2>
                    {detail.recent_access.length === 0 ? (
                      <div className="text-[12px] text-[var(--tone-ink-muted)]">还没有命中或读取记录</div>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {detail.recent_access.slice(0, 30).map((event) => (
                          <div key={event.event_id} className="flex flex-wrap items-center gap-2 border-b border-[var(--tone-border-subtle)] px-1 py-1.5 text-[12px] last:border-0">
                            <span className="text-[var(--tone-ink)]">{kindLabel(event.kind)}</span>
                            <span className="text-[var(--tone-ink-muted)]">{channelLabel(event.channel)}</span>
                            <span className="font-mono text-[11px] text-[var(--tone-ink-muted)]">r{event.revision}</span>
                            <span className="font-mono text-[11px] text-[var(--tone-ink-muted)]">{event.session_id.slice(0, 12)}</span>
                            <span className="ml-auto text-[11px] text-[var(--tone-ink-muted)]">{formatDateTime(event.at)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                  <section className="flex flex-col gap-2">
                    <h2 className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">注入回执（{detail.receipts.length}）</h2>
                    {detail.receipts.length === 0 ? (
                      <div className="text-[12px] text-[var(--tone-ink-muted)]">这条记忆还没有被注入到会话中</div>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {detail.receipts.slice(0, 30).map((receipt, index) => (
                          <div key={`${receipt.session_id}-${receipt.input_id}-${index}`} className="flex flex-wrap items-center gap-2 border-b border-[var(--tone-border-subtle)] px-1 py-1.5 text-[12px] last:border-0">
                            <span className="text-[var(--tone-ink)]">{receipt.branch_ref || "会话"}</span>
                            <span className="font-mono text-[11px] text-[var(--tone-ink-muted)]">r{receipt.revision}</span>
                            <span className="font-mono text-[11px] text-[var(--tone-ink-muted)]">{receipt.session_id.slice(0, 12)}</span>
                            <span className="ml-auto text-[11px] text-[var(--tone-ink-muted)]">{formatDateTime(receipt.committed_at)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              ) : null}
            </div>
          )}
        </main>
      </div>

      {dialog?.kind === "edit" ? (
        <EditMemoryDialog detail={dialog.detail} onClose={() => setDialog(null)} onSaved={() => refreshAll(dialog.detail.memory.uri)} />
      ) : null}
      {dialog?.kind === "dismiss" ? (
        <DismissStaleDialog detail={dialog.detail} eventIds={dialog.eventIds} onClose={() => setDialog(null)} onDone={() => refreshAll(dialog.detail.memory.uri)} />
      ) : null}
      {dialog?.kind === "deleteMemory" ? (
        <DeleteMemoryDialog
          detail={dialog.detail}
          onClose={() => setDialog(null)}
          onDone={async () => {
            setSelectedUri(null);
            setDetail(null);
            await loadOverview();
          }}
        />
      ) : null}
      {dialog?.kind === "deleteProject" ? (
        <DeleteProjectDialog projectId={dialog.projectId} overview={overview} onClose={() => setDialog(null)} onDone={() => deleteProjectDone(dialog.projectId)} />
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
      <span className="text-[11px] text-[var(--tone-ink-muted)]">{label}</span>
      <span className="text-[13px] font-medium text-[var(--tone-ink)]">{value}</span>
    </div>
  );
}

function RevisionItem({ revision, current }: { revision: MemoryDetail["revisions"][number]; current: boolean }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)]">
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen((value) => !value)}>
        <span className="rounded bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[11px]">r{revision.revision}</span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{revision.title}</span>
        {current ? <span className="text-[11px] text-[var(--tone-ink-muted)]">当前</span> : null}
        <span className="text-[11px] text-[var(--tone-ink-muted)]">{formatDateTime(revision.updated_at)}</span>
      </button>
      {open ? (
        <div className="border-t border-[var(--tone-border-subtle)] px-3 py-3 text-[13px]">
          <div className="whitespace-pre-wrap leading-relaxed">{revision.medium.body}</div>
          {revision.keywords.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1">
              {revision.keywords.map((keyword) => (
                <span key={keyword} className="rounded-full bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--tone-ink-secondary)]">{keyword}</span>
              ))}
            </div>
          ) : null}
          <div className="mt-2 text-[11px] text-[var(--tone-ink-muted)]">来源 {revision.medium.sources.length} 个 · {revision.medium.body_char_count} 字符</div>
        </div>
      ) : null}
    </div>
  );
}
