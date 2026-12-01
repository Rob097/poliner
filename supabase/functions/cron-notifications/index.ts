// Cron Edge Function: scansiona promemoria, meteo, tramonto, uova in scadenza,
// manutenzione, trattamenti, scorte basse, fine sospensione uova — invia
// notifiche push e/o email secondo le preferenze.
// Schedulata via pg_cron ogni 5 minuti (vedi scripts/setup-pg-cron.sql e la
// migration 20261201110000_cron_every_5_minutes).
//
// Indipendente dalla cadenza (regole in ./schedule.ts): una notifica parte alla
// prima esecuzione dopo il suo orario, entro un limite di recupero (dopo un
// fermo lungo niente raffica di avvisi vecchi), e una volta sola grazie al
// dedup su notifiche_inviate. Lo sweep "orario" parte alla prima esecuzione di
// ogni ora: il turno si prende in modo atomico con public.cron_claim_slot.
//
// Log: ogni chiamata REST finisce nei log di Supabase (Log Ingestion), quindi i
// dati di tutti i pollai si leggono con poche query accorpate.
//
// Multi-tenancy: la notifica di un pollaio va a tutti i suoi admin (dedup per
// utente).

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { trovaRazza } from "../../../lib/data/razze.ts";
import {
  dedupKey,
  hourSlot,
  isDailyTimeDue,
  ITALY_TIME_ZONE,
  italyClock,
  type ItalyClock,
  pickUnsent,
  reminderRefId,
  reminderWindow,
} from "./schedule.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SECRET_KEYS = (Deno.env.get("SUPABASE_SECRET_KEYS") ?? "")
  .split(",")
  .map((value: string) => value.trim())
  .filter(Boolean);
const VAPID_PUBLIC = Deno.env.get("VAPID_PUBLIC_KEY")!;
const VAPID_PRIVATE = Deno.env.get("VAPID_PRIVATE_KEY")!;
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:info@rdlabs.digital";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Poliner <info@rdlabs.digital>";
const ACCEPTED_FUNCTION_KEYS = [...new Set([...SECRET_KEYS, SERVICE_ROLE].filter(Boolean))];
const OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast";
const FETCH_TIMEOUT_MS = 8000;
const DAY_MS = 86400000;
const FINE_PRODUZIONE_WARNING_DAYS = 30;
const MUTA_LUNGA_GIORNI = 70;
// L'avviso "uova di nuovo commestibili" parte al primo sweep orario da quest'ora
// in poi, non a mezzanotte.
const SOSPENSIONE_NOTIFICA_DALLE = "08:00";
// Se il cron salta qualche giro, recuperiamo l'avviso per qualche giorno.
const SOSPENSIONE_RECUPERO_GIORNI = 3;
// Limiti di recupero: oltre questo ritardo una notifica a orario non parte più.
const PROMEMORIA_RECUPERO_ORE = 12;
const AVVISI_ORARI_RECUPERO_MINUTI = 120; // meteo e tramonto
const ORA_METEO_DEFAULT = "20:00";
const SWEEP_SLOT = "cron-notifications-hourly-sweep";
const NOTIFICHE_INVIATE_GIORNI = 30;
const DEDUP_CHUNK = 100;
const PUSH_REQUEST_OPTIONS = {
  TTL: 60 * 60,
  urgency: "high" as const,
};

// Una sola query per pollai, admin, promemoria dovuti e uscita di oggi. I
// filtri sulle tabelle collegate (vedi caricaPollai) filtrano solo le righe
// collegate, non tolgono pollai dal risultato.
const POLLAI_SELECT = [
  "id, nome, posizione_lat, posizione_lng",
  "conservazione_ambiente_giorni, conservazione_frigo_giorni",
  "porta_auto_attiva, porta_auto_chiusura",
  "pollaio_members(user_id)",
  "note(id, testo, promemoria_data, promemoria_canale)",
  "log_uscite(ora_uscita, ora_rientro)",
].join(", ");

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

interface UserBase {
  userId: string;
  pushAttivo: boolean;
  emailAttivo: boolean;
  categorie: Record<string, boolean>;
  globaleAttivo: boolean;
  oraMeteo: string;
}

interface Messaggio {
  push: { title: string; body: string; url?: string; tag?: string };
  emailSubject: string;
  emailBody: string;
}

// Riga da segnare come "inviata" quando almeno un admin riceve la notifica.
interface Sorgente {
  tabella: "note" | "trattamenti";
  id: string;
}

interface Candidata extends Messaggio {
  userId: string;
  category: string;
  refId: string;
  viaPush: boolean;
  viaEmail: boolean;
  sorgente?: Sorgente;
}

interface PollaioRow {
  id: string;
  nome: string;
  posizione_lat: number | null;
  posizione_lng: number | null;
  conservazione_ambiente_giorni: number;
  conservazione_frigo_giorni: number;
  porta_auto_attiva: boolean;
  porta_auto_chiusura: string | null;
  pollaio_members: { user_id: string }[];
  note: {
    id: string;
    testo: string;
    promemoria_data: string;
    promemoria_canale: string | null;
  }[];
  log_uscite: { ora_uscita: string | null; ora_rientro: string | null }[];
}

interface PollaioConAdmin {
  p: PollaioRow;
  admins: UserBase[];
}

interface PrefRow {
  user_id: string;
  globale_attivo: boolean;
  push_attivo: boolean;
  email_attivo: boolean;
  categorie: Record<string, boolean> | null;
  ora_notifiche_meteo: string | null;
}

