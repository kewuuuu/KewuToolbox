import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import type { CountdownCompletedTaskBehavior, CountdownTask, PomodoroSettings, SoundFileItem } from '@/types';
import { playSoundById, resolveSoundPlaybackForEvent } from '@/lib/sound';

export function calcCountdownRemaining(task: CountdownTask, nowMs: number) {
  const remaining = Math.max(0, Math.floor(task.remainingSeconds));
  if (!task.isRunning || !task.runStartedAt) return remaining;
  const startedAtMs = new Date(task.runStartedAt).getTime();
  if (!Number.isFinite(startedAtMs)) return remaining;
  const base = Number.isFinite(task.runInitialRemainingSeconds)
    ? Math.max(0, Math.floor(task.runInitialRemainingSeconds!))
    : remaining;
  return Math.max(0, Math.ceil(base - Math.max(0, nowMs - startedAtMs) / 1000));
}

interface CountdownTimerOptions {
  tasks: CountdownTask[];
  setTasks: (tasks: CountdownTask[]) => void;
  completedBehavior: CountdownCompletedTaskBehavior;
  settings: PomodoroSettings;
  soundFiles: SoundFileItem[];
}

async function notifyCompletion(title: string) {
  if (window.desktopApi?.notify) {
    try {
      const result = await window.desktopApi.notify({ title: '倒计时到点提醒', body: `${title} 已完成` });
      if (result?.ok) return;
    } catch {
      // Use browser notifications when the desktop bridge is unavailable.
    }
  }
  if (!('Notification' in window)) return;
  let permission = Notification.permission;
  if (permission === 'default') permission = await Notification.requestPermission();
  if (permission === 'granted') new Notification('倒计时到点提醒', { body: `${title} 已完成` });
}

// Mount once in AppProvider so timers continue across page navigation.
export function useCountdownTimer(options: CountdownTimerOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const timer = window.setInterval(() => {
      const current = optionsRef.current;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const completed: CountdownTask[] = [];
      let changed = false;
      const nextTasks: CountdownTask[] = [];
      for (const task of current.tasks) {
        if (!task.isRunning || task.completed) {
          nextTasks.push(task);
          continue;
        }
        const remainingSeconds = calcCountdownRemaining(task, nowMs);
        if (remainingSeconds > 0) {
          if (remainingSeconds === task.remainingSeconds) {
            nextTasks.push(task);
          } else {
            changed = true;
            nextTasks.push({ ...task, remainingSeconds, updatedAt: nowIso });
          }
          continue;
        }
        changed = true;
        completed.push(task);
        if (current.completedBehavior !== 'delete') {
          nextTasks.push({
            ...task,
            isRunning: false,
            completed: true,
            remainingSeconds: 0,
            runStartedAt: undefined,
            runInitialRemainingSeconds: undefined,
            completedAt: nowIso,
            updatedAt: nowIso,
          });
        }
      }
      if (!changed) return;
      // Advance the ref immediately: batched React renders must not notify twice.
      optionsRef.current = { ...current, tasks: nextTasks };
      current.setTasks(nextTasks);
      for (const task of completed) {
        toast.success('倒计时已完成', { description: task.title });
        void notifyCompletion(task.title).catch(() => undefined);
        const playback = resolveSoundPlaybackForEvent(current.settings, current.soundFiles, 'countdown');
        void playSoundById(current.soundFiles, {
          enabled: true,
          soundFileId: playback.soundFileId,
          eventVolumeMultiplier: playback.eventVolumeMultiplier,
        }).catch(() => undefined);
      }
    }, 200);
    return () => window.clearInterval(timer);
  }, []);
}
