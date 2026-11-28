import { useEffect, useMemo, useState } from 'react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { FocusSubnav } from '@/components/focus/FocusSubnav';
import { useAppState } from '@/store/AppContext';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Plus, Edit2, Trash2, ListPlus, Clock } from 'lucide-react';
import { FocusSubject, WindowGroupItem } from '@/types';
import { matchesWindowGroupItem } from '@/lib/windowGroupMatcher';
import { buildMonitoringRows, compileMergedFocusSegments } from '@/lib/analyticsReadModel';

type SelectableProfile = {
  id: string;
  classificationKey: string;
  displayName: string;
  objectType: 'AppWindow' | 'BrowserTab' | 'Desktop';
  processName: string;
};

function toCanonicalObjectType(input: string) {
  const normalized = input.trim().toLowerCase();
  if (normalized === 'appwindow') {
    return 'AppWindow';
  }
  if (normalized === 'browsertab') {
    return 'BrowserTab';
  }
  if (normalized === 'desktop') {
    return 'Desktop';
  }
  return undefined;
}

function hasPatternMatcher(item: WindowGroupItem) {
  return Boolean(item.matchMode === 'pattern' || item.namePattern || item.typePattern || item.processPattern);
}

function formatDurationSeconds(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const remain = total % 60;
  return `${minutes}分 ${remain}秒`;
}