interface PushSubRow {
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface Stats {
  sent: number;
  perCategoria: Record<string, number>;
  sweep: boolean;
  // invii falliti verso servizi esterni (push, email)
  failed: number;
  // errori interni (query): la risposta diventa 500
  errors: number;
}

type QueryResult = { data: unknown; error: { message: string } | null };

// Errore bloccante: senza questi dati il giro non può decidere cosa inviare.
function must<T>(res: QueryResult, label: string): T[] {
  if (res.error) throw new Error(`${label}: ${res.error.message}`);
  return (res.data ?? []) as T[];
}

// Errore non bloccante: si salta solo la parte che usa questi dati.
function rowsOrEmpty<T>(res: QueryResult, label: string, stats: Stats): T[] {
  if (res.error) {
    stats.errors++;
    console.error(`${label}: ${res.error.message}`);
    return [];
  }
  return (res.data ?? []) as T[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function groupByPollaio<T extends { pollaio_id: string }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const list = map.get(row.pollaio_id);
    if (list) list.push(row);
    else map.set(row.pollaio_id, [row]);
  }
  return map;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function getIncomingSecret(req: Request): string {
  const apiKey = (req.headers.get("apikey") ?? "").trim();
  if (apiKey) return apiKey;

  const auth = req.headers.get("authorization") ?? "";
  return auth.replace(/^Bearer\s+/i, "").trim();
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function hasAcceptedServiceRoleJwt(req: Request): boolean {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return false;

  const payload = decodeJwtPayload(token);
  return payload?.role === "service_role";
}

function isAuthorized(req: Request): boolean {
  const incomingSecret = getIncomingSecret(req);
  const hasAcceptedKey = !!incomingSecret && ACCEPTED_FUNCTION_KEYS.includes(incomingSecret);
  return hasAcceptedKey || hasAcceptedServiceRoleJwt(req);
}

function shouldSendReminderPush(channel: string | null | undefined): boolean {
  return !channel || channel === "push" || channel === "entrambi";
}

function shouldSendReminderEmail(channel: string | null | undefined): boolean {
  return channel === "email" || channel === "entrambi";
}

function parseDateOnly(dateValue: string): { year: number; month: number; day: number } {
  const [year, month, day] = dateValue.split("-").map(Number);
  return { year, month, day };
}

function daysBetweenDateOnly(startDate: string, endDate: string): number {
  const start = parseDateOnly(startDate);
  const end = parseDateOnly(endDate);
  const startUtc = Date.UTC(start.year, start.month - 1, start.day);
  const endUtc = Date.UTC(end.year, end.month - 1, end.day);
  return Math.floor((endUtc - startUtc) / DAY_MS);
}

function addDaysToDateOnly(dateValue: string, days: number): string {
  const base = parseDateOnly(dateValue);
  return new Date(Date.UTC(base.year, base.month - 1, base.day + days, 12))
    .toISOString()
    .slice(0, 10);
}

function elencoNomi(nomi: string[]): string {
  if (nomi.length <= 1) return nomi[0] ?? "una gallina";
  return `${nomi.slice(0, -1).join(", ")} e ${nomi[nomi.length - 1]}`;
}

function addMonthsToDateOnly(dateValue: string, months: number): string {
  const base = parseDateOnly(dateValue);
  const threshold = new Date(Date.UTC(base.year, base.month - 1, base.day, 12));
  threshold.setUTCMonth(threshold.getUTCMonth() + months);
  return threshold.toISOString().slice(0, 10);
}

function getAgeInMonths(
  dataNascita: string | null,
  etaApprossimativaMesi: number | null,
  todayKey: string,
): number | null {
  if (!dataNascita) return etaApprossimativaMesi;

  const nascita = parseDateOnly(dataNascita);
  const oggi = parseDateOnly(todayKey);
  let months = (oggi.year - nascita.year) * 12 + (oggi.month - nascita.month);
  if (oggi.day < nascita.day) months -= 1;
  return Math.max(0, months);
}

interface WeatherNotification {
  forecastDate: string;
  body: string;
  emailBody: string;
}

async function buildTomorrowWeatherNotification(
  lat: number,
  lng: number,
  pollaioNome: string,
): Promise<WeatherNotification | null> {
  const url = new URL(OPEN_METEO_URL);
  url.searchParams.set("latitude", lat.toString());
  url.searchParams.set("longitude", lng.toString());
  url.searchParams.set(
    "daily",
    "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max",
  );
  url.searchParams.set("forecast_days", "2");
  url.searchParams.set("timezone", ITALY_TIME_ZONE);
  url.searchParams.set("wind_speed_unit", "kmh");

  try {
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      console.error(`Open-Meteo forecast: HTTP ${res.status}`);
      return null;
    }

    const json = await res.json();
    const forecastDate = json.daily?.time?.[1] as string | undefined;
    if (!forecastDate) return null;

    const weatherCode = Number(json.daily?.weather_code?.[1] ?? -1);
    const tempMax = Number(json.daily?.temperature_2m_max?.[1] ?? NaN);
    const tempMin = Number(json.daily?.temperature_2m_min?.[1] ?? NaN);
    const precipitation = Number(json.daily?.precipitation_sum?.[1] ?? 0);
    const windMax = Number(json.daily?.wind_speed_10m_max?.[1] ?? 0);

    let body: string | null = null;
    if (weatherCode >= 95 || (weatherCode >= 82 && weatherCode <= 86)) {
      body = "⛈️ Attenzione! Temporale previsto domani — metti al riparo le galline per tempo";
    } else if (tempMax > 35) {
      body = "🌡️ Domani fa molto caldo — assicurati che le galline abbiano acqua fresca!";
    } else if (tempMin < 0) {
      body = "🥶 Domani si gela — controlla il ricovero notturno delle galline";
    } else if (windMax > 40) {
      body = "💨 Domani c'è molto vento — controlla che il pollaio sia ben chiuso";
    } else if (precipitation > 5) {
      body = "🌧️ Domani pioverà — ricordati di controllare che le galline abbiano riparo!";
    } else if (weatherCode <= 1 && tempMax >= 18 && tempMax <= 28) {
      body = "☀️ Domani splende il sole — giornata perfetta per far uscire le galline!";
    }

    if (!body) return null;

    return {
      forecastDate,
      body,
      emailBody: `${body}\n\nPrevisione riferita al pollaio "${pollaioNome}".`,
    };
  } catch (error) {
    console.error(`Open-Meteo forecast: ${errorMessage(error)}`);
    return null;
  }
}

async function getTodaySunsetTime(
  lat: number,
  lng: number,
  todayKey: string,
): Promise<string | null> {
  const url = new URL(OPEN_METEO_URL);
  url.searchParams.set("latitude", lat.toString());
  url.searchParams.set("longitude", lng.toString());
  url.searchParams.set("daily", "sunset");
  url.searchParams.set("start_date", todayKey);
  url.searchParams.set("end_date", todayKey);
  url.searchParams.set("timezone", ITALY_TIME_ZONE);

  try {
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      console.error(`Open-Meteo sunset: HTTP ${res.status}`);
      return null;
    }

    const json = await res.json();
    const sunset = json.daily?.sunset?.[0] as string | undefined;
    return sunset ? sunset.slice(11, 16) : null;
  } catch (error) {
    console.error(`Open-Meteo sunset: ${errorMessage(error)}`);
    return null;
  }
}

async function sendPush(
  subs: PushSubRow[],
  payload: Messaggio["push"],
  deadEndpoints: Set<string>,
  stats: Stats,
): Promise<number> {
  const data = JSON.stringify({
    title: payload.title,
    body: payload.body,
    icon: "/icons/icon-192.png",
    url: payload.url ?? "/",
    tag: payload.tag,
  });

  let inviate = 0;
  for (const s of subs) {
    if (deadEndpoints.has(s.endpoint)) continue;
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        data,
        PUSH_REQUEST_OPTIONS,
      );
      inviate++;
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        deadEndpoints.add(s.endpoint);
      } else {
        stats.failed++;
        console.error(`Push error${status ? ` ${status}` : ""}: ${errorMessage(e)}`);
      }
    }
  }
  return inviate;
}

