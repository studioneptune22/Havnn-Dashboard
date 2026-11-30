/**
 * Création d'un client (ou d'un prospect) à partir d'une fiche JSON, comme le ferait la vue admin :
 * entreprise, marque du client et variantes, concurrents, questions suivies. Lancé par GitHub Actions
 * (.github/workflows/weekly-scan.yml, champ « setup ») juste avant son premier relevé.
 *
 *   npx tsx scripts/setup-client.ts docs/prospects/optimumdecennale.fr.json[,autre.json]
 *   npx tsx scripts/setup-client.ts --after-scan docs/prospects/…json   # retire la note Google provisoire
 *
 * Sans effet sur un client existant, sinon d'ajouter ce qui manque : rien n'est supprimé ni remplacé,
 * sauf l'audit technique (« audit ») : les contrôles et les fiches NAP fournis remplacent les précédents.
 * La note Google éventuelle est posée dans un relevé provisoire daté du 1er janvier 2000, que le
 * premier relevé reprend dans son score, puis retirée par --after-scan.
 */

import { readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { normalizeDomain } from "../src/lib/admin/parse";

interface ClientSheet {
  name: string;
  domain: string;
  city?: string;
  sector?: string;
  aliases?: string[];
  competitors?: { name: string; aliases?: string[] }[];
  questions: string[];
  google_rating?: number | null;
  google_reviews?: number | null;
  /** Piliers Schema.org, llms.txt et NAP de « Structure & Factualité ». */
  audit?: {
    checks?: { pillar: "schema" | "llms_txt"; item_key: string; label: string; status: "ok" | "warning" | "error" | "pending"; details?: string }[];
    nap?: { platform: string; listing_url?: string | null; name_ok: boolean; address_ok: boolean; phone_ok: boolean }[];
  };
}

const SEED_DATE = "2000-01-01T00:00:00Z";
const env = (name: string) => process.env[name]?.trim() || undefined;

function readSheet(path: string): ClientSheet {
  const sheet = JSON.parse(readFileSync(path, "utf8")) as ClientSheet;
  if (!sheet.name?.trim()) throw new Error(`${path} : nom manquant`);
  const domain = normalizeDomain(sheet.domain ?? "");
  if (!domain) throw new Error(`${path} : site manquant`);
  if (!sheet.questions?.length) throw new Error(`${path} : aucune question`);
  return { ...sheet, name: sheet.name.trim(), domain };
}

async function findCompany(db: SupabaseClient, domain: string) {
  const { data, error } = await db.from("companies").select("id, name").eq("domain", domain).maybeSingle();
  if (error) throw new Error(error.message);
  return data as { id: string; name: string } | null;
}

async function setup(db: SupabaseClient, sheet: ClientSheet) {
  let company = await findCompany(db, sheet.domain);
  if (company) {
    console.log(`= ${company.name} (${sheet.domain}) existe déjà : ajout de ce qui manque seulement`);
  } else {
    const { data, error } = await db
      .from("companies")
      .insert({ name: sheet.name, domain: sheet.domain, city: sheet.city ?? null, sector: sheet.sector ?? null, plan_status: "onboarding" })
      .select("id, name")
      .single();
    if (error) throw new Error(`Création de ${sheet.name} : ${error.message}`);
    company = data as { id: string; name: string };
    console.log(`+ ${company.name} créé (${sheet.domain})`);
  }

  // Marques : le client puis ses concurrents, sans toucher aux marques déjà saisies.
  const brands = [
    { name: sheet.name, aliases: sheet.aliases ?? [], is_client: true },
    ...(sheet.competitors ?? []).map((c) => ({ name: c.name.trim(), aliases: c.aliases ?? [], is_client: false })),
  ].map((b, i) => ({ company_id: company.id, ...b, sort_order: i }));
  const { error: brandError } = await db.from("tracked_brands").upsert(brands, { onConflict: "company_id,name", ignoreDuplicates: true });
  if (brandError) throw new Error(`Marques de ${sheet.name} : ${brandError.message}`);

  // Questions : « en attente » jusqu'au premier relevé.
  const { data: current, error: readError } = await db.from("prompts_latest").select("prompt_text").eq("company_id", company.id);
  if (readError) throw new Error(readError.message);
  const existing = new Set((current ?? []).map((p) => p.prompt_text as string));
  const added = sheet.questions.map((q) => q.trim()).filter((q) => q && !existing.has(q));
  if (added.length) {
    const { error } = await db.from("prompts_monitoring").insert(added.map((q) => ({ company_id: company.id, prompt_text: q })));
    if (error) throw new Error(`Questions de ${sheet.name} : ${error.message}`);
  }
  console.log(`  ${brands.length - 1} concurrents, ${added.length} question(s) ajoutée(s)`);

  // Audit technique : contrôles par pilier (mis à jour) et fiches NAP (remplacées).
  const checkedAt = new Date().toISOString();
  const checks = sheet.audit?.checks ?? [];
  if (checks.length) {
    const { error } = await db.from("technical_checks").upsert(
      checks.map((c) => ({ company_id: company.id, ...c, details: c.details ?? null, checked_at: checkedAt })),
      { onConflict: "company_id,item_key" },
    );
    if (error) throw new Error(`Audit de ${sheet.name} : ${error.message}`);
  }
  const nap = sheet.audit?.nap ?? [];
  if (nap.length) {
    const { error: delError } = await db
      .from("nap_citations")
      .delete()
      .eq("company_id", company.id)
      .is("location_id", null)
      .in("platform", nap.map((n) => n.platform));
    if (delError) throw new Error(`NAP de ${sheet.name} : ${delError.message}`);
    const { error } = await db
      .from("nap_citations")
      .insert(nap.map((n) => ({ company_id: company.id, ...n, listing_url: n.listing_url ?? null, checked_at: checkedAt })));
    if (error) throw new Error(`NAP de ${sheet.name} : ${error.message}`);
  }
  if (checks.length || nap.length) console.log(`  audit : ${checks.length} contrôle(s), ${nap.length} fiche(s) NAP`);

  // Note Google provisoire, seulement pour un client sans relevé.
  if (sheet.google_rating != null) {
    const { count } = await db.from("geo_scores").select("id", { count: "exact", head: true }).eq("company_id", company.id);
    if (!count) {
      const { error } = await db.from("geo_scores").insert({
        company_id: company.id,
        score_percentage: 0,
        ai_presence_rate: 0,
        nap_errors_count: 0,
        google_rating: sheet.google_rating,
        google_reviews_total: sheet.google_reviews ?? null,
        google_reviews_new: null,
        recorded_at: SEED_DATE,
      });
      if (error) throw new Error(`Note Google de ${sheet.name} : ${error.message}`);
      console.log(`  note Google ${sheet.google_rating}/5 (${sheet.google_reviews ?? "?"} avis) reprise au premier relevé`);
    }
  }
}

async function afterScan(db: SupabaseClient, sheet: ClientSheet) {
  const company = await findCompany(db, sheet.domain);
  if (!company) return;
  const { error } = await db.from("geo_scores").delete().eq("company_id", company.id).eq("recorded_at", SEED_DATE);
  if (error) throw new Error(`Nettoyage de ${sheet.name} : ${error.message}`);
}

async function main() {
  const after = process.argv.includes("--after-scan");
  const files = process.argv
    .slice(2)
    .filter((a) => !a.startsWith("--"))
    .flatMap((a) => a.split(","))
    .map((f) => f.trim())
    .filter(Boolean);
  if (!files.length) throw new Error("Indiquez au moins une fiche JSON.");

  const url = env("SUPABASE_URL") ?? env("NEXT_PUBLIC_SUPABASE_URL");
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont requis.");
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  for (const file of files) {
    const sheet = readSheet(file);
    await (after ? afterScan(db, sheet) : setup(db, sheet));
  }
}

main().catch((e) => {
  console.error(`✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
