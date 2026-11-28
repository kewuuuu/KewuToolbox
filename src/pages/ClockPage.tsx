import { ListPagination } from '@/components/ListPagination';
import { useListPagination } from '@/hooks/useListPagination';
import { useCollectionPage, mutateCollection } from '@/hooks/useCollection';
import { CollectionStatus } from '@/components/CollectionStatus';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { useAppSelector, useAppUserState } from '@/store/AppContext';
import { CountdownTask, StopwatchLap, StopwatchRecord } from '@/types';
import { calcCountdownRemaining } from '@/hooks/useCountdownTimer';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CommitInput } from '@/components/CommitInput';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Pause, Play, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

type ClockTab = 'stopwatch' | 'countdown' | 'records';

const FALLBACK_COUNTDOWN_SECONDS = 5 * 60;

function makeId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function toClockTab(input: string | null): ClockTab {
  if (input === 'countdown' || input === 'records') {
    return input;
  }
  return 'stopwatch';
}

function pad(num: number, width = 2) {
  return Math.max(0, Math.floor(num)).toString().padStart(width, '0');
}

function formatElapsedMs(ms: number) {
  const clamped = Math.max(0, Math.floor(ms));
  const centiseconds = Math.floor((clamped % 1000) / 10);
  const totalSeconds = Math.floor(clamped / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(centiseconds)}`;
}

function formatSeconds(totalSeconds: number) {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const seconds = clamped % 60;
  const minutes = Math.floor(clamped / 60) % 60;
  const hours = Math.floor(clamped / 3600);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function formatDateTime(iso: string) {
  return new Date(iso).toLocaleString('zh-CN', {
    hour12: false,
  });
}

function getStopwatchElapsedMs(runtime: {
  isRunning: boolean;
  elapsedMs: number;
  runStartedAtMs?: number;
}, nowMs: number) {
  if (!runtime.isRunning || !runtime.runStartedAtMs) {
    return Math.max(0, Math.floor(runtime.elapsedMs));
  }
  return Math.max(0, Math.floor(runtime.elapsedMs + (nowMs - runtime.runStartedAtMs)));
}

export default function ClockPage() {
  const {
    state,
    setStopwatchRecords,
    setCountdownTasks,
    updateUiState,
    updateRuntimeState,
  } = useAppUserState();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = toClockTab(searchParams.get('tab'));
  const [pendingDeleteRecordId, setPendingDeleteRecordId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [savingStopwatch, setSavingStopwatch] = useState(false);
  const savingStopwatchRef = useRef(false);
  const stopwatchSaveIdRef = useRef<{ session: string; id: string } | null>(null);
  const mountedRef = useRef(true);
  const directoryRef = useRef(state.dataDirectoryPath);
  directoryRef.current = state.dataDirectoryPath;
  const durationDraftRef = useRef(new Map<string, number>());

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const stopwatchRuntime = useAppSelector(value => value.state.runtimeState.stopwatch);
  const latestStopwatchRef = useRef(stopwatchRuntime);
  latestStopwatchRef.current = stopwatchRuntime;
  const isStopwatchRunning = stopwatchRuntime.isRunning;
  const stopwatchElapsedMs = getStopwatchElapsedMs(stopwatchRuntime, nowMs);

  useEffect(() => {
    if (!isStopwatchRunning || tab !== 'stopwatch') {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 20);
    return () => clearInterval(timer);
  }, [isStopwatchRunning, tab]);

  const sortedRecords = useMemo(
    () =>
      [...state.stopwatchRecords].sort(
        (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
      ),
    [state.stopwatchRecords],
  );

  const remote = Boolean(window.desktopApi?.isElectron);
  const localRecords = useListPagination(sortedRecords);
  const localCountdowns = useListPagination(state.countdownTasks);
  const remoteRecords = useCollectionPage('stopwatchRecords', { sort: 'startedAt', direction: 'desc' }, tab === 'records');
  const remoteCountdowns = useCollectionPage('countdownTasks', {}, tab === 'countdown');
  const recordPagination = remote ? remoteRecords : localRecords;
  const countdownPagination = remote ? remoteCountdowns : localCountdowns;
  useEffect(() => {
    for (const task of countdownPagination.pageItems) {
      const key = `${state.dataDirectoryPath}:${task.id}`;
      if (durationDraftRef.current.get(key) === task.durationSeconds) durationDraftRef.current.delete(key);
    }
  }, [countdownPagination.pageItems, state.dataDirectoryPath]);
  useEffect(() => {
    if (tab !== 'countdown') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [tab]);
  const saveCountdown = async (task: CountdownTask) => {
    if (remote) await mutateCollection({ collection: 'countdownTasks', operation: 'upsert', item: task, expectedDataDirectoryPath: state.dataDirectoryPath });
    else setCountdownTasks(state.countdownTasks.some(item => item.id === task.id)
      ? state.countdownTasks.map(item => item.id === task.id ? task : item) : [task, ...state.countdownTasks]);
  };

  const updateTab = (nextTab: string) => {
    const normalized = toClockTab(nextTab);
    setSearchParams({ tab: normalized });
  };

  const handleStartStopwatch = () => {
    if (savingStopwatchRef.current || isStopwatchRunning) {
      return;
    }
    const startedAtMs = Date.now();
    updateRuntimeState({
      stopwatch: {
        ...stopwatchRuntime,
        isRunning: true,
        runStartedAtMs: startedAtMs,
        sessionStartedAt: stopwatchRuntime.sessionStartedAt ?? new Date(startedAtMs).toISOString(),
      },
    });
  };

  const handlePauseStopwatch = () => {
    if (savingStopwatchRef.current || !isStopwatchRunning) {
      return;
    }
    const currentElapsedMs = getStopwatchElapsedMs(stopwatchRuntime, Date.now());
    updateRuntimeState({
      stopwatch: {
        ...stopwatchRuntime,
        isRunning: false,
        elapsedMs: currentElapsedMs,
        runStartedAtMs: undefined,
      },
    });
    setNowMs(Date.now());
  };

  const handleResetStopwatch = () => {
    if (savingStopwatchRef.current) return;
    updateRuntimeState({
      stopwatch: {
        isRunning: false,
        elapsedMs: 0,
        runStartedAtMs: undefined,
        sessionStartedAt: undefined,
        laps: [],
      },
    });
    setNowMs(Date.now());
  };

  const handleLap = () => {
    if (savingStopwatchRef.current || !isStopwatchRunning) {
      return;
    }
    const currentElapsedMs = getStopwatchElapsedMs(stopwatchRuntime, Date.now());
    const previousElapsedMs =
      stopwatchRuntime.laps.length > 0
        ? stopwatchRuntime.laps[stopwatchRuntime.laps.length - 1].elapsedMs
        : 0;
    const nextLap: StopwatchLap = {
      id: makeId('lap'),
      elapsedMs: currentElapsedMs,
      splitMs: currentElapsedMs - previousElapsedMs,
      note: '',
      createdAt: new Date().toISOString(),
    };
    updateRuntimeState({
      stopwatch: {
        ...stopwatchRuntime,
        laps: [...stopwatchRuntime.laps, nextLap],
      },
    });
    setNowMs(Date.now());
  };

  const handleUpdateLapNote = (lapId: string, note: string) => {
    if (savingStopwatchRef.current) return;
    updateRuntimeState({
      stopwatch: {
        ...stopwatchRuntime,
        laps: stopwatchRuntime.laps.map(lap => (lap.id === lapId ? { ...lap, note } : lap)),
      },
    });
  };

  const handleSaveStopwatchRecord = async () => {
    if (savingStopwatchRef.current) return;
    const finalElapsedMs = getStopwatchElapsedMs(stopwatchRuntime, Date.now());
    if (!stopwatchRuntime.sessionStartedAt || finalElapsedMs <= 0) {
      toast.error('秒表尚未开始或时长为 0');
      return;
    }

    const endIso = new Date().toISOString();
    const savedDirectory = state.dataDirectoryPath;
    const savedSession = stopwatchRuntime.sessionStartedAt;
    if (stopwatchSaveIdRef.current?.session !== savedSession) {
      stopwatchSaveIdRef.current = { session: savedSession, id: makeId('sw') };
    }
    const defaultName = `${formatDateTime(stopwatchRuntime.sessionStartedAt)} - ${formatDateTime(endIso)}`;
    const record: StopwatchRecord = {
      id: stopwatchSaveIdRef.current.id,
      name: defaultName,
      startedAt: stopwatchRuntime.sessionStartedAt,
      endedAt: endIso,
      totalElapsedMs: Math.max(0, Math.floor(finalElapsedMs)),
      laps: stopwatchRuntime.laps.map(item => ({ ...item })),
      createdAt: endIso,
      updatedAt: endIso,
    };
    savingStopwatchRef.current = true;
    setSavingStopwatch(true);
    // Freeze the session being saved; a failed write retains it for retry.
    updateRuntimeState({ stopwatch: { ...stopwatchRuntime, isRunning: false,
      elapsedMs: finalElapsedMs, runStartedAtMs: undefined } });
    setNowMs(Date.now());
    try {
    if (remote) await mutateCollection({ collection: 'stopwatchRecords', operation: 'upsert', item: record, expectedDataDirectoryPath: state.dataDirectoryPath });
    else setStopwatchRecords([record, ...state.stopwatchRecords]);
    stopwatchSaveIdRef.current = null;
    toast.success('已保存秒表记录');
    if (mountedRef.current && directoryRef.current === savedDirectory &&
      latestStopwatchRef.current.sessionStartedAt === savedSession) {
      savingStopwatchRef.current = false;
      handleResetStopwatch();
      setSearchParams({ tab: 'records' });
    }
    } catch { toast.error('保存秒表记录失败，请重试'); }
    finally {
      savingStopwatchRef.current = false;
      if (mountedRef.current) setSavingStopwatch(false);
    }
  };

  const handleRenameRecord = async (recordId: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) {
      return false;
    }
    const nowIso = new Date().toISOString();
    if (remote) {
      const record = recordPagination.pageItems.find(item => item.id === recordId);
      if (!record) return false;
      try {
        await mutateCollection({ collection: 'stopwatchRecords', operation: 'patch', id: recordId, changes: { name: trimmed, updatedAt: nowIso }, expectedDataDirectoryPath: state.dataDirectoryPath });
        return true;
      } catch { toast.error('重命名失败，请重试'); return false; }
    }
    setStopwatchRecords(
      state.stopwatchRecords.map(record =>
        record.id === recordId ? { ...record, name: trimmed, updatedAt: nowIso } : record,
      ),
    );
    return true;
  };

  const handleDeleteRecord = async (recordId: string) => {
    try {
      if (remote) await mutateCollection({ collection: 'stopwatchRecords', operation: 'delete', id: recordId, expectedDataDirectoryPath: state.dataDirectoryPath });
      else setStopwatchRecords(state.stopwatchRecords.filter(record => record.id !== recordId));
      setPendingDeleteRecordId(null);
    } catch { toast.error('删除秒表记录失败，请重试'); }
  };

  const handleCreateCountdownTask = async () => {
    const durationRaw = Number(state.uiState.clock.newCountdownSeconds);
    if (!Number.isSafeInteger(Math.floor(durationRaw)) || Math.floor(durationRaw) < 1) {
      toast.error('倒计时秒数必须至少为 1，且为有效整数');
      return;
    }
    const durationSeconds = Math.floor(durationRaw);
    const nowIso = new Date().toISOString();
    const task: CountdownTask = {
      id: makeId('cd'),
      title: state.uiState.clock.newCountdownTitle.trim() || `倒计时 ${formatSeconds(durationSeconds)}`,
      durationSeconds,
      remainingSeconds: durationSeconds,
      isRunning: false,
      completed: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    try {
    await saveCountdown(task);
    updateUiState({
      clock: {
        newCountdownTitle: '',
        newCountdownSeconds: String(FALLBACK_COUNTDOWN_SECONDS),
      },
    });
    } catch { toast.error('创建倒计时失败，请重试'); }
  };

  const handleUpdateCountdownTask = async (taskId: string, patch: Partial<CountdownTask>) => {
    const task = countdownPagination.pageItems.find(item => item.id === taskId);
    if (!task) return false;
    try {
      if (remote) await mutateCollection({ collection: 'countdownTasks', operation: 'patch', id: taskId,
        changes: { ...patch, updatedAt: new Date().toISOString() }, expectedDataDirectoryPath: state.dataDirectoryPath });
      else await saveCountdown({ ...task, ...patch, updatedAt: new Date().toISOString() });
      return true;
    } catch { toast.error('保存倒计时失败，请重试'); return false; }
  };

  const handleToggleCountdownRunning = async (taskId: string) => {
    const currentNowMs = Date.now();
    const nowIso = new Date(currentNowMs).toISOString();
    const task = countdownPagination.pageItems.find(item => item.id === taskId);
    if (!task || task.completed) return;
    await handleUpdateCountdownTask(taskId, !task.isRunning
      ? { isRunning: true, runStartedAt: nowIso, runInitialRemainingSeconds: Math.max(0, Math.floor(task.remainingSeconds)) }
      : { isRunning: false, remainingSeconds: calcCountdownRemaining(task, currentNowMs), runStartedAt: undefined, runInitialRemainingSeconds: undefined });
  };

  const handleApplyCountdownDuration = async (taskId: string) => {
    const task = countdownPagination.pageItems.find(item => item.id === taskId);
    if (!task || task.isRunning) return;
    const normalizedDuration = durationDraftRef.current.get(`${state.dataDirectoryPath}:${taskId}`) ?? Math.max(1, Math.floor(task.durationSeconds));
    await handleUpdateCountdownTask(taskId, { durationSeconds: normalizedDuration, remainingSeconds: normalizedDuration,
      completed: false, completedAt: undefined, runStartedAt: undefined, runInitialRemainingSeconds: undefined });
  };

  const handleDeleteCountdownTask = async (taskId: string) => {
    try {
      if (remote) await mutateCollection({ collection: 'countdownTasks', operation: 'delete', id: taskId, expectedDataDirectoryPath: state.dataDirectoryPath });
      else setCountdownTasks(state.countdownTasks.filter(task => task.id !== taskId));
    } catch { toast.error('删除倒计时失败，请重试'); }
  };

  return (
    <DashboardLayout pageTitle="时钟">
      <div className="max-w-6xl mx-auto">
        <Tabs value={tab} onValueChange={updateTab} className="space-y-4">
          <TabsList className="bg-secondary">
            <TabsTrigger value="stopwatch">秒表</TabsTrigger>
            <TabsTrigger value="countdown">倒计时</TabsTrigger>
            <TabsTrigger value="records">秒表记录</TabsTrigger>
          </TabsList>

          <TabsContent value="stopwatch">
            <Card className="p-5 bg-card border-border space-y-4">
              <div className="text-center space-y-2">
                <p className="text-xs text-muted-foreground">精度 0.01 秒</p>
                <div className="text-5xl font-light tabular-nums tracking-wider text-foreground">
                  {formatElapsedMs(stopwatchElapsedMs)}
                </div>
                <div className="flex items-center justify-center gap-2">
                  {!isStopwatchRunning ? (
                    <Button onClick={handleStartStopwatch} disabled={savingStopwatch} className="gap-1">
                      <Play className="w-4 h-4" />
                      开始
                    </Button>
                  ) : (
                    <Button onClick={handlePauseStopwatch} disabled={savingStopwatch} variant="secondary" className="gap-1">
                      <Pause className="w-4 h-4" />
                      暂停
                    </Button>
                  )}
                  <Button onClick={handleLap} variant="outline" disabled={savingStopwatch || !isStopwatchRunning}>
                    断点
                  </Button>
                  <Button onClick={handleSaveStopwatchRecord} variant="outline" disabled={savingStopwatch || stopwatchElapsedMs <= 0}>
                    <Save className="w-4 h-4 mr-1" />
                    {savingStopwatch ? '保存中...' : '结束并保存'}
                  </Button>
                  <Button onClick={handleResetStopwatch} disabled={savingStopwatch} variant="ghost">
                    <RotateCcw className="w-4 h-4 mr-1" />
                    重置
                  </Button>
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-foreground">当前断点列表</h3>
                {stopwatchRuntime.laps.length === 0 ? (
                  <p className="text-xs text-muted-foreground">暂无断点，点击“断点”可记录中间时刻。</p>
                ) : (
                  <div className="space-y-2">
                    {stopwatchRuntime.laps.map((lap, index) => (
                      <div key={lap.id} className="grid grid-cols-1 md:grid-cols-[80px_1fr_1fr_1.6fr] gap-2 items-center p-2 rounded-lg border border-border/70">
                        <span className="text-xs text-muted-foreground">#{index + 1}</span>
                        <span className="text-sm font-mono text-foreground">{formatElapsedMs(lap.elapsedMs)}</span>
                        <span className="text-sm font-mono text-muted-foreground">+{formatElapsedMs(lap.splitMs)}</span>
                        <Input
                          value={lap.note}
                          onChange={event => handleUpdateLapNote(lap.id, event.target.value)}
                          placeholder="备注"
                          disabled={savingStopwatch}
                          className="h-8"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </Card>
          </TabsContent>

          <TabsContent value="countdown">
            {remote && <CollectionStatus {...remoteCountdowns} />}
            <Card className="p-5 bg-card border-border space-y-4">
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-foreground">新建倒计时任务</h3>
                <div className="grid grid-cols-1 md:grid-cols-[1.2fr_180px_auto] gap-2">
                  <Input
                    value={state.uiState.clock.newCountdownTitle}
                    onChange={event =>
                      updateUiState({
                        clock: {
                          ...state.uiState.clock,
                          newCountdownTitle: event.target.value,
                        },
                      })
                    }
                    placeholder="任务名称（可选）"
                    className="h-8"
                  />
                  <Input
                    type="number"
                    min={1}
                    value={state.uiState.clock.newCountdownSeconds}
                    onChange={event =>
                      updateUiState({
                        clock: {
                          ...state.uiState.clock,
                          newCountdownSeconds: event.target.value,
                        },
                      })
                    }
                    placeholder="时长（秒）"
                    className="h-8"
                  />
                  <Button onClick={handleCreateCountdownTask} className="gap-1">
                    <Plus className="w-4 h-4" />
                    添加
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  到点将触发系统通知与提示音。完成后处理方式可在“设置 - 通用配置”调整。
                </p>
              </div>

              <div className="space-y-2">
                {countdownPagination.total === 0 && !remoteCountdowns.loading ? (
                  <p className="text-xs text-muted-foreground py-4 text-center">暂无倒计时任务</p>
                ) : (
                  countdownPagination.pageItems.map(task => (
                    <div
                      key={task.id}
                      className={`p-3 rounded-lg border transition-colors ${
                        task.completed ? 'border-border/60 bg-secondary/20 cursor-pointer' : 'border-border'
                      }`}
                      onClick={() => {
                        if (task.completed) {
                          handleDeleteCountdownTask(task.id);
                        }
                      }}
                    >
                      <div className="grid grid-cols-1 md:grid-cols-[1.4fr_120px_140px_auto] gap-2 items-center">
                        <CommitInput
                          value={task.title}
                          onClick={event => event.stopPropagation()}
                          onCommit={value => value.trim() ? handleUpdateCountdownTask(task.id, { title: value.trim() }) : false}
                          disabled={task.completed}
                          className={task.completed ? 'line-through text-muted-foreground' : ''}
                        />
                        <CommitInput
                          type="number"
                          min={1}
                          value={String(task.durationSeconds)}
                          onClick={event => event.stopPropagation()}
                          onCommit={value => {
                            const durationSeconds = Number(value);
                            if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0) return false;
                            // Blur runs before the apply button click; record the value before IPC.
                            const key = `${state.dataDirectoryPath}:${task.id}`;
                            durationDraftRef.current.set(key, durationSeconds);
                            return handleUpdateCountdownTask(task.id, { durationSeconds }).then(accepted => {
                              if (!accepted && durationDraftRef.current.get(key) === durationSeconds) durationDraftRef.current.delete(key);
                              return accepted;
                            });
                          }}
                          disabled={task.isRunning || task.completed}
                          className="h-8"
                        />
                        <div className="text-sm font-mono text-foreground">{formatSeconds(calcCountdownRemaining(task, nowMs))}</div>
                        <div className="flex items-center gap-1 justify-end">
                          {!task.completed && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant={task.isRunning ? 'secondary' : 'outline'}
                                onClick={event => {
                                  event.stopPropagation();
                                  handleToggleCountdownRunning(task.id);
                                }}
                              >
                                {task.isRunning ? '暂停' : '开始'}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={event => {
                                  event.stopPropagation();
                                  handleApplyCountdownDuration(task.id);
                                }}
                                disabled={task.isRunning}
                              >
                                应用修改
                              </Button>
                            </>
                          )}
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="text-destructive"
                            onClick={event => {
                              event.stopPropagation();
                              handleDeleteCountdownTask(task.id);
                            }}
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      </div>
                      {task.completed && (
                        <p className="text-xs text-muted-foreground mt-2">
                          已完成，点击该任务可直接删除。
                        </p>
                      )}
                    </div>
                  ))
                )}
              </div>
              <ListPagination {...countdownPagination} />
            </Card>
          </TabsContent>

          <TabsContent value="records">
            <Card className="p-5 bg-card border-border space-y-3">
              <h3 className="text-sm font-semibold text-foreground">秒表记录</h3>
              {remote && <CollectionStatus {...remoteRecords} />}
              {recordPagination.total === 0 && !remoteRecords.loading ? (
                <p className="text-xs text-muted-foreground py-4 text-center">暂无秒表记录</p>
              ) : (
                recordPagination.pageItems.map(record => (
                  <div key={record.id} className="p-3 rounded-lg border border-border/70">
                    <div className="grid grid-cols-1 md:grid-cols-[1.2fr_1fr_1fr_1fr_auto_auto] gap-2 items-center">
                      <CommitInput
                        value={record.name}
                        onCommit={value => handleRenameRecord(record.id, value)}
                        className="h-8"
                      />
                      <span className="text-xs text-muted-foreground">{formatDateTime(record.startedAt)}</span>
                      <span className="text-xs text-muted-foreground">{formatDateTime(record.endedAt)}</span>
                      <span className="text-sm font-mono text-foreground">{formatElapsedMs(record.totalElapsedMs)}</span>
                      <Button size="sm" variant="outline" onClick={() => navigate(`/clock/records/${record.id}`)}>
                        详情
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="text-destructive"
                        onClick={() => setPendingDeleteRecordId(record.id)}
                      >
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
              <ListPagination {...recordPagination} />
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      <AlertDialog open={Boolean(pendingDeleteRecordId)} onOpenChange={open => !open && setPendingDeleteRecordId(null)}>
        <AlertDialogContent className="bg-card border-border">
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除秒表记录</AlertDialogTitle>
            <AlertDialogDescription>
              删除后不可恢复，请确认是否继续。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (pendingDeleteRecordId) {
                  handleDeleteRecord(pendingDeleteRecordId);
                }
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DashboardLayout>
  );
}