async function sendEmail(
  to: string,
  subject: string,
  body: string,
  stats: Stats,
): Promise<boolean> {
  if (!RESEND_API_KEY) return false;
  try {
    const html = `<!doctype html><html lang="it"><body style="margin:0;padding:0;background:#FAF8F6;font-family:'Nunito',Arial,sans-serif;color:#2E2924"><table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 0"><tr><td align="center"><table width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:16px;overflow:hidden;border:1px solid #F0EDE8"><tr><td style="background:#E8678A;padding:18px 24px;color:#fff;font-size:20px;font-weight:700;font-family:'Lora',Georgia,serif">🐔 Poliner</td></tr><tr><td style="padding:24px;font-size:15px;line-height:1.6">${body.replace(/\n/g, "<br>")}</td></tr><tr><td style="padding:16px 24px;background:#FFF0F3;color:#9E968C;font-size:12px;text-align:center">Ricevi questa mail perché hai un account su Poliner.<br>Puoi modificare le preferenze dalle impostazioni dell'app.</td></tr></table></td></tr></table></body></html>`;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "authorization": `Bearer ${RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ from: RESEND_FROM, to, subject, html }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      stats.failed++;
      console.error(`Email error: HTTP ${res.status}`);
    }
    return res.ok;
  } catch (e) {
    stats.failed++;
    console.error(`Email error: ${errorMessage(e)}`);
    return false;
  }
}

function toUserBase(userId: string, pref: PrefRow | undefined): UserBase {
  return {
    userId,
    globaleAttivo: pref?.globale_attivo ?? true,
    pushAttivo: pref?.push_attivo ?? true,
    emailAttivo: pref?.email_attivo ?? false,
    categorie: pref?.categorie ?? {},
    oraMeteo: (pref?.ora_notifiche_meteo ?? ORA_METEO_DEFAULT).slice(0, 5),
  };
}

function vuole(user: UserBase, category: string): boolean {
  return user.globaleAttivo && user.categorie[category] !== false;
}

// Una candidata per ogni admin che vuole questa categoria e ha almeno un canale.
function perAdmin(
  admins: UserBase[],
  category: string,
  refId: string,
  msg: Messaggio,
  opts: { push?: boolean; email?: boolean; sorgente?: Sorgente } = {},
): Candidata[] {
  const result: Candidata[] = [];
  for (const user of admins) {
    if (!vuole(user, category)) continue;
    const viaPush = user.pushAttivo && (opts.push ?? true);
    const viaEmail = user.emailAttivo && (opts.email ?? true);
    if (!viaPush && !viaEmail) continue;
    result.push({ ...msg, userId: user.userId, category, refId, viaPush, viaEmail, sorgente: opts.sorgente });
  }
  return result;
}

// ─── 1. PROMEMORIA ───
// La query di caricaPollai porta già solo i promemoria dovuti (orario passato,
// entro il limite di recupero, non ancora inviati).
function promemoriaDovuti(p: PollaioRow, admins: UserBase[]): Candidata[] {
  return p.note.flatMap((nota) =>
    perAdmin(
      admins,
      "promemoria",
      reminderRefId(nota.id, nota.promemoria_data),
      {
        push: { title: "🔔 Promemoria", body: nota.testo, url: "/note", tag: `prom-${nota.id}` },
        emailSubject: "🔔 Promemoria · Poliner",
        emailBody: nota.testo,
      },
      {
        push: shouldSendReminderPush(nota.promemoria_canale),
        email: shouldSendReminderEmail(nota.promemoria_canale),
        sorgente: { tabella: "note", id: nota.id },
      },
    )
  );
}

// ─── 2. METEO DI DOMANI ───
// All'ora scelta dall'utente (o alla prima esecuzione dopo).
async function meteoDiDomani(
  p: PollaioRow,
  admins: UserBase[],
  clock: ItalyClock,
): Promise<Candidata[]> {
  if (p.posizione_lat === null || p.posizione_lng === null) return [];
  const dovuti = admins.filter((u) =>
    isDailyTimeDue(u.oraMeteo, clock, AVVISI_ORARI_RECUPERO_MINUTI)
  );
  if (!dovuti.some((u) => u.pushAttivo && vuole(u, "meteo"))) return [];

  const meteo = await buildTomorrowWeatherNotification(
    Number(p.posizione_lat),
    Number(p.posizione_lng),
    p.nome,
  );
  if (!meteo) return [];

  return perAdmin(dovuti, "meteo", `${p.id}-${meteo.forecastDate}`, {
    push: {
      title: "⛅ Meteo di domani",
      body: meteo.body,
      url: "/meteo",
      tag: `meteo-${meteo.forecastDate}`,
    },
    emailSubject: "⛅ Meteo di domani · Poliner",
    emailBody: meteo.emailBody,
  }, { email: false });
}

// ─── 3. CHIUSURA POLLAIO AL TRAMONTO ───
// Dal tramonto in poi (non solo nel minuto esatto), se il pollaio risulta
// ancora aperto.
async function chiusuraPollaio(
  p: PollaioRow,
  admins: UserBase[],
  clock: ItalyClock,
): Promise<Candidata[]> {
  // Con la chiusura automatica il pollaio si chiude (e si registra) da
  // solo: il promemoria del tramonto sarebbe solo rumore.
  if (p.porta_auto_attiva && p.porta_auto_chiusura) return [];
  if (p.posizione_lat === null || p.posizione_lng === null) return [];
  if (!admins.some((u) => u.pushAttivo && vuole(u, "chiusura_pollaio"))) return [];

  const uscitaOggi = p.log_uscite[0];
  if (!uscitaOggi?.ora_uscita || uscitaOggi.ora_rientro) return [];

  const sunsetTime = await getTodaySunsetTime(
    Number(p.posizione_lat),
    Number(p.posizione_lng),
    clock.date,
  );
  if (!sunsetTime || !isDailyTimeDue(sunsetTime, clock, AVVISI_ORARI_RECUPERO_MINUTI)) {
    return [];
  }

  return perAdmin(admins, "chiusura_pollaio", `${p.id}-${clock.date}`, {
    push: {
      title: "🌙 È ora di chiudere il pollaio",
      body: `Tramonto alle ${sunsetTime}: se le galline sono ancora fuori, e il momento di farle rientrare.`,
      url: "/",
      tag: `chiusura-${p.id}-${clock.date}`,
    },
    emailSubject: "🌙 È ora di chiudere il pollaio · Poliner",
    emailBody: `Nel pollaio "${p.nome}" risulta ancora aperta l'uscita di oggi e il tramonto e alle ${sunsetTime}.`,
  }, { email: false });
}

