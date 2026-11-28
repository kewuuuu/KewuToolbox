import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import type { PomodoroSettings, SoundFileItem } from '@/types';
import { playSoundById, resolveSoundPlaybackForEvent } from '@/lib/sound';

export function useScheduledWork(options: { enabled: boolean; directory: string; settings: PomodoroSettings; soundFiles: SoundFileItem[] }) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(() => {
    if (!options.enabled || !window.desktopApi?.getScheduledWork) return;
    let disposed = false;
    let loading = false;
    const shutdownPending = new Set<string>();
    const attemptedShutdowns = new Map<string, number>();
    const play = (event: 'completion' | 'countdown') => {
      const { settings, soundFiles } = optionsRef.current;
      const playback = resolveSoundPlaybackForEvent(settings, soundFiles, event);
      void playSoundById(soundFiles, { enabled: event === 'countdown' || settings.soundEnabled,
        soundFileId: playback.soundFileId, eventVolumeMultiplier: playback.eventVolumeMultiplier }).catch(() => undefined);
    };
    const notify = (title: string, body: string) => {
      void window.desktopApi?.notify({ title, body }).catch(() => undefined);
    };
    const load = async () => {
      if (disposed || loading) return;
      loading = true;
      try {
        const work = await window.desktopApi!.getScheduledWork({ expectedDataDirectoryPath: options.directory });
        if (disposed || !work?.ok) return;
        for (const reminder of work.reminders) {
          const title = reminder.isCatchUp ? '错过的待办提醒' : '待办提醒';
          toast.info(title, { description: reminder.title });
          notify(title, reminder.title);
        }
        if (work.reminders.length) play('completion');
        for (const countdown of work.countdowns) {
          toast.success('倒计时已完成', { description: countdown.title });
          notify('倒计时到点提醒', `${countdown.title} 已完成`);
        }
        if (work.countdowns.length) play('countdown');
        for (const shutdown of work.shutdowns) {
          const key = `${shutdown.taskId}:${shutdown.stamp}`;
          const now = Date.now();
          if (shutdownPending.has(key) || now - (attemptedShutdowns.get(key) ?? -Infinity) < 5000) continue;
          for (const [oldKey, attemptedAt] of attemptedShutdowns) if (now - attemptedAt > 60000) attemptedShutdowns.delete(oldKey);
          attemptedShutdowns.set(key, now);
          shutdownPending.add(key);
          void window.desktopApi!.shutdownSystem({ ...shutdown, expectedDataDirectoryPath: options.directory }).then(result => {
            if (!disposed && !result?.ok) toast.error('定时关机失败', { description: result?.error || '请检查系统权限' });
          }).catch(() => { if (!disposed) toast.error('定时关机失败，请检查系统权限'); })
            .finally(() => shutdownPending.delete(key));
        }
      } catch {
        // Retain persisted deadlines and retry on the next tick.
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = window.setInterval(load, 1000);
    return () => { disposed = true; clearInterval(timer); };
  }, [options.enabled, options.directory]);
}
