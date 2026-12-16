import * as React from "react";
import { api, ApiError } from "@/lib/api";
import type { MemoryDetail, WebSourceRef } from "@/lib/api";
import { BODY_HARD_MAX, BODY_MAX, BODY_MIN, KEYWORD_MAX, KEYWORDS_MAX, TITLE_MAX, formatDateTime, nonWhitespaceCount, sourceLabel } from "@/lib/format";
import { toneToast } from "@/components/ui/toaster";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneCheckbox } from "@/components/ui/checkbox";

export function EditMemoryDialog({
  detail,
  onClose,
  onSaved,
}: {
  detail: MemoryDetail;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const memory = detail.memory;
  const [title, setTitle] = React.useState(memory.title);
  const [keywordsText, setKeywordsText] = React.useState(memory.keywords.join(", "));
  const [body, setBody] = React.useState(memory.medium.body);
  const [keepSources, setKeepSources] = React.useState<Set<number>>(() => new Set(memory.medium.sources.map((_, index) => index)));
  const [absorb, setAbsorb] = React.useState<Set<string>>(() => new Set(detail.pending_stale_events.map((event) => event.event_id)));
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [showAllSources, setShowAllSources] = React.useState(false);

  const bodyCount = nonWhitespaceCount(body);
  const bodyValid = bodyCount >= BODY_MIN && bodyCount <= BODY_HARD_MAX;
  const keywords = keywordsText
    .split(/[,，\n]/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  const keywordsValid = keywords.length <= KEYWORDS_MAX && keywords.every((word) => [...word].length <= KEYWORD_MAX);

  const toggleSource = (index: number) => {
    setKeepSources((current) => {
      const next = new Set(current);
      if (next.has(index)) {
        if (next.size > 1) next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const toggleAbsorb = (eventId: string) => {
    setAbsorb((current) => {
      const next = new Set(current);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  };

  const sources: WebSourceRef[] = memory.medium.sources.filter((_, index) => keepSources.has(index));
  const visibleSources = showAllSources ? memory.medium.sources : memory.medium.sources.slice(0, 12);

  const submit = async () => {
    setError(null);
    if (title.trim().length === 0) return setError("标题不能为空");
    if (!keywordsValid) return setError("关键词过多或过长");
    if (!bodyValid) return setError(`正文需在 ${BODY_MIN}–${BODY_HARD_MAX} 个非空白字符之间`);
    if (sources.length === 0) return setError("至少保留一个来源");
    setSaving(true);
    try {
      const result = await api.edit({
        uri: memory.uri,
        expected_revision: memory.revision,
        title: title.trim(),
        keywords,
        body,
        sources,
        acknowledge_event_ids: [...absorb],
      });
      // New revisions need a navigation text before they publish again.
      let navMessage: string | null = null;
      try {
        const runs = await api.runNav(20);
        if (runs.status !== "ok" && runs.completed === 0) navMessage = "新修订已保存，导航文本将在模型可用后生成";
        else navMessage = null;
      } catch {
        navMessage = "新修订已保存，但生成导航文本失败，可稍后重试";
      }
      toneToast.success(`已保存为 r${result.revision}`, { description: navMessage ?? "导航文本已重新生成" });
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ToneDialog
      open
      onClose={saving ? undefined : onClose}
      title={`编辑记忆 · r${memory.revision} → r${memory.revision + 1}`}
      description="保存会生成一个新修订，历史修订保持不变"
      maxWidth="xl"
      footer={
        <>
          <ToneButton variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            取消
          </ToneButton>
          <ToneButton variant="primary" size="sm" onClick={submit} loading={saving} disabled={saving || !bodyValid || !keywordsValid}>
            保存新修订
          </ToneButton>
        </>
      }
    >
      <div className="flex flex-col gap-4 pb-2">
        <div className="flex flex-col gap-1.5">
          <label className="text-[12px] font-medium text-[var(--tone-ink-secondary)]" htmlFor="edit-title">
            标题
          </label>
          <ToneInput id="edit-title" value={title} maxLength={TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-[12px] font-medium text-[var(--tone-ink-secondary)]" htmlFor="edit-keywords">
            关键词（逗号分隔）
          </label>
          <ToneInput id="edit-keywords" value={keywordsText} onChange={(event) => setKeywordsText(event.target.value)} />
          {keywordsValid ? null : <span className="text-[12px] text-[var(--tone-danger-ink)]">最多 {KEYWORDS_MAX} 个，每个不超过 {KEYWORD_MAX} 字</span>}
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[12px] font-medium text-[var(--tone-ink-secondary)]" htmlFor="edit-body">
              正文
            </label>
            <span className={bodyValid ? "text-[12px] text-[var(--tone-ink-muted)]" : "text-[12px] text-[var(--tone-danger-ink)]"}>
              {bodyCount} / {BODY_MIN}–{BODY_HARD_MAX} 非空白字符
            </span>
          </div>
          <ToneTextarea id="edit-body" rows={12} value={body} onChange={(event) => setBody(event.target.value)} />
          <span className="text-[11px] text-[var(--tone-ink-muted)]">建议保持在 {BODY_MIN}–{BODY_MAX} 字，上限 {BODY_HARD_MAX} 字。</span>
        </div>
        {detail.pending_stale_events.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] p-3">
            <span className="text-[12px] font-medium text-[var(--tone-ink-secondary)]">标记为过期的来源（勾选即表示本次修订已处理）</span>
            {detail.pending_stale_events.map((event) => (
              <ToneCheckbox
                key={event.event_id}
                checked={absorb.has(event.event_id)}
                onCheckedChange={() => toggleAbsorb(event.event_id)}
                label={`${event.reason.slice(0, 80)} · ${formatDateTime(event.created_at)}`}
                description={event.excerpt.slice(0, 160)}
              />
            ))}
          </div>
        ) : null}
        <div className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] p-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[var(--tone-ink-secondary)]">保留的来源（{keepSources.size} / {memory.medium.sources.length}）</span>
            {memory.medium.sources.length > 12 ? (
              <button type="button" className="text-[12px] text-[var(--tone-ink-muted)] underline" onClick={() => setShowAllSources((value) => !value)}>
                {showAllSources ? "收起" : `展开全部 ${memory.medium.sources.length} 条`}
              </button>
            ) : null}
          </div>
          <div className="max-h-[220px] overflow-y-auto">
            {visibleSources.map((source, index) => (
              <ToneCheckbox
                key={`${source.provider}-${source.session_id}-${source.message_id}-${index}`}
                checked={keepSources.has(index)}
                onCheckedChange={() => toggleSource(index)}
                label={sourceLabel(source)}
                description={`${formatDateTime(source.timestamp)}${source.project_id ? ` · ${source.project_id}` : ""}`}
              />
            ))}
          </div>
        </div>
        {error ? <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[12px] text-[var(--tone-danger-ink)]">{error}</div> : null}
      </div>
    </ToneDialog>
  );
}

export function DismissStaleDialog({
  detail,
  eventIds,
  onClose,
  onDone,
}: {
  detail: MemoryDetail;
  eventIds: string[];
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const events = detail.pending_stale_events.filter((event) => eventIds.includes(event.event_id));
  const [reason, setReason] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const submit = async () => {
    if (reason.trim().length === 0) return setError("请填写不采纳的原因");
    setSaving(true);
    try {
      await api.dismiss(detail.memory.uri, eventIds, reason.trim());
      toneToast.success("已忽略过期标记");
      await onDone();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <ToneDialog
      open
      onClose={saving ? undefined : onClose}
      title="忽略过期标记"
      description="这条记忆的内容仍然有效，只是不再提示下面这些来源已过期"
      maxWidth="md"
      footer={
        <>
          <ToneButton variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            取消
          </ToneButton>
          <ToneButton variant="primary" size="sm" onClick={submit} loading={saving} disabled={saving}>
            忽略
          </ToneButton>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-2">
        {events.map((event) => (
          <div key={event.event_id} className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] p-3 text-[12px]">
            <div className="text-[var(--tone-ink)]">{event.reason}</div>
            <div className="mt-1 text-[11px] text-[var(--tone-ink-muted)]">{formatDateTime(event.created_at)}</div>
          </div>
        ))}
        <div className="flex flex-col gap-1.5">
          <label className="text-[12px] font-medium text-[var(--tone-ink-secondary)]" htmlFor="dismiss-reason">
            原因
          </label>
          <ToneTextarea id="dismiss-reason" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="例如：来源已重写，但结论仍成立" />
        </div>
        {error ? <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[12px] text-[var(--tone-danger-ink)]">{error}</div> : null}
      </div>
    </ToneDialog>
  );
}

export function DeleteMemoryDialog({
  detail,
  onClose,
  onDone,
}: {
  detail: MemoryDetail;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const memory = detail.memory;
  const [ack, setAck] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const pendingRequests = 0;
  const submit = async () => {
    if (!ack) return;
    setDeleting(true);
    try {
      await api.deleteMemory(memory.uri);
      toneToast.success("记忆已永久删除", { description: memory.title });
      await onDone();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };
  return (
    <ToneDialog
      open
      onClose={deleting ? undefined : onClose}
      title="永久删除这条记忆？"
      description="该操作无法撤销，但不会删除来源会话的原始记录"
      maxWidth="md"
      footer={
        <>
          <ToneButton variant="ghost" size="sm" onClick={onClose} disabled={deleting}>
            取消
          </ToneButton>
          <ToneButton variant="destructive" size="sm" onClick={submit} loading={deleting} disabled={deleting || !ack}>
            永久删除
          </ToneButton>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-2 text-[13px]">
        <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] p-3">
          <div className="font-medium text-[var(--tone-ink)]">{memory.title}</div>
          <div className="mt-1 text-[12px] text-[var(--tone-ink-muted)]">{memory.uri}</div>
        </div>
        <div className="grid grid-cols-2 gap-2 text-[12px] text-[var(--tone-ink-secondary)]">
          <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">全部 {detail.revisions.length} 个修订</div>
          <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">全部 {detail.memory.medium.sources.length} 个来源锚点</div>
          <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">命中 {memory.hit_count} 次 · 读取 {memory.access_count} 次</div>
          <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">{detail.pending_stale_events.length} 个待处理过期标记</div>
        </div>
        <ToneCheckbox
          checked={ack}
          onCheckedChange={(checked) => setAck(checked)}
          label="我了解该记忆及其修订、来源锚点、使用记录都将被删除"
        />
        {pendingRequests > 0 ? <div className="text-[12px] text-[var(--tone-ink-muted)]">{pendingRequests} 个未完成的写入请求将一并撤回</div> : null}
        {error ? <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[12px] text-[var(--tone-danger-ink)]">{error}</div> : null}
      </div>
    </ToneDialog>
  );
}

export function DeleteProjectDialog({
  projectId,
  overview,
  onClose,
  onDone,
}: {
  projectId: string;
  overview: { projects: { project_id: string; memories: number; archived: number; pending: number }[] } | null;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const project = overview?.projects.find((entry) => entry.project_id === projectId);
  const label = projectId.replace(/\/+$/, "").split("/").pop() || projectId;
  const [typed, setTyped] = React.useState("");
  const [deleting, setDeleting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const matches = typed.trim() === label || typed.trim() === projectId;
  const submit = async () => {
    if (!matches) return;
    setDeleting(true);
    try {
      const result = await api.deleteProject(projectId, typed.trim());
      toneToast.success(`已删除项目 ${label}`, { description: `共移除 ${result.deleted_count} 条记忆` });
      await onDone();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };
  return (
    <ToneDialog
      open
      onClose={deleting ? undefined : onClose}
      title={`删除项目 ${label}？`}
      description="该操作无法撤销，但不会删除原始会话记录"
      maxWidth="md"
      footer={
        <>
          <ToneButton variant="ghost" size="sm" onClick={onClose} disabled={deleting}>
            取消
          </ToneButton>
          <ToneButton variant="destructive" size="sm" onClick={submit} loading={deleting} disabled={deleting || !matches}>
            删除项目及其记忆
          </ToneButton>
        </>
      }
    >
      <div className="flex flex-col gap-3 pb-2 text-[13px]">
        <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] p-3">
          <div className="font-medium text-[var(--tone-ink)]">{label}</div>
          <div className="mt-1 break-all text-[12px] text-[var(--tone-ink-muted)]">{projectId}</div>
        </div>
        <div className="text-[12px] text-[var(--tone-ink-secondary)]">
          将永久删除该项目的 {project?.memories ?? 0} 条记忆（其中归档 {project?.archived ?? 0} 条，待处理过期标记 {project?.pending ?? 0} 个）及其修订、来源锚点和用量记录。此操作只影响 Vestigio 的存储，不会删除任何项目文件。
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="text-[12px] font-medium text-[var(--tone-ink-secondary)]" htmlFor="confirm-project">
            请输入项目名 <span className="font-mono text-[var(--tone-ink)]">{label}</span> 以确认
          </label>
          <ToneInput id="confirm-project" value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" />
        </div>
        {error ? <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[12px] text-[var(--tone-danger-ink)]">{error}</div> : null}
      </div>
    </ToneDialog>
  );
}