// ─── 4. SWEEP ORARIO ───
// Avvisi giornalieri (dedup per giorno o per occorrenza), ricontrollati una
// volta all'ora: alla prima esecuzione dell'ora, qualunque sia il minuto.
async function prendiTurnoSweep(
  supabase: SupabaseClient,
  now: Date,
  stats: Stats,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("cron_claim_slot", {
    p_slot_name: SWEEP_SLOT,
    p_slot: hourSlot(now).toISOString(),
  });
  if (error) {
    stats.errors++;
    console.error(`cron_claim_slot: ${error.message}`);
    return false;
  }
  return data === true;
}

interface UovoRow {
  pollaio_id: string;
  data_deposizione: string;
  conservazione: string;
}

interface VoceRow {
  id: string;
  pollaio_id: string;
  nome: string;
  frequenza_giorni: number;
  manutenzioni: { data: string }[];
}

interface TrattamentoRow {
  id: string;
  pollaio_id: string;
  tipo: string;
  prossima_data: string | null;
  animale_id: string | null;
}

interface ScortaRow {
  id: string;
  pollaio_id: string;
  nome: string;
  quantita: number | null;
  soglia_avviso: number | null;
}

interface AnimaleRow {
  id: string;
  pollaio_id: string;
  nome: string;
  razza_id: string | null;
  data_nascita: string | null;
  eta_approssimativa_mesi: number | null;
}

interface MutaRow {
  pollaio_id: string;
  animale_id: string;
  data_inizio: string;
}

interface SospensioneRow {
  id: string;
  pollaio_id: string;
  data_fine: string;
  tutte: boolean;
  animale_ids: string[] | null;
}

