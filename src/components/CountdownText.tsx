import React, { useEffect, useState } from 'react';
import { formatCountdownMs } from '../../shared/promotions';

interface CountdownTextProps {
  endsAt: number;
  prefix?: string;
}

export const CountdownText: React.FC<CountdownTextProps> = ({ endsAt, prefix = 'Ends in ' }) => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const remaining = endsAt - now;
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      {remaining > 0 ? `${prefix}${formatCountdownMs(remaining)}` : 'Campaign ended'}
    </span>
  );
};
