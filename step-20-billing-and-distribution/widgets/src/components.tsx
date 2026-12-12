import type { ReactNode } from "react";

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export interface MetricItem {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "default" | "ok" | "warn" | "danger";
}

export function MetricTile({ label, value, hint, tone = "default" }: MetricItem) {
  return (
    <div className={`sr-kpi sr-kpi-${tone}`}>
      <div className="sr-kpi-label">{label}</div>
      <div className="sr-kpi-value">{value}</div>
      {hint ? <div className="sr-kpi-hint">{hint}</div> : null}
    </div>
  );
}

export function MetricGrid({ items }: { items: MetricItem[] }) {
  return (
    <div className="sr-kpis">
      {items.map((item) => (
        <MetricTile key={item.label} {...item} />
      ))}
    </div>
  );
}

export function StatusBadge({
  label,
  tone = "default",
}: {
  label: string;
  tone?: "default" | "ok" | "warn" | "danger";
}) {
  return <span className={`sr-badge sr-badge-${tone}`}>{label}</span>;
}

export function WidgetCard({
  title,
  subtitle,
  actions,
  error,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="sr-card">
      <div className="sr-header">
        <div>
          <h2 className="sr-title">{title}</h2>
          {subtitle ? <p className="sr-sub">{subtitle}</p> : null}
        </div>
        {actions ? <div className="sr-controls">{actions}</div> : null}
      </div>
      {error ? <div className="sr-error">{error}</div> : null}
      {children}
    </div>
  );
}
