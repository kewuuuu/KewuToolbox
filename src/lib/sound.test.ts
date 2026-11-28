import { afterEach, describe, expect, it, vi } from 'vitest';
import { playSoundFile } from './sound';

describe('sound playback resources', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('encodes local filenames containing URL delimiters and releases the audio context', async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const resume = vi.fn().mockResolvedValue(undefined);
    const audioInstances: Array<{ src: string; onended?: () => void; onerror?: () => void }> = [];
    vi.stubGlobal('Audio', class {
      constructor(public src: string) { audioInstances.push(this); }
      play = play;
    });
    vi.stubGlobal('AudioContext', class {
      state = 'suspended';
      destination = {};
      resume = resume;
      close = close;
      createMediaElementSource = () => ({ connect: vi.fn() });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
    });
    await playSoundFile('C:\\Sounds\\提示 #1?100%.mp3');
    expect(audioInstances[0].src).toBe('file:///C:/Sounds/%E6%8F%90%E7%A4%BA%20%231%3F100%25.mp3');
    expect(resume).toHaveBeenCalledOnce();
    audioInstances[0].onended!();
    audioInstances[0].onerror!();
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes the context when playback is rejected', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('Audio', class { play = () => Promise.reject(new Error('not allowed')); });
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      destination = {};
      close = close;
      createMediaElementSource = () => ({ connect: vi.fn() });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
    });
    await expect(playSoundFile('/tmp/sound.mp3')).rejects.toThrow('not allowed');
    expect(close).toHaveBeenCalledOnce();
  });
});