export default function FocusSubjectsPage() {
  const { state, addSubject, updateSubject, deleteSubject, addToQueue, updateUiState } = useAppState({ includeRuntime: false });
  const electronActivityEnabled = Boolean(window.desktopApi?.isElectron && window.desktopApi.getFocusTotals);
  const [todaySessions, setTodaySessions] = useState(state.sessions);
  const [focusTotals, setFocusTotals] = useState<Array<{ classificationKey: string; seconds: number }>>([]);
  const focusSubjectsUi = state.uiState.focusSubjects;
  const updateFocusSubjectsUi = (partial: Partial<typeof focusSubjectsUi>) => {
    updateUiState({
      focusSubjects: partial as typeof focusSubjectsUi,
    });
  };
  const modalOpen = focusSubjectsUi.modalOpen;
  const editing = state.subjects.find(subject => subject.id === focusSubjectsUi.editingSubjectId) ?? null;
  const title = focusSubjectsUi.title;
  const defaultMinutes = focusSubjectsUi.defaultMinutes;
  const selectedWindows = focusSubjectsUi.selectedWindows;
  const manualNamePattern = focusSubjectsUi.manualNamePattern;
  const manualTypePattern = focusSubjectsUi.manualTypePattern;
  const manualProcessPattern = focusSubjectsUi.manualProcessPattern;
  const setModalOpen = (modalOpen: boolean) => updateFocusSubjectsUi({ modalOpen });
  const setTitle = (title: string) => updateFocusSubjectsUi({ title });
  const setDefaultMinutes = (defaultMinutes: number) => updateFocusSubjectsUi({ defaultMinutes });
  const setSelectedWindows = (updater: WindowGroupItem[] | ((prev: WindowGroupItem[]) => WindowGroupItem[])) =>
    updateFocusSubjectsUi({
      selectedWindows: typeof updater === 'function' ? updater(selectedWindows) : updater,
    });
  const setManualNamePattern = (manualNamePattern: string) => updateFocusSubjectsUi({ manualNamePattern });
  const setManualTypePattern = (manualTypePattern: string) => updateFocusSubjectsUi({ manualTypePattern });
  const setManualProcessPattern = (manualProcessPattern: string) => updateFocusSubjectsUi({ manualProcessPattern });

  const openCreate = () => {
    updateFocusSubjectsUi({
      modalOpen: true,
      editingSubjectId: null,
      title: '',
      defaultMinutes: 25,
      selectedWindows: [],
      manualNamePattern: '',
      manualTypePattern: '',
      manualProcessPattern: '',
    });
  };

  const openEdit = (subject: FocusSubject) => {
    updateFocusSubjectsUi({
      modalOpen: true,
      editingSubjectId: subject.id,
      title: subject.title,
      defaultMinutes: subject.defaultMinutes,
      selectedWindows: [...subject.windowGroup],
      manualNamePattern: '',
      manualTypePattern: '',
      manualProcessPattern: '',
    });
  };

  const handleSave = () => {
    const nextTitle = title.trim();
    if (!nextTitle) {
      return;
    }

    const now = new Date().toISOString();
    const safeMinutes = Number.isFinite(defaultMinutes) ? Math.max(1, Math.min(240, Math.floor(defaultMinutes))) : 25;

    if (editing) {
      updateSubject({
        ...editing,
        title: nextTitle,
        defaultMinutes: safeMinutes,
        windowGroup: selectedWindows,
        updatedAt: now,
      });
    } else {
      addSubject({
        id: `sub-${Date.now()}`,
        title: nextTitle,
        defaultMinutes: safeMinutes,
        windowGroup: selectedWindows,
        createdAt: now,
        updatedAt: now,
      });
    }

    updateFocusSubjectsUi({
      modalOpen: false,
      editingSubjectId: null,
      title: '',
      defaultMinutes: 25,
      selectedWindows: [],
      manualNamePattern: '',
      manualTypePattern: '',
      manualProcessPattern: '',
    });
  };

  const toggleWindow = (profile: SelectableProfile) => {
    setSelectedWindows(prev => {
      const exists = prev.some(item => item.classificationKey === profile.classificationKey);
      if (exists) {
        return prev.filter(item => item.classificationKey !== profile.classificationKey);
      }
      return [
        ...prev,
        {
          classificationKey: profile.classificationKey,
          displayName: profile.displayName,
          objectType: profile.objectType,
          processName: profile.processName,
          matchMode: 'exact',
        },
      ];
    });
  };

  const removeWindowGroupItem = (classificationKey: string) => {
    setSelectedWindows(prev => prev.filter(item => item.classificationKey !== classificationKey));
  };

  const addManualRule = () => {
    const namePattern = manualNamePattern.trim();
    const typePattern = manualTypePattern.trim();
    const processPattern = manualProcessPattern.trim();
    const canonicalType = toCanonicalObjectType(typePattern);
    const displayName = `规则: 名称 ${namePattern || '*'} / 类型 ${typePattern || '*'} / 进程 ${processPattern || '*'}`;

    setSelectedWindows(prev => [
      ...prev,
      {
        classificationKey: `subject-rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        displayName,
        objectType: canonicalType,
        matchMode: 'pattern',
        namePattern: namePattern || undefined,
        typePattern: typePattern || undefined,
        processPattern: processPattern || undefined,
      },
    ]);

    setManualNamePattern('');
    setManualTypePattern('');
    setManualProcessPattern('');
  };

  const handleAddToQueue = (subject: FocusSubject) => {
    addToQueue({
      id: `q-${Date.now()}`,
      itemType: 'Subject',
      title: subject.title,
      durationMinutes: subject.defaultMinutes,
      windowGroup: subject.windowGroup,
      sourceSubjectId: subject.id,
      orderIndex: state.queue.length,
    });
  };

  const recordGapSeconds = state.preferences.recordWindowThresholdSeconds;

  useEffect(() => {
    if (!electronActivityEnabled) {
      setTodaySessions(state.sessions);
    }
  }, [electronActivityEnabled, state.sessions]);

  useEffect(() => {
    if (!electronActivityEnabled) {
      return;
    }

    let disposed = false;
    let loading = false;
    const load = async () => {
      if (disposed || loading) return;
      loading = true;
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      try {
        const result = await window.desktopApi!.getFocusTotals({
          startMs: todayStart.getTime(),
          endMs: Date.now(),
        });
        if (!disposed && result?.ok) {
          setFocusTotals(result.totals || []);
        }
      } catch {
        // Keep the most recent successful result during a transient IPC failure.
      } finally {
        loading = false;
      }
    };

    void load();
    const timer = window.setInterval(load, 5000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [electronActivityEnabled, state.dataDirectoryPath]);

  const todayFocusSegments = useMemo(() => {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    return compileMergedFocusSegments(
      todaySessions,
      state.profiles,
      {
        startMs: todayStart.getTime(),
        endMs: Date.now(),
      },
      recordGapSeconds,
    );
  }, [recordGapSeconds, state.profiles, todaySessions]);

  const focusProfileMap = useMemo(() => new Map(state.profiles.map(profile => [profile.classificationKey, profile])), [state.profiles]);
  const getSubjectFocusTime = (subject: FocusSubject) => {
    if (electronActivityEnabled) {
      return focusTotals.reduce((sum, total) => {
        const profile = focusProfileMap.get(total.classificationKey);
        const matches = subject.windowGroup.some(item => item.classificationKey === total.classificationKey ||
          (profile && matchesWindowGroupItem(item, profile)));
        return sum + (matches ? total.seconds : 0);
      }, 0);
    }
    return todayFocusSegments
      .filter(segment =>
        subject.windowGroup.some(item =>
          matchesWindowGroupItem(item, {
            classificationKey: segment.classificationKey,
            displayName: segment.displayName,
            objectType: segment.objectType,
            processName: segment.processName,
            normalizedTitle: segment.displayName,
            domain: segment.domain,
          }),
        ),
      )
      .reduce((acc, segment) => acc + segment.durationSeconds, 0);
  };

  const sortedProfiles = useMemo(() => {
    const currentRows = buildMonitoringRows(state, 'current', { mergeGapSeconds: recordGapSeconds });
    const rowMap = new Map(
      currentRows.map(row => [row.classificationKey, new Date(row.lastFocus).getTime() || 0]),
    );
    const currentKeySet = new Set(state.currentProcessKeys);
    const collator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' });

    return state.profiles
      .filter(profile => currentKeySet.has(profile.classificationKey))
      .sort((a, b) => {
      const lastFocusA = rowMap.get(a.classificationKey) ?? 0;
      const lastFocusB = rowMap.get(b.classificationKey) ?? 0;
      if (lastFocusA !== lastFocusB) {
        return lastFocusB - lastFocusA;
      }
      return collator.compare(a.displayName, b.displayName);
    });
  }, [recordGapSeconds, state]);

  return (
    <DashboardLayout pageTitle="专注事项">
      <div className="max-w-5xl mx-auto px-3 sm:px-0">
        <FocusSubnav />

        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-foreground">专注事项列表</h2>
          <Button onClick={openCreate} size="sm" className="gap-1">
            <Plus className="h-3.5 w-3.5" />
            新建事项
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {state.subjects.map(subject => {
            const focusTime = getSubjectFocusTime(subject);
            return (
              <Card key={subject.id} className="bg-card p-4 transition-colors hover:border-primary/30">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <h3 className="min-w-0 truncate text-sm font-medium text-foreground" title={subject.title}>
                    {subject.title}
                  </h3>
                  <div className="flex shrink-0 gap-1">
                    <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => handleAddToQueue(subject)}>
                      <ListPlus className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => openEdit(subject)}>
                      <Edit2 className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive" onClick={() => deleteSubject(subject.id)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
                  <Clock className="h-3 w-3" />
                  <span>默认 {subject.defaultMinutes} 分钟</span>
                </div>

                <div className="mb-2 flex flex-wrap gap-1">
                  {subject.windowGroup.map(window => (
                    <span
                      key={window.classificationKey}
                      className="max-w-full truncate rounded bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground"
                      title={window.displayName}
                    >
                      {window.displayName}
                    </span>
                  ))}
                </div>

                <div className="text-xs text-primary">今日: {formatDurationSeconds(focusTime)}</div>
              </Card>
            );
          })}
        </div>

        <Dialog open={modalOpen} onOpenChange={setModalOpen}>
          <DialogContent className="w-[calc(100vw-2rem)] max-w-2xl overflow-hidden border-border bg-card p-0">
            <div className="max-h-[85vh] overflow-y-auto p-6">
              <DialogHeader>
                <DialogTitle>{editing ? '编辑事项' : '新建事项'}</DialogTitle>
              </DialogHeader>

              <div className="mt-4 space-y-4">
                <div className="min-w-0">
                  <label className="text-xs text-muted-foreground">标题</label>
                  <Input
                    value={title}
                    onChange={event => setTitle(event.target.value)}
                    className="mt-1 w-full min-w-0"
                    placeholder="请输入专注事项标题"
                  />
                </div>

                <div className="min-w-0">
                  <label className="text-xs text-muted-foreground">默认时长 (分钟)</label>
                  <Input
                    type="number"
                    min={1}
                    max={240}
                    value={defaultMinutes}
                    onChange={event => setDefaultMinutes(Number(event.target.value))}
                    className="mt-1 w-full min-w-0"
                  />
                </div>

                <div className="min-w-0 space-y-2">
                  <label className="block text-xs text-muted-foreground">已添加的进程/规则</label>
                  <div className="max-h-52 overflow-auto rounded-lg border border-border p-2">
                    {selectedWindows.length === 0 ? (
                      <p className="py-3 text-center text-xs text-muted-foreground">暂无已添加项</p>
                    ) : (
                      <div className="space-y-1.5">
                        {selectedWindows.map(item => {
                          const patternMode = hasPatternMatcher(item);
                          const nameText = patternMode ? item.namePattern?.trim() || '任意' : item.displayName;
                          const typeText = patternMode
                            ? item.typePattern?.trim() || '任意'
                            : item.objectType || '任意';
                          const processText = patternMode
                            ? item.processPattern?.trim() || '任意'
                            : item.processName || '—';
                          return (
                            <div
                              key={item.classificationKey}
                              className="grid min-w-0 grid-cols-[1fr,auto] items-center gap-2 rounded border border-border/60 px-2 py-1.5"
                            >
                              <div className="min-w-0">
                                <p className="truncate text-xs text-foreground" title={item.displayName}>
                                  {item.displayName}
                                </p>
                                <p className="truncate text-[10px] text-muted-foreground">
                                  名称: {nameText} | 类型: {typeText} | 进程: {processText}
                                </p>
                              </div>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-6 w-6 text-destructive"
                                onClick={() => removeWindowGroupItem(item.classificationKey)}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="min-w-0 space-y-2">
                  <label className="block text-xs text-muted-foreground">手动添加规则</label>
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-[1.2fr_0.8fr_1fr_auto]">
                    <Input
                      value={manualNamePattern}
                      onChange={event => setManualNamePattern(event.target.value)}
                      placeholder="名称通配，如 *Visual Studio Code* 或 https://*.bilibili.com/*"
                      className="h-8"
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          addManualRule();
                        }
                      }}
                    />
                    <Input
                      value={manualTypePattern}
                      onChange={event => setManualTypePattern(event.target.value)}
                      placeholder="类型通配，如 BrowserTab"
                      className="h-8"
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          addManualRule();
                        }
                      }}
                    />
                    <Input
                      value={manualProcessPattern}
                      onChange={event => setManualProcessPattern(event.target.value)}
                      placeholder="进程通配，如 code.exe"
                      className="h-8"
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          addManualRule();
                        }
                      }}
                    />
                    <Button type="button" size="sm" onClick={addManualRule}>
                      添加
                    </Button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    规则为空字段表示“匹配全部”。名称字段可同时用于窗口标题或网址模式匹配。
                  </p>
                </div>

                <div className="min-w-0">
                  <label className="mb-2 block text-xs text-muted-foreground">从当前打开窗口快速添加</label>
                  <div className="max-h-56 overflow-auto rounded-lg border border-border p-2">
                    <div className="space-y-1">
                      {sortedProfiles.map(profile => (
                        <label
                          key={profile.id}
                          className="grid min-w-0 cursor-pointer grid-cols-[auto,1fr,auto] items-center gap-2 rounded p-1.5 hover:bg-secondary/50"
                        >
                          <Checkbox
                            checked={selectedWindows.some(
                              item =>
                                !hasPatternMatcher(item) &&
                                item.classificationKey === profile.classificationKey,
                            )}
                            onCheckedChange={() => toggleWindow(profile)}
                          />
                          <span className="min-w-0 truncate text-sm text-foreground" title={profile.displayName}>
                            {profile.displayName}
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground">{profile.objectType}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>

                <Button onClick={handleSave} className="w-full">
                  保存
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </DashboardLayout>
  );
}
