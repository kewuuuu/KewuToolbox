import { describe, expect, it } from 'vitest';
import {
  ALL_HEATMAP_CATEGORIES,
  buildHeatmap,
  buildDailyTrend,
  buildHourlyActivity,
  buildMultiSeriesDailyTrend,
  buildTimelineItems,
  buildMonitoringRows,
  buildMonitoringTagStats,
  compileFocusSegments,
  compileMergedFocusSegments,
  compilePresenceSegments,
  mergeAdjacentFocusSegments,
  mergeAdjacentPresenceSegments,
  getDayRange,
} from './analyticsReadModel';
import { AppState, FocusSession, ProcessTimelineRecord, WindowClassificationProfile } from '@/types';
import { createInitialState } from '@/data/initialState';

const profile: WindowClassificationProfile = {
  id: 'profile-a',
  classificationKey: 'app-a',
  displayName: '项目 A',
  objectType: 'AppWindow',
  processName: 'code.exe',
  normalizedTitle: '项目 A - Visual Studio Code',
  category: '学习',
  isBuiltIn: false,
  updatedAt: '2026-01-01T00:00:00',
};

function session(partial: Partial<FocusSession>): FocusSession {
  return {
    id: partial.id ?? 'session-a',
    continuityId: partial.continuityId,
    startAt: partial.startAt ?? '2026-01-01T00:00:00',
    endAt: partial.endAt ?? '2026-01-01T00:10:00',
    durationSeconds: partial.durationSeconds ?? 600,
    classificationKey: partial.classificationKey ?? 'app-a',
    displayName: partial.displayName ?? '项目 A',
    objectType: partial.objectType ?? 'AppWindow',
    categoryAtThatTime: partial.categoryAtThatTime ?? '学习',
    processName: partial.processName ?? 'code.exe',
    windowTitle: partial.windowTitle ?? '项目 A - Visual Studio Code',
    isDesktop: partial.isDesktop ?? false,
  };
}

function presence(partial: Partial<ProcessTimelineRecord>): ProcessTimelineRecord {
  return {
    id: partial.id ?? 'presence-a',
    classificationKey: partial.classificationKey ?? 'app-a',
    displayName: partial.displayName ?? '项目 A',
    objectType: partial.objectType ?? 'AppWindow',
    processName: partial.processName ?? 'code.exe',
    categoryAtThatTime: partial.categoryAtThatTime ?? '学习',
    startAt: partial.startAt ?? '2026-01-01T00:00:00',
    endAt: partial.endAt ?? '2026-01-01T00:10:00',
    durationSeconds: partial.durationSeconds ?? 600,
    isOpen: partial.isOpen ?? false,
  };
}

