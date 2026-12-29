import { Download, FileSpreadsheet } from "lucide-react";

import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { REPORT_STATUSES, REPORT_WINDOWS } from "@/lib/reports/status-report-filters";

/**
 * "Download report": the time window and status dropdowns (both "All" unless
 * picked), corporate/retail, and for admins the agent. A plain GET form, so
 * the browser downloads the Excel file straight from /calendar/report.
 */
export function StatusReportForm({ agents, business }: { agents?: { id: string; full_name: string }[]; business?: string | null }) {
  return (
    <form
      action="/calendar/report"
      method="get"
      className="flex flex-wrap items-center gap-2 rounded-2xl border bg-card p-3 shadow-card"
      aria-label="Download renewals report"
    >
      <p className="flex w-full items-center gap-2 text-sm font-medium sm:w-auto">
        <FileSpreadsheet className="size-4 text-primary" />
        Renewals report
      </p>
      <NativeSelect name="window" aria-label="Report dates" defaultValue="" className="w-auto">
        {Object.entries(REPORT_WINDOWS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </NativeSelect>
      <NativeSelect name="status" aria-label="Report status" defaultValue="" className="w-auto">
        {Object.entries(REPORT_STATUSES).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </NativeSelect>
      <NativeSelect name="business" aria-label="Report business type" defaultValue={business ?? ""} className="w-auto">
        <option value="">Corporate and retail</option>
        <option value="Corporate">Corporate</option>
        <option value="Retail">Retail</option>
      </NativeSelect>
      {agents ? (
        <NativeSelect name="agent" aria-label="Report agent" defaultValue="" className="w-auto">
          <option value="">All agents</option>
          <option value="unassigned">Unassigned</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.full_name}
            </option>
          ))}
        </NativeSelect>
      ) : null}
      <Button type="submit" size="sm" variant="outline">
        <Download />
        Download report
      </Button>
    </form>
  );
}
