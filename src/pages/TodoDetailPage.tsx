import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { useAppUserState } from '@/store/AppContext';
import { useCollectionItem } from '@/hooks/useCollection';
import { CollectionStatus } from '@/components/CollectionStatus';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { ArrowLeft, Bell, Power } from 'lucide-react';
import { getNextReminderOccurrence, normalizeTodoTask, validateTodoTask } from '@/lib/todo';
import { toast } from 'sonner';

export default function TodoDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { state, updateTodo } = useAppUserState();
  const navigate = useNavigate();
  const detail = useCollectionItem('todos', id, state.todos.find(t => t.id === id));
  const todo = detail.item;
  const [insight, setInsight] = useState(todo?.currentInsight || '');
  const [titleDraft, setTitleDraft] = useState(todo?.title || '');
  const [saveStatus, setSaveStatus] = useState('已保存');
  const saveSequence = useRef(0);

  useEffect(() => {
    if (todo) setInsight(todo.currentInsight);
  }, [todo]);

  useEffect(() => {
    setTitleDraft(todo?.title || '');
  }, [todo?.id, todo?.title]);

  const saveTodo = async (next: NonNullable<typeof todo>) => {
    const sequence = ++saveSequence.current;
    setSaveStatus('保存中...');
    try {
      if (detail.remote) await detail.save(next);
      else await updateTodo(next);
      if (sequence === saveSequence.current) setSaveStatus('已保存');
    } catch {
      if (sequence === saveSequence.current) setSaveStatus('保存失败');
    }
  };

  const handleInsightChange = (value: string) => {
    setInsight(value);
    if (todo) {
      const nextTodo = normalizeTodoTask({ ...todo, currentInsight: value, updatedAt: new Date().toISOString() });
      void saveTodo(nextTodo);
    }
  };

  if (!todo) {
    return (
      <DashboardLayout pageTitle="待办详情">
        <div className="flex flex-col items-center justify-center py-20">
          <CollectionStatus {...detail} />
          {!detail.loading && !detail.error && <p className="text-muted-foreground">待办不存在</p>}
          <Button variant="outline" className="mt-4" onClick={() => navigate('/todos')}>返回列表</Button>
        </div>
      </DashboardLayout>
    );
  }

  const handleFieldUpdate = (fields: Partial<typeof todo>) => {
    const scheduleChanged = Object.keys(fields).some(key => key.startsWith('reminder') || key === 'scheduledAction');
    const draft = { ...todo, ...fields, ...(scheduleChanged ? { lastReminderStamp: undefined } : {}), updatedAt: new Date().toISOString() };
    if (fields.reminderEnabled === true && !todo.reminderEnabled && draft.taskType === '一次性') {
      const now = Date.now();
      const next = getNextReminderOccurrence({ ...draft, createdAt: new Date(now).toISOString(),
        reminderHour: draft.reminderHour ?? 9, reminderMinute: draft.reminderMinute ?? 0, reminderSecond: draft.reminderSecond ?? 0 }, now - 1);
      if (next) {
        const date = new Date(next.scheduledAtMs);
        draft.reminderYear = date.getFullYear(); draft.reminderMonth = date.getMonth() + 1; draft.reminderDay = date.getDate();
      }
    }
    const error = validateTodoTask(draft);
    if (error) {
      toast.error('更新失败', { description: error });
      return;
    }

    void saveTodo(normalizeTodoTask(draft));
  };

  return (
    <DashboardLayout pageTitle="待办详情">
      <div className="max-w-5xl mx-auto">
        <Button variant="ghost" size="sm" className="mb-3 gap-1" onClick={() => navigate('/todos')}>
          <ArrowLeft className="w-3.5 h-3.5" /> 返回列表
        </Button>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Settings */}
          <Card className="p-5 bg-card border-border space-y-4">
            <h3 className="text-sm font-semibold text-foreground">任务设置</h3>
            <div>
              <label className="text-xs text-muted-foreground">标题</label>
              <Input value={titleDraft} onChange={e => setTitleDraft(e.target.value)}
                onBlur={() => {
                  handleFieldUpdate({ title: titleDraft });
                  if (!titleDraft.trim()) setTitleDraft(todo.title);
                }}
                onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                className="mt-1" />
            </div>
            <div>
              <label className="text-xs text-muted-foreground">类型: {todo.taskType}</label>
              {todo.taskType === '重复' && todo.repeatMode && (
                <p className="text-xs text-primary mt-1">周期: {todo.repeatMode}</p>
              )}
            </div>
            <div className="flex items-center gap-3">
              <Switch checked={todo.reminderEnabled} onCheckedChange={v => handleFieldUpdate({ reminderEnabled: v })} />
              <span className="text-xs text-muted-foreground">定时</span>
            </div>
            {todo.reminderEnabled && (
              <div className="space-y-3">
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">到点执行</label>
                  <div className="inline-flex rounded-lg border border-border overflow-hidden">
                    <button
                      type="button"
                      onClick={() => handleFieldUpdate({ scheduledAction: 'reminder' })}
                      className={`flex items-center gap-1.5 px-3 py-1.5 text-xs transition-colors ${
                        todo.scheduledAction === 'reminder'
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-secondary text-secondary-foreground'
                      }`}
                    >
                      <Bell className="w-3.5 h-3.5" /> 定时提醒
                    </button>
                    <button
                      type="button"
                      onClick={() => handleFieldUpdate({ scheduledAction: 'shutdown' })}
                      className={`flex items-center gap-1.5 px-3 py-1.5 text-xs transition-colors ${
                        todo.scheduledAction === 'shutdown'
                          ? 'bg-destructive text-destructive-foreground'
                          : 'bg-secondary text-secondary-foreground'
                      }`}
                    >
                      <Power className="w-3.5 h-3.5" /> 定时关机
                    </button>
                  </div>
                </div>
                {todo.scheduledAction === 'shutdown' && (
                  <p className="text-xs text-destructive">
                    到点后将立即关闭 Windows，请提前保存未完成的工作。
                  </p>
                )}
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                  <div><label className="text-[10px] text-muted-foreground">年</label><Input type="number" min={1} max={9999} value={todo.reminderYear ?? ''} onChange={e => handleFieldUpdate({ reminderYear: e.target.value ? +e.target.value : undefined })} placeholder="留空" className="h-7 text-xs" /></div>
                  <div><label className="text-[10px] text-muted-foreground">月</label><Input type="number" min={1} max={12} value={todo.reminderMonth ?? ''} onChange={e => handleFieldUpdate({ reminderMonth: e.target.value ? +e.target.value : undefined })} placeholder="留空" className="h-7 text-xs" /></div>
                  <div><label className="text-[10px] text-muted-foreground">日</label><Input type="number" min={1} max={31} value={todo.reminderDay ?? ''} onChange={e => handleFieldUpdate({ reminderDay: e.target.value ? +e.target.value : undefined })} placeholder="留空" className="h-7 text-xs" /></div>
                  <div><label className="text-[10px] text-muted-foreground">时</label><Input type="number" min={0} max={23} value={todo.reminderHour ?? 0} onChange={e => handleFieldUpdate({ reminderHour: +e.target.value })} className="h-7 text-xs" /></div>
                  <div><label className="text-[10px] text-muted-foreground">分</label><Input type="number" min={0} max={59} value={todo.reminderMinute ?? 0} onChange={e => handleFieldUpdate({ reminderMinute: +e.target.value })} className="h-7 text-xs" /></div>
                  <div><label className="text-[10px] text-muted-foreground">秒</label><Input type="number" min={0} max={59} value={todo.reminderSecond ?? 0} onChange={e => handleFieldUpdate({ reminderSecond: +e.target.value })} className="h-7 text-xs" /></div>
                </div>
              </div>
            )}
            <p className="text-[10px] text-muted-foreground">创建: {new Date(todo.createdAt).toLocaleString('zh-CN')}</p>
            <p className="text-[10px] text-muted-foreground">更新: {new Date(todo.updatedAt).toLocaleString('zh-CN')}</p>
          </Card>

          {/* Insight Editor */}
          <Card className="p-5 bg-card border-border space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">心得记录</h3>
              <span className={`text-[10px] px-2 py-0.5 rounded ${saveStatus === '已保存' ? 'bg-cat-rest/10 text-cat-rest' : 'bg-cat-entertainment/10 text-cat-entertainment'}`}>
                {saveStatus}
              </span>
            </div>
            <Textarea
              value={insight}
              onChange={e => handleInsightChange(e.target.value)}
              placeholder="记录你的心得和想法..."
              className="min-h-[300px] resize-none text-sm"
            />
          </Card>
        </div>
      </div>
    </DashboardLayout>
  );
}
