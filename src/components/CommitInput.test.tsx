import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommitInput } from './CommitInput';

describe('rule field editing', () => {
  afterEach(cleanup);
  it('lets users replace the entire pattern without persisting an empty intermediate rule', () => {
    const commit = vi.fn().mockReturnValue(true);
    render(<CommitInput aria-label="pattern" value="old.exe" onCommit={commit} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: 'new.exe' } });
    expect(commit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(commit).toHaveBeenCalledExactlyOnceWith('new.exe');
  });
  it('restores the persisted pattern when clearing the final match field is rejected', () => {
    const commit = vi.fn().mockReturnValue(false);
    render(<CommitInput aria-label="pattern" value="old.exe" onCommit={commit} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('old.exe');
  });
});
