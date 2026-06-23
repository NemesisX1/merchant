import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  getFilteredRowModel,
  flexRender,
  createColumnHelper,
  SortingState,
} from '@tanstack/react-table';
import {
  Search,
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  Loader2,
  RefreshCw,
  Truck,
  ExternalLink,
  DollarSign,
  ShoppingCart,
  TrendingUp,
  CreditCard,
  Banknote,
} from 'lucide-react';
import { api, Order } from '../lib/api';
import { StatusBadge } from '../components/StatusBadge';
import { SalesChart } from '../components/SalesChart';
import { Modal } from '../components/Modal';
import clsx from 'clsx';

const columnHelper = createColumnHelper<Order>();

const ORDER_STATUSES = [
  'pending',
  'paid',
  'processing',
  'shipped',
  'delivered',
  'refunded',
  'canceled',
] as const;

function StatCard({ label, value, icon: Icon, color }: { label: string; value: string; icon: React.ElementType; color: string }) {
  return (
    <div className="p-4 rounded-xl" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
      <div className="flex items-center gap-3">
        <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${color}`}>
          <Icon size={20} />
        </div>
        <div>
          <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>{label}</p>
          <p className="text-xl font-bold" style={{ color: 'var(--text)' }}>{value}</p>
        </div>
      </div>
    </div>
  );
}

export function Orders() {
  const queryClient = useQueryClient();
  const [sorting, setSorting] = useState<SortingState>([{ id: 'created_at', desc: true }]);
  const [globalFilter, setGlobalFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);

  // Fetch orders
  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['orders', statusFilter],
    queryFn: () => api.getOrders({ limit: 100, status: statusFilter || undefined }),
  });

  // Fetch stats
  const { data: stats } = useQuery({
    queryKey: ['order-stats'],
    queryFn: () => api.getOrderStats(),
  });

  const orders = data?.items || [];

  // Update order mutation
  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Parameters<typeof api.updateOrder>[1] }) =>
      api.updateOrder(id, data),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['order-stats'] });
      setSelectedOrder(updated);
    },
  });

  // Refund mutation
  const refundMutation = useMutation({
    mutationFn: (id: string) => api.refundOrder(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['order-stats'] });
      setSelectedOrder(null);
    },
  });

  const columns = useMemo(
    () => [
      columnHelper.accessor('number', {
        header: 'Order',
        cell: (info) => (
          <span className="font-mono text-sm">
            {info.getValue() || info.row.original.id.slice(0, 8)}
          </span>
        ),
      }),
      columnHelper.accessor((row) => row.shipping?.name || '', {
        id: 'name',
        header: 'Name',
        cell: (info) => <span className="font-mono text-sm">{info.getValue() || '-'}</span>,
      }),
      columnHelper.accessor('customer_email', {
        header: 'Email',
        cell: (info) => <span className="font-mono text-sm">{info.getValue() || '-'}</span>,
      }),
      columnHelper.accessor('status', {
        header: 'Status',
        cell: (info) => <StatusBadge status={info.getValue()} />,
      }),
      columnHelper.accessor('payment_method', {
        header: 'Payment',
        cell: (info) => {
          const method = info.getValue();
          return (
            <span className={clsx(
              'inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full',
              method === 'cod' ? 'bg-amber-50 text-amber-700' : 'bg-violet-50 text-violet-700'
            )}>
              {method === 'cod' ? <Banknote size={12} /> : <CreditCard size={12} />}
              {method === 'cod' ? 'COD' : 'Moneroo'}
            </span>
          );
        },
      }),
      columnHelper.accessor((row) => row.amounts.total_cents, {
        id: 'total',
        header: 'Total',
        cell: (info) => (
          <span className="font-mono text-sm">${(info.getValue() / 100).toFixed(2)}</span>
        ),
      }),
      columnHelper.accessor('created_at', {
        header: 'Date',
        cell: (info) => (
          <span className="font-mono text-sm">
            {new Date(info.getValue()).toLocaleDateString()}
          </span>
        ),
      }),
    ],
    []
  );

  const table = useReactTable({
    data: orders,
    columns,
    state: { sorting, globalFilter },
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });

  const formatCurrency = (cents: number) => `$${(cents / 100).toFixed(2)}`;

  return (
    <div>
      {/* Header */}
      <div className="flex items-center justify-between mb-4 h-9">
        <h1 className="text-lg font-semibold" style={{ color: 'var(--text)' }}>
          Orders
        </h1>
        <button
          onClick={() => {
            queryClient.invalidateQueries({ queryKey: ['orders'] });
            queryClient.invalidateQueries({ queryKey: ['order-stats'] });
          }}
          disabled={isFetching}
          className="p-2 rounded hover:bg-[var(--bg-hover)] transition-colors disabled:opacity-50"
          style={{ color: 'var(--text-muted)' }}
        >
          <RefreshCw size={16} className={isFetching ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Stats Section */}
      {stats && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
          <StatCard
            label="Total Orders"
            value={stats.total_orders.toLocaleString()}
            icon={ShoppingCart}
            color="bg-blue-50 text-blue-600"
          />
          <StatCard
            label="Revenue"
            value={formatCurrency(stats.total_revenue_cents)}
            icon={DollarSign}
            color="bg-emerald-50 text-emerald-600"
          />
          <StatCard
            label="Avg Order"
            value={formatCurrency(stats.average_order_cents)}
            icon={TrendingUp}
            color="bg-violet-50 text-violet-600"
          />
          <StatCard
            label="COD Orders"
            value={String(stats.by_payment_method.cod || 0)}
            icon={Banknote}
            color="bg-amber-50 text-amber-600"
          />
        </div>
      )}

      {/* Sales Chart */}
      <div className="mb-5">
        <SalesChart />
      </div>

      {/* Table card */}
      <div
        className="rounded-lg overflow-hidden"
        style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}
      >
        {/* Filters */}
        <div className="flex items-center border-b" style={{ borderColor: 'var(--border)' }}>
          {/* Search */}
          <div
            className="flex-1 flex items-center gap-2 px-4 py-3"
            style={{ color: 'var(--text-muted)' }}
          >
            <Search size={16} className="flex-shrink-0" />
            <input
              type="text"
              value={globalFilter}
              onChange={(e) => setGlobalFilter(e.target.value)}
              placeholder="Search..."
              className="bg-transparent border-0 font-mono text-sm w-full focus:outline-none"
              style={{ color: 'var(--text)' }}
            />
          </div>

          {/* Status filter */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-full px-4 py-3 font-mono text-sm bg-transparent border-0 border-l focus:outline-none cursor-pointer"
            style={{
              borderColor: 'var(--border)',
              color: statusFilter ? 'var(--text)' : 'var(--text-muted)',
            }}
          >
            <option value="">All statuses</option>
            {ORDER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>

        {/* Table */}
        {isLoading ? (
          <div className="py-12 flex items-center justify-center">
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--text-muted)' }} />
          </div>
        ) : orders.length === 0 ? (
          <div className="py-12 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
            No orders yet
          </div>
        ) : (
          <table className="w-full">
            <thead>
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id} style={{ borderBottom: '1px solid var(--border)' }}>
                  {headerGroup.headers.map((header) => (
                    <th
                      key={header.id}
                      onClick={header.column.getToggleSortingHandler()}
                      className={clsx(
                        'px-4 py-3 text-left text-xs font-medium uppercase tracking-wide',
                        header.column.getCanSort() &&
                          'cursor-pointer select-none hover:bg-[var(--bg-hover)]'
                      )}
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <div className="flex items-center gap-1">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {header.column.getCanSort() && (
                          <span className="ml-1">
                            {header.column.getIsSorted() === 'asc' ? (
                              <ChevronUp size={14} />
                            ) : header.column.getIsSorted() === 'desc' ? (
                              <ChevronDown size={14} />
                            ) : (
                              <ChevronsUpDown size={14} className="opacity-30" />
                            )}
                          </span>
                        )}
                      </div>
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row) => (
                <tr
                  key={row.id}
                  onClick={() => setSelectedOrder(row.original)}
                  className="cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ borderBottom: '1px solid var(--border-subtle)' }}
                >
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="px-4 py-3">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Order Detail Modal */}
      <Modal
        open={!!selectedOrder}
        onClose={() => setSelectedOrder(null)}
        title={
          selectedOrder ? `Order ${selectedOrder.number || selectedOrder.id.slice(0, 8)}` : 'Order'
        }
        size="lg"
      >
        {selectedOrder && (
          <div className="space-y-5">
            {/* Status + Payment badges */}
            <div className="flex items-center gap-2">
              <StatusBadge status={selectedOrder.status} />
              <span className={clsx(
                'inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1 rounded-full',
                selectedOrder.payment_method === 'cod' ? 'bg-amber-50 text-amber-700 border border-amber-200' : 'bg-violet-50 text-violet-700 border border-violet-200'
              )}>
                {selectedOrder.payment_method === 'cod' ? <Banknote size={14} /> : <CreditCard size={14} />}
                {selectedOrder.payment_method === 'cod' ? 'Cash on Delivery' : 'Moneroo'}
              </span>
            </div>

            {/* Two column layout */}
            <div className="grid grid-cols-2 gap-5">
              {/* Left column */}
              <div className="space-y-4">
                {/* Customer */}
                <div className="p-3 rounded-lg" style={{ border: '1px solid var(--border)' }}>
                  <h4
                    className="text-xs font-medium uppercase tracking-wide mb-2"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Customer
                  </h4>
                  {selectedOrder.shipping?.name && (
                    <p className="font-mono text-sm font-medium">{selectedOrder.shipping.name}</p>
                  )}
                  <p className="font-mono text-sm" style={{ color: 'var(--text-secondary)' }}>
                    {selectedOrder.customer_email}
                  </p>
                  {selectedOrder.shipping?.phone && (
                    <p
                      className="font-mono text-sm mt-1"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {selectedOrder.shipping.phone}
                    </p>
                  )}
                </div>

                {/* Shipping Address */}
                {selectedOrder.shipping?.address && (
                  <div className="p-3 rounded-lg" style={{ border: '1px solid var(--border)' }}>
                    <h4
                      className="text-xs font-medium uppercase tracking-wide mb-2"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Ship To
                    </h4>
                    <div className="font-mono text-sm">
                      {selectedOrder.shipping.name && (
                        <p className="font-medium">{selectedOrder.shipping.name}</p>
                      )}
                      {selectedOrder.shipping.address.line1 && (
                        <p>{selectedOrder.shipping.address.line1}</p>
                      )}
                      {selectedOrder.shipping.address.line2 && (
                        <p>{selectedOrder.shipping.address.line2}</p>
                      )}
                      <p>
                        {[
                          selectedOrder.shipping.address.city,
                          selectedOrder.shipping.address.state,
                          selectedOrder.shipping.address.postal_code,
                        ]
                          .filter(Boolean)
                          .join(', ')}
                      </p>
                      {selectedOrder.shipping.address.country && (
                        <p>{selectedOrder.shipping.address.country}</p>
                      )}
                    </div>
                  </div>
                )}

                {/* Payment Info */}
                <div className="p-3 rounded-lg" style={{ border: '1px solid var(--border)' }}>
                  <h4
                    className="text-xs font-medium uppercase tracking-wide mb-2"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Payment
                  </h4>
                  <div className="flex items-center gap-2 mb-1">
                    <span className={clsx(
                      'inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full',
                      selectedOrder.payment_method === 'cod' ? 'bg-amber-50 text-amber-700' : 'bg-violet-50 text-violet-700'
                    )}>
                      {selectedOrder.payment_method === 'cod' ? <Banknote size={12} /> : <CreditCard size={12} />}
                      {selectedOrder.payment_method === 'cod' ? 'Cash on Delivery' : 'Moneroo'}
                    </span>
                  </div>
                  {selectedOrder.moneroo?.payment_id && (
                    <p
                      className="text-xs font-mono break-all"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      ID: {selectedOrder.moneroo.payment_id}
                    </p>
                  )}
                  {selectedOrder.payment_method === 'cod' && (
                    <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                      Payment to be collected on delivery
                    </p>
                  )}
                </div>
              </div>

              {/* Right column */}
              <div className="space-y-4">
                {/* Items */}
                <div className="p-3 rounded-lg" style={{ border: '1px solid var(--border)' }}>
                  <h4
                    className="text-xs font-medium uppercase tracking-wide mb-2"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Items
                  </h4>
                  <div className="space-y-2">
                    {selectedOrder.items.map((item, i) => (
                      <div key={i} className="flex items-center justify-between text-sm">
                        <div>
                          <p className="font-mono">{item.title}</p>
                          <p className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>
                            {item.sku} × {item.qty}
                          </p>
                        </div>
                        <p className="font-mono">
                          {formatCurrency(item.unit_price_cents * item.qty)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Summary */}
                <div className="p-3 rounded-lg" style={{ border: '1px solid var(--border)' }}>
                  <div className="space-y-1 text-sm font-mono">
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>Subtotal</span>
                      <span>{formatCurrency(selectedOrder.amounts.subtotal_cents)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>Tax</span>
                      <span>{formatCurrency(selectedOrder.amounts.tax_cents)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>Shipping</span>
                      <span>{formatCurrency(selectedOrder.amounts.shipping_cents)}</span>
                    </div>
                    <div
                      className="flex justify-between pt-2 mt-2 border-t font-semibold"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      <span>Total</span>
                      <span>{formatCurrency(selectedOrder.amounts.total_cents)}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Status & Tracking */}
            <div
              className="grid grid-cols-2 gap-5 pt-4 border-t"
              style={{ borderColor: 'var(--border)' }}
            >
              {/* Status Update */}
              <div>
                <h4
                  className="text-xs font-medium uppercase tracking-wide mb-2"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Status
                </h4>
                <select
                  value={selectedOrder.status}
                  onChange={(e) => {
                    updateMutation.mutate({
                      id: selectedOrder.id,
                      data: { status: e.target.value },
                    });
                  }}
                  disabled={updateMutation.isPending}
                  className="w-full px-3 py-2 font-mono text-sm rounded-lg focus:outline-none focus:ring-2"
                  style={{
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    color: 'var(--text)',
                  }}
                >
                  {ORDER_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>

              {/* Tracking */}
              <div>
                <h4
                  className="text-xs font-medium uppercase tracking-wide mb-2 flex items-center gap-2"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Truck size={14} />
                  Tracking
                </h4>
                <input
                  type="text"
                  placeholder="Tracking number"
                  defaultValue={selectedOrder.tracking?.number || ''}
                  onBlur={(e) => {
                    if (e.target.value !== (selectedOrder.tracking?.number || '')) {
                      updateMutation.mutate({
                        id: selectedOrder.id,
                        data: { tracking_number: e.target.value },
                      });
                    }
                  }}
                  className="w-full px-3 py-2 font-mono text-sm rounded-lg focus:outline-none focus:ring-2"
                  style={{
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    color: 'var(--text)',
                  }}
                />
                {selectedOrder.tracking?.url && (
                  <a
                    href={selectedOrder.tracking.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-sm mt-2 hover:underline"
                    style={{ color: 'var(--accent)' }}
                  >
                    <ExternalLink size={14} />
                    Track package
                  </a>
                )}
              </div>
            </div>

            {/* Footer: Timestamp + Refund */}
            <div
              className="flex items-center justify-between pt-4 border-t"
              style={{ borderColor: 'var(--border)' }}
            >
              <p className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>
                Created {new Date(selectedOrder.created_at).toLocaleString()}
              </p>
              {selectedOrder.status === 'paid' && selectedOrder.payment_method === 'moneroo' && selectedOrder.moneroo?.payment_id && (
                <button
                  onClick={() => {
                    if (confirm('Are you sure you want to refund this order?')) {
                      refundMutation.mutate(selectedOrder.id);
                    }
                  }}
                  disabled={refundMutation.isPending}
                  className="text-sm font-medium text-red-500 hover:text-red-600 disabled:opacity-50"
                >
                  {refundMutation.isPending ? 'Refunding...' : 'Refund Order'}
                </button>
              )}
              {selectedOrder.payment_method === 'cod' && selectedOrder.status === 'pending' && (
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Awaiting delivery payment
                </span>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
