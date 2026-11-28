import { useEffect, useRef, useState } from 'react';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';

export function CollectionTextEditor({ id, value, onSave }: { id: string; value: string; onSave: (value: string) => Promise<void> }) {
  const [draft, setDraft] = useState(value);
  const [status, setStatus] = useState('已保存');
  const pending = useRef(0);
  const sequence = useRef(0);
  useEffect(() => { if (!pending.current) setDraft(value); }, [id, value]);
  return <div className="space-y-1">
    <p role="status" className="text-right text-[11px] text-muted-foreground">{status}</p>
    <Textarea value={draft} onChange={event => {
      const next = event.target.value;
      const edit = ++sequence.current;
      pending.current += 1;
      setDraft(next);
      setStatus('保存中...');
      void onSave(next).then(() => { if (edit === sequence.current) setStatus('已保存'); })
        .catch(() => { setStatus('保存失败'); toast.error('心得保存失败，请重试'); })
        .finally(() => { pending.current -= 1; });
    }} className="min-h-[120px] resize-y text-sm leading-6" placeholder="本次没有填写心得，可以在这里补充或修改。" />
  </div>;
}