async function sweepOrario(
  supabase: SupabaseClient,
  pollai: PollaioConAdmin[],
  now: Date,
  clock: ItalyClock,
  stats: Stats,
): Promise<Candidata[]> {
  const ids = pollai.map(({ p }) => p.id);
  const today = clock.date;
  const tra3gg = new Date(now.getTime() + 3 * DAY_MS).toISOString();
  const controllaSospensioni = clock.time >= SOSPENSIONE_NOTIFICA_DALLE;
  const nessunaRiga: QueryResult = { data: [], error: null };

  // Una query per tabella, per tutti i pollai insieme.
  const [
    uovaRes,
    vociRes,
    trattamentiRes,
    scorteRes,
    animaliRes,
    muteRes,
    sospFiniteRes,
    sospAttiveRes,
  ] = await Promise.all([
    supabase
      .from("uova")
      .select("pollaio_id, data_deposizione, conservazione")
      .in("pollaio_id", ids)
      .eq("stato", "disponibile"),
    // Per ogni voce attiva solo l'ultima manutenzione fatta.
    supabase
      .from("manutenzioni_voci")
      .select("id, pollaio_id, nome, frequenza_giorni, manutenzioni(data)")
      .in("pollaio_id", ids)
      .eq("attivo", true)
      .order("data", { referencedTable: "manutenzioni", ascending: false })
      .limit(1, { referencedTable: "manutenzioni" }),
    supabase
      .from("trattamenti")
      .select("id, pollaio_id, tipo, prossima_data, animale_id")
      .in("pollaio_id", ids)
      .eq("notifica_inviata", false)
      .not("prossima_data", "is", null)
      .lte("prossima_data", tra3gg),
    supabase
      .from("scorte_cibo")
      .select("id, pollaio_id, nome, quantita, soglia_avviso")
      .in("pollaio_id", ids)
      .not("quantita", "is", null)
      .not("soglia_avviso", "is", null),
    supabase
      .from("animali")
      .select("id, pollaio_id, nome, razza_id, data_nascita, eta_approssimativa_mesi")
      .in("pollaio_id", ids)
      .eq("attivo", true)
      .eq("tipo", "gallina"),
    supabase
      .from("periodi_muta")
      .select("pollaio_id, animale_id, data_inizio")
      .in("pollaio_id", ids)
      .is("data_fine", null),
    controllaSospensioni
      ? supabase
        .from("sospensioni_uova")
        .select("id, pollaio_id, data_fine, tutte, animale_ids")
        .in("pollaio_id", ids)
        .gte("data_fine", addDaysToDateOnly(today, -SOSPENSIONE_RECUPERO_GIORNI))
        .lt("data_fine", today)
      : nessunaRiga,
    controllaSospensioni
      ? supabase
        .from("sospensioni_uova")
        .select("pollaio_id, tutte, animale_ids")
        .in("pollaio_id", ids)
        .lte("data_inizio", today)
        .gte("data_fine", today)
      : nessunaRiga,
  ]);

  const uovaPer = groupByPollaio(rowsOrEmpty<UovoRow>(uovaRes, "uova", stats));
  const vociPer = groupByPollaio(rowsOrEmpty<VoceRow>(vociRes, "manutenzioni_voci", stats));
  const trattamentiPer = groupByPollaio(
    rowsOrEmpty<TrattamentoRow>(trattamentiRes, "trattamenti", stats),
  );
  const scortePer = groupByPollaio(rowsOrEmpty<ScortaRow>(scorteRes, "scorte_cibo", stats));
  const animaliPer = groupByPollaio(rowsOrEmpty<AnimaleRow>(animaliRes, "animali", stats));
  const mutePer = groupByPollaio(rowsOrEmpty<MutaRow>(muteRes, "periodi_muta", stats));
  const sospFinitePer = groupByPollaio(
    rowsOrEmpty<SospensioneRow>(sospFiniteRes, "sospensioni_uova", stats),
  );
  const sospAttivePer = groupByPollaio(
    rowsOrEmpty<Omit<SospensioneRow, "id" | "data_fine">>(sospAttiveRes, "sospensioni_uova", stats),
  );
  const result: Candidata[] = [];
  for (const { p, admins } of pollai) {
    const add = (
      category: string,
      refId: string,
      msg: Messaggio,
      opts?: { email?: boolean; sorgente?: Sorgente },
    ) => result.push(...perAdmin(admins, category, refId, msg, opts));

    // Nomi solo delle galline di questo pollaio: animale_ids (sospensioni) e
    // animale_id (mute) non garantiscono lo stesso pollaio, e un avviso non
    // deve mai mostrare il nome di una gallina altrui.
    const animaliPollaio = animaliPer.get(p.id) ?? [];
    const animaleNomeMap = new Map(animaliPollaio.map((a) => [a.id, a.nome]));

    // ─── UOVA IN SCADENZA ───
    let uovaScadIn5 = 0;
    let uovaScadIn2 = 0;
    for (const u of uovaPer.get(p.id) ?? []) {
      const maxGg = u.conservazione === "frigo"
        ? p.conservazione_frigo_giorni
        : p.conservazione_ambiente_giorni;
      const scad = new Date(u.data_deposizione).getTime() + maxGg * DAY_MS;
      const rim = Math.ceil((scad - now.getTime()) / DAY_MS);
      if (rim === 5) uovaScadIn5++;
      else if (rim === 2) uovaScadIn2++;
    }
    if (uovaScadIn5 > 0) {
      add("uova_scadenza", `${p.id}-5gg-${today}`, {
        push: {
          title: "⚠️ Uova in scadenza",
          body: `${uovaScadIn5} uova scadono tra 5 giorni — usale o regalale!`,
          url: "/uova",
          tag: "uova-5gg",
        },
        emailSubject: "⚠️ Hai uova in scadenza",
        emailBody: `Hai ${uovaScadIn5} uova nel pollaio "${p.nome}" che scadranno tra 5 giorni. Puoi usarle in cucina o regalarle.`,
      });
    }
    if (uovaScadIn2 > 0) {
      add("uova_scadenza", `${p.id}-2gg-${today}`, {
        push: {
          title: "🚨 Uova in scadenza dopodomani",
          body: `${uovaScadIn2} uova scadono in 2 giorni!`,
          url: "/uova",
          tag: "uova-2gg",
        },
        emailSubject: "🚨 Uova in scadenza dopodomani",
        emailBody: `Hai ${uovaScadIn2} uova nel pollaio "${p.nome}" che scadranno tra 2 giorni. Sbrigati!`,
      });
    }

    // ─── MANUTENZIONE (voci dinamiche) ───
    for (const voce of vociPer.get(p.id) ?? []) {
      const ultimo = voce.manutenzioni[0]?.data;
      if (!ultimo) continue; // mai fatta → nessuna notifica
      const giorni = Math.floor((now.getTime() - new Date(ultimo).getTime()) / DAY_MS);
      const rim = voce.frequenza_giorni - giorni;
      if (rim < 0) {
        add("manutenzione", `${voce.id}-scaduta-${today}`, {
          push: {
            title: "⚠️ Manutenzione in ritardo",
            body: `${voce.nome}: ${Math.abs(rim)} giorni di ritardo`,
            url: "/manutenzione",
            tag: `manut-${voce.id}`,
          },
          emailSubject: `⚠️ ${voce.nome} in ritardo`,
          emailBody: `La manutenzione "${voce.nome}" del pollaio "${p.nome}" è in ritardo di ${Math.abs(rim)} giorni.`,
        });
      } else if (rim === 1) {
        add("manutenzione", `${voce.id}-domani-${today}`, {
          push: {
            title: "🔔 Manutenzione domani",
            body: `Domani tocca: ${voce.nome}`,
            url: "/manutenzione",
            tag: `manut-${voce.id}-1d`,
          },
          emailSubject: "🔔 Manutenzione domani",
          emailBody: `Promemoria: domani tocca "${voce.nome}" per il pollaio "${p.nome}".`,
        });
      }
    }

    // ─── TRATTAMENTI ───
    for (const t of trattamentiPer.get(p.id) ?? []) {
      if (!t.prossima_data) continue;
      add("trattamenti", t.id, {
        push: {
          title: "💊 Trattamento in arrivo",
          body: `${t.tipo} — entro 3 giorni`,
          url: t.animale_id ? `/galline/${t.animale_id}` : "/galline",
          tag: `tratt-${t.id}`,
        },
        emailSubject: `💊 ${t.tipo} in arrivo`,
        emailBody: `Il trattamento "${t.tipo}" del pollaio "${p.nome}" è previsto per il ${new Date(
          t.prossima_data,
        ).toLocaleDateString("it-IT")}.`,
      }, { sorgente: { tabella: "trattamenti", id: t.id } });
    }

    // ─── SCORTE BASSE ───
    for (const s of scortePer.get(p.id) ?? []) {
      if (s.quantita === null || s.soglia_avviso === null) continue;
      if (Number(s.quantita) > Number(s.soglia_avviso)) continue;
      add("scorte", `${s.id}-${today}`, {
        push: {
          title: "📦 Scorta bassa",
          body: `${s.nome} sta finendo — aggiungila alla lista della spesa`,
          url: "/scorte",
          tag: `scorta-${s.id}`,
        },
        emailSubject: `📦 ${s.nome} sta finendo`,
        emailBody: `La scorta di "${s.nome}" è scesa sotto la soglia di avviso. Quantità attuale: ${s.quantita}.`,
      });
    }

    // ─── FINE PRODUZIONE ───
    for (const animale of animaliPollaio) {
      const fineProduzioneMesi = trovaRazza(animale.razza_id)?.fineProduzioneMesi ?? 36;
      const etaMesi = getAgeInMonths(
        animale.data_nascita,
        animale.eta_approssimativa_mesi,
        today,
      );
      if (etaMesi === null) continue;

      let riferimentoId: string;
      let pushBody: string;

      if (animale.data_nascita) {
        const sogliaData = addMonthsToDateOnly(animale.data_nascita, fineProduzioneMesi);
        const giorniAllaSoglia = daysBetweenDateOnly(today, sogliaData);
        if (giorniAllaSoglia < 0 || giorniAllaSoglia > FINE_PRODUZIONE_WARNING_DAYS) {
          continue;
        }

        riferimentoId = `${animale.id}-${sogliaData}`;
        pushBody = giorniAllaSoglia === 0
          ? `${animale.nome} raggiunge oggi la soglia di fine produzione.`
          : `${animale.nome} si avvicina alla fine della vita produttiva (${giorniAllaSoglia} giorni).`;
      } else {
        const mesiRimanenti = fineProduzioneMesi - etaMesi;
        if (mesiRimanenti < 0 || mesiRimanenti > 1) continue;

        riferimentoId = `${animale.id}-approx-${fineProduzioneMesi}`;
        pushBody = mesiRimanenti === 0
          ? `${animale.nome} e ormai oltre il picco produttivo.`
          : `${animale.nome} si avvicina alla fine della vita produttiva.`;
      }

      add("fine_produzione", riferimentoId, {
        push: {
          title: "🐔 Fine produzione in arrivo",
          body: pushBody,
          url: "/galline",
          tag: `fine-prod-${animale.id}`,
        },
        emailSubject: "🐔 Fine produzione in arrivo · Poliner",
        emailBody: `${pushBody}\n\nControlla la scheda di ${animale.nome} per i dettagli.`,
      }, { email: false });
    }

    // ─── MUTA LUNGA ───
    for (const muta of mutePer.get(p.id) ?? []) {
      const giorniInMuta = daysBetweenDateOnly(muta.data_inizio, today);
      if (giorniInMuta < MUTA_LUNGA_GIORNI) continue;

      const nomeAnimale = animaleNomeMap.get(muta.animale_id) ?? "Una gallina";
      add("muta_lunga", `${muta.animale_id}-${muta.data_inizio}`, {
        push: {
          title: "🪶 Muta lunga",
          body: `${nomeAnimale} e in muta da ${giorniInMuta} giorni.`,
          url: `/galline/${muta.animale_id}`,
          tag: `muta-${muta.animale_id}`,
        },
        emailSubject: "🪶 Muta lunga · Poliner",
        emailBody: `${nomeAnimale} e in muta da ${giorniInMuta} giorni. Controlla la sua scheda nell'app.`,
      }, { email: false });
    }

    // ─── SOSPENSIONE UOVA TERMINATA ───
    // data_fine è l'ultimo giorno di sospensione: le uova tornano buone il
    // giorno dopo. Una notifica per sospensione (dedup su id + data_fine, così
    // se le date cambiano l'avviso riparte). Le galline ancora coperte da
    // un'altra sospensione in corso vengono escluse dall'avviso (stessa
    // regola di `gallineTornateLibere` in lib/utils/sospensioni.ts).
    const sospensioniAttive = sospAttivePer.get(p.id) ?? [];
    const tuttoAncoraSospeso = sospensioniAttive.some((a) => a.tutte);
    const ancoraSospese = new Set<string>(
      sospensioniAttive.flatMap((a) => a.animale_ids ?? []),
    );
    const nomeDi = (id: string) => animaleNomeMap.get(id) ?? "una gallina";

    for (const s of sospFinitePer.get(p.id) ?? []) {
      if (tuttoAncoraSospeso) continue;
      let chi: string;
      if (s.tutte) {
        chi = ancoraSospese.size > 0
          ? `delle tue galline (tranne ${elencoNomi(Array.from(ancoraSospese, nomeDi))})`
          : "delle tue galline";
      } else {
        const libere = (s.animale_ids ?? []).filter((id) => !ancoraSospese.has(id));
        if (libere.length === 0) continue;
        chi = `di ${elencoNomi(libere.map(nomeDi))}`;
      }
      const daOggi = addDaysToDateOnly(s.data_fine, 1) === today;
      const body = daOggi
        ? `Da oggi puoi di nuovo mangiare le uova ${chi}. Quelle raccolte durante la sospensione restano da buttare.`
        : `Le uova ${chi} sono di nuovo commestibili. Quelle raccolte durante la sospensione restano da buttare.`;

      add("sospensione_uova", `${s.id}-${s.data_fine}`, {
        push: {
          title: "✅ Uova di nuovo commestibili",
          body,
          url: "/uova/sospensioni",
          tag: `sosp-${s.id}`,
        },
        emailSubject: "✅ Uova di nuovo commestibili · Poliner",
        emailBody: `${body}\n\nPollaio "${p.nome}".`,
      });
    }
  }
  return result;
}

