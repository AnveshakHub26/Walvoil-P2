import React, { useState, useEffect } from 'react';
import { getScanQuotaStatus } from '../../services/recognitionApi';

/**
 * Displays the real-time 15 requests/minute sliding-window scan quota pill
 * with live 1-second countdown and instant updates across workflow stages.
 */
export const ScanQuotaBadge: React.FC = () => {
  const [quotaStatus, setQuotaStatus] = useState(() => getScanQuotaStatus());

  useEffect(() => {
    const updateQuota = () => setQuotaStatus(getScanQuotaStatus());
    updateQuota();
    const timer = setInterval(updateQuota, 1000);
    window.addEventListener('walvoil_quota_updated', updateQuota);
    return () => {
      clearInterval(timer);
      window.removeEventListener('walvoil_quota_updated', updateQuota);
    };
  }, []);

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
        quotaStatus.remaining <= 2
          ? 'bg-amber-50 text-amber-800 border-amber-200'
          : 'bg-emerald-50 text-emerald-700 border-emerald-200'
      }`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full ${
          quotaStatus.remaining <= 2 ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'
        }`}
      ></span>
      {quotaStatus.remaining > 0
        ? `${quotaStatus.remaining} of 15 scans available this min`
        : `Limit reached (ready in ${quotaStatus.resetSeconds}s)`}
    </span>
  );
};

