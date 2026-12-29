import type { Metadata } from "next";

import { PageHeader } from "@/components/app-shell/page-header";
import { Button } from "@/components/ui/button";
import { requireTech } from "@/lib/auth";
import { adminAlertSetup } from "@/server/data/admin-alerts";

import { saveAlertRouteAction } from "./actions";

export const metadata: Metadata = { title: "Alert recipients" };

// The admin layout already requires an admin; the data function checks again.
export default async function AlertRecipientsPage({ searchParams }: { searchParams: Promise<{ error?: string; ok?: string }> }) {
  const { ctx, actor } = await requireTech();
  const [{ alerts, team }, { error, ok }] = await Promise.all([adminAlertSetup(ctx, actor), searchParams]);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Admin"
        title="Alert recipients"
        description="Pick who gets each admin alert, and how: Bell is the in-app bell and phone push, WhatsApp is a message with Done and Snooze buttons. WhatsApp goes out in office hours (Admin > Task rules) to people with alerts on (Admin > WhatsApp)."
      />
      {error ? <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p> : null}
      {ok ? <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{ok}</p> : null}

      {alerts.map((alert) => {
        const picked = new Set(alert.to);
        const off = !alert.bell && !alert.whatsapp;
        return (
          <section key={alert.key} id={alert.key} className="surface scroll-mt-20 space-y-3 p-4 sm:p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-medium">{alert.label}</h2>
              <span className="text-xs text-muted-foreground">
                {off
                  ? "Off"
                  : `${alert.to.length ? `${alert.to.length} picked` : `Goes to ${alert.fallback}`} · ${[alert.bell && "Bell", alert.whatsapp && "WhatsApp"].filter(Boolean).join(" + ")}`}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">{alert.about}</p>
            <form action={saveAlertRouteAction} className="space-y-3">
              <input type="hidden" name="key" value={alert.key} />
              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium">Send to</legend>
                <ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                  {team.map((m) => (
                    <li key={m.id}>
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" name="to" value={m.id} defaultChecked={picked.has(m.id)} className="size-4 accent-primary" />
                        {m.full_name}
                        {m.role === "ADMIN" ? <span className="text-xs text-muted-foreground">(admin)</span> : null}
                        {!m.whatsapp ? <span className="text-xs text-warning">(no WhatsApp)</span> : null}
                      </label>
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">Nobody ticked: {alert.fallback}.</p>
              </fieldset>
              <fieldset className="flex flex-wrap items-center gap-4">
                <legend className="mb-1.5 text-xs font-medium">Channels</legend>
                <label className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" name="bell" defaultChecked={alert.bell} className="size-4 accent-primary" /> Bell
                </label>
                <label className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" name="whatsapp" defaultChecked={alert.whatsapp} className="size-4 accent-primary" /> WhatsApp
                </label>
                <span className="text-xs text-muted-foreground">Untick both to turn this alert off.</span>
              </fieldset>
              <Button size="sm" variant="outline" type="submit">
                Save {alert.label}
              </Button>
            </form>
          </section>
        );
      })}
    </div>
  );
}
