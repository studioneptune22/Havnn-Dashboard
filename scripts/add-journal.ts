/**
 * Ajout d'entrées datées au journal d'activité d'un client, comme le formulaire « Journal » de la vue admin.
 * Lancé par GitHub Actions (.github/workflows/weekly-scan.yml, champ « journal »).
 *
 *   npx tsx scripts/add-journal.ts docs/journal/dgco-fermetures.com.json
 *
 * Fiche : { "domain": "…", "entries": [{ "date": "2026-11-30", "title": "…", "description": "…", "category": "content" }] }
 * Une entrée déjà présente dans le journal du client (même titre, même jour) n'est pas ajoutée une seconde fois.
 */

import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

import { journalTimestamp, normalizeDomain } from "../src/lib/admin/parse";
import type { ActivityCategory } from "../src/types/database";

const CATEGORIES: ActivityCategory[] = ["schema", "nap", "content", "reviews", "llms_txt", "report", "monitoring", "seo", "other"];

interface JournalSheet {
  domain: string;
  entries: { date: string; title: string; description?: string; category: ActivityCategory }[];
}

const env = (name: string) => process.env[name]?.trim() || undefined;

async function main() {
  const files = process.argv.slice(2).flatMap((a) => a.split(",")).map((f) => f.trim()).filter(Boolean);
  if (!files.length) throw new Error("Indiquez au moins une fiche JSON.");

  const url = env("SUPABASE_URL") ?? env("NEXT_PUBLIC_SUPABASE_URL");
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont requis.");
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  for (const file of files) {
    const sheet = JSON.parse(readFileSync(file, "utf8")) as JournalSheet;
    const domain = normalizeDomain(sheet.domain ?? "");
    const { data: company, error } = await db.from("companies").select("id, name").eq("domain", domain).maybeSingle();
    if (error) throw new Error(error.message);
    if (!company) throw new Error(`${file} : aucun client avec le site ${domain}`);

    const { data: existing, error: readError } = await db.from("activity_logs").select("title, created_at").eq("company_id", company.id);
    if (readError) throw new Error(readError.message);
    const key = (title: string, createdAt: string) => `${new Date(createdAt).toISOString().slice(0, 10)} ${title}`;
    const present = new Set((existing ?? []).map((e) => key(e.title as string, e.created_at as string)));

    const rows = sheet.entries.map((e) => {
      const createdAt = journalTimestamp(e.date);
      if (!createdAt) throw new Error(`${file} : date invalide ou future (${e.date})`);
      if (!CATEGORIES.includes(e.category)) throw new Error(`${file} : catégorie inconnue (${e.category})`);
      return { company_id: company.id, title: e.title.trim(), description: e.description?.trim() || null, category: e.category, created_at: createdAt };
    });
    const added = rows.filter((r) => !present.has(key(r.title, r.created_at)));
    if (added.length) {
      const { error: insertError } = await db.from("activity_logs").insert(added);
      if (insertError) throw new Error(insertError.message);
    }
    console.log(`${company.name} : ${added.length} entrée(s) ajoutée(s), ${rows.length - added.length} déjà présente(s)`);
  }
}

main().catch((e) => {
  console.error(`✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
