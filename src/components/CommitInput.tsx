import { ComponentProps, useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';

type CommitInputProps = Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'onBlur'> & {
  value: string;
  onCommit: (value: string) => boolean | Promise<boolean>;
};

// Keep partially typed values out of persisted rules until editing finishes.
export function CommitInput({ value, onCommit, ...props }: CommitInputProps) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  const edit = useRef(0);
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  return <Input {...props} value={draft}
    onFocus={() => { focused.current = true; }}
    onChange={event => { edit.current += 1; setDraft(event.target.value); }}
    onBlur={() => {
      focused.current = false;
      const version = edit.current;
      const result = onCommit(draft);
      if (typeof result === 'boolean') { if (!result) setDraft(value); }
      else void result.then(accepted => { if (!accepted && version === edit.current) setDraft(value); })
        .catch(() => { if (version === edit.current) setDraft(value); });
    }}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />;
}
