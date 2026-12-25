'use client';

import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';

export default function PrepTimer({ prepDeadline }: { prepDeadline: string }) {
  const [remaining, setRemaining] = useState('');

  useEffect(() => {
    const update = () => {
      const now = Date.now();
      const deadline = new Date(prepDeadline).getTime();
      if (!Number.isFinite(deadline)) {
        setRemaining('--:--');
        return;
      }
      const diff = deadline - now;

      if (diff <= 0) {
        setRemaining('00:00');
        return;
      }

      const mins = Math.floor(diff / 60000);
      const secs = Math.floor((diff % 60000) / 1000);
      setRemaining(`${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`);
    };

    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [prepDeadline]);

  const isUrgent = remaining === '00:00' || (remaining !== '' && parseInt(remaining.split(':')[0] || '0', 10) < 5);

  return (
    <div className={`inline-flex items-center gap-1.5 font-bold tabular-nums ${isUrgent ? 'animate-pulse' : ''}`}>
      <Clock size={13} className="shrink-0" />
      <span>Prep: {remaining || '--:--'}</span>
    </div>
  );
}
