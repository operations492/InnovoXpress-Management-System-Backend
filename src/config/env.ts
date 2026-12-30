import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  /** Runtime connection. On Supabase use the session-mode pooler host, port 5432. */
  DATABASE_URL: z.url(),
  /**
   * Connection used by the Prisma CLI (migrate/db push). Optional — falls back to
   * DATABASE_URL. Must NOT point at a transaction pooler: Prisma Migrate takes a
   * session-scoped advisory lock that transaction pooling breaks.
   */
  DIRECT_URL: z.url().optional(),

  // No JWT secret. Supabase Auth signs tokens with an ES256 key and publishes
  // the PUBLIC half at {SUPABASE_URL}/auth/v1/.well-known/jwks.json, so this
  // backend verifies signatures without holding a secret at all.

  SEED_ADMIN_EMAIL: z.email().default('operations@innovoxpress.com'),
  SEED_ADMIN_PASSWORD: z.string().min(6).default('ChangeMe!123'),
  SEED_ADMIN_NAME: z.string().default('Operations'),

  /** Supabase Storage, used for proof-of-delivery images. */
  SUPABASE_URL: z.url(),
  /** Bypasses every Supabase security rule — server-side only, never shipped. */
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  SUPABASE_STORAGE_BUCKET: z.string().min(1).default('pod'),

  // Chat attachments are a separate bucket from `pod` on purpose — POD's
  // image-only whitelist is an evidence rule, chat deliberately accepts any file.
  CHAT_STORAGE_BUCKET: z.string().min(1).default('chat-attachments'),

  /// Driver photo + ID card. A third private bucket rather than reusing `pod`:
  /// POD object paths are deliberately guessable and the two have nothing to do
  /// with each other, so one mistake should not expose both.
  DRIVER_DOCS_BUCKET: z.string().min(1).default('driver-docs'),
  DRIVER_DOCS_MAX_BYTES: z.coerce.number().int().positive().default(10_485_760),
  /// Must outlast the console roster poll, or faces go blank between refetches.
  DRIVER_DOCS_SIGNED_URL_TTL: z.coerce.number().int().positive().default(3_600),

  /// Release letters attached to an order. A fourth private bucket for the same
  /// reason the third one exists: this is customer paperwork, not evidence, and
  /// it accepts PDFs, so mixing it into `pod` would weaken POD's image-only rule.
  ORDER_DOCS_BUCKET: z.string().min(1).default('order-docs'),
  ORDER_DOCS_MAX_BYTES: z.coerce.number().int().positive().default(10_485_760),
  /// Long on purpose: a driver opens this standing at a cargo desk on one bar of
  /// signal, and a link that expires mid-handover is worse than useless.
  ORDER_DOCS_SIGNED_URL_TTL: z.coerce.number().int().positive().default(3_600),
  CHAT_MAX_FILE_BYTES: z.coerce.number().int().positive().default(5_242_880),
  /** Seconds a generated chat attachment download link stays valid. */
  CHAT_SIGNED_URL_TTL: z.coerce.number().int().positive().default(300),

  POD_MAX_PHOTO_BYTES: z.coerce.number().int().positive().default(10_485_760),
  POD_MAX_SIGNATURE_BYTES: z.coerce.number().int().positive().default(2_097_152),
  /** Seconds a generated proof link stays valid. */
  POD_SIGNED_URL_TTL: z.coerce.number().int().positive().default(300),

  AVATAR_STORAGE_BUCKET: z.string().min(1).default('avatars'),
  AVATAR_MAX_BYTES: z.coerce.number().int().positive().default(5_242_880),
  AVATAR_SIGNED_URL_TTL: z.coerce.number().int().positive().default(3600),

  PORT: z.coerce.number().default(4000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  /** Comma-separated list of browser origins allowed to call the API. */
  CORS_ORIGINS: z.string().default('http://localhost:5173'),

  // ALLOW_DRIVER_SELF_SELECT is gone. Drivers now hold real Supabase accounts,
  // so the password-free "pick your name from a list" sign-in — and the hole it
  // left open — no longer exists.

  /*
   * Google Routes — road distances, drive times and optimised stop order.
   *
   * Replaced self-hosted OSRM. The trade is money for truth: this one IS
   * traffic-aware, so an ETA finally means something at 5pm, but every call is
   * billed and billed again for every field requested. Hence the four knobs
   * below, which exist to stop a loop becoming an invoice.
   *
   * Defaults to empty so the app boots and degrades (straight-line distance, no
   * drawn line) before a key exists, rather than refusing to start.
   */
  GOOGLE_ROUTES_API_KEY: z.string().default(''),
  /**
   * Short on purpose. An operator is waiting on this to open a driver list, and a
   * stale ranking is worth far less than a list that appears.
   */
  GOOGLE_ROUTES_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  /**
   * `TRAFFIC_AWARE` is the middle SKU and the right default. `TRAFFIC_UNAWARE` is
   * cheapest and fine for ordering; `TRAFFIC_AWARE_OPTIMAL` costs materially more
   * for a marginally better answer.
   */
  GOOGLE_ROUTES_TRAFFIC: z
    .enum(['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE', 'TRAFFIC_AWARE_OPTIMAL'])
    .default('TRAFFIC_AWARE'),
  /**
   * How long a drawn line may be reused. An hour, because a planned route's roads
   * do not change and this is the call the system makes most — once per read of
   * every saved route.
   */
  GOOGLE_ROUTES_CACHE_TTL_MS: z.coerce.number().int().positive().default(3_600_000),
  /** Much shorter: drivers move, so a ranking goes stale in a way geometry does not. */
  GOOGLE_MATRIX_CACHE_TTL_MS: z.coerce.number().int().positive().default(60_000),
  /**
   * Hard stop on calls per day. Reached, the engine reads as unavailable and the
   * app degrades exactly as it did when OSRM was down — which is the point: an
   * outage is visible and recoverable, a surprise bill is neither.
   */
  GOOGLE_ROUTES_DAILY_BUDGET: z.coerce.number().int().positive().default(2_500),
  /**
   * Google moves at most this many intermediate waypoints in one Google Routes call.
   * Planned routes do not use that call any more (routing.optimization.ts), so this is
   * no limit on them.
   */
  GOOGLE_ROUTES_MAX_WAYPOINTS: z.coerce.number().int().positive().default(25),

  /**
   * Google Route Optimization is the engine for planned routes — order, line, km and time
   * (routing.optimization.ts). A service account, not the API key: the path to its JSON key
   * file, and the Cloud project (blank → the key's own project_id). Unset → creating or
   * recalculating a planned route is a 503. On Render the key is a Secret File:
   * /etc/secrets/route-optimizer.json.
   */
  GOOGLE_APPLICATION_CREDENTIALS: z.string().default(''),
  GOOGLE_CLOUD_PROJECT: z.string().default(''),
  /**
   * Hard stop on planned-route stops sent to Google per day. Stops, not calls: Google
   * charges per stop, and a route has no size limit. Reached, planning is refused until
   * tomorrow.
   */
  ROUTE_OPTIMIZATION_DAILY_STOPS: z.coerce.number().int().positive().default(10_000),

  /**
   * How recently a driver must have reported to count as live on the map.
   *
   * The phone reports every few seconds whether it is moving or not, so anyone
   * running the app is always well inside this. Generous rather than tight, so a
   * driver in an underpass or a warehouse dead-spot does not blink off and on.
   */
  POSITION_LIVE_SECONDS: z.coerce.number().int().positive().default(120),
  /** Operator alerts checker (30 s sweep in the API process). 'false' turns it off. */
  ALERTS_ENABLED: z.enum(['true', 'false']).default('true'),
  /**
   * 'true' prints an order's External ID on its labels and docket, in the bars and as the
   * large number. Switch it on only when every driver has app 1.2.0: older ones refuse
   * those labels.
   */
  LABELS_USE_EXTERNAL_ID: z.enum(['true', 'false']).default('false'),
  /**
   * 'true' switches on the chat inside each order, for operators and drivers at once.
   * Only when every driver has app 1.2.0: on an older one the push is the only trace a
   * message leaves.
   */
  ORDER_CHAT_ENABLED: z.enum(['true', 'false']).default('false'),


  /*
   * Outgoing mail, for sending invoices. All optional so the API still starts
   * without them; sending then answers 503 "email is not configured" instead of
   * the whole server refusing to boot. Server-side only — never a VITE_ var.
   *
   * Gmail / Google Workspace: SMTP_HOST=smtp.gmail.com, SMTP_PORT=587, the
   * mailbox as SMTP_USER and a Google App Password (not the account password)
   * as SMTP_PASS. SMTP_FROM may be another address only if Gmail has it as a
   * "Send mail as" alias; otherwise Gmail rewrites it to SMTP_USER.
   */
  SMTP_HOST: z.string().default(''),
  /** 587 = STARTTLS (upgrades to TLS after connecting); 465 = TLS from the start. */
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  /** The From line, e.g. "Innovo Xpress <noreply@innovoxpress.com>". Defaults to SMTP_USER. */
  SMTP_FROM: z.string().default(''),

  /*
   * Resend (resend.com) — email over HTTPS instead of SMTP. Use it where SMTP
   * ports are blocked, as they are on Render's free plan (sends time out). When
   * RESEND_API_KEY is set it is used and the SMTP_* settings are ignored. The
   * From address must be on a domain verified in Resend.
   */
  RESEND_API_KEY: z.string().default(''),
  /** From line for any provider, e.g. "Innovo Xpress <billing@innovoxpress.com>". Falls back to SMTP_FROM, then SMTP_USER. */
  EMAIL_FROM: z.string().default(''),

  /**
   * Oldest driver-app version still allowed to call the API, e.g. "1.1.0".
   * A driver request whose `X-App-Version` header is missing or lower gets 426
   * UPGRADE_REQUIRED (`utils/appVersion.ts`). Empty = gate off. Operators and
   * admins are never checked. Raise it only once the new build is LIVE in both
   * stores, or drivers are locked out with nothing to update to.
   */
  MIN_DRIVER_APP_VERSION: z
    .string()
    .trim()
    .regex(/^(\d+(\.\d+)*)?$/, 'MIN_DRIVER_APP_VERSION must look like 1.1.0')
    .default(''),

  /** The vehicle inspection form an in-house driver opens from the phone app. Empty = hidden for everyone. */
  INSPECTION_FORM_URL: z
    .string()
    .trim()
    .regex(/^(https?:\/\/\S+)?$/, 'INSPECTION_FORM_URL must be empty or a web address')
    .default(
      'https://script.google.com/macros/s/AKfycbzt-xP-_mQofdluhKaWyq6WOPs8xKgMZ3ywgZ_YZImi9AnSxIVc80tnOR4x8N3coPSC4Q/exec',
    ),

  /**
   * The one time zone the business runs on, as an IANA name. Every time of day
   * the system reasons about (after hours, the date in an order number, what a
   * label prints, which day an invoice covers) is read in this zone, and both
   * apps show and accept times in it — never in the server's or the device's
   * own zone. Change it here and the whole system follows: "Asia/Karachi" for
   * Pakistan. Stored moments stay UTC; only their reading changes.
   */
  BUSINESS_TIME_ZONE: z
    .string()
    .default('America/Toronto')
    .refine(
      (tz) => {
        try {
          new Intl.DateTimeFormat('en-CA', { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Not a time zone Node knows, e.g. America/Toronto or Asia/Karachi' },
    ),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', z.flattenError(parsed.error).fieldErrors);
  throw new Error('Invalid environment configuration');
}

export const env = parsed.data;

export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter(Boolean);
