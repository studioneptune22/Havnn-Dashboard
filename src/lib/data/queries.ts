import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { isSupabaseConfigured } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";
import type {
  ActivityLog,
  AppUser,
  Company,
  DocumentItem,
  GeoScore,
  Location,
  NapCitation,
  PromptMonitoring,
  Prospect,
  SentimentSnapshot,
  ShareOfVoice,
  TechnicalCheck,
} from "@/types/database";

import * as mock from "./mock";
import { periodStart, type Period } from "./period";

/**
 * Couche d'accès aux données.
 * - Supabase configuré → requêtes réelles, filtrées par le RLS.
 * - Sinon → mock data (mode démo).
 */

export interface Session {
  user: AppUser;
  /** Entreprise affichée : celle de l'utilisateur, ou le client choisi dans la vue admin. */
  company: Company;
  demo: boolean;
  /** Consultant HAVNN (rôle havnn_admin) : vue admin et sélecteur de client. */
  admin: boolean;
}

/** Cookie du client consulté par un admin HAVNN (sélecteur de la barre latérale). */
export const ADMIN_COMPANY_COOKIE = "havnn_company";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const getSession = cache(async (): Promise<Session> => {
  if (!isSupabaseConfigured) {
    return {
      demo: true,
      admin: false,
      company: mock.mockCompany,
      user: {
        id: "demo-user",
        company_id: mock.DEMO_COMPANY_ID,
        email: "julien@atelier-vogel-paysage.fr",
        full_name: "Julien Vogel",
        role: "client",
      },
    };
  }

  const supabase = createClient();
  const {
    data: { user: authUser },
  } = await supabase.auth.getUser();
  if (!authUser) redirect("/login");

  const { data: profile } = await supabase
    .from("users")
    .select("id, company_id, email, full_name, role")
    .eq("id", authUser.id)
    .single<AppUser>();

  const admin = profile?.role === "havnn_admin";
  if (!profile || (!profile.company_id && !admin)) redirect("/login?error=no_company");

  // Un admin consulte le client choisi dans le sélecteur (le RLS lui ouvre toutes les entreprises).
  const chosen = admin ? cookies().get(ADMIN_COMPANY_COOKIE)?.value : undefined;
  const companyId = chosen && UUID_RE.test(chosen) ? chosen : profile.company_id;

  let company: Company | null = null;
  if (companyId) {
    const { data } = await supabase.from("companies").select("*").eq("id", companyId).maybeSingle<Company>();
    company = data;
  }
  if (!company && admin) {
    // Client supprimé ou admin sans entreprise : premier client par ordre alphabétique.
    const { data } = await supabase.from("companies").select("*").order("name").limit(1).maybeSingle<Company>();
    company = data;
  }

  if (!company) redirect("/login?error=no_company");

  return { user: profile, company, demo: false, admin };
});

/** Liste des clients pour le sélecteur de la vue admin. */
export const getCompanyOptions = cache(async (): Promise<Pick<Company, "id" | "name">[]> => {
  if (!isSupabaseConfigured) return [];
  const supabase = createClient();
  const { data } = await supabase.from("companies").select("id, name").order("name");
  return data ?? [];
});

// -----------------------------------------------------------------------------
// Établissements (clients multi-sites)
// -----------------------------------------------------------------------------
/** Établissements du client, dans l'ordre d'affichage. Vide pour un client mono-site. */
export const getLocations = cache(async (companyId: string): Promise<Location[]> => {
  if (!isSupabaseConfigured) return [];

  const supabase = createClient();
  const { data } = await supabase
    .from("locations")
    .select("*")
    .eq("company_id", companyId)
    .order("sort_order")
    .order("name")
    .returns<Location[]>();
  return data ?? [];
});

/** Fiches NAP (toutes plateformes, tous établissements). */
export async function getNapCitations(companyId: string): Promise<NapCitation[]> {
  if (!isSupabaseConfigured) return mock.mockNapCitations;

  const supabase = createClient();
  const { data } = await supabase
    .from("nap_citations")
    .select("*")
    .eq("company_id", companyId)
    .order("platform")
    .returns<NapCitation[]>();
  return data ?? [];
}

// -----------------------------------------------------------------------------
// Cockpit
// -----------------------------------------------------------------------------
export interface CockpitData {
  /** Snapshots ordonnés du plus ancien au plus récent, sur la période. */
  scores: GeoScore[];
  latest: GeoScore | null;
  /** Dernier snapshot du mois précédent le dernier snapshot. */
  previous: GeoScore | null;
  shareOfVoice: ShareOfVoice[];
  activity: ActivityLog[];
}

function previousMonthSnapshot(all: GeoScore[], latest: GeoScore | null) {
  if (!latest) return null;
  const d = new Date(latest.recorded_at);
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  return [...all].reverse().find((s) => s.recorded_at < monthStart) ?? null;
}