// ─── INVIO ───
// Una sola query di dedup per tutte le candidate del giro.
async function chiaviGiaInviate(
  supabase: SupabaseClient,
  candidate: Candidata[],
): Promise<Set<string>> {
  const userIds = unique(candidate.map((c) => c.userId));
  const categorie = unique(candidate.map((c) => c.category));
  const refIds = unique(candidate.map((c) => c.refId));
  const chiavi = new Set<string>();

  for (let i = 0; i < refIds.length; i += DEDUP_CHUNK) {
    const rows = must<{ user_id: string; categoria: string; riferimento_id: string }>(
      await supabase
        .from("notifiche_inviate")
        .select("user_id, categoria, riferimento_id")
        .in("user_id", userIds)
        .in("categoria", categorie)
        .in("riferimento_id", refIds.slice(i, i + DEDUP_CHUNK)),
      "notifiche_inviate",
    );
    for (const r of rows) {
      chiavi.add(dedupKey({ userId: r.user_id, category: r.categoria, refId: r.riferimento_id }));
    }
  }
  return chiavi;
}

async function invia(
  supabase: SupabaseClient,
  candidate: Candidata[],
  stats: Stats,
): Promise<void> {
  if (candidate.length === 0) return;

  const giaInviate = await chiaviGiaInviate(supabase, candidate);
  const daInviare = pickUnsent(candidate, giaInviate);

  // Righe sorgente da segnare come inviate. Comprende quelle già presenti in
  // notifiche_inviate: se un giro si è interrotto dopo l'invio, il flag si
  // sistema al giro dopo.
  const sorgenti = { note: new Set<string>(), trattamenti: new Set<string>() };
  for (const c of candidate) {
    if (c.sorgente && giaInviate.has(dedupKey(c))) sorgenti[c.sorgente.tabella].add(c.sorgente.id);
  }

  if (daInviare.length > 0) {
    const pushUsers = unique(daInviare.filter((c) => c.viaPush).map((c) => c.userId));
    const emailUsers = unique(daInviare.filter((c) => c.viaEmail).map((c) => c.userId));
    const nessunaRiga: QueryResult = { data: [], error: null };
    const [subsRes, profiliRes] = await Promise.all([
      pushUsers.length > 0
        ? supabase
          .from("push_subscriptions")
          .select("user_id, endpoint, p256dh, auth")
          .in("user_id", pushUsers)
        : nessunaRiga,
      emailUsers.length > 0
        ? supabase.from("profiles").select("id, email").in("id", emailUsers)
        : nessunaRiga,
    ]);

    const subsPerUtente = new Map<string, PushSubRow[]>();
    for (const s of must<PushSubRow>(subsRes, "push_subscriptions")) {
      subsPerUtente.set(s.user_id, [...(subsPerUtente.get(s.user_id) ?? []), s]);
    }
    const emailPerUtente = new Map(
      must<{ id: string; email: string | null }>(profiliRes, "profiles").map((r) => [r.id, r.email]),
    );

    const deadEndpoints = new Set<string>();
    for (const c of daInviare) {
      let ok = false;
      if (c.viaPush) {
        ok = (await sendPush(subsPerUtente.get(c.userId) ?? [], c.push, deadEndpoints, stats)) > 0;
      }
      const email = c.viaEmail ? emailPerUtente.get(c.userId) : null;
      if (email && (await sendEmail(email, c.emailSubject, c.emailBody, stats))) ok = true;
      if (!ok) continue;

      // Subito dopo l'invio: se il giro si interrompe più avanti, il dedup
      // evita il doppio invio al giro dopo.
      const { error } = await supabase.from("notifiche_inviate").upsert(
        { user_id: c.userId, categoria: c.category, riferimento_id: c.refId },
        { onConflict: "user_id,categoria,riferimento_id", ignoreDuplicates: true },
      );
      if (error) {
        stats.errors++;
        console.error(`notifiche_inviate insert: ${error.message}`);
      }
      stats.sent++;
      stats.perCategoria[c.category] = (stats.perCategoria[c.category] ?? 0) + 1;
      if (c.sorgente) sorgenti[c.sorgente.tabella].add(c.sorgente.id);
    }

    if (deadEndpoints.size > 0) {
      const { error } = await supabase
        .from("push_subscriptions")
        .delete()
        .in("endpoint", [...deadEndpoints]);
      if (error) {
        stats.errors++;
        console.error(`push_subscriptions cleanup: ${error.message}`);
      }
    }
  }

  if (sorgenti.note.size > 0) {
    const { error } = await supabase
      .from("note")
      .update({ promemoria_inviato: true })
      .in("id", [...sorgenti.note]);
    if (error) {
      stats.errors++;
      console.error(`note update: ${error.message}`);
    }
  }
  if (sorgenti.trattamenti.size > 0) {
    const { error } = await supabase
      .from("trattamenti")
      .update({ notifica_inviata: true })
      .in("id", [...sorgenti.trattamenti]);
    if (error) {
      stats.errors++;
      console.error(`trattamenti update: ${error.message}`);
    }
  }
}

