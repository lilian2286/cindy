import { useEffect, useState } from 'react';
import { FolderPlus, Plus, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import type { FeishuGroupBotPolicy, FeishuGroupBotPolicyPatch } from '../../../shared/botImConnection';
import type { BotProjectOption } from '../../../shared/botWorkbench';
import { useBotTranslation } from './botPronounContext';

type WikiMode = 'inherit' | 'off' | 'selected' | 'all';

function sameSelection(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every(value => b.includes(value));
}

export function FeishuGuestReadScope({
  botId,
  policy,
  onSave,
}: {
  botId: string;
  policy: FeishuGroupBotPolicy;
  onSave: (patch: FeishuGroupBotPolicyPatch) => Promise<void>;
}) {
  const { t } = useBotTranslation();
  const currentRoots = policy.guestProjects?.roots ?? (policy.projectDir ? [policy.projectDir] : []);
  const spaces = policy.guestWiki?.spaces;
  const currentMode = policy.guestWikiMode === 'custom'
    ? spaces === 'all' ? 'all' : 'selected'
    : policy.guestWikiMode ?? 'inherit';
  const currentIds = spaces && spaces !== 'all' ? spaces : [];
  const [roots, setRoots] = useState(currentRoots);
  const [linked, setLinked] = useState<BotProjectOption[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    let current = true;
    const projects = window.electronAPI.localDb?.bots?.projects;
    if (!projects || !botId) return;
    void projects.list(botId).then(options => {
      if (current) setLinked(options.filter(item => item.linked && item.available && !item.deviceId));
    }).catch(() => {
      if (current) setLoadFailed(true);
    });
    return () => { current = false; };
  }, [botId]);
  const suggestions = linked.filter(item => !roots.includes(item.path));
  const [mode, setMode] = useState<WikiMode>(currentMode);
  const [draft, setDraft] = useState(currentIds.join(', '));
  const [busy, setBusy] = useState<'picking' | 'saving' | null>(null);
  const ids = [...new Set(draft.split(/[\s,，、]+/).filter(Boolean))];
  const invalid = mode === 'selected' && (!ids.length || ids.length > 50 || ids.some(id => !/^[1-9][0-9]{0,23}$/.test(id)));
  const rootsChanged = !sameSelection(currentRoots, roots);
  const wikiChanged = mode !== currentMode || (mode === 'selected' && !sameSelection(currentIds, ids));
  const off = t('bots.channels.groups.feishuPolicy.scope.off');
  const all = t('bots.channels.groups.feishuPolicy.scope.all');

  const pick = async () => {
    setBusy('picking');
    try {
      const { success, path } = await window.electronAPI.dialog.showOpenDirectory();
      if (success && path && !roots.includes(path)) setRoots([...roots, path]);
    } catch {
      toast.error(t('ccAgent.sidebar.selectFolderFailed'));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (busy || invalid || (!rootsChanged && !wikiChanged)) return;
    setBusy('saving');
    try {
      await onSave({
        ...(rootsChanged ? { guestProjectRoots: [...roots] } : {}),
        ...(wikiChanged ? { guestWikiSpaces: mode === 'selected' ? ids : mode } : {}),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <p className="text-12 leading-snug text-[var(--text-secondary)]">
        {t('bots.channels.groups.feishuPolicy.scope.hint')}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-13 font-medium text-[var(--settings-section-title)]">
          {t('bots.channels.groups.feishuPolicy.scope.local')}
        </span>
        <Button variant="secondary" compact size="xs" disabled={!!busy || roots.length >= 12} onClick={() => void pick()}>
          <FolderPlus size={14} aria-hidden />
          {t('bots.channels.groups.feishuPolicy.scope.add')}
        </Button>
      </div>
      {roots.length ? roots.map(root => (
        <div key={root} className="flex min-w-0 items-center justify-between gap-2">
          <span dir="auto" className="min-w-0 font-mono text-12 text-[var(--text-primary)] [overflow-wrap:anywhere]">{root}</span>
          <Button
            variant="secondary"
            tone="quiet"
            size="xs"
            className="w-6 px-0"
            aria-label={t('bots.channels.groups.feishuPolicy.scope.remove', { path: root })}
            disabled={!!busy}
            onClick={() => setRoots(roots.filter(path => path !== root))}
          >
            <X size={14} aria-hidden />
          </Button>
        </div>
      )) : (
        <p className="text-12 text-[var(--text-secondary)]">{t('bots.channels.groups.feishuPolicy.scope.empty')}</p>
      )}
      {loadFailed ? <p className="text-12 text-[var(--text-secondary)]">{t('bots.projects.failed')}</p> : null}
      {suggestions.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-12 text-[var(--text-secondary)]">{t('bots.channels.groups.feishuPolicy.scope.linked')}</p>
          {suggestions.map(project => (
            <div key={project.id} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 font-mono text-12 [overflow-wrap:anywhere]" dir="auto">{project.path}</span>
              <Button variant="secondary" compact size="xs" disabled={!!busy || roots.length >= 12}
                aria-label={t('bots.channels.groups.feishuPolicy.scope.choose', { path: project.path })}
                onClick={() => setRoots([...roots, project.path])}>
                <Plus size={14} aria-hidden />
                {t('bots.channels.groups.feishuPolicy.scope.add')}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <FormField
        label={t('bots.channels.groups.feishuPolicy.scope.wiki')}
        hint={mode === 'inherit' && currentMode === 'inherit' ? t('bots.channels.groups.feishuPolicy.scope.inherited', {
          scope: spaces === 'all' ? all : currentIds.join(', ') || off,
        }) : undefined}
      >
        {control => (
          <Select
            {...control}
            label={t('bots.channels.groups.feishuPolicy.scope.wiki')}
            size="compact"
            width="full"
            value={mode}
            disabled={!!busy}
            options={[
              { value: 'inherit', label: t('bots.channels.groups.feishuPolicy.scope.inherit') },
              { value: 'off', label: off },
              { value: 'selected', label: t('bots.channels.groups.feishuPolicy.scope.selected') },
              { value: 'all', label: all },
            ]}
            onValueChange={value => {
              if (value === 'inherit' || value === 'off' || value === 'selected' || value === 'all') setMode(value);
            }}
          />
        )}
      </FormField>
      {mode === 'selected' ? (
        <FormField
          label={t('bots.channels.groups.feishuPolicy.scope.ids')}
          hint={t('bots.channels.groups.feishuPolicy.scope.idsHint')}
          error={invalid && draft ? t('bots.channels.groups.feishuPolicy.scope.invalid') : undefined}
        >
          {control => <Input {...control} mono value={draft} onChange={setDraft} disabled={!!busy} spellCheck={false} />}
        </FormField>
      ) : null}
      {rootsChanged || wikiChanged ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" size="sm" compact disabled={!!busy} onClick={() => {
            setRoots(currentRoots);
            setMode(currentMode);
            setDraft(currentIds.join(', '));
          }}>
            {t('bots.cancel')}
          </Button>
          <Button size="sm" compact loading={busy === 'saving'} disabled={!!busy || invalid} onClick={() => void save()}>
            {t('bots.channels.groups.feishuPolicy.scope.save')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