export async function getCockpitData(companyId: string, period: Period): Promise<CockpitData> {
  if (!isSupabaseConfigured) {
    const all = mock.mockGeoScores;
    const latest = all.at(-1) ?? null;
    const start = periodStart(period, new Date(latest?.recorded_at ?? Date.now()));
    return {
      scores: all.filter((s) => s.recorded_at >= start),
      latest,
      previous: previousMonthSnapshot(all, latest),
      shareOfVoice: mock.mockShareOfVoice,
      activity: mock.mockActivity.slice(0, 5),
    };
  }

  const supabase = createClient();
  const since = new Date();
  since.setMonth(since.getMonth() - 13); // marge pour calculer le "mois précédent"

  const [scoresRes, sovRes, activityRes] = await Promise.all([
    supabase
      .from("geo_scores")
      .select("*")
      .eq("company_id", companyId)
      .gte("recorded_at", since.toISOString())
      .order("recorded_at", { ascending: true })
      .returns<GeoScore[]>(),
    supabase
      .from("share_of_voice")
      .select("*")
      .eq("company_id", companyId)
      .order("recorded_at", { ascending: false })
      .limit(60)
      .returns<ShareOfVoice[]>(),
    supabase
      .from("activity_logs")
      .select("*")
      .eq("company_id", companyId)
      .order("created_at", { ascending: false })
      .limit(5)
      .returns<ActivityLog[]>(),
  ]);

  const all = scoresRes.data ?? [];
  const latest = all.at(-1) ?? null;
  const start = periodStart(period);

  // Ne garder que le dernier scan de part de voix
  const sov = sovRes.data ?? [];
  const lastScan = sov[0]?.recorded_at;
  // Le client d'abord, puis les concurrents du plus cité au moins cité (30 marques suivies au plus).
  const cited = (s: ShareOfVoice) => (s.chatgpt_mentions ?? 0) + (s.gemini_mentions ?? 0) + (s.perplexity_mentions ?? 0);
  const shareOfVoice = sov
    .filter((s) => s.recorded_at === lastScan)
    .sort((a, b) => Number(b.is_client) - Number(a.is_client) || cited(b) - cited(a));

  return {
    scores: all.filter((s) => s.recorded_at >= start),
    latest,
    previous: previousMonthSnapshot(all, latest),
    shareOfVoice,
    activity: activityRes.data ?? [],
  };
}

/** Journal d'activité, du plus récent au plus ancien. */
export async function getActivity(companyId: string, limit: number): Promise<ActivityLog[]> {
  if (!isSupabaseConfigured) return mock.mockActivity.slice(0, limit);

  const supabase = createClient();
  const { data } = await supabase
    .from("activity_logs")
    .select("*")
    .eq("company_id", companyId)
    .order("created_at", { ascending: false })
    .limit(limit)
    .returns<ActivityLog[]>();
  return data ?? [];
}

// -----------------------------------------------------------------------------
// Benchmark IA & Prompts
// -----------------------------------------------------------------------------
export async function getPrompts(companyId: string): Promise<PromptMonitoring[]> {
  if (!isSupabaseConfigured) return mock.mockPrompts;

  const supabase = createClient();
  const { data } = await supabase
    .from("prompts_latest")
    .select("*")
    .eq("company_id", companyId)
    .order("prompt_text")
    .returns<PromptMonitoring[]>();
  return data ?? [];
}

// -----------------------------------------------------------------------------
// Structure & Factualité
// -----------------------------------------------------------------------------
export interface AuditData {
  checks: TechnicalCheck[];
  nap: NapCitation[];
  sentiment: SentimentSnapshot[];
}

export async function getAuditData(companyId: string): Promise<AuditData> {
  if (!isSupabaseConfigured) {
    return { checks: mock.mockTechnicalChecks, nap: mock.mockNapCitations, sentiment: mock.mockSentiment };
  }

  const supabase = createClient();
  const [checks, nap, sentiment] = await Promise.all([
    supabase.from("technical_checks").select("*").eq("company_id", companyId).order("item_key").returns<TechnicalCheck[]>(),
    getNapCitations(companyId),
    supabase
      .from("sentiment_snapshots")
      .select("*")
      .eq("company_id", companyId)
      .order("recorded_at", { ascending: false })
      .limit(10)
      .returns<SentimentSnapshot[]>(),
  ]);

  // Dernier snapshot par source
  const latestBySource = new Map<string, SentimentSnapshot>();
  for (const s of sentiment.data ?? []) if (!latestBySource.has(s.source)) latestBySource.set(s.source, s);

  return {
    checks: checks.data ?? [],
    nap,
    sentiment: Array.from(latestBySource.values()),
  };
}

// -----------------------------------------------------------------------------
// Documents & Rapports
// -----------------------------------------------------------------------------
export async function getDocuments(companyId: string): Promise<DocumentItem[]> {
  if (!isSupabaseConfigured) return mock.mockDocuments;

  const supabase = createClient();
  const { data } = await supabase
    .from("documents")
    .select("*")
    .eq("company_id", companyId)
    .order("created_at", { ascending: false })
    .returns<DocumentItem[]>();

  const docs = data ?? [];

  // Les fichiers stockés dans le bucket privé reçoivent une URL signée (1 h).
  const storagePaths = docs.filter((d) => !/^https?:\/\//.test(d.file_url)).map((d) => d.file_url);
  if (storagePaths.length === 0) return docs;

  const { data: signed } = await supabase.storage.from("documents").createSignedUrls(storagePaths, 3600);
  const urlByPath = new Map((signed ?? []).map((s) => [s.path, s.signedUrl]));

  return docs.map((d) => ({ ...d, file_url: urlByPath.get(d.file_url) ?? d.file_url }));
}

// -----------------------------------------------------------------------------
// Prospects (équipe Havnn) : tests de visibilité IA faits sur havnn.fr
// -----------------------------------------------------------------------------
export async function getProspects(): Promise<Prospect[]> {
  if (!isSupabaseConfigured) return mock.mockProspects;

  const supabase = createClient();
  const { data, error } = await supabase
    .from("tests_visibilite_ia")
    .select(
      "id, created_at, prenom, nom, email, telephone, entreprise, metier, ville, site, score, score_ia, score_technique, score_google, statut, rapport, utm",
    )
    .order("created_at", { ascending: false })
    .limit(300)
    .returns<Prospect[]>();

  // Table pas encore créée ou droits manquants : on affiche une liste vide.
  if (error) console.error("Prospects indisponibles", error.message);
  return data ?? [];
}