// ─── GIRO ───
async function caricaPollai(
  supabase: SupabaseClient,
  now: Date,
  clock: ItalyClock,
): Promise<PollaioRow[]> {
  const promemoria = reminderWindow(now, PROMEMORIA_RECUPERO_ORE);
  return must<PollaioRow>(
    await supabase
      .from("pollai")
      .select(POLLAI_SELECT)
      .eq("pollaio_members.ruolo", "admin")
      .eq("note.archiviata", false)
      .eq("note.promemoria_inviato", false)
      .gte("note.promemoria_data", promemoria.from.toISOString())
      .lte("note.promemoria_data", promemoria.to.toISOString())
      .eq("log_uscite.data", clock.date),
    "pollai",
  );
}

async function runCron(supabase: SupabaseClient, now: Date, stats: Stats): Promise<void> {
  const clock = italyClock(now);
  const pollai = await caricaPollai(supabase, now, clock);

  const adminIds = unique(pollai.flatMap((p) => p.pollaio_members.map((m) => m.user_id)));
  if (adminIds.length === 0) return;

  const prefs = must<PrefRow>(
    await supabase
      .from("preferenze_notifiche")
      .select("user_id, globale_attivo, push_attivo, email_attivo, categorie, ora_notifiche_meteo")
      .in("user_id", adminIds),
    "preferenze_notifiche",
  );
  const prefPerUtente = new Map(prefs.map((r) => [r.user_id, r]));
  const utenti = new Map(adminIds.map((id) => [id, toUserBase(id, prefPerUtente.get(id))]));

  const pollaiConAdmin: PollaioConAdmin[] = pollai
    .map((p) => ({
      p,
      admins: p.pollaio_members
        .map((m) => utenti.get(m.user_id))
        .filter((u): u is UserBase => u !== undefined),
    }))
    .filter(({ admins }) => admins.length > 0);

  const perPollaio = await Promise.all(
    pollaiConAdmin.map(async ({ p, admins }) => [
      ...promemoriaDovuti(p, admins),
      ...(await meteoDiDomani(p, admins, clock)),
      ...(await chiusuraPollaio(p, admins, clock)),
    ]),
  );
  const candidate = perPollaio.flat();

  stats.sweep = await prendiTurnoSweep(supabase, now, stats);
  if (stats.sweep) {
    candidate.push(...(await sweepOrario(supabase, pollaiConAdmin, now, clock, stats)));
  }

  await invia(supabase, candidate, stats);

  if (stats.sweep) {
    // Pulizia dedup oltre 30 giorni: una volta all'ora basta.
    const limit = new Date(now.getTime() - NOTIFICHE_INVIATE_GIORNI * DAY_MS).toISOString();
    const { error } = await supabase.from("notifiche_inviate").delete().lt("inviata_il", limit);
    if (error) {
      stats.errors++;
      console.error(`notifiche_inviate cleanup: ${error.message}`);
    }
  }
}