describe('analyticsReadModel', () => {
  it('相同焦点的重叠和被包含区间不会重复计时', () => {
    const merged = mergeAdjacentFocusSegments(compileFocusSegments([
      session({ id: 'outer' }),
      session({ id: 'nested', startAt: '2026-01-01T00:02:00', endAt: '2026-01-01T00:03:00', durationSeconds: 60 }),
      session({ id: 'tail', startAt: '2026-01-01T00:09:00', endAt: '2026-01-01T00:12:00', durationSeconds: 180 }),
    ], [profile]));
    expect(merged).toHaveLength(1);
    expect(merged[0].durationSeconds).toBe(720);
  });

  it('并行存在的其他进程不阻止同一进程按阈值归并', () => {
    const merged = mergeAdjacentPresenceSegments(compilePresenceSegments([
      presence({ id: 'a-first' }),
      presence({ id: 'parallel-b', classificationKey: 'app-b', startAt: '2026-01-01T00:05:00', endAt: '2026-01-01T00:13:00', durationSeconds: 480 }),
      presence({ id: 'a-second', startAt: '2026-01-01T00:12:00', endAt: '2026-01-01T00:15:00', durationSeconds: 180 }),
    ], [profile]), 180);
    expect(merged).toHaveLength(2);
    expect(merged.find(segment => segment.classificationKey === 'app-a')?.durationSeconds).toBe(780);
  });

  it('进程存在区间归并去除重叠时保留尾段的有效时长比例', () => {
    const merged = mergeAdjacentPresenceSegments(compilePresenceSegments([
      presence({ id: 'first' }),
      presence({ id: 'overlap', startAt: '2026-01-01T00:08:00', endAt: '2026-01-01T00:12:00', durationSeconds: 120 }),
    ], [profile]));
    expect(merged).toHaveLength(1);
    expect(merged[0].durationSeconds).toBe(660);
  });

  it('不同焦点对象之间保留时间线边界', () => {
    const merged = mergeAdjacentFocusSegments(compileFocusSegments([
      session({ id: 'a-first' }),
      session({ id: 'focus-b', classificationKey: 'app-b', startAt: '2026-01-01T00:10:00', endAt: '2026-01-01T00:11:00', durationSeconds: 60 }),
      session({ id: 'a-second', startAt: '2026-01-01T00:11:00', endAt: '2026-01-01T00:15:00', durationSeconds: 240 }),
    ], [profile]), 180);
    expect(merged).toHaveLength(3);
  });

  it.each(['heatmap', 'daily', 'series'] as const)('多日%s只遍历编译一次历史源', kind => {
    let startReads = 0;
    const source = session({});
    Object.defineProperty(source, 'startAt', { get() { startReads += 1; return '2026-01-01T00:00:00'; } });
    const now = new Date('2026-01-02T12:00:00');
    if (kind === 'heatmap') buildHeatmap([source], [profile], ALL_HEATMAP_CATEGORIES, 90, now);
    else if (kind === 'daily') buildDailyTrend([source], [profile], 90, now);
    else buildMultiSeriesDailyTrend([source], [profile], 'category', 90, now);
    expect(startReads).toBeLessThanOrEqual(2);
  });

  it('日图优化保留跨日短空隙和旧数据有效时长在边界的分摊', () => {
    const sessions = [
      session({ id: 'long-sparse', startAt: '2025-12-31T23:00:00', endAt: '2026-01-01T23:58:00', durationSeconds: 44940 }),
      session({ id: 'edge-a', startAt: '2026-01-02T00:00:00', endAt: '2026-01-02T00:02:00', durationSeconds: 120 }),
      session({ id: 'edge-b', startAt: '2026-01-02T00:04:00', endAt: '2026-01-02T00:08:00', durationSeconds: 120 }),
      session({ id: 'next-day', startAt: '2026-01-02T23:59:00', endAt: '2026-01-03T00:01:00', durationSeconds: 60 }),
    ];
    const now = new Date('2026-01-03T12:00:00');
    const expected = ['2026-01-01', '2026-01-02', '2026-01-03'].map(date => (
      compileMergedFocusSegments(sessions, [profile], getDayRange(date), 180)
        .reduce((total, segment) => total + segment.durationSeconds, 0)
    ));
    const heatmap = buildHeatmap(sessions, [profile], ALL_HEATMAP_CATEGORIES, 3, now, { mergeGapSeconds: 180 });
    const trend = buildDailyTrend(sessions, [profile], 3, now, { mergeGapSeconds: 180 });
    const series = buildMultiSeriesDailyTrend(sessions, [profile], 'category', 3, now, { mergeGapSeconds: 180 });
    heatmap.forEach((day, index) => expect(day.seconds).toBeCloseTo(expected[index], 8));
    expect(trend.map(day => day.minutes)).toEqual(expected.map(seconds => Math.round(seconds / 60)));
    expect(series.data.map(day => day.totalMinutes)).toEqual(expected.map(seconds => Math.round(seconds / 60)));
  });

  it('小时统计只分配到相交小时并保留有效时长比例', () => {
    const segments = compileFocusSegments([
      session({ startAt: '2026-01-01T00:30:00', endAt: '2026-01-01T01:30:00', durationSeconds: 1800 }),
    ], [profile]);
    const hourly = buildHourlyActivity(segments, getDayRange('2026-01-01'), ['学习']);
    expect(hourly).toHaveLength(24);
    expect(hourly[0].totalMinutes).toBe(15);
    expect(hourly[1].totalMinutes).toBe(15);
    expect(hourly.slice(2).every(hour => hour.totalMinutes === 0)).toBe(true);
  });

  it('时间线裁剪焦点并使用左闭右开的电源事件范围', () => {
    const range = getDayRange('2026-01-02');
    const items = buildTimelineItems(compileFocusSegments([
      session({ startAt: '2026-01-01T23:50:00', endAt: '2026-01-02T00:10:00', durationSeconds: 1200 }),
    ], [profile]), [
      { id: 'start', eventType: 'resume', occurredAt: '2026-01-02T00:00:00', detail: '', markerColor: '' },
      { id: 'end', eventType: 'resume', occurredAt: '2026-01-03T00:00:00', detail: '', markerColor: '' },
    ], range);
    expect(items.map(item => item.id)).toEqual(['session-a', 'start']);
    expect(items[0].startMs).toBe(range.startMs);
    expect(items[0].durationSeconds).toBe(600);
  });

  it('按查询范围裁剪跨天焦点记录', () => {
    const segments = compileFocusSegments(
      [
        session({
          startAt: '2026-01-01T23:50:00',
          endAt: '2026-01-02T00:10:00',
          durationSeconds: 1200,
        }),
      ],
      [profile],
      {
        startMs: new Date('2026-01-02T00:00:00').getTime(),
        endMs: new Date('2026-01-03T00:00:00').getTime(),
      },
    );

    expect(segments).toHaveLength(1);
    expect(Math.round(segments[0].durationSeconds)).toBe(600);
    expect(segments[0].category).toBe('学习');
  });

  it('保留会话的有效焦点时长，不把显示跨度直接当作统计时长', () => {
    const segments = compileFocusSegments(
      [
        session({
          startAt: '2026-01-01T00:00:00',
          endAt: '2026-01-01T00:10:00',
          durationSeconds: 300,
        }),
      ],
      [profile],
      {
        startMs: new Date('2026-01-01T00:00:00').getTime(),
        endMs: new Date('2026-01-01T01:00:00').getTime(),
      },
    );

    expect(segments).toHaveLength(1);
    expect(segments[0].durationSeconds).toBe(300);
  });

  it('热力图不会只按 startAt 归属日期，而是按当天重叠时长统计', () => {
    const heatmap = buildHeatmap(
      [
        session({
          startAt: '2026-01-01T23:50:00',
          endAt: '2026-01-02T00:10:00',
          durationSeconds: 1200,
        }),
      ],
      [profile],
      '学习',
      1,
      new Date('2026-01-02T12:00:00'),
    );

    expect(heatmap[0].date).toBe('2026-01-02');
    expect(heatmap[0].minutes).toBe(10);
  });

  it('热力图全部性质模式统计当天所有分类', () => {
    const entertainmentProfile: WindowClassificationProfile = {
      ...profile,
      id: 'profile-b',
      classificationKey: 'app-b',
      displayName: '游戏 B',
      processName: 'game.exe',
      normalizedTitle: '游戏 B',
      category: '娱乐',
    };
    const heatmap = buildHeatmap(
      [
        session({
          id: 'study',
          startAt: '2026-01-02T00:00:00',
          endAt: '2026-01-02T00:10:00',
          durationSeconds: 600,
        }),
        session({
          id: 'game',
          classificationKey: 'app-b',
          displayName: '游戏 B',
          processName: 'game.exe',
          categoryAtThatTime: '娱乐',
          startAt: '2026-01-02T00:10:00',
          endAt: '2026-01-02T00:30:00',
          durationSeconds: 1200,
        }),
      ],
      [profile, entertainmentProfile],
      ALL_HEATMAP_CATEGORIES,
      1,
      new Date('2026-01-02T12:00:00'),
    );

    expect(heatmap[0].minutes).toBe(30);
  });

  it('趋势图性质模式会输出总量和全部性质序列', () => {
    const socialProfile: WindowClassificationProfile = {
      ...profile,
      id: 'profile-social',
      classificationKey: 'app-social',
      displayName: '聊天',
      processName: 'chat.exe',
      normalizedTitle: '聊天',
      category: '社交',
    };
    const trend = buildMultiSeriesDailyTrend(
      [
        session({
          id: 'study',
          startAt: '2026-01-02T00:00:00',
          endAt: '2026-01-02T00:10:00',
          durationSeconds: 600,
        }),
        session({
          id: 'social',
          classificationKey: 'app-social',
          displayName: '聊天',
          processName: 'chat.exe',
          categoryAtThatTime: '社交',
          startAt: '2026-01-02T00:10:00',
          endAt: '2026-01-02T00:30:00',
          durationSeconds: 1200,
        }),
      ],
      [profile, socialProfile],
      'category',
      1,
      new Date('2026-01-02T12:00:00'),
      { categories: ['学习', '娱乐', '社交', '休息', '其他'] },
    );

    expect(trend.data[0].totalMinutes).toBe(30);
    expect(trend.series.map(item => item.name)).toEqual(['学习', '娱乐', '社交', '休息', '其他']);
    expect(trend.data[0][trend.series[0].key]).toBe(10);
    expect(trend.data[0][trend.series[2].key]).toBe(20);
  });

  it('趋势图窗口模式只输出聚焦时长最高的前 n 个窗口序列', () => {
    const secondProfile: WindowClassificationProfile = {
      ...profile,
      id: 'profile-b',
      classificationKey: 'app-b',
      displayName: '项目 B',
      normalizedTitle: '项目 B',
    };
    const thirdProfile: WindowClassificationProfile = {
      ...profile,
      id: 'profile-c',
      classificationKey: 'app-c',
      displayName: '项目 C',
      normalizedTitle: '项目 C',
    };
    const trend = buildMultiSeriesDailyTrend(
      [
        session({
          id: 'a',
          displayName: '项目 A',
          durationSeconds: 1800,
          endAt: '2026-01-01T00:30:00',
        }),
        session({
          id: 'b',
          classificationKey: 'app-b',
          displayName: '项目 B',
          durationSeconds: 1200,
          endAt: '2026-01-01T00:20:00',
        }),
        session({
          id: 'c',
          classificationKey: 'app-c',
          displayName: '项目 C',
          durationSeconds: 600,
          endAt: '2026-01-01T00:10:00',
        }),
      ],
      [profile, secondProfile, thirdProfile],
      'window',
      1,
      new Date('2026-01-01T12:00:00'),
      { windowLimit: 2 },
    );

    expect(trend.data[0].totalMinutes).toBe(60);
    expect(trend.series.map(item => item.name)).toEqual(['项目 A', '项目 B']);
    expect(trend.data[0][trend.series[0].key]).toBe(30);
    expect(trend.data[0][trend.series[1].key]).toBe(20);
  });

  it('时间线归并未知短空隙但总量只包含有效记录时长', () => {
    const segments = compileFocusSegments(
      [
        session({
          id: 'first',
          startAt: '2026-01-01T00:00:00',
          endAt: '2026-01-01T00:10:00',
          durationSeconds: 600,
        }),
        session({
          id: 'second',
          startAt: '2026-01-01T00:12:00',
          endAt: '2026-01-01T00:15:00',
          durationSeconds: 180,
        }),
      ],
      [profile],
      {
        startMs: new Date('2026-01-01T00:00:00').getTime(),
        endMs: new Date('2026-01-01T01:00:00').getTime(),
      },
    );
    const items = buildTimelineItems(
      segments,
      [],
      {
        startMs: new Date('2026-01-01T00:00:00').getTime(),
        endMs: new Date('2026-01-01T01:00:00').getTime(),
      },
      { mergeFocusGapSeconds: 180 },
    );

    expect(items).toHaveLength(1);
    expect(items[0].durationSeconds).toBe(780);
    expect(items[0].endMs - items[0].startMs).toBe(900000);
    expect(items[0].detail).toBe('AppWindow / 13分0秒');
    expect(items[0].detail).not.toContain('合并');
  });

  it('进程统计分开计算有效总量和包含未知短空隙的连续跨度', () => {
    const base = createInitialState();
    const state: AppState = {
      ...base,
      profiles: [profile],
      preferences: {
        ...base.preferences,
        recordWindowThresholdSeconds: 180,
      },
      processTimeline: [
        presence({
          id: 'presence-first',
          startAt: '2026-01-01T00:00:00',
          endAt: '2026-01-01T00:10:00',
          durationSeconds: 600,
        }),
        presence({
          id: 'presence-second',
          startAt: '2026-01-01T00:12:00',
          endAt: '2026-01-01T00:15:00',
          durationSeconds: 180,
        }),
      ],
      sessions: [
        session({
          id: 'focus-first',
          startAt: '2026-01-01T00:00:00',
          endAt: '2026-01-01T00:10:00',
          durationSeconds: 600,
        }),
        session({
          id: 'focus-second',
          startAt: '2026-01-01T00:12:00',
          endAt: '2026-01-01T00:15:00',
          durationSeconds: 180,
        }),
      ],
    };

    const rows = buildMonitoringRows(state, 'history', { mergeGapSeconds: 180 });

    expect(rows).toHaveLength(1);
    expect(rows[0].totalVisible).toBe(780);
    expect(rows[0].focusTime).toBe(780);
    expect(rows[0].longestContinuousFocus).toBe(900);
  });

  it('跨小时未知空隙不被按合并跨度均摊为有效焦点', () => {
    const segments = compileMergedFocusSegments([
      session({ id: 'before', startAt: '2026-01-01T00:58:00', endAt: '2026-01-01T00:59:00', durationSeconds: 30 }),
      session({ id: 'after', startAt: '2026-01-01T01:01:00', endAt: '2026-01-01T01:03:00', durationSeconds: 120 }),
    ], [profile], undefined, 180);
    expect(segments).toHaveLength(1);
    expect(segments[0].durationSeconds).toBe(150);
    const hourly = buildHourlyActivity(segments, getDayRange('2026-01-01'), ['学习']);
    expect(hourly[0].totalMinutes).toBe(1);
    expect(hourly[1].totalMinutes).toBe(2);
    const gap = compileMergedFocusSegments([
      session({ id: 'before', startAt: '2026-01-01T00:58:00', endAt: '2026-01-01T00:59:00', durationSeconds: 30 }),
      session({ id: 'after', startAt: '2026-01-01T01:01:00', endAt: '2026-01-01T01:03:00', durationSeconds: 120 }),
    ], [profile], { startMs: Date.parse('2026-01-01T00:59:00'), endMs: Date.parse('2026-01-01T01:01:00') }, 180);
    expect(gap).toHaveLength(0);
  });

  it('另一真实焦点阻断连续跨度，同对象被包含记录仍去重', () => {
    const compiled = compileFocusSegments([
      session({ id: 'outer', startAt: '2026-01-01T00:00:00', endAt: '2026-01-01T00:10:00', durationSeconds: 600 }),
      session({ id: 'other', classificationKey: 'app-b', startAt: '2026-01-01T00:02:00', endAt: '2026-01-01T00:03:00', durationSeconds: 60 }),
      session({ id: 'inner', startAt: '2026-01-01T00:04:00', endAt: '2026-01-01T00:05:00', durationSeconds: 60 }),
      session({ id: 'blocker', classificationKey: 'app-b', startAt: '2026-01-01T00:11:00', endAt: '2026-01-01T00:12:00', durationSeconds: 60 }),
      session({ id: 'next', startAt: '2026-01-01T00:13:00', endAt: '2026-01-01T00:15:00', durationSeconds: 120 }),
    ], [profile]);
    const focus = mergeAdjacentFocusSegments(compiled, 180).filter(item => item.classificationKey === 'app-a');
    expect(focus).toHaveLength(2);
    expect(focus.map(item => item.durationSeconds)).toEqual([600, 120]);
  });

  it('未达记录阈值的已识别切换通过continuityId阻断归并', () => {
    const focus = mergeAdjacentFocusSegments(compileFocusSegments([
      session({ id: 'before', continuityId: 'before-b', startAt: '2026-01-01T00:00:00', endAt: '2026-01-01T00:10:00', durationSeconds: 600 }),
      session({ id: 'after', continuityId: 'after-b', startAt: '2026-01-01T00:10:30', endAt: '2026-01-01T00:15:00', durationSeconds: 270 }),
    ], [profile]), 180);
    expect(focus).toHaveLength(2);
    expect(focus.reduce((sum, segment) => sum + segment.durationSeconds, 0)).toBe(870);
  });

  it('不同continuityId的重叠记录分段但有效总量仍去重', () => {
    const focus = mergeAdjacentFocusSegments(compileFocusSegments([
      session({ id: 'before', continuityId: 'before-b', startAt: '2026-01-01T00:00:00', endAt: '2026-01-01T00:10:00', durationSeconds: 600 }),
      session({ id: 'after', continuityId: 'after-b', startAt: '2026-01-01T00:05:00', endAt: '2026-01-01T00:15:00', durationSeconds: 600 }),
    ], [profile]), 180);
    expect(focus).toHaveLength(2);
    expect(focus.reduce((sum, segment) => sum + segment.durationSeconds, 0)).toBe(900);
  });

  it('锁屏与离开区间跨日期时按查询范围裁剪，并保留真实持续时长', () => {
    const range = getDayRange('2026-01-02');
    const items = buildTimelineItems([], [
      { id: 'away', eventType: '离开', occurredAt: '2026-01-01T23:50:00', endAt: '2026-01-02T00:10:00',
        durationSeconds: 1200, detail: '用户离开', markerColor: '#fff' },
      { id: 'outside', eventType: '离开', occurredAt: '2026-01-01T22:00:00', endAt: '2026-01-01T23:00:00',
        durationSeconds: 3600, detail: '', markerColor: '' },
    ], range);
    expect(items).toHaveLength(1);
    expect(items[0].startMs).toBe(range.startMs);
    expect(items[0].endMs).toBe(Date.parse('2026-01-02T00:10:00'));
    expect(items[0].durationSeconds).toBe(600);
  });

  it('标签统计只统计加入标签之后的时间', () => {
    const base = createInitialState();
    const state: AppState = {
      ...base,
      profiles: [profile],
      processTags: [
        {
          id: 'tag-study',
          name: '论文',
          createdAt: '2026-01-01T00:00:00',
          updatedAt: '2026-01-01T00:00:00',
        },
      ],
      processTagAssignments: [
        {
          classificationKey: 'app-a',
          tagId: 'tag-study',
          assignedAt: '2026-01-01T00:05:00',
          updatedAt: '2026-01-01T00:05:00',
        },
      ],
      processTimeline: [
        presence({
          startAt: '2026-01-01T00:00:00',
          endAt: '2026-01-01T00:10:00',
          durationSeconds: 600,
        }),
      ],
      sessions: [
        session({
          startAt: '2026-01-01T00:00:00',
          endAt: '2026-01-01T00:10:00',
          durationSeconds: 600,
        }),
      ],
    };

    const stats = buildMonitoringTagStats(state);

    expect(stats).toHaveLength(1);
    expect(stats[0].totalVisibleSeconds).toBe(300);
    expect(stats[0].focusSeconds).toBe(300);
  });

  it('日期范围使用本地自然日边界', () => {
    const range = getDayRange('2026-01-02');
    expect(new Date(range.startMs).getHours()).toBe(0);
    expect(range.endMs - range.startMs).toBe(24 * 3600000);
  });
});
