import { useState, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { Loader2 } from 'lucide-react';
import { api } from '../lib/api';

type Range = '7d' | '30d' | '90d' | '1y' | 'custom';

const RANGE_OPTIONS: { value: Range; label: string }[] = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: '1y', label: '1 year' },
  { value: 'custom', label: 'Custom' },
];

function getDateRange(range: Range, customFrom?: string, customTo?: string) {
  const now = new Date();
  const to = now.toISOString().slice(0, 10);

  if (range === 'custom' && customFrom) {
    return { from: customFrom, to: customTo || to };
  }

  const ms: Record<string, number> = {
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
    '90d': 90 * 24 * 60 * 60 * 1000,
    '1y': 365 * 24 * 60 * 60 * 1000,
  };

  const from = new Date(now.getTime() - (ms[range] || ms['30d'])).toISOString().slice(0, 10);
  return { from, to };
}

const formatCents = (cents: number) => {
  if (cents >= 100000) return `${(cents / 100).toFixed(0)}`;
  if (cents >= 10000) return `${(cents / 100).toFixed(1)}`;
  return `${(cents / 100).toFixed(2)}`;
};

export function SalesChart() {
  const [range, setRange] = useState<Range>('30d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [metric, setMetric] = useState<'revenue' | 'orders'>('revenue');

  const { from, to } = useMemo(() => getDateRange(range, customFrom, customTo), [range, customFrom, customTo]);

  const { data, isLoading } = useQuery({
    queryKey: ['sales-data', from, to],
    queryFn: () => api.getSalesData({ from, to }),
  });

  const totalRevenue = useMemo(
    () => data?.data?.reduce((s, d) => s + d.revenue_cents, 0) ?? 0,
    [data]
  );
  const totalOrders = useMemo(
    () => data?.data?.reduce((s, d) => s + d.order_count, 0) ?? 0,
    [data]
  );

  return (
    <div
      className="rounded-lg p-5"
      style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}
    >
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-semibold" style={{ color: 'var(--text)' }}>
            Sales Overview
          </h3>
          <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--border)' }}>
            <button
              onClick={() => setMetric('revenue')}
              className="px-3 py-1 text-xs font-medium transition-colors"
              style={{
                background: metric === 'revenue' ? 'var(--accent)' : 'transparent',
                color: metric === 'revenue' ? '#fff' : 'var(--text-muted)',
              }}
            >
              Revenue
            </button>
            <button
              onClick={() => setMetric('orders')}
              className="px-3 py-1 text-xs font-medium transition-colors"
              style={{
                background: metric === 'orders' ? 'var(--accent)' : 'transparent',
                color: metric === 'orders' ? '#fff' : 'var(--text-muted)',
                borderLeft: '1px solid var(--border)',
              }}
            >
              Orders
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Range buttons */}
          <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--border)' }}>
            {RANGE_OPTIONS.filter((r) => r.value !== 'custom').map((opt, i) => (
              <button
                key={opt.value}
                onClick={() => setRange(opt.value)}
                className="px-3 py-1 text-xs font-medium transition-colors"
                style={{
                  background: range === opt.value ? 'var(--accent)' : 'transparent',
                  color: range === opt.value ? '#fff' : 'var(--text-muted)',
                  borderLeft: i > 0 ? '1px solid var(--border)' : undefined,
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Custom range toggle */}
          <button
            onClick={() => setRange(range === 'custom' ? '30d' : 'custom')}
            className="px-3 py-1 text-xs font-medium rounded-lg transition-colors"
            style={{
              background: range === 'custom' ? 'var(--accent)' : 'transparent',
              color: range === 'custom' ? '#fff' : 'var(--text-muted)',
              border: `1px solid ${range === 'custom' ? 'var(--accent)' : 'var(--border)'}`,
            }}
          >
            Custom
          </button>

          {range === 'custom' && (
            <>
              <input
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="px-2 py-1 text-xs font-mono rounded-lg focus:outline-none focus:ring-2"
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border)',
                  color: 'var(--text)',
                }}
              />
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>→</span>
              <input
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="px-2 py-1 text-xs font-mono rounded-lg focus:outline-none focus:ring-2"
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border)',
                  color: 'var(--text)',
                }}
              />
            </>
          )}
        </div>
      </div>

      {/* Summary row */}
      <div className="flex items-center gap-6 mb-4">
        <div>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Total Revenue</p>
          <p className="text-lg font-bold font-mono" style={{ color: 'var(--text)' }}>
            {formatCents(totalRevenue)}
          </p>
        </div>
        <div>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Total Orders</p>
          <p className="text-lg font-bold font-mono" style={{ color: 'var(--text)' }}>
            {totalOrders}
          </p>
        </div>
        <div>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Avg Order</p>
          <p className="text-lg font-bold font-mono" style={{ color: 'var(--text)' }}>
            {totalOrders > 0 ? formatCents(Math.round(totalRevenue / totalOrders)) : '0'}
          </p>
        </div>
      </div>

      {/* Chart */}
      {isLoading ? (
        <div className="py-12 flex items-center justify-center">
          <Loader2 size={20} className="animate-spin" style={{ color: 'var(--text-muted)' }} />
        </div>
      ) : !data?.data?.length ? (
        <div className="py-12 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
          No data for this period
        </div>
      ) : (
        <div className="h-64">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data.data} margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id="colorRevenue" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#7c3aed" stopOpacity={0.3} />
                  <stop offset="95%" stopColor="#7c3aed" stopOpacity={0} />
                </linearGradient>
                <linearGradient id="colorOrders" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#2563eb" stopOpacity={0.3} />
                  <stop offset="95%" stopColor="#2563eb" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 11, fill: 'var(--text-muted)' }}
                tickLine={false}
                axisLine={false}
                tickFormatter={(v: string) => {
                  const d = new Date(v);
                  return `${d.getDate()}/${d.getMonth() + 1}`;
                }}
                interval="preserveStartEnd"
              />
              <YAxis
                tick={{ fontSize: 11, fill: 'var(--text-muted)' }}
                tickLine={false}
                axisLine={false}
                tickFormatter={(v: number) => (metric === 'revenue' ? formatCents(v) : String(v))}
                width={50}
              />
              <Tooltip
                contentStyle={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border)',
                  borderRadius: '8px',
                  fontSize: '12px',
                  color: 'var(--text)',
                }}
                formatter={(value: any, name: any) => [
                  metric === 'revenue' ? `${formatCents(Number(value))}` : value,
                  name === 'revenue_cents' ? 'Revenue' : 'Orders',
                ]}
                labelFormatter={(label: any) => {
                  const d = new Date(String(label));
                  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
                }}
              />
              <Area
                type="monotone"
                dataKey={metric === 'revenue' ? 'revenue_cents' : 'order_count'}
                stroke={metric === 'revenue' ? '#7c3aed' : '#2563eb'}
                fill={metric === 'revenue' ? 'url(#colorRevenue)' : 'url(#colorOrders)'}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 2 }}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