// ── MAIN ───────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  // Auth: chiamabile solo con la service-role key nell'header
  if (!isAuthorized(req)) {
    console.warn("Unauthorized cron-notifications request", {
      hasApiKey: !!req.headers.get("apikey"),
      hasAuthorization: !!req.headers.get("authorization"),
    });
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  const startedAt = Date.now();
  const stats: Stats = { sent: 0, perCategoria: {}, sweep: false, failed: 0, errors: 0 };
  try {
    await runCron(createClient(SUPABASE_URL, SERVICE_ROLE), new Date(), stats);
  } catch (error) {
    stats.errors++;
    console.error(`cron-notifications failed: ${errorMessage(error)}`);
  }

  // Una riga di riepilogo per esecuzione.
  const dettaglio = Object.entries(stats.perCategoria)
    .map(([categoria, n]) => `${categoria}=${n}`)
    .join(" ");
  console.log(
    `cron-notifications sent=${stats.sent}${dettaglio ? ` (${dettaglio})` : ""}` +
      ` sweep=${stats.sweep ? "yes" : "no"} failed=${stats.failed}` +
      ` errors=${stats.errors} ms=${Date.now() - startedAt}`,
  );

  const ok = stats.errors === 0;
  return json({ ok, sent: stats.sent }, ok ? 200 : 500);
});
