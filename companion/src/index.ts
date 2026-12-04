/**
 * companion/src/index.ts
 *
 * Docker companion service: runs sync on the shared core via REST host adapters.
 * Configuration and access credentials live inside Wealthfolio Addon Secrets
 * (managed in-app by the addon UI), allowing the companion to run as a thin
 * daemon with only instance URL and password.
 */

import {
  notificationPreview, parseReportStore, reportPeriod, reportsLink, reportsSecretKey, withArchived, withLive,
  type ReportEdition, type ReportKind, type ReportStore,
} from '../../shared/reports-archive.js';
import { fileCardOpeningDebts } from './opening-balance-category.js';
import { runDateRepair, type DateRepairDeps } from './date-repair.js';
import { liveOverriddenActivityIds, liveStoredActivityTypes, liveTimeZone } from './date-repair-reads.js';
import { BOOKKEEPING_FILED_SECRET_KEY, fileSyncBookkeeping, withoutSyncBookkeeping } from './bookkeeping-category.js';
import { parseFiledState } from '../../shared/bookkeeping-filing.js';
import { CARD_REWRITE_SECRET_KEY, rewriteCardBookkeeping } from './card-bookkeeping-rewrite.js';
import cron from 'node-cron';
import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { profileIdFromEnv } from './profile-id.js';
import { isRefusedConnection, REFUSED_CONNECTION_LINE } from '../../shared/simplefin-connection.js';
import { SIMPLEFIN_REQUESTS_SECRET_KEY, requestsToday } from '../../shared/simplefin-budget.js';
import { runSyncCore, descriptionFromComment, txIdFromComment } from '../../shared/sync-core.js';
import type { SyncResult } from '../../shared/sync-core.js';
import { RestSyncStore, syncHostFor } from './rest-host.js';
import { WealthfolioClient, type ActivitySearchItem } from './wealthfolio.js';
import type { DateRepairRow } from '../../shared/date-repair.js';
import { resolveDigestRows, resolveReportDetail, shortDate, shortDateTime, formatDollars } from '../../shared/telegram.js';
import { sendTelegramMessage, formatDailySpendingDigest, formatMonthlyRemainingSummary, formatMonthlyWrapUp, formatSyncHealthFooter, formatLargeTransactionAlert, formatBalanceDriftAlert, formatFeedLagNotice, formatStuckTransferAlert, formatDuplicatePruneAlert, formatImportNotice, importNoticeRows, formatRefusedCreatesAlert, formatPoolLine, formatPoolSection, buildDismissKeyboard, dailyReportCarriesProblems, IMPORT_NOTICE_UNCATEGORIZED_CAP, escapeMarkdown, formatComingUpBlock, formatNextWeekLine, formatSubscriptionNews, parseNewsSent, pruneNewsSent, SUBSCRIPTION_NEWS_SECRET_KEY, LARGE_TX_OUTBOX_SECRET_KEY, RECATEGORIZE_ENTRY_CALLBACK } from '../../shared/telegram.js';
import { pruneDismissals, mergeDismissals } from './dismissals.js';
import { UNDISMISS_PAYLOAD_PREFIX, UNDISMISS_BUTTON_TEXT_PREFIX } from './telegram-listener.js';
import { DISMISSAL_MAX_AGE_DAYS } from '../../shared/uncategorized.js';

/**
 * The ONE default for where Wealthfolio's SQLite file lives.
 *
 * The env-var-or-literal fallback was written out at THIRTEEN call sites, and
 * the literals had drifted into three spellings: '/mnt/wealthfolio.db' mostly,
 * '/mnt/wealthfolio/wealthfolio.db' once, and '' three times (whose callers
 * then silently skipped their feature). Nothing was broken in any documented
 * setup, because every documented setup sets WEALTHFOLIO_DB_PATH explicitly —
 * which is exactly how the drift could hide indefinitely. If the variable ever
 * went missing, the code paths would disagree about which (nonexistent) file
 * to read and every report would describe a perfectly healthy-looking EMPTY
 * month: zero spending, zero uncategorized, no drift.
 *
 * The value matches docker-compose.example.yml, the setup installs are built
 * from. The sqlite readers keep their own existsSync guards; what this adds is
 * agreement, plus the loud startup line when the file is absent.
 */
const DEFAULT_WEALTHFOLIO_DB_PATH = '/mnt/wealthfolio.db';
/** The database file #50's check proved for this process's profile. Once set,
 *  every reader uses it instead of deciding again: a profile folder that went
 *  away must not quietly hand the readers another profile's file. */
let pinnedProfileDb: { id: string; path: string } | null = null;

/** Test-only: forget the proved file. */
export function resetProfileDbPinForTest(): void {
  pinnedProfileDb = null;
}

/**
 * With `WEALTHFOLIO_PROFILE_ID` (#50): Wealthfolio 3.10 keeps every profile but
 * the original in `<data dir>/profiles/<id>/app.db`, with its add-ons beside
 * it, so that file is read when it exists. Otherwise `WEALTHFOLIO_DB_PATH`
 * itself: the original profile, or a path that already points at the
 * profile's file. `verifyProfileDatabase` proves the pick before it is used,
 * and from then on the proved file is the answer.
 */
export function wealthfolioDbPath(env: NodeJS.ProcessEnv = process.env, fileExists: (path: string) => boolean = existsSync): string {
  const configured = env.WEALTHFOLIO_DB_PATH || DEFAULT_WEALTHFOLIO_DB_PATH;
  let profileId: string | null;
  try {
    profileId = profileIdFromEnv(env);
  } catch {
    // Refused at startup (validateStartupEnv); never part of a path.
    return configured;
  }
  if (!profileId) return configured;
  if (env === process.env && pinnedProfileDb?.id === profileId) return pinnedProfileDb.path;
  const own = join(dirname(configured), 'profiles', profileId, 'app.db');
  return fileExists(own) ? own : configured;
}

/**
 * The database file of profile `profileId` as its check decides it (#50), once
 * Wealthfolio has said whether it is the original profile:
 * - the original profile keeps the pre-profile file, `WEALTHFOLIO_DB_PATH`;
 * - any other keeps `<data dir>/profiles/<id>/app.db`. Beside `profiles.json`
 *   the configured file is the ORIGINAL profile's, so it is never this one's,
 *   even while this profile's folder does not exist yet: the answer is then
 *   the missing file, and the check refuses it. Only a configured file with no
 *   `profiles.json` beside it (pointed straight at the profile's file) stands.
 */
export function profileDbFile(
  configured: string,
  profileId: string,
  legacy: boolean,
  fileExists: (path: string) => boolean = existsSync,
): string {
  if (legacy) return configured;
  const own = join(dirname(configured), 'profiles', profileId, 'app.db');
  if (fileExists(own) || fileExists(join(dirname(configured), 'profiles.json'))) return own;
  return configured;
}

/**
 * #50's refusal: the database file must be the profile the API serves, or the
 * companion would read one profile and write what it decides into another.
 * Every account the API lists must be in the file, and an API with no accounts
 * needs a file with none. A missing or unreadable file is refused too: a check
 * that cannot run is not a pass.
 */
export function verifyProfileDatabase(
  accounts: Array<{ id: string }>,
  deps: { dbPath: string; exists: (path: string) => boolean; readIds: (path: string) => string[] } =
    { dbPath: wealthfolioDbPath(), exists: existsSync, readIds: getNativeAccountIds },
): void {
  const { dbPath } = deps;
  const fix = "Mount Wealthfolio's whole data folder (the one with profiles.json), or set WEALTHFOLIO_DB_PATH to this profile's profiles/<id>/app.db.";
  if (!deps.exists(dbPath)) throw new Error(`No database file at ${dbPath} to check the profile against. ${fix}`);
  const inFile = new Set(deps.readIds(dbPath));
  if (accounts.length === 0) {
    if (inFile.size > 0) throw new Error(`The database file ${dbPath} is not this profile's: the profile has no accounts and the file has ${inFile.size}. ${fix}`);
    return;
  }
  const missing = accounts.filter((a) => !inFile.has(String(a?.id))).length;
  if (missing > 0) {
    throw new Error(`The database file ${dbPath} is not this profile's: ${missing} of its ${accounts.length} accounts are not in it. ${fix}`);
  }
}

/** Every Wealthfolio client the companion uses, with the profile and its
 *  database check when `WEALTHFOLIO_PROFILE_ID` is set (#50). */
export function createWealthfolioClient(apiUrl: string): WealthfolioClient {
  const profileId = profileIdFromEnv(process.env);
  if (!profileId) return new WealthfolioClient(apiUrl, undefined);
  return new WealthfolioClient(apiUrl, {
    id: profileId,
    // Decided afresh on every open, from what Wealthfolio says, and pinned only
    // once proved.
    verify: (accounts, { legacy }) => {
      const dbPath = profileDbFile(process.env.WEALTHFOLIO_DB_PATH || DEFAULT_WEALTHFOLIO_DB_PATH, profileId, legacy);
      verifyProfileDatabase(accounts, { dbPath, exists: existsSync, readIds: getNativeAccountIds });
      if (pinnedProfileDb?.path !== dbPath) log(`Wealthfolio profile ${profileId}: reading its database at ${dbPath}`);
      pinnedProfileDb = { id: profileId, path: dbPath };
    },
    log,
  });
}
import { formatSelfCheckBlock, formatFindingsSummary } from '../../shared/self-check.js';
import { readInstalledAddonVersion } from './installed-addon.js';
import { createSyncStatus, outcomeOf, startStatusServer, statusServerConfig } from './status-server.js';
import { getLedgerFacts } from './ledger-facts.js';
import { REFUSED_ALERTED_SECRET_KEY, parseAnnouncedRefusals, unannouncedRefusals, withAnnouncedRefusals } from '../../shared/refused-alerts.js';
import { gatherFindings, readSyncHealth, updateSnoozes, type FindingsDeps } from './daily-findings.js';
import { createFindingsMenu, needsFindingsButton, SHOW_FINDINGS_BUTTON, type FindingsMenu } from './findings-menu.js';
import { withSnooze } from '../../shared/findings.js';

/** When each ledger-check condition was first seen — what lets a card mismatch
 *  wait out feed lag before speaking, and a budget nudge be said only once. */
import { monthEndForecast, previousThreeFullMonths, daysInMonthOf } from '../../shared/projection.js';
import { startTelegramListener } from './telegram-listener.js';
import type { TelegramListenerDeps } from './telegram-listener.js';
import { createImapSource, ingestAmazonMail, amazonMailConfigured, isAmazonMessage, mailBody, shareMailSource } from './amazon-mail.js';
import { ingestVenmoMail, isVenmoMail } from './venmo-mail.js';
import { isVenmoMessage } from '../../shared/venmo.js';
import { AMAZON_CONFIG_SECRET_KEY, AMAZON_LABELS_SECRET_KEY } from './amazon-mail.js';
import type { AmazonIngestResult, AmazonMailConfig, MailSource } from './amazon-mail.js';
import { DEFAULT_GLYPH_STYLE, money, whyButton, WHY_BUTTON_TEXT, WHY_CALLBACK_PREFIX } from '../../shared/telegram.js';
import type { GlyphStyle, InlineKeyboard } from '../../shared/telegram.js';
import type { DismissalLedger } from './dismissals.js';
import type { SyncHealth } from '../../shared/telegram.js';
import { addonUnderstandsDividends, SIMPLEFIN_SYNC_VERSION, COMPANION_VERSION_SECRET_KEY, INSTALLED_ADDON_VERSION_SECRET_KEY, isNewerVersion } from '../../shared/version.js';
import { getNativeActivitySplits, getNativeWealthfolioSpending, getNativeWealthfolioSpendingBetween, getNativeWealthfolioBudgets, getNativeWealthfolioTopSpending, getNativeUncategorizedSpending, getNativeAccountIds, getNativeRuleCategorizedAmazonRows, getNativeCategorizedSpending, getNativeSpendingCategories, getNativeCategoryCatalog, getNativeSubcategorySpending, getNativeUncategorizedSpendingTotal, countRulePatternMatches, getNativeBudgetSpend, getNativeIncomeByMonthAccount, getNativeUncategorizedByMonthAccount, getNativeMerchantRows, getNativeDrillRows, getNativeFeesInterestByMonth, getNativeSpendDailyTotals, getNativeValuationByMonth, getNativeIncomeCategories, getNativeFeeReversalRows } from './sqlite-native.js';
import { publishUncategorizedStatusForDbPath } from './uncategorized-status.js';
import { getNativePastFilings } from './sqlite-guess.js';
import { createCategorizeController, SPENDING_TAXONOMY_ID } from './categorize.js';
import { createAmazonLabelMenu, parseAmazonConfigForWrite, type AmazonLabelMenu } from './amazon-labels.js';
import { fileAmazonCharges } from './amazon-filing.js';
import { fileAmazonItemCharges, type AmazonItemsCharge } from './amazon-items-filing.js';
import { amazonItemsNoticeText, createAmazonItemsMenu, type AmazonItemsMenu } from './amazon-items-menu.js';
import { amazonItemsWriter, readCurrentItemFiling } from './amazon-items-host.js';
import {
  AMAZON_ITEM_ATTEMPTS_SECRET_KEY, AMAZON_ITEM_FILINGS_SECRET_KEY, parseAmazonItemAttempts, parseAmazonItemFilings, withAmazonItemFiling,
} from '../../shared/amazon-item-filings.js';
import { parseReceiptState, RECEIPT_STATE_SECRET_KEY } from '../../shared/receipt-flow.js';
import { fileFeeReversals } from './fee-reversal-filing.js';
import { SIMPLEFIN_PROBLEMS_SECRET_KEY } from '../../shared/connection-problems.js';
import { problemsForNotices, sendConnectionProblemNotices } from './connection-problem-notices.js';
import { companionChangeSink, readCompanionChangeLog, recordCompanionChanges } from './change-log-host.js';
import { editSyncOverrides, emptySyncOverrides, hasAccountOverride, hasTxOverride, loadSyncOverrides, notTransferEdit, syncOverridesOrEmpty, type SyncOverrides } from '../../shared/sync-overrides.js';
import { TRANSFER_NAMES_SECRET_KEY } from '../../shared/transfer-names.js';
import { publishTransferNames } from './transfer-names.js';
import { getNativeAuditLedger } from './sqlite-audit.js';
import { createChangesMenu, renderChangesCommand, CHANGES_UNREACHABLE_REPLY, type ChangesMenu } from './changes-menu.js';
import { buildWhyFlow, createWhyMenu, whyRunHandle, type WhyMenu } from './why-menu.js';
import { companionStoryReaders, companionTxSearch, companionTxStory } from './tx-story-host.js';
import { companionRuleFiledCount, companionUndoIo } from './change-undo-host.js';
import { runChangeUndo, type UndoOutcome } from '../../shared/change-undo-run.js';
import type { ChangeLogRead } from '../../shared/change-log.js';
import { isChangeLogPartial } from '../../shared/change-view.js';
import type { ChangeDraft, ItemFilingSide } from '../../shared/change-entries.js';
import { createTransferLearning, type TransferLearning } from './transfer-learning.js';
import type { CategorizeController, CategorizeDeps } from './categorize.js';
import { AMAZON_MAIL_STATUS_SECRET_KEY, AMAZON_MAIL_SAMPLES_SECRET_KEY, UNCATEGORIZED_STATUS_SECRET_KEY, POOL_STATUS_SECRET_KEY, VENMO_MAIL_SAMPLES_SECRET_KEY, type AmazonMailStatus, type AmazonMailSamples, type VenmoMailSamples } from '../../shared/status-keys.js';
import {
  formatHelpReply,
  formatLeftReply,
  formatAffordReply,
  formatStatusReply,
  formatReportFooter,
  formatSyncReply,
  formatSyncSkipReply,
  parseAffordArgs,
  parseLeftArgs,
  resolveCategoryQuery,
  formatCategoryQueryMiss,
  NEWRULE_CATEGORY_LIST_HINT,
} from '../../shared/telegram-commands.js';
import {
  formatAccountQueryMiss, NEWRULE_ACCOUNTS_UNREADABLE, parseNewRuleArgs, resolveAccountQuery, resolveNewRuleCategory, type RuleAccount,
} from '../../shared/categorize-menu.js';
import type { CategoryBudgetSnapshot, BudgetPeriod, ParsedCommand, StatusReplyInput } from '../../shared/telegram-commands.js';
import { parsePoolArgs, POOL_USAGE_REPLY } from '../../shared/telegram-commands.js';
import { SEMESTER_POOL_SECRET_KEY, parsePoolConfig } from '../../shared/pool.js';
import { readPoolStatus, readRunwayMonths, type PoolReportDeps } from './pool-report.js';
import { readSubscriptionRoster, type RosterRead } from './subscription-data.js';
import {
  createSubscriptionsMenu, findRosterEntry, renderSubscriptionList, SUBSCRIPTIONS_BUTTON, SEE_ALL_SUBSCRIPTIONS_BUTTON, hideFromReportButton, SUBSCRIPTIONS_RENAME_GONE_REPLY,
  SUBSCRIPTIONS_UNREACHABLE_REPLY, SUBSCRIPTIONS_UNREADABLE_REPLY, undoRenameButton, type SubscriptionsMenu,
} from './subscriptions-menu.js';
import { addDaysIso, dueWithin, formatRosterTotal, manualKey, rosterMoney, type Cadence } from '../../shared/subscription-roster.js';
import { REPORT_CUBE_SECRET_KEY, parseReportCube } from '../../shared/report-cube.js';
import { companionAuditReaders, publishAuditSnapshot } from './audit-facts.js';
import { publishCashForecast } from './cash-forecast-facts.js';
import {
  CASH_FORECAST_SECRET_KEY, FORECAST_UNREACHABLE_REPLY, forecastWarningLine, formatForecastReply, parseCashForecast,
  weeklyForecastLine, type CashForecastRead,
} from '../../shared/cash-forecast.js';
import { buildMonthReview, formatMonthReview } from '../../shared/month-review.js';
import { auditMenuDeps, auditStatusKeyboard, createAuditMenu, type AuditMenu } from './audit-menu.js';
import { companionBudgetReaders } from './budget-suggest-host.js';
import { budgetsMenuDeps, createBudgetsMenu, type BudgetsMenu } from './budgets-menu.js';
import { companionLinkIo, companionRemoveIo } from './audit-fix-host.js';
import { filePayback, makePaybackRules, type PaybackOutcome } from '../../shared/payback.js';
import { companionPaybackBreadth, companionPaybackIo, companionPaybackRulesIo } from './payback-host.js';
import { linkPairs, type LinkRun } from '../../shared/audit-link.js';
import { removeForGood } from '../../shared/tx-remove.js';
import { addManual, editSubscriptionPrefs, emptySubscriptionPrefs, isUnreadablePrefsError, loadSubscriptionPrefs, newManualId, renameKey, setRemind, SubscriptionPrefsInvalidError, type ManualSubscription, type RemindDays, type SecretGet, type SecretSet, type SubscriptionEdit } from '../../shared/subscription-prefs.js';
import { renderReportSvg, reportImageTitle, reportImageCaption, RENDERABLE_REPORT_IDS } from '../../shared/report-render.js';
import { createAskSessions, CANCELLED, CANCELLED_EARLIER, NOT_WAITING, type AskSessions } from './ask-session.js';
import { buildAffordFlow, buildNewRuleFlow, buildPoolClearFlow, buildPoolSetFlow, buildSubAddFlow, buildSubRenameFlow, mostUsedCategories } from './ask-flows.js';
import { askStartData } from '../../shared/ask-flow.js';
import { parseBudgetLayout } from '../../shared/budget-layout.js';
import { parseCustomReports } from '../../shared/report-eval.js';
import { sliceCubeMonths } from '../../shared/report-cube.js';
import { handleReportsRequest } from './reports-server.js';
import { buildReportCube, type CubeBuildDeps } from './report-cube-build.js';
import { createReceiptHost } from './receipt-host.js';
import { getNativeSpendRows, getNativeSpendingSettings } from './sqlite-native.js';
import {
  drainHomeAssistant, haDrainDue, haKnownSetUp, haMaySignIn, haSecretIo, queueSyncAlertsForHomeAssistant,
  queueSyncHealthForHomeAssistant,
} from './home-assistant-host.js';

const logLevel: 'info' | 'debug' =
  process.env.LOG_LEVEL === 'debug' ? 'debug' : 'info';

function log(message: string): void {
  console.log(`[simplefin-sync] ${message}`);
}

function debug(message: string): void {
  if (logLevel === 'debug') {
    console.log(`[simplefin-sync:debug] ${message}`);
  }
}

/** Mask the user:pass portion of a URL before logging */
export function maskUrl(url: string): string {
  return url.replace(/\/\/[^@]+@/, '//***@');
}

/** Validates required env vars at startup */
export function validateStartupEnv(): void {
  if (!process.env.WEALTHFOLIO_API_URL) {
    throw new Error('Missing required env var: WEALTHFOLIO_API_URL');
  }
  const hasPassword =
    !!process.env.WEALTHFOLIO_PASSWORD ||
    !!process.env.WEALTHFOLIO_PASSWORD_FILE ||
    !!process.env.WEALTHFOLIO_API_KEY;
  if (!hasPassword) {
    throw new Error('Missing required authentication: set WEALTHFOLIO_PASSWORD, WEALTHFOLIO_PASSWORD_FILE, or WEALTHFOLIO_API_KEY');
  }
  // #50: a malformed ID stops the daemon here, before it reaches a path or a request.
  profileIdFromEnv(process.env);
}

/**
 * Setup mistakes that do not stop the daemon but quietly break it, each said
 * once at startup in words that name the fix. Not fatal: the password file can
 * legitimately appear a moment after the container starts (`resolvePassword`
 * re-reads it on every login), and a missing TZ still syncs — at the wrong
 * hour.
 */
export function startupWarnings(env: NodeJS.ProcessEnv = process.env, fileExists: (p: string) => boolean = existsSync): string[] {
  const warnings: string[] = [];
  const file = env.WEALTHFOLIO_PASSWORD_FILE;
  if (file && !env.WEALTHFOLIO_PASSWORD && !env.WEALTHFOLIO_API_KEY && !fileExists(file)) {
    // Otherwise this surfaces later as a failed LOGIN — "wrong password" —
    // when the real problem is that there is no password file at that path.
    warnings.push(`WEALTHFOLIO_PASSWORD_FILE points at ${file}, which does not exist — every login will fail until it does. Check the path and the volume mount.`);
  }
  if (!env.TZ) {
    // node:22-alpine ships no timezone, so every schedule runs on UTC: the
    // 8am report arrives at 4am Eastern.
    warnings.push('TZ is not set, so every schedule runs on UTC (an 8am report arrives at 4am in New York). Set TZ, e.g. TZ=America/New_York.');
  }
  return warnings;
}

export function resolvePassword(): string {
  if (process.env.WEALTHFOLIO_PASSWORD) return process.env.WEALTHFOLIO_PASSWORD;
  const file = process.env.WEALTHFOLIO_PASSWORD_FILE;
  if (file && existsSync(file)) {
    return readFileSync(file, 'utf8').trim();
  }
  return '';
}

const SYNC_HEALTH_ALERT_MS = 24 * 60 * 60 * 1000;

/**
 * Parses an addon-secret payload, treating a corrupt one as absent.
 *
 * Every secret this daemon reads is JSON it wrote itself, so a parse failure
 * means the value was truncated or hand-edited — a state no amount of retrying
 * fixes. A bare `JSON.parse` there throws *synchronously* out of whatever loop
 * it sits in, and the blast radius was wildly out of proportion to the cause:
 * a corrupt `sync_health` secret, read only to decorate the daily digest with
 * a one-line footer, destroyed the entire digest; a corrupt `telegram_config`
 * read inside the stuck-transfer alert loop aborted the remaining alerts, skipped
 * the un-alert rollback for entries already marked delivered, and made
 * `updateSyncHealth` record a *failure* for a sync that had actually succeeded.
 *
 * Returning `null` collapses "no secret" and "unreadable secret" into the one
 * case every caller already handles. `updateSyncHealth` guarded its own parse
 * for exactly this reason; this makes that the rule rather than the exception.
 */
function parseSecretJson<T>(raw: string | null | undefined, label: string): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    log(`Ignoring unreadable ${label} secret (treating as unset): ${formatError(err)}`);
    return null;
  }
}

/**
 * Persists sync outcome to the `sync_health` addon secret: `error === null`
 * records a success and clears any in-progress failure streak; a non-null
 * error starts (or continues) a streak, setting `firstFailedAt` only on the
 * FIRST failure so the 24h alert clock doesn't reset on every retry.
 * `lastFailedAt` is stamped on EVERY failure, as when the failing run read
 * its connection (`connectionReadAt`, the access URL read its download used),
 * or the failure's own time when it failed before reading it. It is what the
 * add-on's Home banner compares against `simplefin_connection_replaced_at`: a
 * run that read the connection after a token replace and failed brings the
 * banner back, and one that read the old connection before the replace but
 * failed after it does not. A success omits it.
 *
 * Documented limitation: this writes through the same authenticated wfClient
 * the sync itself uses. If login to Wealthfolio fails outright, there is no
 * authenticated channel left to record or alert on that — it still only
 * surfaces via `docker logs`, same as today. This only covers failures
 * *after* a successful login (SimpleFin errors, runSyncCore throwing, etc.).
 *
 * This function must never throw: a failure here (bad JSON, a transient
 * write error) must not replace the real sync error in the caller's catch
 * block, so every fallible step is individually guarded.
 */
async function updateSyncHealth(
  wfClient: WealthfolioClient,
  error: Error | null,
  connectionReadAt: string | null = null,
): Promise<void> {
  try {
    const raw = await wfClient.getAddonSecret('simplefin-sync', 'sync_health').catch(() => null);
    const health: SyncHealth = parseSecretJson<SyncHealth>(raw, 'sync_health') ?? {};
    const now = new Date().toISOString();
    const next: SyncHealth = error === null
      ? { lastSuccessAt: now }
      : {
          lastSuccessAt: health.lastSuccessAt ?? null,
          firstFailedAt: health.firstFailedAt ?? now,
          lastFailedAt: connectionReadAt ?? now,
          lastError: error.message,
          alerted: health.alerted ?? false,
        };
    await wfClient.setAddonSecret('simplefin-sync', 'sync_health', JSON.stringify(next)).catch(() => {});
  } catch (err) {
    debug(`Sync health update failed (original sync error, if any, is preserved): ${formatError(err)}`);
  }
}

/** Sends a one-time Telegram alert once a failure streak has been active for
 *  24h, then marks the streak `alerted` — but ONLY once the send is confirmed
 *  delivered (`sendTelegramMessage` resolves `{ ok: true }`; it does not
 *  throw on an API-level failure like a bad token, rate limit, or a 400 from
 *  malformed Markdown). Marking `alerted` on an unconfirmed send would be
 *  indistinguishable from a real delivery to every future run — combined
 *  with the once-per-streak guard below, the user would then silently never
 *  be notified for the rest of the streak, defeating the point of the
 *  alert. Leaving `alerted` false on a failed send means the next sync
 *  simply retries; since at most one alert attempt happens per sync run and
 *  the message is identical each time, retrying until Telegram accepts it
 *  cannot spam the user — it only delays the single notification until
 *  delivery actually succeeds.
 *
 *  Runs in a `finally`, so it must be a no-op on a healthy streak. */
async function checkSyncHealthAlert(wfClient: WealthfolioClient): Promise<void> {
  const raw = await wfClient.getAddonSecret('simplefin-sync', 'sync_health').catch(() => null);
  const health = parseSecretJson<SyncHealth>(raw, 'sync_health');
  if (!health) return;
  if (!health.firstFailedAt) return;
  if (Date.now() - new Date(health.firstFailedAt).getTime() < SYNC_HEALTH_ALERT_MS) return;
  // Before the `alerted` guard, which records TELEGRAM delivery: Home Assistant
  // keeps its own once-per-streak memory, keyed on the streak's start.
  // Queued and sent now, with this (signed-in) client: a failed sync never
  // reaches the after-sync drain. Not awaited, like that one, so a slow
  // Wealthfolio or Home Assistant never holds the sync open.
  void queueSyncHealthForHomeAssistant(haIoFor(wfClient), health.firstFailedAt, health.lastError ?? undefined)
    .then(() => drainHomeAssistant(haIoFor(wfClient)))
    .catch((err) => { if (haKnownSetUp()) log(`Home Assistant delivery failed, will retry: ${formatError(err)}`); });
  if (health.alerted) return;

  const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
  const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
  if (!tg) return;
  if (!tg.botToken || !tg.chatId || tg.enabled === false) return;

  const lastError = escapeMarkdown(health.lastError ?? 'unknown error');
  const result = await sendTelegramMessage(
    tg.botToken,
    tg.chatId,
    `⚠️ *SimpleFin Sync has been failing since ${shortDateTime(health.firstFailedAt)}*\nLast error: ${lastError}`
      + (isRefusedConnection(health.lastError) ? `\n${escapeMarkdown(REFUSED_CONNECTION_LINE)}` : ''),
  );
  if (!result.ok) {
    log(`Sync health alert failed to send, will retry next sync: ${result.description}`);
    return;
  }
  await wfClient.setAddonSecret('simplefin-sync', 'sync_health', JSON.stringify({ ...health, alerted: true })).catch(() => {});
}

/** Sends the stuck-transfer Telegram alert and reports whether it was
 *  actually delivered, so the caller can roll back the ledger's `alerted`
 *  flag on a confirmed failure (see the rollback loop in runCompanionSync).
 *
 *  A "non-attempt" — no telegram_config secret, or Telegram deliberately
 *  disabled/unconfigured — reports `true` (not a failure) rather than
 *  `false`. Reporting `false` here would make the caller roll the ledger
 *  back to `alerted: false` on every single sync for a user who simply
 *  hasn't set up Telegram, which would re-queue (and rewrite the ledger
 *  secret for) an alert that can never be delivered — churn with no
 *  possible upside. Reporting `true` means the alert is silently consumed
 *  without being sent, but only for a user who has deliberately not
 *  configured or has disabled notifications; that tradeoff only applies to
 *  users who opted out, not to a delivery failure they'd want to know about. */
/**
 * Whether this morning's daily report will list the problems the separate
 * alerts used to announce (1.57 "one voice"). The switch alone is not enough:
 * the composer gives up without the database, and on that day a folded alert
 * would reach no one — the core has already marked it alerted.
 */
function dailyReportWillCarry(tg: { dailyReportEnabled?: unknown } | null | undefined): boolean {
  if (!dailyReportCarriesProblems(tg)) return false;
  const dbPath = wealthfolioDbPath();
  return !!dbPath && existsSync(dbPath);
}

async function sendStuckTransferAlert(
  wfClient: WealthfolioClient,
  alert: { description: string; amountCents: number; currency: string },
): Promise<boolean> {
  const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
  // An unreadable config counts as a non-attempt (`true`), same as a missing
  // one: there is no token to send with, so this is not a delivery failure to
  // roll the ledger back for. See the doc comment above for why.
  const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
  if (!tg) return true;
  if (!tg.botToken || !tg.chatId || tg.enabled === false) return true;
  // The daily report's unlinked-transfer findings say this instead.
  if (dailyReportWillCarry(tg)) return true;
  // Text built by `shared/telegram.ts` — including the escaping of the
  // bank-supplied description — so the addon, which now delivers these too,
  // cannot say anything different about the same episode.
  const result = await sendTelegramMessage(
    tg.botToken,
    tg.chatId,
    formatStuckTransferAlert(alert),
  );
  if (!result.ok) {
    log(`Stuck-transfer alert failed to send, will retry next sync: ${result.description}`);
    return false;
  }
  return true;
}

/** Re-reads the transfer-link-failures ledger (rather than reusing any
 *  in-memory copy — runSyncCore already wrote it this run, so a stale copy
 *  here would clobber that) and rolls back `alerted` for exactly the entries
 *  whose delivery failed, preserving `count`/`firstFailedAt` so the 3-strike
 *  streak isn't reset. Only writes when something actually changed, matching
 *  the `linkFailuresChanged` discipline runSyncCore itself uses. Must never
 *  throw: a failure here must not abort the sync or mask a real error. */
async function rollBackUndeliveredStuckTransferAlerts(
  store: RestSyncStore,
  undeliveredOutTxIds: string[],
): Promise<void> {
  if (undeliveredOutTxIds.length === 0) return;
  try {
    const failures = await store.getTransferLinkFailures();
    let changed = false;
    for (const outTxId of undeliveredOutTxIds) {
      if (failures[outTxId]?.alerted) {
        failures[outTxId] = { ...failures[outTxId], alerted: false };
        changed = true;
      }
    }
    if (changed) await store.setTransferLinkFailures(failures);
  } catch (err) {
    debug(`Stuck-transfer alert rollback failed (will retry as still-alerted next sync): ${formatError(err)}`);
  }
}

/** Sends the balance-drift alert and reports whether it was actually delivered,
 *  so the caller can roll the drift-alert ledger's `alerted` flag back on a
 *  confirmed failure. Identical contract to `sendStuckTransferAlert`, including
 *  reporting a non-attempt (no/unreadable config, Telegram disabled) as `true`
 *  — see that function's note for why a non-attempt must not trigger a rollback
 *  on every sync for a user who never set Telegram up. */
async function sendBalanceDriftAlert(
  wfClient: WealthfolioClient,
  alert: SyncResult['balanceDriftAlerts'][number],
): Promise<boolean> {
  const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
  const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
  if (!tg) return true;
  if (!tg.botToken || !tg.chatId || tg.enabled === false) return true;
  // The daily report's balance-drift finding says this instead.
  if (dailyReportWillCarry(tg)) return true;
  // Phase picks the voice — see the addon's deliverAddonAlerts, which makes
  // the identical choice: young informs (feed lag resolves itself), aged alarms.
  const text = alert.phase === 'aged' ? formatBalanceDriftAlert(alert) : formatFeedLagNotice(alert);
  const result = await sendTelegramMessage(tg.botToken, tg.chatId, text);
  if (!result.ok) {
    log(`Balance-drift alert failed to send, will retry next sync: ${result.description}`);
    return false;
  }
  return true;
}

/** Re-reads the drift-alert ledger (never a stale in-memory copy — runSyncCore
 *  already wrote it this run) and rolls `alerted` back for exactly the accounts
 *  whose send failed, leaving `driftAmount`/`firstDetectedAt` intact so the
 *  EPISODE survives: rolling back a delivery flag is not the same as declaring
 *  the account healthy. Only writes on a real change. Must never throw. */
async function rollBackUndeliveredDriftAlerts(
  store: RestSyncStore,
  undelivered: Array<{ sfinAccountId: string; phase: 'young' | 'aged' }>,
): Promise<void> {
  if (undelivered.length === 0) return;
  try {
    const alerts = await store.getDriftAlerts();
    let changed = false;
    for (const { sfinAccountId, phase } of undelivered) {
      const entry = alerts[sfinAccountId];
      if (!entry) continue;
      // An undelivered AGED escalation rolls back only `alertedAged`: its young
      // notice was already delivered, and re-arming that too would re-send the
      // soft message alongside the retried alarm.
      if (phase === 'aged' && entry.alertedAged) {
        alerts[sfinAccountId] = { ...entry, alertedAged: false };
        changed = true;
      } else if (phase === 'young' && entry.alerted) {
        alerts[sfinAccountId] = { ...entry, alerted: false };
        changed = true;
      }
    }
    if (changed) await store.setDriftAlerts(alerts);
  } catch (err) {
    debug(`Balance-drift alert rollback failed (will retry as still-alerted next sync): ${formatError(err)}`);
  }
}

/**
 * Announces what the reconcile sweep DELETED as surplus copies of transactions
 * the account already held.
 *
 * One message for the whole sweep rather than one per row — a reconcile cleaning
 * up a long-neglected account would otherwise arrive as a burst of pings — and no
 * ledger or rollback, unlike the three alerts above: there is no episode to
 * re-arm, nothing to mark as told, and the rows are already gone. A failed send is
 * logged and not retried; `runSyncCore` also logs every deletion individually and
 * the addon's Sync page shows them, so Telegram is not the only record of what
 * vanished.
 *
 * Text comes from `shared/telegram.ts`, the same builder the addon calls, so both
 * syncers say exactly the same thing — and the escaping of bank descriptions and
 * account names travels with it.
 *
 * Must never throw: it runs after a sync that already succeeded.
 */
async function deliverDuplicatePruneNotice(
  wfClient: WealthfolioClient,
  pruned: SyncResult['prunedDuplicates'],
): Promise<void> {
  if (pruned.length === 0) return;
  try {
    const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
    const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
    if (!tg || !tg.botToken || !tg.chatId || tg.enabled === false) return;
    const result = await sendTelegramMessage(tg.botToken, tg.chatId, formatDuplicatePruneAlert(pruned));
    if (!result.ok) {
      log(`Duplicate-prune notice failed to send: ${result.description}`);
    }
  } catch (err) {
    debug(`Duplicate-prune notice delivery failed: ${formatError(err)}`);
  }
}

/** Addon secret holding large-transaction alerts a previous run could not
 *  deliver — the name comes from `shared/telegram.ts` because the addon drains
 *  the same queue. See `deliverLargeTransactionAlerts` for why an outbox rather
 *  than a rollback flag. */
const LARGE_TX_OUTBOX_KEY = LARGE_TX_OUTBOX_SECRET_KEY;

/**
 * Sends this run's large-transaction alerts, retrying anything an earlier run
 * failed to deliver, and persists exactly what is still undelivered.
 *
 * An outbox rather than the stuck-transfer alert's roll-back-a-flag pattern,
 * because the two have different re-derivability. A stuck transfer is
 * re-detected on every sync, so clearing `alerted` is enough to make the next
 * run rebuild the alert. A large transaction is announced only because its row
 * was CREATED this run, and `planReconciliation` creates a given SimpleFin tx id
 * exactly once — by the next sync the row is an existing, unchanged row and
 * nothing can re-derive the alert. `sendTelegramMessage` reports an API-level
 * failure by RESOLVING `{ ok: false }` rather than throwing, so discarding the
 * result here would silently lose the notification forever, which is precisely
 * the failure this queue exists to prevent.
 *
 * A non-attempt (no `telegram_config`, unreadable config, or Telegram
 * deliberately disabled) DROPS the queue instead of growing it: there is no
 * token to send with, so retrying can never succeed, and a user who has opted
 * out would otherwise accumulate an unbounded backlog. Same tradeoff, and the
 * same reasoning, as `sendStuckTransferAlert` reporting a non-attempt as
 * delivered.
 *
 * Must never throw: it runs after a sync that already succeeded, and a
 * notification problem must not be recorded as a sync failure.
 */
async function deliverLargeTransactionAlerts(
  wfClient: WealthfolioClient,
  alerts: SyncResult['largeTransactionAlerts'],
): Promise<void> {
  type Alert = SyncResult['largeTransactionAlerts'][number];
  try {
    const raw = await wfClient.getAddonSecret('simplefin-sync', LARGE_TX_OUTBOX_KEY).catch(() => null);
    const queued = parseSecretJson<Alert[]>(raw, LARGE_TX_OUTBOX_KEY) ?? [];
    // Keyed by tx id so a queued retry and a re-reported alert for the same
    // transaction can only be sent once.
    const pending = [...queued];
    for (const alert of alerts) {
      if (!pending.some((q) => q.txId === alert.txId)) pending.push(alert);
    }
    if (pending.length === 0) return;

    const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
    const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
    const canSend = !!tg && !!tg.botToken && !!tg.chatId && tg.enabled !== false;

    const undelivered: Alert[] = [];
    if (canSend) {
      for (const alert of pending) {
        const result = await sendTelegramMessage(
          tg.botToken,
          tg.chatId,
          formatLargeTransactionAlert(alert),
          undefined,
          // 1.61: the story, as a new message. An alert an older build queued
          // has no row id, and goes out as it always did.
          alert.activityId ? { inline_keyboard: [[whyButton(alert.activityId)]] } : undefined,
        );
        if (!result.ok) {
          log(`Large-transaction alert failed to send, will retry next sync: ${result.description}`);
          undelivered.push(alert);
        }
      }
    }

    // Only write when the stored queue actually changes, matching the
    // `linkFailuresChanged` discipline runSyncCore uses for its own ledger.
    const changed =
      undelivered.length !== queued.length ||
      undelivered.some((a, i) => a.txId !== queued[i]?.txId);
    if (changed) {
      await wfClient.setAddonSecret('simplefin-sync', LARGE_TX_OUTBOX_KEY, JSON.stringify(undelivered));
    }
  } catch (err) {
    debug(`Large-transaction alert delivery failed: ${formatError(err)}`);
  }
}

/**
 * Read the Amazon forwarding mailbox into the order ledger.
 *
 * Entirely optional and entirely non-fatal: an unconfigured mailbox returns
 * nothing, and a mailbox that will not connect logs and returns nothing. Neither
 * may stop a sync — bank data is the product, Amazon categories are a nicety, and
 * a wrong app password must not cost the user their transactions.
 */
async function pollAmazonMail(
  store: RestSyncStore,
  wfClient: WealthfolioClient,
): Promise<AmazonIngestResult['newLabels']> {
  let cfg: AmazonMailConfig | null = null;
  try {
    cfg = await store.getAmazonConfig();
  } catch {
    return [];
  }
  // Env wins over the addon card, for anyone who would rather keep credentials in
  // their compose file than in Wealthfolio's secrets.
  const merged: AmazonMailConfig = {
    ...(cfg ?? {}),
    host: process.env.AMAZON_IMAP_HOST ?? cfg?.host,
    port: process.env.AMAZON_IMAP_PORT ? Number(process.env.AMAZON_IMAP_PORT) : cfg?.port,
    user: process.env.AMAZON_IMAP_USER ?? cfg?.user,
    password: process.env.AMAZON_IMAP_PASSWORD ?? cfg?.password,
  };
  if (!amazonMailConfigured(merged)) return [];

  // The previous status, carried forward: `lastMailAt` must survive runs that
  // find nothing new, and a failed login must not wipe an `unparsed` warning.
  const previous = parseSecretJson<AmazonMailStatus>(
    await wfClient.getAddonSecret('simplefin-sync', AMAZON_MAIL_STATUS_SECRET_KEY).catch(() => null),
    AMAZON_MAIL_STATUS_SECRET_KEY,
  );
  let source: MailSource | null = null;
  try {
    // Amazon's and Venmo's messages (3), one read shared between the two.
    source = await createImapSource(merged, (from, body) => isAmazonMessage(from, body) || isVenmoMessage(from, body));
    const mailbox = shareMailSource(source);
    const result = await ingestAmazonMail(mailbox.view((m) => isAmazonMessage(m.from, mailBody(m))), store, merged, Date.now());
    log(
      `Amazon mail: ${result.scanned} scanned, ${result.added} orders added` +
      `${result.ignored ? `, ${result.ignored} delivery notices skipped` : ''}` +
      `${result.cancelled ? `, ${result.cancelled} cancellations skipped` : ''}` +
      `${result.unparsed ? `, ${result.unparsed} unrecognised` : ''}` +
      `${result.pruned ? `, ${result.pruned} pruned` : ''}`,
    );
    // Named senders, not just a count. Unrecognised mail from a marketing address
    // means the forwarding filter is too broad; unrecognised mail from an ORDER
    // address means Amazon changed the format and categorization has stopped
    // working. The count alone cannot distinguish those.
    for (const [who, n] of Object.entries(result.unparsedSenders)) {
      log(`Amazon mail: ${n} unrecognised message(s) from ${who}`);
    }
    // Published EVERY run the scan actually completed — including
    // `unparsed: 0` — so a parser fix clears the addon's warning instead of
    // leaving it stuck once the format breaks again. Reaching this line at
    // all already proves the scan ran; a connection error below skips it
    // entirely rather than overwriting a real warning with a false all-clear.
    // Wrapped in its own catch, same swallow-and-continue posture as every
    // other status publish here (see `publishUncategorizedStatus`): a stats
    // secret must never be able to fail a sync.
    //
    // `lastMailAt` is what tells "nothing ordered lately" apart from "the Gmail
    // filter forwards nothing" — the second is the setup trap where a filter
    // with anything in its To field silently matches no Amazon mail at all.
    const now = new Date().toISOString();
    const status: AmazonMailStatus = {
      unparsed: result.unparsed,
      asOf: now,
      ...(result.scanned > 0 ? { lastMailAt: now } : previous?.lastMailAt ? { lastMailAt: previous.lastMailAt } : {}),
    };
    await wfClient
      .setAddonSecret('simplefin-sync', AMAZON_MAIL_STATUS_SECRET_KEY, JSON.stringify(status))
      .catch(() => {});
    // The unreadable emails themselves, replaced every completed scan so the set
    // always matches `unparsed` and clears itself once a fix reads them. A failed
    // scan never gets here, so a standing set survives it (see the catch below).
    const samples: AmazonMailSamples = { asOf: now, samples: result.samples };
    await wfClient
      .setAddonSecret('simplefin-sync', AMAZON_MAIL_SAMPLES_SECRET_KEY, JSON.stringify(samples))
      .catch(() => {});
    await pollVenmoMail(mailbox.view(isVenmoMail), store, wfClient);
    return result.newLabels;
  } catch (err) {
    log(`Amazon mail error (categorization skipped this run): ${formatError(err)}`);
    // Published, not just logged: a wrong app password used to be visible only
    // in `docker logs`, while the addon's card went on saying "On".
    const failed: AmazonMailStatus = {
      unparsed: previous?.unparsed ?? 0,
      asOf: new Date().toISOString(),
      ...(previous?.lastMailAt ? { lastMailAt: previous.lastMailAt } : {}),
      error: formatError(err).slice(0, 200),
    };
    await wfClient
      .setAddonSecret('simplefin-sync', AMAZON_MAIL_STATUS_SECRET_KEY, JSON.stringify(failed))
      .catch(() => {});
    return [];
  } finally {
    await source?.close().catch(() => {});
  }
}

/**
 * The same mailbox's Venmo emails into the Venmo ledger (3). On whenever the
 * Amazon mailbox is: it only acts on Venmo mail that arrives. Its own guard —
 * a Venmo failure costs this run's Venmo notes, never Amazon's status or the
 * sync. The unreadable ones are published every completed scan, so the set
 * clears itself once a fix reads them.
 */
async function pollVenmoMail(source: MailSource, store: RestSyncStore, wfClient: WealthfolioClient): Promise<void> {
  try {
    const result = await ingestVenmoMail(source, store, Date.now());
    if (result.scanned > 0) {
      log(
        `Venmo mail: ${result.scanned} scanned, ${result.added} payments added` +
        `${result.ignored ? `, ${result.ignored} other Venmo emails skipped` : ''}` +
        `${result.unparsed ? `, ${result.unparsed} unrecognised` : ''}` +
        `${result.pruned ? `, ${result.pruned} pruned` : ''}`,
      );
    }
    const samples: VenmoMailSamples = { asOf: new Date().toISOString(), unparsed: result.unparsed, samples: result.samples };
    await wfClient
      .setAddonSecret('simplefin-sync', VENMO_MAIL_SAMPLES_SECRET_KEY, JSON.stringify(samples))
      .catch(() => {});
  } catch (err) {
    log(`Venmo mail error (notes skipped this run): ${formatError(err)}`);
  }
}

/**
 * Announce labels Amazon has used for the first time.
 *
 * Sent once per label, ever. An unmatched one is the actionable case — it went to
 * the default and wants a pattern — so it is called out explicitly rather than
 * listed alongside the ones that filed themselves correctly.
 */
/**
 * Files Amazon-labelled charges that have no category, using the same
 * label→category mapping the notice reports. See `amazon-filing.ts` for why
 * this is a correction rather than a new feature.
 *
 * A 60-day window rather than the current month: a charge stranded by the old
 * behaviour is precisely what wants fixing, and an order email can arrive days
 * after the charge it belongs to.
 */
async function fileAmazonLabelledCharges(wfClient: WealthfolioClient, run?: string, overrides: SyncOverrides = emptySyncOverrides()): Promise<void> {
  const dbPath = wealthfolioDbPath();
  const end = new Date();
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 60);
  // The change log names the SimpleFin account behind each filing (its tx key
  // is account-scoped); the mapping is sfin → wf, so it is turned around.
  const mapping = parseSecretJson<Record<string, string>>(
    await wfClient.getAddonSecret('simplefin-sync', 'account_mapping').catch(() => null),
    'account_mapping',
  ) ?? {};
  const sfinOf = new Map(Object.entries(mapping).map(([sfin, wf]) => [wf, sfin]));
  const changes: ChangeDraft[] = [];
  const res = await fileAmazonCharges({
    uncategorized: async () => getNativeUncategorizedSpending(dbPath, toDateString(start), toDateString(new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1))),
    ruleCategorized: async () => getNativeRuleCategorizedAmazonRows(dbPath, toDateString(start), toDateString(new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1))),
    categories: async () => getNativeSpendingCategories(dbPath),
    readConfig: async () => parseSecretJson<any>(
      await wfClient.getAddonSecret('simplefin-sync', AMAZON_CONFIG_SECRET_KEY).catch(() => null),
      AMAZON_CONFIG_SECRET_KEY,
    ),
    assign: (activityId, categoryId) =>
      wfClient.assignActivityCategory(activityId, SPENDING_TAXONOMY_ID, categoryId),
    log,
    record: (draft) => changes.push(draft),
    sfinAccountOf: (wfAccountId) => sfinOf.get(wfAccountId),
    noAutoFile: (txKey) => hasTxOverride(overrides, txKey, 'noAutoFile'),
    anyNoAutoFile: Object.keys(overrides.tx).some((key) => hasTxOverride(overrides, key, 'noAutoFile')),
  });
  // Never rejects in practice; a failed recording must not fail the filing.
  await recordCompanionChanges(wfClient, changes, run).catch((e) => log(`Change log skipped: ${formatError(e)}`));
  if (res.filed > 0) log(`Filed ${res.filed} Amazon charge(s) into their mapped category.`);
  if (res.needRule.length > 0) {
    // Visible, not filed: these are exactly the labels the Amazon card counts
    // as needing a rule, and burying them under the default would remove the
    // only sign that they do.
    log(`Amazon filing: left unfiled pending a rule — ${res.needRule.join(', ')}`);
  }
  if (res.unknownCategories.length > 0) {
    log(`Amazon filing: no such category in Wealthfolio — ${res.unknownCategories.join(', ')}`);
  }
  for (const { value, filedUnder } of res.ambiguousCategories) {
    log(`Amazon filing: "${value}" fits more than one category; filed under ${filedUnder} as before. Pick the one you mean on the Amazon card.`);
  }
}

/** How an Amazon item charge is filed right now (#96): read live by the filer just before it writes, and by the menu's
 *  Change, so neither writes over a category the person set since. */
function liveItemFiling(wfClient: WealthfolioClient, activityId: string): Promise<ItemFilingSide | undefined> {
  return readCurrentItemFiling({
    splits: (id) => getNativeActivitySplits(wealthfolioDbPath(), id),
    assignments: (id) => wfClient.getActivityAssignments(id),
    categoryNames: () => getNativeSpendingCategories(wealthfolioDbPath()),
  }, activityId);
}

/**
 * Files Amazon charges from the item names in their order emails (#96), right after the label filer: the same 60-day
 * window and queries, the same run. A charge the label filer just categorised no longer comes back from the
 * uncategorised query, and a rule-categorised row with split lines is left out by its query.
 */
async function fileAmazonItemsCharges(wfClient: WealthfolioClient, run?: string, overrides: SyncOverrides = emptySyncOverrides()): Promise<void> {
  const dbPath = wealthfolioDbPath();
  const end = new Date();
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 60);
  const from = toDateString(start);
  const to = toDateString(new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1));
  const mapping = parseSecretJson<Record<string, string>>(
    await wfClient.getAddonSecret('simplefin-sync', 'account_mapping').catch(() => null),
    'account_mapping',
  ) ?? {};
  const sfinOf = new Map(Object.entries(mapping).map(([sfin, wf]) => [wf, sfin]));
  // No `.catch`: a missing secret already reads null, so a rejection is a real failure. Reading it as "absent" would
  // turn the model switch on, ignore the person's corrections, or overwrite the real attempt counts; the filer's
  // outer catch skips the sweep instead and the next sync retries.
  const secret = (key: string) => wfClient.getAddonSecret('simplefin-sync', key);
  const changes: ChangeDraft[] = [];
  const res = await fileAmazonItemCharges({
    uncategorized: async () => getNativeUncategorizedSpending(dbPath, from, to),
    ruleCategorized: async () => getNativeRuleCategorizedAmazonRows(dbPath, from, to),
    categories: async () => withoutSyncBookkeeping(getNativeSpendingCategories(dbPath)),
    ledger: () => new RestSyncStore(wfClient).getAmazonLedger(),
    readConfig: async () => parseSecretJson<any>(await secret(AMAZON_CONFIG_SECRET_KEY), AMAZON_CONFIG_SECRET_KEY),
    amazonFilings: async () => parseAmazonItemFilings(await secret(AMAZON_ITEM_FILINGS_SECRET_KEY)),
    receiptFilings: async () => parseReceiptState(await secret(RECEIPT_STATE_SECRET_KEY)).filings,
    readAttempts: async () => parseAmazonItemAttempts(await secret(AMAZON_ITEM_ATTEMPTS_SECRET_KEY)),
    writeAttempts: (next) => wfClient.setAddonSecret('simplefin-sync', AMAZON_ITEM_ATTEMPTS_SECRET_KEY, JSON.stringify(next)),
    // Built only when asked: a sweep with nothing to categorise never touches the model host.
    categorizeItems: (store, titles, extra) => (sharedReceiptHost ??= buildReceiptHost(wfClient)).categorizeItems(store, titles, extra),
    wf: amazonItemsWriter(wfClient),
    currentFiling: (activityId) => liveItemFiling(wfClient, activityId),
    sfinAccountOf: (wfAccountId) => sfinOf.get(wfAccountId),
    noAutoFile: (txKey) => hasTxOverride(overrides, txKey, 'noAutoFile'),
    record: (draft) => changes.push(draft),
    log,
  });
  await recordCompanionChanges(wfClient, changes, run).catch((e) => log(`Change log skipped: ${formatError(e)}`));
  if (res.filed.length > 0) log(`Filed ${res.filed.length} Amazon charge(s) from their item names.`);
  if (res.waiting > 0) log(`Amazon items: ${res.waiting} charge(s) waiting for the model host.`);
  if (res.gaveUp > 0) log(`Amazon items: gave up on ${res.gaveUp} charge(s) after repeated unusable answers; categorise them in Wealthfolio.`);
  await sendAmazonItemsNotice(wfClient, res.filed, sharedAmazonItemsMenu ?? undefined);
}

/** Files each fee-reversal refund under its fee's spending category (#79); the last 90 days, never throws. */
async function fileFeeReversalRefunds(wfClient: WealthfolioClient, run?: string, overrides: SyncOverrides = emptySyncOverrides()): Promise<void> {
  const end = new Date();
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 90);
  const mapping = parseSecretJson<Record<string, string>>(
    await wfClient.getAddonSecret('simplefin-sync', 'account_mapping').catch(() => null),
    'account_mapping',
  ) ?? {};
  const sfinOf = new Map(Object.entries(mapping).map(([sfin, wf]) => [wf, sfin]));
  const changes: ChangeDraft[] = [];
  const res = await fileFeeReversals({
    rows: async () => getNativeFeeReversalRows(wealthfolioDbPath(), toDateString(start), toDateString(new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1))),
    assign: (activityId, categoryId) => wfClient.assignActivityCategory(activityId, SPENDING_TAXONOMY_ID, categoryId),
    record: (draft) => changes.push(draft),
    sfinAccountOf: (wfAccountId) => sfinOf.get(wfAccountId),
    noAutoFile: (txKey) => hasTxOverride(overrides, txKey, 'noAutoFile'),
    anyNoAutoFile: Object.keys(overrides.tx).some((key) => hasTxOverride(overrides, key, 'noAutoFile')),
    log,
    today: toDateString(end),
  });
  await recordCompanionChanges(wfClient, changes, run).catch((e) => log(`Change log skipped: ${formatError(e)}`));
  if (res.filed > 0) log(`Filed ${res.filed} fee reversal(s) under the category of the fee they reverse.`);
}

/**
 * The one label-menu instance, shared between the LISTENER (which owns taps)
 * and the SYNC (which sends the notice the buttons are attached to). It has to
 * be one object: a tap carries a token that only the instance that minted it
 * can resolve back to a label.
 *
 * Set when the listener is built, which happens once at startup before any
 * cron sync. Null only in tests and in any future path that syncs without a
 * listener — where the notice simply goes out without buttons.
 */
let sharedAmazonLabelMenu: AmazonLabelMenu | null = null;

/** Same split, same reason: the LISTENER owns taps, the SYNC sends the notice
 *  the button rides on, and only the instance that minted a token can resolve
 *  it. See `transfer-learning.ts`. */
let sharedTransferLearning: TransferLearning | null = null;

/** The Amazon items menu: one instance for the same reason as `sharedAmazonLabelMenu` (a tap's token resolves only in
 *  the instance that minted it). Null without a listener, where the notice goes out without buttons. */
let sharedAmazonItemsMenu: AmazonItemsMenu | null = null;

/** Tells the person which Amazon charges were filed from item names; never throws. */
async function sendAmazonItemsNotice(wfClient: WealthfolioClient, filed: readonly AmazonItemsCharge[], menu?: AmazonItemsMenu): Promise<void> {
  try {
    const tg = await readTelegramTarget(wfClient);
    if (!tg) return;
    const text = menu ? null : amazonItemsNoticeText(filed);
    const view = menu ? menu.notice(filed) : text ? { text } : null;
    if (!view) return;
    const result = await sendTelegramMessage(tg.botToken, tg.chatId, view.text, undefined, view.keyboard);
    if (!result.ok) log(`Amazon items notice was not delivered: ${result.description}`);
  } catch (err) {
    log(`Amazon items notice error: ${formatError(err)}`);
  }
}

async function sendAmazonNewLabelNotice(
  wfClient: WealthfolioClient,
  labels: AmazonIngestResult['newLabels'],
  /** Supplies the "Change: <label>" buttons. Optional so the many callers in
   *  tests — and any path with no menu wired up — still send the notice; it
   *  simply arrives without buttons, exactly as it did before. */
  menu?: AmazonLabelMenu,
): Promise<void> {
  try {
    const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
    const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
    if (!tg?.botToken || !tg?.chatId) return;
    const lines = labels.map((l) =>
      l.matched
        ? `• ${escapeMarkdown(l.label)} → ${escapeMarkdown(l.category)}`
        : `• ${escapeMarkdown(l.label)} → ${escapeMarkdown(l.category)} (no rule yet)`,
    );
    const unmatched = labels.filter((l) => !l.matched).length;
    const message = [
      `*New Amazon categor${labels.length === 1 ? 'y' : 'ies'}*`,
      '',
      ...lines,
      ...(unmatched
        ? ['', escapeMarkdown('Anything marked "no rule yet" landed in the default category. Add a rule for it on the Sync page.')]
        : []),
    ].join('\n');
    await sendTelegramMessage(
      tg.botToken, tg.chatId, message, undefined,
      // One button per label, so a wrong guess is fixable from the chat rather
      // than only in the app — which is the trip this notice exists to save.
      menu?.keyboardFor(labels.map((l) => l.label)),
    );
  } catch (err) {
    log(`Amazon label notice error: ${formatError(err)}`);
  }
}

/** Secret holding the SimpleFin account ids the new-account notice has already
 *  announced. Its own key, not part of `unmapped_accounts`: that one is
 *  overwritten wholesale by every sync (it describes the CURRENT run), while
 *  this has to survive them to keep the notice once-only. */
const ANNOUNCED_UNMAPPED_SECRET_KEY = 'announced_unmapped_accounts';

/**
 * Announces SimpleFin accounts that nothing is mapped to — once each, ever.
 *
 * Without this, linking a bank at SimpleFin produces silence: the sync
 * "succeeds", imports nothing from the new account, and the only hint is an
 * account that never appears in Wealthfolio (Robinhood Gold, 2026-08-13, found
 * by accident days later).
 *
 * Once-only per account id, following the drift-alert pattern: announce, then
 * record the id — and ONLY on a confirmed delivery, since `sendTelegramMessage`
 * reports an API-level failure by resolving `{ ok: false }` rather than
 * throwing. Recording an unconfirmed send would silence the account forever on
 * the strength of a message that never arrived.
 *
 * Ids are pruned to those still unmapped, so mapping an account and later
 * unmapping it announces again — a deliberate re-notification, not a leak.
 *
 * Never throws: this runs after a sync that has already succeeded, and a
 * notice failure must not turn a good sync into a failed one.
 */
export async function sendUnmappedAccountsNotice(
  wfClient: WealthfolioClient,
  unmapped: SyncResult['unmappedAccounts'],
): Promise<void> {
  try {
    // `null` = this run never read the feed (interval skip, missing config).
    // It proves nothing about what is mapped, so it must not touch the ledger:
    // clearing here would re-announce every account after each restart that
    // lands inside the sync interval.
    if (unmapped === null) return;

    const raw = await wfClient
      .getAddonSecret('simplefin-sync', ANNOUNCED_UNMAPPED_SECRET_KEY)
      .catch(() => null);
    const parsedLedger = parseSecretJson<unknown>(raw, ANNOUNCED_UNMAPPED_SECRET_KEY);
    // Array-guarded like the addon's own reader: a secret that parses to a
    // non-iterable would otherwise throw into the outer catch and leave this
    // notice permanently dead behind a single log line.
    const announced = new Set(
      Array.isArray(parsedLedger) ? (parsedLedger as string[]) : [],
    );

    /** The ledger reduced to accounts that are STILL unmapped. Computed — and
     *  written — regardless of whether anything is announced below, so a
     *  mapped account really does drop out of it. Doing this only on the send
     *  path meant an id stayed recorded forever whenever some OTHER account
     *  kept the list non-empty, silently suppressing its re-announcement. */
    const stillUnmapped = unmapped.map((a) => a.sfinAccountId);
    const pruned = stillUnmapped.filter((id) => announced.has(id));
    const persistLedger = async (ids: string[]) => {
      const next = JSON.stringify(ids);
      if (next === JSON.stringify([...announced])) return; // no write when unchanged
      await wfClient
        .setAddonSecret('simplefin-sync', ANNOUNCED_UNMAPPED_SECRET_KEY, next)
        .catch(() => {});
    };

    const fresh = unmapped.filter((a) => !announced.has(a.sfinAccountId));
    if (fresh.length === 0) {
      await persistLedger(pruned);
      return;
    }

    const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
    const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
    if (!tg?.botToken || !tg?.chatId || tg.enabled === false) {
      // Telegram deliberately off or unconfigured. The addon's own banner still
      // reports it, so this is not a failure — but the ids stay UNannounced, so
      // configuring Telegram later still gets the notice. The prune still runs:
      // dropping a now-mapped account from the ledger is bookkeeping, not an
      // announcement, and it must not depend on Telegram being on.
      await persistLedger(pruned);
      log(`${fresh.length} unmapped SimpleFin account(s) found; Telegram not configured, so no notice was sent.`);
      return;
    }
    if (dailyReportWillCarry(tg)) {
      // The daily report names it on its problem line. Left UNannounced, so
      // turning the report off later still sends the notice.
      await persistLedger(pruned);
      return;
    }

    const lines = fresh.map((a) =>
      `• ${escapeMarkdown(a.accountName)}${a.orgName ? ` (${escapeMarkdown(a.orgName)})` : ''}`,
    );
    const message = [
      `*New SimpleFin account${fresh.length === 1 ? '' : 's'} — not syncing yet*`,
      '',
      ...lines,
      '',
      escapeMarkdown(
        fresh.length === 1
          ? 'Nothing from it is being imported until it is mapped to a Wealthfolio account. Map it under Settings → Accounts in the SimpleFin Sync addon.'
          : 'Nothing from them is being imported until they are mapped to Wealthfolio accounts. Map them under Settings → Accounts in the SimpleFin Sync addon.',
      ),
    ].join('\n');

    const result = await sendTelegramMessage(tg.botToken, tg.chatId, message);
    if (!result.ok) {
      // Ledger untouched on an unconfirmed send, so the next sync retries. (The
      // prune is skipped too: it is not worth a second write on a path that has
      // already failed, and the next run performs it either way.)
      log(`Unmapped-account notice failed to send, will retry next sync: ${result.description}`);
      return;
    }
    // Everything currently unmapped is now announced — which is also the prune,
    // since anything no longer unmapped is absent from this list. Bounded by the
    // number of accounts at the bridge, not by how many have ever appeared.
    await persistLedger(stillUnmapped);
    log(`Announced ${fresh.length} unmapped SimpleFin account(s).`);
  } catch (err) {
    log(`Unmapped-account notice error: ${formatError(err)}`);
  }
}

/**
 * One companion sync run.
 *
 * `opts.force` overrides the `MIN_SYNC_INTERVAL_HOURS` guard below. Absent — the
 * cron tick, the startup sync — the guard applies exactly as it always has; a
 * user who explicitly ASKED for a sync (`/sync`) passes `{ force: true, manual: true }`,
 * because the interval guard exists to stop a schedule from hammering SimpleFin,
 * not to refuse a person. `manual` also tells the SimpleFin budget a person is
 * waiting (5 minutes between downloads, check-only inside them, the full 20); a
 * cron or startup run is scheduled (an hour since the last request, 16 a day).
 * The add-on's Sync button passes `manual` the same way; since 1.64 there is no
 * "Sync anyway" (src/pages/SyncPage.tsx).
 *
 * Every run, thrown or returned, is recorded for the status page (#51). The
 * record wraps the WHOLE run because a failed Wealthfolio login throws before
 * `sync_health` can be written, and that is the failure a headless install
 * most needs to see.
 */
export async function runCompanionSync(opts: { force?: boolean; manual?: boolean } = {}): Promise<SyncResult> {
  const run = syncStatus.begin();
  try {
    const result = await runCompanionSyncOnce(opts);
    run.finish(outcomeOf(result, notConfiguredResults.has(result)), result);
    return result;
  } catch (err) {
    run.fail(formatError(err));
    throw err;
  }
}

/** The values the status page must never show, whatever an error says (#51). */
function statusSecrets(): string[] {
  const values = [process.env.WEALTHFOLIO_API_KEY ?? ''];
  try {
    const password = resolvePassword();
    values.push(password, encodeURIComponent(password));
  } catch {
    // An unreadable password file: nothing to blank out.
  }
  return values.filter((v) => v.length >= 4);
}

/** The status page's record of this process's runs (#51). */
export const syncStatus = createSyncStatus(undefined, statusSecrets);

/** The companion's own "no access URL" return, which says nothing in `errors`
 *  (its callers log and reply from that list), told apart for the status page. */
const notConfiguredResults = new WeakSet<SyncResult>();

async function runCompanionSyncOnce(opts: { force?: boolean; manual?: boolean }): Promise<SyncResult> {
  // The checks compare the report's figure only from a cube THIS run published (M-2).
  const runStartedAt = new Date();
  const apiUrl = process.env.WEALTHFOLIO_API_URL ?? '';
  if (!apiUrl) throw new Error('Missing WEALTHFOLIO_API_URL');

  const wfClient = createWealthfolioClient(apiUrl);
  const apiKey = process.env.WEALTHFOLIO_API_KEY;
  log(`Connecting to Wealthfolio at ${apiUrl}...`);
  if (apiKey) {
    (wfClient as unknown as { token: string }).token = apiKey;
    debug('Using WEALTHFOLIO_API_KEY for authentication');
  } else {
    const password = resolvePassword();
    if (password) {
      log('Authenticating with Wealthfolio...');
      let attempts = 0;
      while (true) {
        try {
          await wfClient.login(password);
          log('Authenticated successfully.');
          break;
        } catch (err) {
          attempts++;
          if (attempts >= 5) throw err;
          log(`Wealthfolio starting up — retrying connection in 3s (${attempts}/5)...`);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
  }

  // #50: open and check the profile first, so the database path read just below
  // is the file the check proved, not a guess made before the profile existed.
  if (profileIdFromEnv(process.env)) await wfClient.ensureProfile();
  const store = new RestSyncStore(wfClient);
  // The database path enables the ledger-balance fallback, which is what lets a
  // credit card get a starting balance at all (Wealthfolio values cash only).
  // The version decides a card's bookkeeping shape (TRANSFER_OUT from 3.10).
  const { host, wealthfolioVersion } = await syncHostFor(wfClient, wealthfolioDbPath(), log);

  try {
    log('Reading SimpleFin credentials from Wealthfolio addon secrets...');
    const accessUrl = await store.getAccessUrl();
    if (!accessUrl) {
      log('No SimpleFin access URL found in Wealthfolio addon secrets. Please configure the SimpleFin Sync addon in Wealthfolio first.');
      const empty: SyncResult = {
        imported: 0, skipped: 0, errors: [], stuckTransferAlerts: [],
        holdingsSnapshots: { imported: 0, skipped: 0, unresolvedSymbols: [] },
        importedTransactions: [], largeTransactionAlerts: [], balanceDriftAlerts: [],
        // `null`, not `[]`: nothing was read, so this says nothing about what
        // is mapped — and `[]` here would clear the notice ledger.
        prunedDuplicates: [], unmappedAccounts: null, refusedCreates: [],
      };
      // Not-yet-configured is treated as healthy, not a failure: it's the
      // expected state before the user sets up SimpleFin, and would
      // otherwise spam a "sync is broken" alert on every fresh install.
      // Caveat: this can't distinguish "never configured" from "the access
      // URL secret was cleared after previously working" — either way health
      // reports OK and the failure-streak clock never starts. Judged an
      // acceptable blind spot since nothing in this codebase clears that
      // secret except the addon's own setup flow.
      await updateSyncHealth(wfClient, null);
      notConfiguredResults.add(empty);
      return empty;
    }

    const minIntervalHours = parseFloat(process.env.MIN_SYNC_INTERVAL_HOURS ?? '1');
    // Env-derived unless the caller asked for a forced run — see the doc comment.
    const force = opts.force ?? minIntervalHours <= 0;

    // Amazon mail is read here rather than on a cron of its own. The ledger is
    // only ever READ during a sync, so polling more often buys nothing but
    // another moving part — and Amazon's order emails arrive a day or two ahead
    // of the charge anyway. Doing it immediately before the sync also makes the
    // ordering guaranteed instead of a race between two schedules.
    const amazonNewLabels = await pollAmazonMail(store, wfClient);

    // 1.64 (A4): the transfer names both writers' syncs read, learned from the
    // database before this run types anything. The startup sync reaches here
    // too, interval-skipped or not, so this is also the "once at startup".
    await publishTransferNames({
      readLedger: () => getNativeAuditLedger(wealthfolioDbPath()),
      readMapping: () => store.getAccountMapping(),
      readOverrides: async () => {
        const loaded = await loadSyncOverrides((k) => wfClient.getAddonSecret('simplefin-sync', k));
        return loaded.unreadable ? null : loaded.overrides;
      },
      write: (raw) => wfClient.setAddonSecret('simplefin-sync', TRANSFER_NAMES_SECRET_KEY, raw),
      log,
      now: new Date(),
    }).catch((e) => log(`Transfer names skipped: ${formatError(e)}`));

    log(`Fetching SimpleFin transactions from ${maskUrl(accessUrl)}...`);
    // One run id for the sync and the filings after it, so the change log
    // groups them as one run.
    const changeLog = companionChangeSink(wfClient);
    // `/sync` is a person, so no one-hour wall; the SimpleFin budget applies (1.64, C6).
    // Dividends on their security only once the installed add-on books them the same way.
    const dividendSecurities = addonUnderstandsDividends(readInstalledAddonVersion(wealthfolioDbPath()));
    const result = await runSyncCore(host, store, { force, changeLog, dividendSecurities, ...(opts.manual ? { manual: true } : {}) });

    for (const err of result.errors) {
      log(`Sync note: ${err}`);
    }
    // A status line, never an alert: the budget stopping a download is not a failure.
    if (result.download) log(`Sync: ${result.download.line}`);
    log(`Done: ${result.imported} imported, ${result.skipped} skipped`);

    // 1.62 (W2): once, move the rows Wealthfolio stored at 00:00 UTC to noon
    // on the same date, so its Spending page counts them on the bank's day.
    // Before the filings and the cube, which read the dates. Best-effort: a
    // failure costs the repair this run, never the sync; the next sync
    // carries on from where it stopped.
    await runDateRepair(dateRepairDeps(wfClient, store, changeLog.run), new Date())
      .catch((e) => log(`Date repair skipped: ${formatError(e)}`));

    // Record which companion build produced this run, so the Sync page can show
    // it. Best-effort: a failure here must never affect the sync.
    await wfClient
      .setAddonSecret('simplefin-sync', COMPANION_VERSION_SECRET_KEY, SIMPLEFIN_SYNC_VERSION)
      .catch(() => {});
    // And which addon zip is INSTALLED, read off disk: a browser tab cannot see
    // the manifest, and needs it to tell "reload me" from "upload the new zip".
    const installedAddon = readInstalledAddonVersion(wealthfolioDbPath());
    if (installedAddon) {
      await wfClient
        .setAddonSecret('simplefin-sync', INSTALLED_ADDON_VERSION_SECRET_KEY, installedAddon)
        .catch(() => {});
    }

    // Every sync, not just report runs: the addon's category selector is
    // unusable without this, and a sync happens far more often than a report.
    await publishCategoryCatalog(wfClient, currentYearMonth(new Date()));

    // Guarded inside publishUncategorizedStatusForDbPath on the path existing:
    // with no database there is no count, and publishing 0 would claim "nothing
    // needs a category", which is false rather than unknown.
    //
    // Same `|| '/mnt/wealthfolio.db'` default as every other db reader in this
    // file, not a bare `?? ''`. `''` never exists, so an install that mounted the
    // database but did not set the variable — which the compose snippets have not
    // always asked for — published nothing at all and the "Needs a category" tile
    // simply never appeared, with no error to explain why. The default is safe
    // precisely because of the guard: a wrong path publishes nothing, exactly as
    // an empty one did, rather than a confident zero.
    // BEFORE publishing the uncategorized status, so the count the addon shows
    // and the notice's sweep both reflect what was just filed rather than
    // listing rows that now have a category.
    // What Undo told the after-sync filers not to do again — read once, after
    // the sync. Unreadable is empty: the filers then behave as they always did.
    const overrides = await syncOverridesOrEmpty((k) => wfClient.getAddonSecret('simplefin-sync', k));
    await fileAmazonLabelledCharges(wfClient, changeLog.run, overrides);
    await fileAmazonItemsCharges(wfClient, changeLog.run, overrides);
    await fileFeeReversalRefunds(wfClient, changeLog.run, overrides);

    // Once, on Wealthfolio 3.10+: the card bookkeeping rows written as
    // WITHDRAWALs become TRANSFER_OUTs, which its Spending page ignores — before
    // the filing below, which then has none of them left to file. Best-effort;
    // an interrupted run carries on at the next sync.
    const rewriteChanges: ChangeDraft[] = [];
    await rewriteCardBookkeeping({
      dbPath: wealthfolioDbPath(),
      wealthfolioVersion,
      marker: {
        get: () => wfClient.getAddonSecret('simplefin-sync', CARD_REWRITE_SECRET_KEY),
        set: (value) => wfClient.setAddonSecret('simplefin-sync', CARD_REWRITE_SECRET_KEY, value),
      },
      saveMany: (req) => host.saveMany(req),
      // Re-read each batch by id right before it is written (the database read is older).
      searchByIds: async (ids) => (await wfClient.searchActivities({ page: 0, pageSize: Math.max(ids.length, 1), activityIdFilter: ids }))
        .map((a) => ({ id: a.id, accountId: a.accountId, activityType: a.activityType, date: a.date, comment: a.comment ?? null, sourceGroupId: a.sourceGroupId ?? null })),
      installedAddonVersion: () => readInstalledAddonVersion(wealthfolioDbPath()),
      noOpeningFile: (sfinId) => hasAccountOverride(overrides, sfinId, 'noOpeningFile'),
      // The bookkeeping pass's own category, by the id it remembers: a renamed
      // "Sync bookkeeping" is still the sync's filing, not the person's.
      rememberedBookkeepingCategory: async () => {
        const state = parseFiledState(await wfClient.getAddonSecret('simplefin-sync', BOOKKEEPING_FILED_SECRET_KEY));
        return state === 'corrupt' ? null : state.categoryId;
      },
      record: (draft) => rewriteChanges.push(draft),
      log,
      now: new Date(),
    }).catch((e) => log(`Card bookkeeping rewrite skipped: ${formatError(e)}`));
    await recordCompanionChanges(wfClient, rewriteChanges, changeLog.run).catch((e) => log(`Change log skipped: ${formatError(e)}`));

    // A card's opening DEBT has to be a WITHDRAWAL on Wealthfolio 3.8 and 3.9,
    // which their Spending page reads as a purchase; filed under an excluded
    // category it counts nowhere. Best-effort, like the Amazon filing above.
    const openingChanges: ChangeDraft[] = [];
    await fileCardOpeningDebts({
      dbPath: wealthfolioDbPath(),
      createCategory: (name) => wfClient.createSpendingCategory(name),
      setExcluded: (ids) => wfClient.setExcludedSpendingCategories(ids),
      appVersion: () => wfClient.getAppVersion(),
      readExcluded: () => wfClient.getExcludedSpendingCategories(),
      assign: (activityId, categoryId) => wfClient.assignActivityCategory(activityId, SPENDING_TAXONOMY_ID, categoryId),
      log,
      record: (draft) => openingChanges.push(draft),
      noOpeningFile: (sfinId) => hasAccountOverride(overrides, sfinId, 'noOpeningFile'),
    }).catch((e) => log(`Card opening balance filing skipped: ${formatError(e)}`));
    // After the catch: a filing that stopped half-way still logs what landed.
    await recordCompanionChanges(wfClient, openingChanges, changeLog.run).catch((e) => log(`Change log skipped: ${formatError(e)}`));

    // 1.62 (W3): the sync's own bookkeeping rows — transfers in transit,
    // corrections, starting balances — filed under "Sync bookkeeping", which
    // Wealthfolio leaves out of spending (3.9+; nothing on 3.8), and taken
    // back out once they are no longer bookkeeping. After the opening-debt
    // filing, whose rows it then leaves alone; before the cube and the
    // checks, which read the filings. Best-effort, like the filings above.
    const bookkeepingChanges: ChangeDraft[] = [];
    await fileSyncBookkeeping({
      dbPath: wealthfolioDbPath(),
      createCategory: (name, description) => wfClient.createSpendingCategory(name, description),
      setExcluded: (ids) => wfClient.setExcludedSpendingCategories(ids),
      assign: (activityId, categoryId) => wfClient.assignActivityCategory(activityId, SPENDING_TAXONOMY_ID, categoryId),
      unassign: (activityId) => wfClient.unassignActivityCategory(activityId, SPENDING_TAXONOMY_ID),
      appVersion: () => wfClient.getAppVersion(),
      readExcluded: () => wfClient.getExcludedSpendingCategories(),
      loadFiled: async () => parseFiledState(await wfClient.getAddonSecret('simplefin-sync', BOOKKEEPING_FILED_SECRET_KEY)),
      saveFiled: (state) => wfClient.setAddonSecret('simplefin-sync', BOOKKEEPING_FILED_SECRET_KEY, JSON.stringify(state)),
      noOpeningFile: (sfinId) => hasAccountOverride(overrides, sfinId, 'noOpeningFile'),
      record: (draft) => bookkeepingChanges.push(draft),
      log,
    }).catch((e) => log(`Bookkeeping filing skipped: ${formatError(e)}`));
    await recordCompanionChanges(wfClient, bookkeepingChanges, changeLog.run).catch((e) => log(`Change log skipped: ${formatError(e)}`));

    await publishUncategorizedStatusForDbPath(
      wealthfolioDbPath(),
      (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
      (dbPath, start, end) => getNativeUncategorizedSpending(dbPath, start, end),
      async () => parseSecretJson<DismissalLedger>(
        await wfClient.getAddonSecret('simplefin-sync', 'uncategorized_dismissals'),
        'uncategorized_dismissals',
      ) ?? {},
      new Date(),
      // Each row's guessed category (3): how you filed the same merchant before.
      getNativePastFilings,
    );

    // The Overview tile's copy of the semester pool. Republished every sync,
    // like the uncategorized status above and guarded the same way — a broken
    // publish costs a stale tile, never the sync. An empty string (no pool, or
    // a cleared one) takes the tile down; skipped entirely when the database
    // is unreadable, because a status computed from zero visible spending
    // would claim a full pool rather than admit it could not look.
    try {
      const poolDbPath = wealthfolioDbPath();
      if (poolDbPath && existsSync(poolDbPath)) {
        const poolStatus = await readPoolStatus(poolReportDeps(wfClient, poolDbPath), new Date());
        await wfClient.setAddonSecret(
          'simplefin-sync', POOL_STATUS_SECRET_KEY, poolStatus ? JSON.stringify(poolStatus) : '',
        );
      }
    } catch (e) {
      log(`Pool status publish failed (tile may be stale): ${formatError(e)}`);
    }

    // The Budget tab's data: the whole report cube, republished every sync
    // beside the pool status and guarded identically — a failed build costs a
    // stale tab, never the sync. Skipped without a readable database, because
    // a cube of zeros would claim months of nothing rather than admit it
    // could not look.
    try {
      const cubeDbPath = wealthfolioDbPath();
      if (cubeDbPath && existsSync(cubeDbPath)) {
        const cube = await buildReportCube(cubeBuildDeps(wfClient, cubeDbPath), new Date());
        await wfClient.setAddonSecret('simplefin-sync', REPORT_CUBE_SECRET_KEY, JSON.stringify(cube));
      }
    } catch (e) {
      log(`Report cube publish failed (the addon's budget reports may be stale): ${formatError(e)}`);
    }

    const undeliveredOutTxIds: string[] = [];
    for (const alert of result.stuckTransferAlerts) {
      const delivered = await sendStuckTransferAlert(wfClient, alert);
      if (!delivered) undeliveredOutTxIds.push(alert.outTxId);
    }
    await rollBackUndeliveredStuckTransferAlerts(store, undeliveredOutTxIds);

    await deliverLargeTransactionAlerts(wfClient, result.largeTransactionAlerts);

    if (amazonNewLabels.length > 0) {
      await sendAmazonNewLabelNotice(wfClient, amazonNewLabels, sharedAmazonLabelMenu ?? undefined);
    }

    const undeliveredDrift: Array<{ sfinAccountId: string; phase: 'young' | 'aged' }> = [];
    for (const alert of result.balanceDriftAlerts) {
      const delivered = await sendBalanceDriftAlert(wfClient, alert);
      if (!delivered) undeliveredDrift.push({ sfinAccountId: alert.sfinAccountId, phase: alert.phase });
    }
    await rollBackUndeliveredDriftAlerts(store, undeliveredDrift);

    await deliverDuplicatePruneNotice(wfClient, result.prunedDuplicates);

    // Transactions the bank reported that Wealthfolio refused as duplicates.
    // Announced rather than logged at debug, because one of these was a real
    // $1,300 withdrawal that went unnoticed for six weeks.
    if (result.refusedCreates.length > 0) {
      log(`${result.refusedCreates.length} transaction(s) refused as duplicates by Wealthfolio.`);
      try {
        const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null);
        const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
        if (tg?.botToken && tg?.chatId && tg.enabled !== false) {
          // Once per refusal: a refused row is never stored, so every later
          // sync is refused again — and used to say so again, every six hours.
          const announced = parseAnnouncedRefusals(
            await wfClient.getAddonSecret('simplefin-sync', REFUSED_ALERTED_SECRET_KEY).catch(() => null),
          );
          const fresh = unannouncedRefusals(result.refusedCreates, announced);
          if (fresh.length > 0) {
            const sent = await sendTelegramMessage(tg.botToken, tg.chatId, formatRefusedCreatesAlert(fresh));
            // Recorded only once it actually went out: an undelivered alert
            // about possibly-missing money must get another chance.
            if (sent.ok) {
              await wfClient.setAddonSecret(
                'simplefin-sync', REFUSED_ALERTED_SECRET_KEY,
                JSON.stringify(withAnnouncedRefusals(announced, fresh, new Date())),
              ).catch(() => {});
            }
          }
        }
      } catch (err) {
        log(`Refused-create notice error: ${formatError(err)}`);
      }
    }

    // Announced once per account id, and OUTSIDE the telegram_config block
    // below: this function does its own config check, because it must not
    // record an account as announced when Telegram is switched off.
    await sendUnmappedAccountsNotice(wfClient, result.unmappedAccounts);

    // Announced once per problem key, and the "updating again" notice goes
    // only for a key announced earlier. A run that read no record passes
    // undefined and touches nothing. A run that did not download (too soon,
    // budget-limited, not configured) reads the add-on's record instead, so
    // the notice is not late when the add-on does most of the downloading.
    const shownProblems = await problemsForNotices(
      { downloaded: outcomeOf(result, notConfiguredResults.has(result)) === 'synced', connectionProblems: result.connectionProblems },
      () => wfClient.getAddonSecret('simplefin-sync', SIMPLEFIN_PROBLEMS_SECRET_KEY),
      new Date(),
    );
    await sendConnectionProblemNotices({
      getSecret: (key) => wfClient.getAddonSecret('simplefin-sync', key),
      setSecret: (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
      telegram: async () => {
        const tg = parseSecretJson<any>(await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null), 'telegram_config');
        return tg?.botToken && tg?.chatId && tg.enabled !== false
          ? { send: (text: string) => sendTelegramMessage(tg.botToken, tg.chatId, text) }
          : null;
      },
      log,
    }, shownProblems);

    try {
      const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config');
      const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
      if (tg && tg.botToken && tg.chatId && tg.enabled !== false) {
        log(`Telegram notifications active (chat: ${tg.chatId}).`);
        if (result.imported > 0) {
          const announced = importNoticeRows(result.importedTransactions, tg);
          // Only the filter can silence the notice: a run whose list was empty
          // to begin with is sent exactly as before.
          const onlyTrades = announced.length === 0 && result.importedTransactions.length > 0;
          if (tg.notifyOnImport !== false && onlyTrades) {
            log(`Import notice skipped: all ${result.importedTransactions.length} imported transaction(s) were buys or sells, which the notice leaves out.`);
          } else if (tg.notifyOnImport !== false) {
            try {
              await sendImportNotice(
                wfClient,
                tg,
                { ...result, imported: result.imported - (result.importedTransactions.length - announced.length), importedTransactions: announced },
                sharedTransferLearning ?? undefined,
                changeLog.run,
              );
            } catch (err) {
              // `log`, not `debug`: the sync has already succeeded and these rows
              // are already sitting in Wealthfolio, so a thrown notice means the
              // user sees new transactions with no message and no explanation —
              // exactly the report that prompted this line. It must never
              // rethrow: a notice failure is not a sync failure, and the import
              // it would be undoing already happened.
              log(`Import notice failed: ${result.imported} imported transaction(s) were not announced (${formatError(err)}).`);
            }
          } else {
            log(`Import notice skipped: notifyOnImport is off, so ${result.imported} imported transaction(s) were not announced.`);
          }
        }
      } else if (result.imported > 0) {
        // Two distinct cases, not one: `enabled: false` is a deliberate choice —
        // the config exists and is fine — while anything else here (no secret,
        // or a secret missing botToken/chatId) is genuinely unset. Telling an
        // operator to go check "not configured" when they switched it off
        // themselves sends them looking in the wrong place.
        if (tg && tg.enabled === false) {
          log(`Telegram disabled: ${result.imported} imported transaction(s) were not announced.`);
        } else {
          log(`Telegram not configured: ${result.imported} imported transaction(s) were not announced.`);
        }
      }
    } catch (err) {
      debug(`Telegram check note: ${formatError(err)}`);
    }

    // Home Assistant: this run's alerts, queued independently of Telegram and
    // sent straight away (the 5-minute drain also sends what the add-on queues).
    // Never throws: a notification problem is not a sync failure. Not awaited:
    // a slow Home Assistant must not hold the sync (and its lock) open.
    void queueSyncAlertsForHomeAssistant(haIoFor(wfClient), result)
      .then(() => drainHomeAssistant(haIoFor(wfClient)))
      .catch((err) => { if (haKnownSetUp()) log(`Home Assistant delivery failed, will retry: ${formatError(err)}`); });

    // 2c: the checks behind the app's Checks card, its account chips and the
    // Budget tab's "different from Wealthfolio" link — after the cube, whose
    // figure they compare, and LAST, after every alert and notice above: its
    // Wealthfolio REST reads have no timeout, and a slow one must never hold
    // an alert back. Best-effort like the cube: a failed run, an over-budget
    // rejection or a failed write keeps the previous snapshot and never
    // touches this sync's result.
    try {
      await publishAuditSnapshot(wfClient, wealthfolioDbPath(), new Date(), undefined, runStartedAt);
    } catch (e) {
      log(`Audit snapshot publish failed (the app's checks may be stale): ${formatError(e)}`);
    }

    // Project 5: the 30-day cash forecast behind Home's tile, the weekly
    // line, /forecast and the daily warning — after the cube it reads, and
    // last like the checks (its REST read has no timeout either). Best-effort:
    // a failed run or write keeps the previous forecast and never touches
    // this sync's result.
    try {
      await publishCashForecast(wfClient, wealthfolioDbPath(), new Date());
    } catch (e) {
      log(`Cash forecast publish failed (the app's forecast may be stale): ${formatError(e)}`);
    }

    // The Reports tab's live editions, from the ledger this sync just updated.
    // AFTER the cube and the forecast they read (the daily warning and the
    // weekly line read the published forecast; the monthly review reads the
    // cube), so the live editions agree with Home's tile instead of lagging a
    // sync behind it. Its own guard: a failure here never changes the sync.
    try {
      await publishLiveReports(wfClient);
    } catch (e) {
      log(`Live reports skipped: ${formatError(e)}`);
    }

    await updateSyncHealth(wfClient, null);
    return result;
  } catch (err) {
    await updateSyncHealth(wfClient, err instanceof Error ? err : new Error(String(err)), store.connectionReadAt);
    throw err;
  } finally {
    await checkSyncHealthAlert(wfClient).catch(() => {});
  }
}

/** One search hit as the date repair reads it. A missing `sourceGroupId` stays undefined: unknown counts as linked. */
function repairRow(a: ActivitySearchItem): DateRepairRow {
  return {
    id: String(a.id), accountId: String(a.accountId ?? ''), date: String(a.date ?? ''),
    activityType: String(a.activityType ?? ''), currency: String(a.currency ?? ''),
    comment: a.comment ?? null, sourceGroupId: a.sourceGroupId,
  };
}

/** The date repair's reads and writes over this companion's client and database. */
function dateRepairDeps(wfClient: WealthfolioClient, store: RestSyncStore, run: string): DateRepairDeps {
  return {
    getSecret: (key) => wfClient.getAddonSecret('simplefin-sync', key),
    setSecret: (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
    mappedAccountIds: async () => Object.values((await store.getAccountMapping()) ?? {}),
    installedAddonVersion: () => readInstalledAddonVersion(wealthfolioDbPath()),
    searchPage: async (accountId, page, pageSize) => (await wfClient.searchActivities({ page, pageSize, accountIdFilter: [accountId] })).map(repairRow),
    searchByIds: async (ids) => (await wfClient.searchActivities({ page: 0, pageSize: ids.length, activityIdFilter: ids })).map(repairRow),
    overriddenIds: () => liveOverriddenActivityIds(wealthfolioDbPath()),
    storedTypes: () => liveStoredActivityTypes(wealthfolioDbPath()),
    timeZone: () => liveTimeZone(wealthfolioDbPath()),
    saveUpdates: async (updates) => ({ errors: (await wfClient.saveMany({ updates })).errors ?? [] }),
    record: (draft) => recordCompanionChanges(wfClient, [draft], run),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  };
}

/** The currently in-flight sync, or `null` when none is running. Module-level
 *  so `/sync` (Task 6) and the cron schedule genuinely share one lock instead
 *  of each starting its own overlapping run against the same SimpleFin
 *  session and database. */
let syncInFlight: Promise<SyncResult> | null = null;

/**
 * Starts `runner()` unless a previous call is still in flight, in which case
 * it hands back the SAME promise instead of starting a second run.
 *
 * `runner` defaults to `runCompanionSync`. `/sync` passes
 * `() => runCompanionSync({ force: true, manual: true })` through it — the lock is about how
 * many syncs run at once, not about how any one of them is configured — and
 * tests pass one to control exactly when a run settles (a plain `vi.mock` cannot
 * fake one export of this module from another export of the SAME module).
 *
 * A joined run keeps the settings of whoever STARTED it: a `/sync` that arrives
 * mid-run reports that run's outcome rather than forcing a second one, which is
 * what the design asks for ("Already syncing" and no second run).
 *
 * The slot is cleared in `.finally`, not just on success: a rejected sync
 * that left the slot occupied would wedge `/sync` and the cron schedule
 * behind a permanently "in flight" run until the container restarts.
 */
export function runCompanionSyncExclusive(
  runner: () => Promise<SyncResult> = runCompanionSync,
): { started: boolean; result: Promise<SyncResult> } {
  if (syncInFlight) {
    return { started: false, result: syncInFlight };
  }
  const result = (async () => {
    // A Telegram fix that is already running finishes first: Link deletes
    // before it re-creates, and a Remove landing between the sync's skip-list
    // read and its row read would be re-imported by that very sync. Fixes are
    // refused from here on (`syncInFlight` is set below, synchronously), so
    // the wait ends. With none running, the runner starts at once.
    while (fixesInFlight.size > 0) await Promise.allSettled([...fixesInFlight]);
    return runner();
  })().finally(() => {
    syncInFlight = null;
  });
  syncInFlight = result;
  return { started: true, result };
}

/** Telegram's fixes running now: Link, Remove for good, and the change log's
 *  Undo/Redo of a removal. A sync waits for them (`runCompanionSyncExclusive`). */
const fixesInFlight = new Set<Promise<unknown>>();

/** A Telegram fix refused because the companion's own sync is running. */
export const FIX_SYNC_RUNNING = 'A sync is running — try again when it finishes.';

/**
 * Runs one Telegram fix (Link, Remove for good, an Undo/Redo of a removal)
 * unless the companion's sync is running, in which case it answers
 * `refused()` and writes nothing — a person is watching the button, so it
 * never waits. A sync that starts while the fix runs waits for it.
 *
 * The add-on's write lock (src/utils/write-lock.ts) is a different process:
 * neither covers the other host.
 */
export async function runCompanionFixExclusive<T>(fix: () => Promise<T>, refused: () => T): Promise<T> {
  if (syncInFlight) return refused();
  const running = fix();
  fixesInFlight.add(running);
  try {
    return await running;
  } finally {
    fixesInFlight.delete(running);
  }
}

/**
 * 1.65 C: the findings menu's "Not a transfer" write. Holds the companion's fix
 * lock like Link and Remove: while a companion sync runs it writes nothing and
 * answers `{ refused }`. May throw an unreadable-overrides error.
 */
export function markNotTransferExclusive(
  wfClient: Pick<WealthfolioClient, 'getAddonSecret' | 'setAddonSecret'>,
  fix: { txKey: string; label: string },
  now: Date,
): Promise<void | { refused: string }> {
  return runCompanionFixExclusive(
    async (): Promise<void | { refused: string }> => {
      await editSyncOverrides(
        (k) => wfClient.getAddonSecret('simplefin-sync', k),
        (k, v) => wfClient.setAddonSecret('simplefin-sync', k, v),
        notTransferEdit(fix.txKey, fix.label, now),
        now,
      );
    },
    () => ({ refused: FIX_SYNC_RUNNING }),
  );
}

function unionCategoryNames(spentMap: Record<string, number>, budgetMap: Record<string, number>): string[] {
  return Array.from(new Set([...Object.keys(spentMap), ...Object.keys(budgetMap)])).sort();
}

function filterCategories(names: string[], selection: string[] | 'all' | undefined): string[] {
  if (!selection || selection === 'all') return names;
  const allowed = new Set(selection);
  return names.filter((n) => allowed.has(n));
}

function lastDayOfMonth(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
}

/** Days remaining in the month COUNTING TODAY — 1 on the last day, because
 *  today is still a day money can be spent. The digest divides by this kind of
 *  inclusive horizon directly, so an off-by-one here silently mis-sizes every
 *  figure in the message. */
function daysLeftInMonthInclusive(now: Date): number {
  return Math.max(1, lastDayOfMonth(now) - now.getDate() + 1);
}

/**
 * The most recent Monday on or before `now` — the calendar week, with no month
 * boundary applied.
 *
 * Split out of `weekStartDate` so the two consumers can differ on the clamp
 * without either recomputing "which Monday": the daily digest needs the clamped
 * start (a budget cannot be spent before its month), the weekly report's
 * biggest-spends window needs the true week (see `sendWeeklyTelegramReport`).
 */
export function mondayOnOrBefore(now: Date): Date {
  const backToMonday = (now.getDay() + 6) % 7; // Monday -> 0, Sunday -> 6
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - backToMonday);
}

/**
 * The start of the week the weekly envelope is measured from: the most recent
 * Monday on or before today, clamped to the 1st of the month.
 *
 * The clamp is not cosmetic. A monthly budget cannot be spent before the month
 * started, so a week reaching back into the previous month would size the
 * envelope over days that no part of this budget covers — in a month starting
 * mid-week, that understates the first week's allowance and makes
 * `monthSpent - weekSpent` meaningless.
 *
 * Exported for tests; the date arithmetic deliberately lives here rather than
 * in `shared/`, which stays a pure string builder fed plain numbers.
 */
export function weekStartDate(now: Date): Date {
  const monday = mondayOnOrBefore(now);
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  return monday.getTime() < firstOfMonth.getTime() ? firstOfMonth : monday;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * The calendar month BEFORE `now`: the `YYYY-MM` key the native readers take,
 * plus its display name.
 *
 * The monthly wrap-up runs on the 1st and describes the month that just ended,
 * so every figure and the header both hang off this one computation. The
 * year rollover is the case worth a helper of its own: on 1 January the answer
 * is December of the PREVIOUS year, and the naive `month - 1` asks for
 * `2027-00`, which matches no `activity_date` and no `period_key`. That failure
 * is silent — the report renders as "nothing to report" — and it happens once a
 * year, so it would be noticed, if at all, long after the data was gone.
 * `new Date(y, m - 1, 1)` normalises `-1` to the previous December for free.
 *
 * Both fields come from the same `Date` deliberately: a header naming a
 * different month from the figures beneath it is the other way this goes wrong.
 * Month names are a literal table rather than `toLocaleString`, so the output
 * cannot shift with the container's locale.
 *
 * The day of `now` is irrelevant — a manual run mid-month still describes the
 * month that ended — which is why the 1st is nowhere in this arithmetic.
 *
 * Exported for tests; like `weekStartDate`, the date arithmetic lives here
 * rather than in `shared/`, which stays a pure string builder fed plain data.
 */
export function previousYearMonth(now: Date): { yearMonth: string; monthName: string } {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return {
    yearMonth: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
    monthName: MONTH_NAMES[d.getMonth()],
  };
}

/** Local-time `YYYY-MM-DD`. Deliberately not `toISOString()`, which converts to
 *  UTC and would shift the date by a day for anyone west of Greenwich —
 *  `activity_date` in wealthfolio.db is a plain local date string. */

const UNCATEGORIZED_SWEEP_DAYS = 30;

/**
 * The txIds the most recent import notice announced, or `null` when this process
 * has not sent one — which is also what it means after a restart, since this is
 * plain module state and dies with the process.
 *
 * It exists so the notice's `Recategorize` button can scope its menu to the rows
 * THAT import brought in. Deliberately not persisted: a button tapped days later
 * would otherwise open a menu about an import nobody remembers, and `null`
 * degrades to the plain recent list (see `openRecategorizeForTxIds`), which is
 * honest and still useful. ONE slot, not a map keyed by message: a second notice
 * replaces the first, so a tap on an older notice opens the newest import's
 * scope — acceptable because both lists are drawn from the same 90-day sweep and
 * the screen says what it is showing, and because the alternative is unbounded
 * per-message state in a daemon that runs for weeks.
 */
let lastImportTxIds: string[] | null = null;

/**
 * `sendImportNotice`'s own recorder for the scope above. A function rather than a
 * bare assignment so a test can put this process into either of its two real
 * states — fresh from a restart (`null`) or holding a notice's rows — without
 * reloading the module.
 */
export function rememberImportScope(txIds: string[] | null): void {
  lastImportTxIds = txIds;
}

/**
 * The per-sync import notice: what this run imported, plus a sweep of EVERY
 * spending row from the last 30 days that still has no category — not just this
 * run's rows. The sweep is what makes the DB snapshot's write lag harmless (an
 * invisible row is caught by the next notice instead of being mislabelled now)
 * and what covers addon-imported transactions, which have no notice of their
 * own. Design: docs/superpowers/specs/2026-07-30-import-notice-and-daily-split-design.md
 */
export async function sendImportNotice(
  wfClient: WealthfolioClient,
  tg: { botToken: string; chatId: string },
  result: Pick<SyncResult, 'imported' | 'importedTransactions'>,
  /** Supplies the "mark one as a transfer" button. Passed in rather than read
   *  from module state so this function's output depends only on its
   *  arguments — reading the shared instance made the notice's keyboard depend
   *  on whether a listener had been built earlier in the process. */
  transfers?: TransferLearning,
  /** 1.61: this sync's change-log run id — the notice's 🔎 Why? lists the
   *  run's imports from the log. Absent: no such button. */
  run?: string,
): Promise<void> {
  // Read the ledger BEFORE the sweep, because it is what filters the notice.
  // Button presses are already in it: the always-on listener
  // (companion/src/telegram-listener.ts) records a tap within about a second, so
  // this path no longer polls Telegram for them — and must not, since Telegram
  // serves `getUpdates` to exactly one reader per bot token.
  const { readLedger, prune, writeLedgerMerged } = dismissalLedgerAccess(wfClient);
  let ledger: DismissalLedger = await readLedger();
  // Unmutated copy of that first read — this is `base` for the merge at write
  // time: what this run's delta (the entries it ages out) is measured against,
  // not what ends up on disk.
  const base: DismissalLedger = { ...ledger };

  // Pruning stays on the sync path. It is not the only place it happens —
  // every ledger WRITE prunes what it persists (see `dismissalLedgerAccess`) —
  // but those are occasional, user-driven events: a ledger nobody touches for
  // months would age out nothing at all without this. The sync is the one clock
  // that ticks regardless, which is why the guaranteed prune lives here.
  const pruned = prune(ledger);
  const prunedAnything = Object.keys(pruned).length !== Object.keys(ledger).length;
  ledger = pruned;
  if (prunedAnything) {
    // Only when this run actually aged something out: a no-op run must not write
    // at all, because a write is a chance to clobber for no gain.
    //
    // The write itself is `dismissalLedgerAccess`'s — it re-reads immediately
    // before writing and replays only this run's delta (`base` → `ledger`) onto
    // what is persisted right now. Both the addon AND the listener write this
    // same secret with no compare-and-swap, so persisting the earlier snapshot
    // would silently erase a dismissal made in between and the row would just
    // reappear as needing a category. That merge exists in exactly one place on
    // purpose; see the doc comment there.
    await writeLedgerMerged(base, ledger);
  }

  // End bound is TOMORROW: activity_date carries a time component, so a
  // same-day row would fall outside a today-exclusive window.
  const dbPath = wealthfolioDbPath();
  const now = Date.now();
  const uncategorized = getNativeUncategorizedSpending(
    dbPath,
    toDateString(new Date(now - UNCATEGORIZED_SWEEP_DAYS * 86400_000)),
    toDateString(new Date(now + 86400_000)),
  ).filter((r) => !(r.activityId in ledger));

  // Which of this run's rows are ALREADY filed, and under what. The mirror image
  // of the sweep above, over the same window, and matched to the notice's rows by
  // the stored note's txId — NEVER by description, which repeats (two $4.23
  // Amazon charges in a week is normal) and would attribute one transaction's
  // category to another.
  //
  // Guarded and best-effort on purpose: this read is a courtesy on top of a
  // message that must arrive. A locked database, a missing mount or a rule that
  // has not fired yet all mean the same thing here — no suffix and no
  // Recategorize button — and none of them may cost the notice itself.
  const filedByTxId = new Map<string, string>();
  try {
    for (const row of getNativeCategorizedSpending(
      dbPath,
      toDateString(new Date(now - UNCATEGORIZED_SWEEP_DAYS * 86400_000)),
      toDateString(new Date(now + 86400_000)),
    )) {
      const txId = txIdFromComment(row.notes);
      if (!txId) continue;
      // The SPENDING assignment when there is one, the first otherwise — the same
      // rule the recategorize menu shows a row's current category by, so the
      // notice and the menu its button opens cannot name different categories for
      // one row. A row can carry an income assignment as well as a spending one.
      const current = row.assignments.find((a) => a.taxonomyId === SPENDING_TAXONOMY_ID)
        ?? row.assignments[0];
      if (current?.categoryName) filedByTxId.set(txId, current.categoryName);
    }
  } catch (err) {
    // `log`, not `debug`: the native reader answers `[]` for a path that is not
    // there, so reaching this catch means a real anomaly (a locked or corrupt
    // database), not the routine case of a companion with no mount. The notice
    // still goes out, so this line is the only trace it would leave.
    log(`Import notice: could not read where this run's rows were filed: ${formatError(err)}`);
  }

  const display = (notes: string) => descriptionFromComment(notes) || notes;
  const text = formatImportNotice(
    result.importedTransactions,
    uncategorized.map((r) => ({
      description: display(r.notes),
      amountCents: r.amountCents,
      date: r.date,
      accountName: r.accountName,
      direction: r.direction,
    })),
    filedByTxId,
    await readGlyphStyle(wfClient),
  );
  // Buttons for exactly the rows the notice SHOWS — a button for a "+N more"
  // row would dismiss something the user never saw.
  const shown = uncategorized.slice(0, IMPORT_NOTICE_UNCATEGORIZED_CAP);
  // The `Recategorize` row rides on a different condition from the dismiss rows:
  // at least one row THIS notice announced is already filed, so there is
  // something for that menu to move. An import whose rows a rule filed
  // completely has nothing to dismiss and is exactly when it is wanted.
  const anyFiled = result.importedTransactions.some((t) => filedByTxId.has(t.txId));
  const keyboard = buildDismissKeyboard(
    shown.map((r) => ({
      activityId: r.activityId,
      description: display(r.notes),
      amountCents: r.amountCents,
    })),
    anyFiled,
  );
  // One entry button, not one per transaction: the notice already carries a
  // dismiss row per uncategorized charge, and the choice belongs inside the
  // menu rather than crowding the message. Offered only when this run imported
  // something that is not already a transfer.
  const transferRow = transfers?.entryButton(
    result.importedTransactions.map((t) => ({
      description: t.description,
      amountCents: t.amountCents,
      activityType: t.activityType,
      accountName: t.accountName,
      inTransit: t.inTransit,
    })),
  );
  if (transferRow) keyboard.inline_keyboard.push(transferRow);
  // Last: one button for the whole sync — it lists the run's imports (from the
  // change log), and each opens its story.
  if (run) keyboard.inline_keyboard.push([{ text: WHY_BUTTON_TEXT, callback_data: `${WHY_CALLBACK_PREFIX}r${whyRunHandle(run)}` }]);
  // Remembered BEFORE the send, so the scope is in place no matter how the send
  // goes: Telegram can deliver the message and still fail the response we read.
  // Every row this notice announced, not just the filed ones — the menu is drawn
  // fresh at tap time and a row filed in between belongs in it. Nothing to scope
  // to is recorded as `null`, not as an empty scope: an older notice's button
  // would otherwise open a screen reading "nothing matches" when the truth is
  // that this notice had no rows of its own to talk about.
  const noticeTxIds = result.importedTransactions.map((t) => t.txId).filter((id) => !!id);
  rememberImportScope(noticeTxIds.length > 0 ? noticeTxIds : null);
  const sendResult = await sendTelegramMessage(
    tg.botToken,
    tg.chatId,
    text,
    undefined,
    // An empty keyboard is how the caller says "no buttons at all"; Telegram
    // renders `{inline_keyboard: []}` as an empty markup rather than none.
    keyboard.inline_keyboard.length > 0 ? keyboard : undefined,
  );
  if (!sendResult.ok) {
    // `rememberImportScope`, above, already ran before this send — so on a
    // rejected send the "last notice" scope now points at rows the user never
    // saw a message for. If an OLDER, actually-delivered notice is still on
    // screen, its Recategorize button opens THIS run's rows, not its own. This
    // is an accepted tradeoff, not an oversight: that write already tolerates
    // the same gap for an ambiguous response (Telegram can deliver the message
    // and still fail the confirmation we read), and a flat-out rejection is the
    // same shape of gap, just a different cause. Not fixed here.
    //
    // `log`: a rejected send is the one failure mode that would otherwise leave
    // NO trace anywhere. `sendTelegramMessage` never throws — a bad chat id, a
    // blocked bot, and rate limiting all come back as a resolved `{ ok: false }`
    // — so the caller's own catch (for exceptions) never sees this, and Telegram's
    // `description` is the only thing that tells those three apart. Unlike the
    // stuck-transfer and balance-drift alerts above, there is no retry ledger for
    // the import notice, so this is a report of what happened, not a scheduled
    // retry: next sync's notice covers whatever is still uncategorized, but this
    // specific message is gone for good.
    log(`Import notice not delivered: ${result.imported} imported transaction(s) were not announced (${sendResult.description}).`);
  }
}


/**
 * The user's chosen report decoration, or the clean default.
 *
 * Read per report rather than cached: the companion is long-lived and the setting
 * is edited in the addon, so a cached copy would ignore a change until the next
 * container restart. A corrupt or absent secret reads as the default, which is
 * the same "treat unreadable as unset" rule every other secret here follows.
 */
async function readGlyphStyle(wfClient: WealthfolioClient): Promise<GlyphStyle> {
  const raw = await wfClient
    .getAddonSecret('simplefin-sync', 'report_glyph_style')
    .catch(() => null);
  const parsed = parseSecretJson<Partial<GlyphStyle>>(raw, 'report_glyph_style');
  if (!parsed) return DEFAULT_GLYPH_STYLE;
  return {
    mode: parsed.mode === 'glyphs' ? 'glyphs' : 'clean',
    overrides: parsed.overrides && typeof parsed.overrides === 'object' ? parsed.overrides : {},
  };
}


/** The user's subcategory display choice; `rollup` unless explicitly set, so the
 *  default report shape is unchanged. */
async function readSubcategoryDisplay(wfClient: WealthfolioClient): Promise<'rollup' | 'breakdown'> {
  const raw = await wfClient
    .getAddonSecret('simplefin-sync', 'subcategory_display')
    .catch(() => null);
  return raw === 'breakdown' ? 'breakdown' : 'rollup';
}

/** Mirrors the addon's `getCountOffBudget`: the opt-OUT is what is stored, so
 *  an absent or unreadable secret means ON — the corrected behaviour, and the
 *  one the weekly report has always used. */
/** Mirrors the addon's `getCapWeeklyToPool`: opt-OUT is stored, so absent or
 *  unreadable means ON. */
async function readCapWeeklyToPool(wfClient: WealthfolioClient): Promise<boolean> {
  const raw = await wfClient
    .getAddonSecret('simplefin-sync', 'cap_weekly_to_pool')
    .catch(() => null);
  return raw !== 'off';
}

/** Mirrors the addon's `getOverBudgetSpent`: anything unrecognised is the
 *  default, so a newer addon can never break an older companion. */

/**
 * The pool module's data sources, bound to this companion's primitives — the
 * ONE binding all three consumers (daily digest, weekly check-in, the
 * `pool_status` publish) share, so they cannot diverge on what "spent" means.
 * Every read is the same one an existing report already does; see
 * pool-report.ts for the semantics.
 */
function poolReportDeps(wfClient: WealthfolioClient, dbPath: string): PoolReportDeps {
  return {
    getSecret: (key) => wfClient.getAddonSecret('simplefin-sync', key),
    spendingBetween: (start, end) => getNativeWealthfolioSpendingBetween(dbPath, start, end),
    uncategorizedTotal: (start, end) => getNativeUncategorizedSpendingTotal(dbPath, start, end),
    accountTypes: async () => {
      const mapping = (await new RestSyncStore(wfClient).getAccountMapping()) ?? {};
      const accounts = await wfClient.getAccounts();
      const typeById = new Map(accounts.map((a) => [a.id, a.accountType ?? '']));
      return Object.fromEntries(
        Object.entries(mapping).map(([sfinId, wfId]) => [sfinId, typeById.get(wfId) ?? '']),
      );
    },
    accountBalances: async () =>
      parseSecretJson<Record<string, StoredAccountBalance>>(
        await wfClient.getAddonSecret('simplefin-sync', 'account_balances').catch(() => null),
        'account_balances',
      ) ?? {},
  };
}

/** The two secret calls every subscription reader and writer goes through —
 *  the companion's half of shared/subscription-prefs.ts's `get`/`set`. */
function subscriptionSecrets(wfClient: WealthfolioClient): { get: SecretGet; set: SecretSet } {
  return {
    get: (key) => wfClient.getAddonSecret('simplefin-sync', key),
    set: (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
  };
}

/** The roster as every Telegram surface sees it: cube + document, with
 *  "today" in the companion's TZ. Rejects when Wealthfolio cannot be read. */
async function readRosterFor(wfClient: WealthfolioClient, now: Date): Promise<RosterRead> {
  return readSubscriptionRoster(subscriptionSecrets(wfClient).get, toDateString(now));
}

/** The published cash forecast (project 5). Rejects when Wealthfolio cannot
 *  be read: /forecast says so, and the reports catch it to absence. */
async function readCashForecast(wfClient: WealthfolioClient): Promise<CashForecastRead> {
  return parseCashForecast(await wfClient.getAddonSecret('simplefin-sync', CASH_FORECAST_SECRET_KEY));
}

/**
 * The cube builder's data sources, bound once — the report-cube twin of
 * `poolReportDeps` above, reading the same spending lines (Wealthfolio's
 * definition, 1.62) so the cube and the pool line can never count different money.
 */
export function cubeBuildDeps(wfClient: WealthfolioClient, dbPath: string): CubeBuildDeps {
  return {
    accountMeta: async () => {
      const mapping = (await new RestSyncStore(wfClient).getAccountMapping()) ?? {};
      const accounts = await wfClient.getAccounts();
      const typeById = new Map(accounts.map((a) => [a.id, a.accountType ?? '']));
      const names = parseSecretJson<Record<string, string>>(
        await wfClient.getAddonSecret('simplefin-sync', 'account_names').catch(() => null),
        'account_names',
      ) ?? {};
      return Object.entries(mapping).map(([sfinId, wfId]) => ({
        sfinId, wfId, name: names[sfinId] ?? sfinId, type: typeById.get(wfId) ?? '',
      }));
    },
    poolConfig: async () => parsePoolConfig(
      await wfClient.getAddonSecret('simplefin-sync', SEMESTER_POOL_SECRET_KEY).catch(() => null),
    ),
    // The spending series are STRICT: a failed read fails the publish (the previous cube stays) instead of publishing zeros.
    spendMatrix: (s, e) => getNativeBudgetSpend(dbPath, s, e),
    incomeByMonthAccount: (s, e) => getNativeIncomeByMonthAccount(dbPath, s, e),
    uncategorizedByMonthAccount: (s, e) => getNativeUncategorizedByMonthAccount(dbPath, s, e, true),
    budgetsForMonth: (m) => getNativeWealthfolioBudgets(dbPath, m),
    merchantRows: (s, e) => getNativeMerchantRows(dbPath, s, e),
    feesInterestByMonth: (s, e) => getNativeFeesInterestByMonth(dbPath, s, e),
    spendDaily: (s, e) => getNativeSpendDailyTotals(dbPath, s, e, true),
    valuationByMonth: (months) => getNativeValuationByMonth(dbPath, months),
    // The digest's own readers, verbatim — summed the digest's way, over the
    // same spending lines as the matrices above (1.62).
    drillRows: (s, e) => getNativeDrillRows(dbPath, s, e),
    // Who filed each drill row (1.61). Each read on its own: an unreadable
    // rule list still lets the log say "you", and the reverse.
    filingContext: async () => ({
      rules: await Promise.resolve().then(() => wfClient.listCategorizationRules()).catch(() => null),
      // An unreadable bucket or a gap may hold the filing: say nothing rather than "by hand".
      history: await readCompanionChangeLog(wfClient, new Date()).then((r) => (isChangeLogPartial(r) ? null : r.entries)).catch(() => null),
    }),
    checkTotals: (s, e) => ({
      spendByCategory: getNativeWealthfolioSpendingBetween(dbPath, s, e),
      uncategorized: getNativeUncategorizedSpendingTotal(dbPath, s, e).total,
    }),
    // Link suggestions for hand-added subscriptions. An unreadable document
    // offers none rather than guessing from the legacy lists.
    subscriptionPrefs: async () => {
      const loaded = await loadSubscriptionPrefs(subscriptionSecrets(wfClient).get).catch(() => null);
      return loaded && !loaded.unreadable ? loaded.prefs : null;
    },
  };
}

/**
 * Wealthfolio's month-end forecast from the same spending reader every other
 * report uses, so the number is built from totals already reconciled with the
 * app. Null when the line is switched off.
 */
function readProjection(
  dbPath: string, now: Date, categories: ReadonlyArray<{ monthSpent: number }>, enabled: boolean,
): { forecast: number } | null {
  if (!enabled) return null;
  const window = previousThreeFullMonths(now);
  const history = getNativeWealthfolioSpendingBetween(dbPath, window.startInclusive, window.endExclusive);
  const historicalOutflow = Object.values(history).reduce((sum, v) => sum + Math.max(0, v), 0);
  const spentSoFar = categories.reduce((sum, c) => sum + Math.max(0, c.monthSpent), 0);
  const forecast = monthEndForecast({
    historicalOutflow, historyDays: window.days, spentSoFar,
    dayOfMonth: now.getDate(), daysInMonth: daysInMonthOf(now),
  });
  return forecast > 0 ? { forecast } : null;
}

async function readOverBudgetSpent(wfClient: WealthfolioClient): Promise<'total' | 'all' | 'none'> {
  const raw = await wfClient
    .getAddonSecret('simplefin-sync', 'over_budget_spent')
    .catch(() => null);
  return raw === 'all' || raw === 'none' ? raw : 'total';
}

async function readCountOffBudget(wfClient: WealthfolioClient): Promise<boolean> {
  const raw = await wfClient
    .getAddonSecret('simplefin-sync', 'count_off_budget')
    .catch(() => null);
  return raw !== 'off';
}

function toDateString(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Publish the category catalog the addon's selector reads.
 *
 * Separate from the report paths because it belongs to neither: it describes what
 * categories EXIST, which is true whether or not a report is due. Living only
 * inside the daily/weekly/monthly functions meant a fresh deployment showed the
 * legacy budget-or-spent list — no icons, no subcategories — until 8am the next
 * morning (observed 2026-08-07).
 *
 * Best-effort: a failure here must never affect a sync or a report.
 */
async function publishCategoryCatalog(
  wfClient: WealthfolioClient,
  yearMonth: string,
): Promise<void> {
  try {
    const dbPath = wealthfolioDbPath();
    const catalog = getNativeCategoryCatalog(dbPath, yearMonth);
    if (catalog.length === 0) return;
    await wfClient.setAddonSecret(
      'simplefin-sync',
      'report_category_catalog',
      JSON.stringify(catalog),
    );
  } catch (err) {
    debug(`Category catalog publish skipped: ${formatError(err)}`);
  }
}

/** `YYYY-MM` for the given moment, matching how budgets are keyed. */
function currentYearMonth(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

async function publishAvailableCategories(
  wfClient: WealthfolioClient,
  spentMap: Record<string, number>,
  budgetMap: Record<string, number>,
  yearMonth?: string,
): Promise<string[]> {
  const names = unionCategoryNames(spentMap, budgetMap);
  await wfClient.setAddonSecret('simplefin-sync', 'available_report_categories', JSON.stringify(names));

  // The old string array above is still written so an addon that predates the
  // catalog keeps working; the catalog itself is what the current selector reads.
  if (yearMonth) await publishCategoryCatalog(wfClient, yearMonth);
  return names;
}

/**
 * The raw per-category budget/spend numbers for `now`'s month, EVERY category
 * seen in either the spend or the budget map — never filtered by the digest's
 * `dailyReportCategories` selection, which is a presentation choice that
 * belongs to the digest path, not this data seam. `/left` (Task 6) deliberately
 * sees every category, configured or not.
 *
 * Pure and synchronous: no `wfClient`, no secret reads, no awaits. The daily
 * digest below and the command handlers both build on this same assembly so
 * the two can never disagree about what "this week" or "this month" means.
 */
export function readBudgetSnapshot(dbPath: string, now: Date): {
  categories: CategoryBudgetSnapshot[];
  period: BudgetPeriod;
} {
  const yearMonth = currentYearMonth(now);
  const spentMap = getNativeWealthfolioSpending(dbPath, yearMonth);
  const budgetMap = getNativeWealthfolioBudgets(dbPath, yearMonth);

  const weekStart = weekStartDate(now);
  const nextMonthStart = toDateString(new Date(now.getFullYear(), now.getMonth() + 1, 1));
  // Same upper bound as the month reader, not "up to today": that keeps
  // `monthSpent - weekSpent` exactly equal to "spent earlier this month", even
  // when an activity carries a date later in the month. A tighter bound here
  // would push such an activity into `spentBeforeWeek` and shrink the week's
  // envelope for a purchase that has not happened yet.
  const weekSpentMap = getNativeWealthfolioSpendingBetween(dbPath, toDateString(weekStart), nextMonthStart);

  const names = unionCategoryNames(spentMap, budgetMap);
  const categories: CategoryBudgetSnapshot[] = names.map((name) => ({
    name,
    budget: budgetMap[name] ?? 0,
    monthSpent: spentMap[name] ?? 0,
    weekSpent: weekSpentMap[name] ?? 0,
  }));

  return {
    categories,
    period: {
      daysFromWeekStartToMonthEnd: lastDayOfMonth(now) - weekStart.getDate() + 1,
      daysLeftInMonthInclusive: daysLeftInMonthInclusive(now),
      dayOfMonth: now.getDate(),
    },
  };
}

/**
 * Builds the daily digest message — everything `sendDailyTelegramReport` used
 * to do, minus the send — so a command handler can obtain the exact same text
 * without a Telegram config in hand. Returns `null` when telegram is
 * unconfigured/disabled or the database is missing, mirroring the conditions
 * that used to make `sendDailyTelegramReport` return early without sending.
 *
 * `honorDailyReportSwitch` defaults to TRUE, which is the 8am schedule's gate
 * and must stay exactly as it was: unchecking "Daily" on the Notifications tab
 * silences the scheduled send.
 *
 * `/report` passes `false`, because that switch answers "send me one every
 * morning", not "give me one now". With it honored, a user who turned the
 * scheduled digest off got `REPORT_UNAVAILABLE_REPLY` from every `/report` —
 * "not configured" for a bot that was configured perfectly. The design lists
 * `/report` as an on-demand command explicitly separate from the schedule, so
 * the only things it needs are a Telegram config and a readable database, both
 * still checked below.
 */
export interface DailyDigest {
  /** For Telegram: problems in full, other findings folded into a count. */
  text: string;
  /** For the Reports tab and push: the same report with every finding spelled
   *  out, since neither has a button to unfold them. */
  archive: string;
  /** The "Show what to fix" button, when anything was folded or a printed finding can be snoozed. */
  keyboard?: InlineKeyboard;
}

export async function composeDailyDigest(
  wfClient: WealthfolioClient,
  opts: {
    honorDailyReportSwitch?: boolean;
    requireTelegram?: boolean;
    /** False for a preview (the Reports tab's live edition, recomposed every
     *  sync): the ledger findings are judged but WHEN each was first seen is not
     *  recorded, or an hourly preview would age a "say once" finding out before
     *  the scheduled report ever carried it. */
    recordLedgerChecks?: boolean;
    /** `/report` carries its own "Data as of last sync" footer, so it asks
     *  for the health footer only when it has something to add: a failure. */
    healthFooter?: 'always' | 'failures-only';
  } = {},
): Promise<DailyDigest | null> {
  const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config');
  const parsedTg = parseSecretJson<any>(tgRaw, 'telegram_config');
  // The Reports tab composes the same text with no chat configured at all; the
  // Telegram settings then only supply display options, if there are any.
  const tg = opts.requireTelegram === false ? (parsedTg ?? {}) : parsedTg;
  if (!tg) return null;
  if (opts.requireTelegram !== false) {
    if (!tg.botToken || !tg.chatId || tg.enabled === false) return null;
    if ((opts.honorDailyReportSwitch ?? true) && tg.dailyReportEnabled === false) return null;
  }

  const dbPath = wealthfolioDbPath();
  if (!dbPath || !existsSync(dbPath)) {
    log('WEALTHFOLIO_DB_PATH not found or missing, skipping daily digest.');
    return null;
  }

  const now = new Date();
  const yearMonth = currentYearMonth(now);
  const { categories: snapshot, period } = readBudgetSnapshot(dbPath, now);
  const spentMap: Record<string, number> = {};
  const budgetMap: Record<string, number> = {};
  const weekSpentMap: Record<string, number> = {};
  for (const c of snapshot) {
    spentMap[c.name] = c.monthSpent;
    budgetMap[c.name] = c.budget;
    weekSpentMap[c.name] = c.weekSpent;
  }

  // Fed from the MONTH maps on purpose: a week-scoped list would make
  // categories disappear from the addon's Report Categories checklist mid-month
  // just because nothing was spent on them this week.
  const allNames = await publishAvailableCategories(wfClient, spentMap, budgetMap, yearMonth);

  const names = filterCategories(allNames, tg.dailyReportCategories);
  // Children are gathered ONLY when the breakdown is asked for: the extra query
  // buys nothing in rollup mode, which is the default.
  const subcategoryDisplay = await readSubcategoryDisplay(wfClient);
  const childrenByParent = new Map<string, Array<{ name: string; monthSpent: number }>>();
  if (subcategoryDisplay === 'breakdown') {
    const nextMonthStart = toDateString(new Date(now.getFullYear(), now.getMonth() + 1, 1));
    for (const row of getNativeSubcategorySpending(dbPath, `${yearMonth}-01`, nextMonthStart)) {
      if (!row.child) continue; // booked on the parent itself — already in its total
      const list = childrenByParent.get(row.parent) ?? [];
      list.push({ name: row.child, monthSpent: row.spent });
      childrenByParent.set(row.parent, list);
    }
  }

  const categories = names.map((name) => ({
    name,
    monthSpent: spentMap[name] ?? 0,
    weekSpent: weekSpentMap[name] ?? 0,
    budget: budgetMap[name] ?? 0,
    children: childrenByParent.get(name),
  }));
  // Spending with no category at all — invisible to the per-category reader
  // above, and counted by Wealthfolio against the same month, refunds netted.
  // A dismissed charge counts too (1.62): Wealthfolio counts it, and the
  // report counts what Wealthfolio counts.
  const uncategorizedSpend = getNativeUncategorizedSpendingTotal(
    dbPath, `${yearMonth}-01`, toDateString(new Date(now.getFullYear(), now.getMonth() + 1, 1)),
  );
  // Guarded to null, not allowed to throw: the pool line is an addition to the
  // digest, and a broken pool read must cost the line, never the report. No
  // on/off switch since 1.57: the line only appears when the pool is in
  // trouble, which is exactly when hiding it would hide the news.
  const poolStatus = await readPoolStatus(poolReportDeps(wfClient, dbPath), now).catch(() => null);
  const glyphStyle = await readGlyphStyle(wfClient);
  let message = formatDailySpendingDigest(
    categories, period, glyphStyle, subcategoryDisplay,
    await readCountOffBudget(wfClient), uncategorizedSpend,
    await readCapWeeklyToPool(wfClient),
    await readOverBudgetSpent(wfClient),
    // Always computed; the formatter only prints it to warn, from the 8th.
    readProjection(dbPath, now, categories, true),
    poolStatus,
    {
      // Absent means the attention view (1.57.0); see resolveDigestRows for
      // why a legacy stored 'all' does not count as a choice.
      categoryMode: resolveDigestRows(tg),
      // The summary line is the report's answer, not an option (1.57).
      summary: true,
      // Unbudgeted spend is counted in the total either way; Brief only
      // leaves out the block that itemises it.
      offBudget: resolveReportDetail(tg) === 'full',
    },
  );

  // Project 5: cash may run short within two weeks. A warning, so Brief
  // carries it too; from the published forecast, guarded to absence.
  const forecastWarning = forecastWarningLine(
    await readCashForecast(wfClient).catch(() => null), toDateString(now), now,
  );
  if (forecastWarning) message += `\n\n${forecastWarning}`;

  // "Coming up" (1.60): reminders, the week's charges (Full), the price-rise
  // line that used to stand alone here (same 3-day rule), and "cancelled?".
  // From the roster, so it says what the card and /subscriptions say.
  // Guarded to absence: it can cost itself, never the report.
  const roster = (await readRosterFor(wfClient, now).catch(() => null))?.roster ?? null;
  const comingUp = roster
    ? formatComingUpBlock(roster, toDateString(now), resolveReportDetail(tg), glyphStyle)
    : null;
  if (comingUp) message += `\n\n${comingUp.text}`;

  // Read so that an unreadable secret stays DISTINGUISHABLE from a missing
  // one: the self-check reports those differently, because "could not check"
  // must never render as a clean bill of health.
  const { health, healthUnreadable } = await readSyncHealth(findingsDeps(wfClient));

  // The scheduled half of `/status`, plus the row-level ledger audit — judged
  // in daily-findings.ts so the "Show what to fix" button sees the very same
  // list. They speak into the report already being read rather than opening a
  // second notification channel that would eventually be muted.
  const { visible } = await gatherFindings(findingsDeps(wfClient), now, {
    recordLedgerChecks: opts.recordLedgerChecks !== false,
    health,
    healthUnreadable,
  });
  // Two renderings of one judgement. Telegram gets problems in full and the
  // rest as a count with a button; the Reports tab and push notifications have
  // no button, so they carry the whole list.
  const summary = formatFindingsSummary(visible);
  const fullBlock = formatSelfCheckBlock(visible);
  let archive = message;
  if (summary) message += `\n\n${summary}`;
  if (fullBlock) archive += `\n\n${fullBlock}`;

  const footer = opts.healthFooter === 'failures-only' && !health?.firstFailedAt
    ? ''
    : formatSyncHealthFooter(health);
  if (footer) {
    message += `\n\n${footer}`;
    archive += `\n\n${footer}`;
  }

  // Armed only by daemon startup: the unit suite (and a compose driven from a
  // broken install's /report) must never depend on GitHub being reachable.
  // Guarded to silence, not allowed to throw — an API hiccup must never look
  // like news, and must never cost the report it hangs off.
  if (updateCheckDeps.armed) {
    const latest = await updateCheckDeps.fetchLatestVersion().catch(() => null);
    if (latest && isNewerVersion(latest, SIMPLEFIN_SYNC_VERSION)) {
      const notice = `\n\n⬆ v${latest} is available — pull the image and grab the zip from the release page.`;
      message += notice;
      archive += notice;
    }
  }

  const rows: InlineKeyboard['inline_keyboard'] = [];
  if (comingUp) {
    // Opens the list as a NEW message, like the 🧹 button below it.
    rows.push([SUBSCRIPTIONS_BUTTON]);
    const hides = comingUp.cancelled.slice(0, 2).map(hideFromReportButton);
    if (hides.length > 0) rows.push(hides);
  }
  // The 🧹 button when something is folded behind it, or a printed finding can be snoozed.
  if (needsFindingsButton(visible)) rows.push([SHOW_FINDINGS_BUTTON]);
  return {
    text: message,
    archive,
    keyboard: rows.length > 0 ? { inline_keyboard: rows } : undefined,
  };
}

/** The daily report's Telegram text — `composeDailyDigest(...).text`. Kept for
 *  the callers (and tests) that only ever wanted the string. */
export async function composeDailyDigestMessage(
  wfClient: WealthfolioClient,
  opts: Parameters<typeof composeDailyDigest>[1] = {},
): Promise<string | null> {
  return (await composeDailyDigest(wfClient, opts))?.text ?? null;
}

/**
 * The findings' dependencies over the companion's own client and database.
 * Secrets are read RAW here — `readSyncHealth` relies on a read failure
 * throwing, to tell "unreadable" apart from "absent".
 */
function findingsDeps(wfClient: WealthfolioClient): FindingsDeps {
  return {
    getSecret: (key) => wfClient.getAddonSecret('simplefin-sync', key),
    setSecret: (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
    installedAddonVersion: () => readInstalledAddonVersion(wealthfolioDbPath()),
    companionVersion: SIMPLEFIN_SYNC_VERSION,
    ledgerFacts: (bankByWfId, now, stuckTxIds) => getLedgerFacts(wealthfolioDbPath(), now, bankByWfId, stuckTxIds),
    log,
  };
}

/**
 * The "update available" seam. `armed` stays false until `main()` flips it, so
 * nothing outside the running daemon ever phones GitHub; the default fetcher
 * caches for 6 hours because `/report` can be asked for repeatedly and the
 * answer changes at most once a day.
 */
export const updateCheckDeps: {
  armed: boolean;
  fetchLatestVersion: () => Promise<string | null>;
} = {
  armed: false,
  fetchLatestVersion: (() => {
    let cache: { at: number; version: string | null } | null = null;
    return async () => {
      if (cache && Date.now() - cache.at < 6 * 3_600_000) return cache.version;
      const res = await fetch(
        'https://api.github.com/repos/Bubbles840/wealthfolio-simplefin-addon/releases/latest',
        { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(5000) },
      );
      if (!res.ok) return null;
      const tag = String(((await res.json()) as { tag_name?: unknown })?.tag_name ?? '');
      const version = tag.startsWith('v') ? tag.slice(1) : tag;
      cache = { at: Date.now(), version: version || null };
      return cache.version;
    };
  })(),
};

/** Delays between retry attempts for a scheduled (daily/weekly/monthly) report
 *  send. These reports fire once per period with no next attempt until the
 *  next scheduled tick, unlike the sync-health alert (retried every sync) or
 *  the import notice (the sync that produced it already succeeded) — so a
 *  bare transient failure otherwise loses the whole period's report. Observed
 *  2026-08-13: `Failed to send daily Telegram report: fetch failed` alongside
 *  a run of ECONNRESET/Bad Gateway/Gateway Timeout from the Telegram listener
 *  in the same minute — a short-lived connectivity blip, gone by the next
 *  sync 4 hours later, but the report itself was never retried and never
 *  arrived. Bounded to two retries: an API-level rejection (bad token,
 *  malformed Markdown) fails identically every attempt, so retrying it costs
 *  a short delay, not a hang. */
const REPORT_RETRY_DELAYS_MS = [3000, 8000, 30_000, 120_000];

const defaultReportSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Shared tail for the three scheduled report senders: send, retry on
 *  failure per `REPORT_RETRY_DELAYS_MS`, then log success or the final
 *  failure. `sleep` is injectable so tests can skip the real delay. */
const REPORT_TITLES: Record<ReportKind, (d: Date) => string> = {
  daily: (d) => d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }),
  weekly: (d) => `Week of ${mondayOnOrBefore(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`,
  monthly: (d) => d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
};

function reportEdition(kind: ReportKind, text: string, periodDate: Date): ReportEdition {
  return {
    kind,
    period: reportPeriod(kind, periodDate),
    title: REPORT_TITLES[kind](periodDate),
    generatedAt: new Date().toISOString(),
    text,
  };
}

async function readReportStore(wfClient: WealthfolioClient, kind: ReportKind): Promise<ReportStore> {
  return parseReportStore(await wfClient.getAddonSecret('simplefin-sync', reportsSecretKey(kind)).catch(() => null));
}

/**
 * A report as SENT: archived for the Reports tab, and pushed to every browser
 * that enabled Wealthfolio notifications (a server without push support is
 * silently skipped). Best-effort throughout — a failure here must never cost
 * the Telegram send that follows it.
 */
async function deliverReportEdition(
  wfClient: WealthfolioClient,
  kind: ReportKind,
  text: string,
  periodDate: Date,
  /** False when the user switched this report off: it is still archived (a
   *  passive history), but nothing is sent to their devices. */
  push: boolean,
): Promise<void> {
  const edition = reportEdition(kind, text, periodDate);
  try {
    const store = await readReportStore(wfClient, kind);
    await wfClient.setAddonSecret('simplefin-sync', reportsSecretKey(kind), JSON.stringify(withArchived(store, edition)));
  } catch (e) {
    log(`Could not archive the ${kind} report: ${formatError(e)}`);
  }
  if (!push) return;
  try {
    const sent = await wfClient.sendNotification({
      title: `${kind[0].toUpperCase()}${kind.slice(1)} report · ${edition.title}`,
      body: notificationPreview(text),
      url: reportsLink(kind),
      tag: `simplefin-${kind}`,
    });
    if (sent && sent.delivered > 0) log(`Pushed the ${kind} report to ${sent.delivered} device(s).`);
  } catch (e) {
    log(`Could not push the ${kind} report: ${formatError(e)}`);
  }
}

/**
 * Each report as it stands right now, for the top of its Reports sub-tab.
 * Recomposed after every sync from the local database — no SimpleFin call —
 * and written only when the text changed.
 */
export async function publishLiveReports(wfClient: WealthfolioClient, now = new Date()): Promise<void> {
  const tg = parseSecretJson<any>(await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null), 'telegram_config') ?? {};
  const monthName = now.toLocaleDateString('en-US', { month: 'long' });
  const texts: Array<[ReportKind, () => Promise<string | null>]> = [
    ['daily', async () => (await composeDailyDigest(wfClient, { requireTelegram: false, recordLedgerChecks: false }))?.archive ?? null],
    ['weekly', () => composeWeeklyReportMessage(wfClient, now, tg)],
    ['monthly', () => composeMonthlyWrapUpMessage(wfClient, currentYearMonth(now), `${monthName} so far`, tg, now)],
  ];
  for (const [kind, compose] of texts) {
    try {
      const text = await compose();
      if (text === null) continue;
      const store = await readReportStore(wfClient, kind);
      if (store.live?.text === text && store.live.period === reportPeriod(kind, now)) continue;
      await wfClient.setAddonSecret('simplefin-sync', reportsSecretKey(kind), JSON.stringify(withLive(store, reportEdition(kind, text, now))));
    } catch (e) {
      log(`Could not publish the live ${kind} report: ${formatError(e)}`);
    }
  }
}

async function sendReportWithRetry(
  botToken: string,
  chatId: string,
  text: string,
  reportName: string,
  successMessage: string,
  sleep: (ms: number) => Promise<void>,
  keyboard?: InlineKeyboard,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const result = await sendTelegramMessage(botToken, chatId, text, undefined, keyboard);
    if (result.ok) {
      log(successMessage);
      return;
    }
    // A permanent rejection — bad token, wrong chat id, malformed Markdown —
    // fails identically on every attempt. Stopping now surfaces it in the log
    // immediately instead of after the whole retry budget has elapsed.
    if (!result.transient) {
      log(`Failed to send ${reportName} Telegram report: ${result.description}`);
      return;
    }
    if (attempt >= REPORT_RETRY_DELAYS_MS.length) {
      log(`Failed to send ${reportName} Telegram report after ${attempt + 1} attempt(s): ${result.description}`);
      return;
    }
    await sleep(REPORT_RETRY_DELAYS_MS[attempt]);
  }
}

/**
 * With the daily report switched off, the subscription lines still arrive:
 * the 🔔, 📈 and ✓ lines the report would have carried, as ONE short
 * message, each event at most once (ids in `subscription_news_sent`, pruned
 * after 60 days). Recorded only after Telegram accepted the message, so a
 * failed morning tries again the next — a reminder still inside its window
 * still goes.
 */
export async function sendSubscriptionNews(
  wfClient: WealthfolioClient,
  tg: { botToken: string; chatId: string },
  now: Date,
): Promise<void> {
  const today = toDateString(now);
  const read = await readRosterFor(wfClient, now).catch(() => null);
  if (!read) return;
  // A THROWN read is not "nothing sent yet": skip the morning rather than
  // repeat every in-window event and overwrite the history (R2-17).
  let rawSent: string | null;
  try {
    rawSent = await wfClient.getAddonSecret('simplefin-sync', SUBSCRIPTION_NEWS_SECRET_KEY);
  } catch (err) {
    log(`Subscription news: could not read what was already sent — skipping today: ${formatError(err)}`);
    return;
  }
  // A present-but-corrupt memo parses as empty: one repeat of in-window events, then the history is rebuilt.
  const sent = parseNewsSent(rawSent);
  const news = formatSubscriptionNews(read.roster, today, sent, await readGlyphStyle(wfClient));
  if (!news) return;
  const hides = news.cancelled.slice(0, 2).map(hideFromReportButton);
  const keyboard: InlineKeyboard = { inline_keyboard: [[SUBSCRIPTIONS_BUTTON], ...(hides.length > 0 ? [hides] : [])] };
  const result = await sendTelegramMessage(tg.botToken, tg.chatId, news.text, undefined, keyboard);
  if (!result.ok) {
    log(`Subscription news was not sent: ${result.description}`);
    return;
  }
  log('Subscription news sent (the daily report is off).');
  const next = pruneNewsSent({ ...sent, ...Object.fromEntries(news.events.map((id) => [id, today])) }, today);
  await wfClient.setAddonSecret('simplefin-sync', SUBSCRIPTION_NEWS_SECRET_KEY, JSON.stringify(next))
    .catch((err) => log(`Could not record the subscription news as sent: ${formatError(err)}`));
}

export async function sendDailyTelegramReport(
  wfClient: WealthfolioClient,
  sleep: (ms: number) => Promise<void> = defaultReportSleep,
): Promise<void> {
  // Composed ONCE and delivered three ways: archived for the Reports tab and
  // pushed whether or not Telegram is set up (the tab is the report's home
  // now), then sent to Telegram if a chat is configured. One composition, so
  // all three carry the same text and the ledger checks are recorded once.
  const digest = await composeDailyDigest(wfClient, { requireTelegram: false });
  if (digest === null) return;
  const tg = parseSecretJson<any>(await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null), 'telegram_config');
  // The archive carries every finding spelled out: the Reports tab and a push
  // notification have no "Show what to fix" button to unfold a count with.
  await deliverReportEdition(wfClient, 'daily', digest.archive, new Date(), tg?.dailyReportEnabled !== false);
  if (!tg || !tg.botToken || !tg.chatId || tg.enabled === false) return;
  if (tg.dailyReportEnabled === false) {
    // The report is off, but a reminder was asked for: the lines go out on
    // their own — never both (v1.57's one-voice rule).
    try {
      await sendSubscriptionNews(wfClient, tg, new Date());
    } catch (err) {
      log(`Subscription news failed: ${formatError(err)}`);
    }
    return;
  }

  await sendReportWithRetry(
    tg.botToken, tg.chatId, digest.text,
    'daily', 'Daily Telegram spending check sent successfully.', sleep, digest.keyboard,
  );
}

/** How many of the week's biggest spends the weekly report lists when the
 *  config says nothing. Five fits a phone screen under the headline without
 *  turning the report into a statement. */
const DEFAULT_WEEKLY_TOP_SPEND_COUNT = 5;
/** The same list in a Brief report. */
const BRIEF_WEEKLY_TOP_SPEND_COUNT = 3;

/**
 * Sends the weekly check-in: the month's remaining figure, plus the week's
 * biggest individual spends underneath it so that one number has a "why".
 *
 * The window for those spends is the TRUE calendar week — `mondayOnOrBefore`,
 * NOT the digest's `weekStartDate`. The digest clamps its week to the 1st of the
 * month because a monthly budget cannot be spent before the month began; that
 * reasoning does not apply to "what did I spend this week", and the clamp would
 * do real damage here. This report is scheduled near the END of the week, so on any month
 * whose 1st falls midweek the clamp would silently shrink the window — on
 * Saturday 1 August 2026 it would have been a single day — while the heading still said
 * "this week". The bound stays half-open and runs a full seven days from that
 * Monday, so the section covers exactly Monday–Sunday however the month falls
 * and whatever day the report is triggered on.
 */
/** The weekly check-in's text, or `null` when the database cannot be read.
 *  `tg` supplies display options only; no chat has to be configured. */
export async function composeWeeklyReport(
  wfClient: WealthfolioClient,
  now: Date,
  tg: any,
): Promise<{ text: string; keyboard?: InlineKeyboard } | null> {
  const dbPath = wealthfolioDbPath();
  if (!dbPath || !existsSync(dbPath)) {
    log('WEALTHFOLIO_DB_PATH not found or missing, skipping weekly summary.');
    return null;
  }

  const yearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const spentMap = getNativeWealthfolioSpending(dbPath, yearMonth);
  const budgetMap = getNativeWealthfolioBudgets(dbPath, yearMonth);
  const allNames = await publishAvailableCategories(wfClient, spentMap, budgetMap, yearMonth);

  const names = filterCategories(allNames, tg?.weeklyReportCategories);
  const totalSpent = names.reduce((sum, n) => sum + (spentMap[n] ?? 0), 0);
  const totalBudget = names.reduce((sum, n) => sum + (budgetMap[n] ?? 0), 0);

  // One "Report detail" switch since 1.57 in place of a count field and three
  // section toggles: Full lists five biggest spends and carries the runway and
  // subscriptions lines; Brief lists three and leaves those two out.
  const full = resolveReportDetail(tg) === 'full';
  const topCount = full ? DEFAULT_WEEKLY_TOP_SPEND_COUNT : BRIEF_WEEKLY_TOP_SPEND_COUNT;
  const weekStart = mondayOnOrBefore(now);
  const weekEnd = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + 7);
  const topSpends = topCount > 0
    ? getNativeWealthfolioTopSpending(dbPath, toDateString(weekStart), toDateString(weekEnd), topCount)
    : [];

  const poolDeps = poolReportDeps(wfClient, dbPath);
  // Always, while a pool is set: whether it lasts is the weekly report's point.
  const poolStatus = await readPoolStatus(poolDeps, now).catch(() => null);
  const runwayMonths = full ? await readRunwayMonths(poolDeps, now) : null;
  const glyphStyle = await readGlyphStyle(wfClient);
  let message = formatMonthlyRemainingSummary(
    totalSpent,
    totalBudget,
    topSpends.map((t) => ({ amount: t.amount, description: t.description, category: t.categoryName })),
    glyphStyle,
    poolStatus,
    runwayMonths,
  );
  let keyboard: InlineKeyboard | undefined;
  if (full) {
    // Project 5: the next 30 days if nothing comes in, from a fresh
    // published forecast; guarded to absence.
    const forecastLine = weeklyForecastLine(await readCashForecast(wfClient).catch(() => null), now, glyphStyle);
    if (forecastLine) message += `\n\n${forecastLine}`;
    // From the roster since 1.60: the card's names and totals, and what the
    // coming week will charge. Guarded: it can cost these lines, never the report.
    const read = await readRosterFor(wfClient, now).catch(() => null);
    if (read) {
      const { roster } = read;
      const lines: string[] = [];
      if (roster.subscriptions.length > 0) {
        lines.push(`*Subscriptions* — ${formatRosterTotal(roster)} across ${roster.subscriptions.length}`);
      }
      const nextWeek = formatNextWeekLine(dueWithin(roster, addDaysIso(toDateString(now), 1), 7), glyphStyle);
      if (nextWeek) lines.push(nextWeek);
      if (lines.length > 0) {
        message += `\n\n${lines.join('\n')}`;
        keyboard = { inline_keyboard: [[SEE_ALL_SUBSCRIPTIONS_BUTTON]] };
      }
    }
  }
  return { text: message, keyboard };
}

/** The weekly report's text alone — the Reports tab's live edition (R2-7:
 *  publishLiveReports keeps calling this, unchanged). */
export async function composeWeeklyReportMessage(
  wfClient: WealthfolioClient,
  now: Date,
  tg: any,
): Promise<string | null> {
  return (await composeWeeklyReport(wfClient, now, tg))?.text ?? null;
}

export async function sendWeeklyTelegramReport(
  wfClient: WealthfolioClient,
  sleep: (ms: number) => Promise<void> = defaultReportSleep,
): Promise<void> {
  const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config');
  const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
  const now = new Date();
  const report = await composeWeeklyReport(wfClient, now, tg ?? {});
  if (report === null) return;
  const message = report.text;
  await deliverReportEdition(wfClient, 'weekly', message, now, tg?.weeklyReportEnabled !== false);

  if (!tg) return;
  if (!tg.botToken || !tg.chatId || tg.enabled === false) return;
  if (tg.weeklyReportEnabled === false) return;
  await sendReportWithRetry(
    tg.botToken, tg.chatId, message,
    'weekly', 'Weekly Telegram total-remaining summary sent successfully.', sleep,
    report.keyboard,
  );
}

/**
 * Sends the monthly wrap-up: how the month that just ended actually finished,
 * per category and in total. Third of the three scheduled reports, and the only
 * retrospective one — the daily digest and the weekly check-in both describe
 * the month in progress.
 *
 * The one thing this does differently from its two siblings is WHICH month it
 * asks for. It runs on the 1st, so every read is for the PREVIOUS month (see
 * `previousYearMonth`, including the 1-January rollover). Both native readers
 * take that same `YYYY-MM`:
 *
 *  - `getNativeWealthfolioSpending` derives its own `[month-01, nextMonth-01)`
 *    bounds internally, rollover included, so the month string is all it needs.
 *  - `getNativeWealthfolioBudgets` selects `period_key = <month> OR 'default'`
 *    and ranks `(period_key = <month>) DESC, updated_at DESC`, taking the top row
 *    per category. Asking it for a past month is therefore right: a
 *    month-specific budget for that month wins, and only in its absence does
 *    `'default'` stand in. Caveat worth knowing: `'default'` is read as it
 *    stands TODAY, so a default the user has since raised or lowered is applied
 *    retroactively to a closed month. Storing history is the budget table's job,
 *    not this report's.
 *
 * Gated on `monthlyReportEnabled !== false`, matching its siblings: a
 * `telegram_config` written before this report existed opts in rather than
 * silently never firing.
 */
/** The monthly wrap-up's text for `yearMonth`, or `null` when the database
 *  cannot be read. `tg` supplies display options only. */
export async function composeMonthlyWrapUpMessage(
  wfClient: WealthfolioClient,
  yearMonth: string,
  monthName: string,
  tg: any,
  /** When the report is composed: the roster's "today" for the review. */
  now: Date = new Date(),
): Promise<string | null> {
  const dbPath = wealthfolioDbPath();
  if (!dbPath || !existsSync(dbPath)) {
    log('WEALTHFOLIO_DB_PATH not found or missing, skipping monthly wrap-up.');
    return null;
  }
  const spentMap = getNativeWealthfolioSpending(dbPath, yearMonth);
  const budgetMap = getNativeWealthfolioBudgets(dbPath, yearMonth);
  const allNames = await publishAvailableCategories(wfClient, spentMap, budgetMap, yearMonth);

  const names = filterCategories(allNames, tg?.monthlyReportCategories);
  const categories = names.map((name) => ({
    name,
    spent: spentMap[name] ?? 0,
    budget: budgetMap[name] ?? 0,
  }));
  const wrapUp = formatMonthlyWrapUp(categories, monthName, await readGlyphStyle(wfClient));
  // Project 5 (N4): Full detail adds the month in review; Brief is the
  // wrap-up exactly as it always was. Each read can cost only its own lines,
  // and the archived edition stores this same text.
  // The live "<Month> so far" edition passes the current month: a month that
  // is not over gets no review (its changes, savings and net worth are partial).
  if (resolveReportDetail(tg) !== 'full' || yearMonth >= currentYearMonth(now)) return wrapUp;
  const review = formatMonthReview(buildMonthReview({
    month: yearMonth,
    cube: parseReportCube(await wfClient.getAddonSecret('simplefin-sync', REPORT_CUBE_SECRET_KEY).catch(() => null)),
    roster: (await readRosterFor(wfClient, now).catch(() => null))?.roster ?? null,
    changes: await readCompanionChangeLog(wfClient, now).catch(() => null),
  }));
  return review ? `${wrapUp}\n\n${review}` : wrapUp;
}

export async function sendMonthlyTelegramReport(
  wfClient: WealthfolioClient,
  sleep: (ms: number) => Promise<void> = defaultReportSleep,
): Promise<void> {
  const tgRaw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config');
  const tg = parseSecretJson<any>(tgRaw, 'telegram_config');
  const now = new Date();
  const { yearMonth, monthName } = previousYearMonth(now);
  const message = await composeMonthlyWrapUpMessage(wfClient, yearMonth, monthName, tg ?? {}, now);
  if (message === null) return;
  // Filed under the month it describes, not the day it was sent.
  await deliverReportEdition(wfClient, 'monthly', message, new Date(now.getFullYear(), now.getMonth() - 1, 15), tg?.monthlyReportEnabled !== false);

  if (!tg) return;
  if (!tg.botToken || !tg.chatId || tg.enabled === false) return;
  if (tg.monthlyReportEnabled === false) return;
  await sendReportWithRetry(
    tg.botToken, tg.chatId, message,
    'monthly', 'Monthly Telegram wrap-up sent successfully.', sleep,
  );
}

/**
 * Records one dismiss-button tap in `uncategorized_dismissals` — the listener's
 * `applyDismissal` dependency.
 *
 * MERGES, never overwrites, and that is the whole point of the function. The
 * addon writes this same secret, and there is no compare-and-swap on an addon
 * secret: a whole-object write from a snapshot read moments earlier silently
 * erases whatever the other host wrote in between, and the symptom is a row the
 * user already dismissed quietly reappearing as needing a category. That was the
 * 1.10.1 bug; `mergeDismissals` exists so it cannot come back. Only the delta
 * (`base` → `next`, i.e. this one id) is replayed onto what is persisted.
 *
 * The read-merge-prune-write itself lives in `dismissalLedgerAccess`, shared with
 * the `/categorize` menu's own ledger writes — see there for why the second read
 * is the load-bearing part and why there is exactly one copy of it.
 *
 * An id the ledger already holds writes nothing at all: a second tap on the same
 * button is not a change, and re-writing it would only move its timestamp
 * forward and delay its eventual pruning. That check is THIS function's, not the
 * shared core's: the menu's Undo legitimately writes an id-removal delta, and
 * the addon's own prune rewrites entries it kept.
 *
 * Deliberately NOT guarded against a failed write — the listener catches that,
 * logs it, and skips the "Dismissed" confirmation, because confirming a
 * dismissal that was never recorded is a lie the user acts on.
 */
export async function applyTelegramDismissal(
  wfClient: WealthfolioClient,
  activityId: string,
): Promise<void> {
  const { readLedger, writeLedgerMerged } = dismissalLedgerAccess(wfClient);
  const base = await readLedger();
  if (activityId in base) return;
  await writeLedgerMerged(base, { ...base, [activityId]: new Date().toISOString() });
}

/** The inverse of `applyTelegramDismissal`, through the same merge: an
 *  id-removal delta, which `mergeDismissals` was already built to carry for
 *  the `/categorize` menu's Undo. Idempotent — undoing something not dismissed
 *  is a no-op, not an error, because a doubled tap must not write anything. */
export async function undoTelegramDismissal(
  wfClient: WealthfolioClient,
  activityId: string,
): Promise<void> {
  const { readLedger, writeLedgerMerged } = dismissalLedgerAccess(wfClient);
  const base = await readLedger();
  if (!(activityId in base)) return;
  const next = { ...base };
  delete next[activityId];
  await writeLedgerMerged(base, next);
}

/**
 * `/dismissed`: what the ledger holds, as rows with an Undo button each.
 *
 * The other half of the button-swap undo: that one lives on the notice you
 * tapped, and a notice scrolled out of reach — or one from before this build —
 * has no way back. This lists the same rows from the ledger, over the ledger's
 * own retention window, so nothing dismissed is ever unreachable.
 *
 * Rows are drawn from the uncategorized listing (which is what dismissal
 * hides), so a dismissed row that has since been FILED no longer appears here:
 * it is no longer hidden by the dismissal, and restoring it would be a no-op
 * the user could not see.
 */
export function formatDismissedReply(
  rows: Array<{ activityId: string; description: string; amountCents: number; date: string; accountName: string }>,
): { text: string; keyboard?: InlineKeyboard } {
  if (rows.length === 0) {
    return { text: `Nothing dismissed in the last ${DISMISSAL_MAX_AGE_DAYS} days.` };
  }
  const shown = rows.slice(0, IMPORT_NOTICE_UNCATEGORIZED_CAP);
  const lines = shown.map((r) =>
    `• ${money(r.amountCents / 100)}  ${escapeMarkdown(r.description)} · ${shortDate(r.date)} — ${escapeMarkdown(r.accountName)}`);
  if (rows.length > shown.length) lines.push(`  +${rows.length - shown.length} more`);
  const head = `*${rows.length} dismissed* — tap one to bring it back`;
  return {
    text: `${head}\n${lines.join('\n')}`,
    keyboard: {
      inline_keyboard: shown.map((r) => [{
        text: `${UNDISMISS_BUTTON_TEXT_PREFIX}${r.description.slice(0, 24)} ${money(r.amountCents / 100)}`,
        callback_data: `${UNDISMISS_PAYLOAD_PREFIX}${r.activityId}`,
      }]),
    },
  };
}

/**
 * The dismissal ledger's read, retention rule and read-fresh → merge → prune →
 * write, in ONE place, for every path in this file that touches the secret: the
 * import notice's sweep and prune (`sendImportNotice`), its dismiss buttons
 * (`applyTelegramDismissal`), and the `/categorize` menu's "Keep uncategorized"
 * and its Undo (`buildCategorizeDeps`).
 *
 * Shared rather than copied because the invariant existing twice is exactly how
 * it broke before: the whole-object write shipped in 1.10.1, was reintroduced
 * later, and a second hand-written copy of `mergeDismissals(persisted, base,
 * next)` is one careless edit away from being `mergeDismissals(base, base,
 * next)` again — which is a plain overwrite that erases whatever the addon (or
 * the other button) recorded in between. See `mergeDismissals` in
 * shared/uncategorized.ts for why there is no compare-and-swap to lean on.
 * `mergeDismissals` and `pruneDismissals` are each called from exactly one place
 * in this file, and it is here.
 *
 * TWO reads, and the second is what makes the merge mean anything: `base` is
 * what the caller read BEFORE acting, and it must never be passed as
 * `persisted`. The re-read is taken as late as possible — immediately before the
 * write, with nothing in between — so the window another writer can slip into is
 * as small as a round trip allows. One extra request per button tap is a cheap
 * price for not erasing someone else's dismissal.
 *
 * `writeLedgerMerged` is deliberately unguarded: the listener catches a failed
 * dismissal write and skips its "Dismissed" confirmation, and the menu
 * controller turns one into a "Couldn't save that" screen. Confirming a
 * dismissal that was never recorded is a lie the user acts on.
 */
function dismissalLedgerAccess(wfClient: WealthfolioClient): {
  readLedger: () => Promise<DismissalLedger>;
  prune: (ledger: DismissalLedger) => DismissalLedger;
  writeLedgerMerged: (base: DismissalLedger, next: DismissalLedger) => Promise<void>;
} {
  const readLedger = async (): Promise<DismissalLedger> =>
    parseSecretJson<DismissalLedger>(
      await wfClient.getAddonSecret('simplefin-sync', 'uncategorized_dismissals'),
      'uncategorized_dismissals',
    ) ?? {};

  /**
   * The retention rule with its clock, for the TWO distinct prunes this file
   * needs — and they are distinct, which is why one is exposed:
   *
   *  - `sendImportNotice` prunes the ledger it READ, because that pruned copy is
   *    what filters the notice and what makes this run's ageing-out its delta;
   *  - every write prunes what it PERSISTS, below, so the secret cannot grow
   *    without bound.
   *
   * Both are "drop entries past the retention window, as of now", so they share
   * one expression of it: a second `pruneDismissals(x, new Date())` spelled out
   * by hand is how the two could come to disagree about the window or its clock.
   */
  const prune = (ledger: DismissalLedger): DismissalLedger => pruneDismissals(ledger, new Date());

  return {
    readLedger,
    prune,
    writeLedgerMerged: async (base, next) => {
      const persisted = await readLedger();
      const merged = prune(mergeDismissals(persisted, base, next));
      await wfClient.setAddonSecret('simplefin-sync', 'uncategorized_dismissals', JSON.stringify(merged));
    },
  };
}

/** `/report`'s footer needs the last sync as an ISO string. Read through
 *  `RestSyncStore` rather than the raw secret so the "unparseable date reads as
 *  never" rule lives in exactly one place (see `getLastSyncAt`).
 *
 *  A FAILED read is reported as `read: false`, not folded into `iso: null`. The
 *  two produce different footers on purpose: `formatReportFooter(null, …)` says
 *  "No sync has run yet", which is a confident claim about a signal nobody
 *  managed to read — and the digest above it is real data whose freshness is
 *  then simply unknown. */
async function readLastSyncAt(
  wfClient: WealthfolioClient,
): Promise<{ read: true; iso: string | null } | { read: false }> {
  try {
    const at = await new RestSyncStore(wfClient).getLastSyncAt();
    return { read: true, iso: at ? at.toISOString() : null };
  } catch {
    return { read: false };
  }
}

/** The `account_balances` snapshot as this file READS it. Structurally the
 *  addon's `AccountBalanceInfo` and `sync-core`'s `AccountBalanceSnapshot`,
 *  neither of which is importable here (one is addon-side React code, the other
 *  is not exported). Both nullable fields are load-bearing: `balance` is null
 *  when SimpleFin reported no numeric balance, and `measured` is absent in a
 *  snapshot written by an older companion build. */
interface StoredAccountBalance {
  balance: number | null;
  currency: string;
  date: number;
  drift: number | null;
  measured?: boolean;
}

/**
 * Assembles `/status` from the secrets the companion already publishes.
 *
 * Every read is guarded INDIVIDUALLY and never fails the command: a status
 * command that dies because one optional signal is unreadable is worse than one
 * that admits it does not know that one thing.
 *
 * How a failed read degrades depends on what the reply would otherwise CLAIM:
 *
 *  - the counts simply omit their line, because a missing count and an
 *    unreadable one both mean "no number to show" and neither is a claim;
 *  - `sync_health` and `account_balances` instead report that they could not be
 *    read, because their absence is rendered as a positive statement —
 *    "Last sync: never" and an empty account list — and a 401 is not evidence
 *    for either.
 *
 * A missing count becomes `null`, never `0`. `formatStatusReply` renders the two
 * differently on purpose — "Needs a category: 0" is a clean bill of health, and
 * an unpublished secret does not support one (see `StatusReplyInput`'s doc
 * comment).
 */
async function readStatusReplyInput(wfClient: WealthfolioClient): Promise<StatusReplyInput> {
  const secret = (key: string) => wfClient.getAddonSecret('simplefin-sync', key).catch(() => null);

  /** As `secret`, but for the two reads whose ABSENCE the reply makes a positive
   *  claim about ("Last sync: never", an empty account list). For those, a failed
   *  read has to stay distinguishable from a missing value, or a transient 401
   *  renders as a confident negative — see the two `*Unreadable` flags on
   *  `StatusReplyInput`. Everything else genuinely does just omit a line. */
  const readableSecret = async (key: string): Promise<{ read: boolean; raw: string | null }> => {
    try {
      return { read: true, raw: await wfClient.getAddonSecret('simplefin-sync', key) };
    } catch {
      return { read: false, raw: null };
    }
  };

  const healthRead = await readableSecret('sync_health');
  const health = parseSecretJson<SyncHealth>(healthRead.raw, 'sync_health');
  const balancesRead = await readableSecret('account_balances');
  const balances =
    parseSecretJson<Record<string, StoredAccountBalance>>(balancesRead.raw, 'account_balances') ?? {};
  // A failed read is no line, never "0 of 20" (1.64, C4).
  const requestsRead = await readableSecret(SIMPLEFIN_REQUESTS_SECRET_KEY);
  const simplefinToday = requestsRead.read ? requestsToday(requestsRead.raw, new Date()) : null;
  const names = parseSecretJson<Record<string, string>>(await secret('account_names'), 'account_names') ?? {};
  // Which Wealthfolio account each is, for its 🔎 button (2c). Unreadable:
  // no buttons, and the reply is otherwise unchanged.
  const mapping = parseSecretJson<Record<string, string>>(await secret('account_mapping'), 'account_mapping') ?? {};
  const uncategorized = parseSecretJson<{ count?: number }>(
    await secret(UNCATEGORIZED_STATUS_SECRET_KEY),
    UNCATEGORIZED_STATUS_SECRET_KEY,
  );
  const amazon = parseSecretJson<{ unparsed?: number }>(
    await secret(AMAZON_MAIL_STATUS_SECRET_KEY),
    AMAZON_MAIL_STATUS_SECRET_KEY,
  );

  const accounts: StatusReplyInput['accounts'] = [];
  let accountsWithoutBalance = 0;
  for (const [sfinAccountId, info] of Object.entries(balances)) {
    // An account SimpleFin gave no numeric balance for gets no line of its own —
    // an invented $0.00 is the one thing here a reader could act on wrongly — but
    // it IS counted, and `formatStatusReply` says so beneath the list. Silently
    // dropping it would leave the list short with nothing to explain the gap.
    if (!info || typeof info.balance !== 'number') {
      if (info) accountsWithoutBalance += 1;
      continue;
    }
    accounts.push({
      // The SimpleFin id as a last resort: an unnamed account is still a real
      // one, and dropping it would silently shorten the list.
      name: names[sfinAccountId] ?? sfinAccountId,
      balance: info.balance,
      currency: typeof info.currency === 'string' ? info.currency : 'USD',
      drift: typeof info.drift === 'number' ? info.drift : null,
      // Absent reads as false: an older build's snapshot proves nothing about
      // whether a comparison actually happened.
      measured: info.measured === true,
      ...(mapping[sfinAccountId] ? { wfAccountId: mapping[sfinAccountId] } : {}),
    });
  }

  return {
    version: SIMPLEFIN_SYNC_VERSION,
    lastSyncAt: health?.lastSuccessAt ?? null,
    // Only when the READ failed. An unparseable or absent record is a genuine
    // "never synced"; a 401 is not.
    lastSyncUnreadable: !healthRead.read,
    // Nothing persists a per-run import/skip summary today — `sync_health`
    // carries timings and the last error, not counts — so this is honestly
    // `null` rather than a reconstructed guess. `/sync` reports its own run's
    // counts; adding a stored summary would mean a new field in a secret the
    // addon also reads, which is not this task's to change.
    lastSyncSummary: null,
    accounts,
    accountsWithoutBalance,
    // Same distinction one step further out: an empty `accounts` because the
    // snapshot said nothing, versus because it could not be read at all.
    accountBalancesUnreadable: !balancesRead.read,
    simplefinToday,
    uncategorizedCount: typeof uncategorized?.count === 'number' ? uncategorized.count : null,
    amazonUnparsed: typeof amazon?.unparsed === 'number' ? amazon.unparsed : null,
  };
}

/** Sent when `/report` has no digest to build: Telegram unconfigured or
 *  disabled, or no readable database. Names both places the fix lives, since
 *  neither is discoverable from a chat window. Deliberately NOT reachable from
 *  the daily-report switch any more — `/report` is on-demand and ignores it. */
const REPORT_UNAVAILABLE_REPLY =
  "Telegram reports are not configured — check budgets and the addon's Settings → Notifications.";

/** `/report`'s footer when the last-sync timestamp could not be READ. The digest
 *  above it is real; how fresh it is, we cannot say. `formatReportFooter`'s
 *  never-synced line would claim otherwise, which is the one thing this must not
 *  do — see `readLastSyncAt`. Keeps the `/sync` call to action, since pulling now
 *  is the answer either way. */
const REPORT_FOOTER_UNREADABLE_SYNC =
  'Could not read the last sync time, so how fresh this is unknown — /sync to pull new charges.';

/** One line for every way `/afford`'s arguments can fail to parse — see
 *  `parseAffordArgs`, which deliberately does not distinguish them. */
const AFFORD_USAGE_REPLY = 'Usage: /afford 20 shopping';

const SYNC_STARTED_REPLY = 'Syncing…';
const SYNC_ALREADY_RUNNING_REPLY = 'Already syncing — hang on.';

/**
 * `/sync` and the change log's 🔄 Sync now: one FORCED run through the shared
 * lock, joined when one is already running.
 *
 * Both handlers are attached to the run synchronously, BEFORE any caller
 * awaits, and in BOTH branches. That ordering is the point: a sync that
 * rejects while a caller is suspended would otherwise be an unhandled
 * rejection, which kills the daemon and stops bank syncing — the same hazard
 * the cron callbacks' `.catch` guards. It also makes `summary` a promise that
 * can only ever FULFIL, with a string.
 */
export function startTelegramSync(): { started: boolean; summary: Promise<string> } {
  const { started, result } = runCompanionSyncExclusive(() => runCompanionSync({ force: true, manual: true }));
  const summary = result.then(
    (r) => r.download ? formatSyncSkipReply(r.download.line) : formatSyncReply({
      imported: r.imported,
      skipped: r.skipped,
      driftAlerts: r.balanceDriftAlerts.length,
      errors: r.errors,
    }),
    // RAW error text: `formatSyncReply` escapes it itself.
    (err) => formatSyncReply({ imported: 0, skipped: 0, driftAlerts: 0, errors: [formatError(err)] }),
  );
  return { started, summary };
}

/** One line for every way `/newrule`'s arguments can fail to parse — see
 *  `parseNewRuleArgs`, which deliberately does not distinguish them. */
const NEWRULE_USAGE_REPLY = 'Usage: /newrule trader joes = groceries';

/** `/newrule` with no readable database. NOT the controller's "can't tell what
 *  needs a category": this command never lists transactions, it looks up the
 *  category the user named — and `getNativeSpendingCategories` answers `[]` for a
 *  path that is not there, so without this the reply would be a confident
 *  "No category starts with …" about a tree nobody managed to read. */
const NEWRULE_NO_DATABASE_REPLY =
  "The companion has no database access right now, so it can't look up your categories.";

/**
 * The Wealthfolio database path, or `null` when there is no usable database
 * access at all. Same `|| '/mnt/wealthfolio.db'` default and same `existsSync`
 * guard as every other db reader in this file (see the sync path's
 * `publishUncategorizedStatusForDbPath` call for why the default is safe).
 *
 * The `null` matters: the native readers return `[]` for a path that is not
 * there, so a caller that skipped this check would state — confidently and
 * falsely — that nothing needs a category, or that no such category exists.
 */
function categorizeDbPath(): string | null {
  const dbPath = wealthfolioDbPath();
  return existsSync(dbPath) ? dbPath : null;
}

/**
 * Everything the `/categorize` menu controller reads and writes, bound to one
 * `wfClient`. Exported for its own tests: `writeLedgerMerged`'s two reads are the
 * property this feature's worst historical bug turns on, and asserting them
 * needs the dep in hand rather than the controller wrapped around it.
 *
 * The two native readers are passed STRAIGHT THROUGH, not adapted: the
 * controller's `readRows`/`readCategories` signatures were written to match
 * `getNativeUncategorizedSpending`/`getNativeSpendingCategories` byte for byte,
 * and an adapter would be a second place for the window arguments to drift.
 *
 * The three writes bind the taxonomy (and, for a rule, the priority) here rather
 * than in the controller, so the menu machine never names a Wealthfolio taxonomy
 * id at all.
 */
export function buildCategorizeDeps(wfClient: WealthfolioClient): CategorizeDeps {
  const { readLedger, writeLedgerMerged } = dismissalLedgerAccess(wfClient);
  return {
    dbPath: categorizeDbPath,
    readRows: getNativeUncategorizedSpending,
    // The mirror reader, straight through for the same reason: it answers "what
    // is this row filed under right now", which is what both menus' Undo checks
    // before they un-file anything.
    readCategorized: getNativeCategorizedSpending,
    // Not "Sync bookkeeping": a category the sync files its own rows under is not one to pick (by name; the id lives in a secret).
    readCategories: (path) => withoutSyncBookkeeping(getNativeSpendingCategories(path)),
    // The income taxonomy, for money-in rows' first filings (a grant check is
    // not spending, and upstream refuses a spending category on it).
    readIncomeCategories: getNativeIncomeCategories,
    // Each row's guessed category (3): how you filed the same merchant before.
    readFilings: getNativePastFilings,
    // 1.61: the transaction screen's 🔎 Why? — the story as a new message.
    why: (activityId, send) => buildWhyMenu(wfClient).sendStory(activityId, send),
    readLedger,
    // The shared core, with its fresh second read — NOT a local copy, and never
    // `base` as `persisted`. See `dismissalLedgerAccess`.
    writeLedgerMerged,
    // The taxonomy DEFAULTS here rather than being required of the caller: every
    // path but one writes a spending category, and the exception — restoring a
    // reassignment that came from the income side — passes the taxonomy it read
    // off the row. Honouring the third argument is not optional: dropping it
    // would file an income restore as a spending assignment, which is the state
    // the restore exists to undo.
    assign: (activityId, categoryId, taxonomyId = SPENDING_TAXONOMY_ID) =>
      wfClient.assignActivityCategory(activityId, taxonomyId, categoryId),
    unassign: (activityId) => wfClient.unassignActivityCategory(activityId, SPENDING_TAXONOMY_ID),
    // The same DELETE, with the taxonomy chosen per call: a recategorize clears
    // whatever non-spending taxonomies the row turns out to be carrying.
    unassignTaxonomy: (activityId, taxonomyId) => wfClient.unassignActivityCategory(activityId, taxonomyId),
    createRule: (rule) => wfClient.createCategorizationRule({
      ...rule,
      taxonomyId: SPENDING_TAXONOMY_ID,
      // HIGHER PRIORITY WINS. Verified in upstream source rather than inferred:
      // `crates/spending/src/categorization_rules/matcher.rs` keeps the best
      // match with `Some(current) if rule.priority > current.priority => best =
      // Some(rule)`, and its unit test for that line is named
      // `higher_priority_wins`.
      //
      // So 50 is the LOSING end of the scale, which is the whole point: a rule
      // created by ONE TAP off a single transaction yields to anything the user
      // hand-tuned (60) and to the presets Wealthfolio ships (70–90). Nothing
      // deliberate is ever overridden by something tapped in a hurry; the tapped
      // rule only decides rows no other rule claims. Widening or promoting one is
      // a two-field edit in Wealthfolio's settings.
      //
      // A test pins this number (companion/src/index.test.ts) precisely because
      // the reasoning is invisible from here — upstream's ordering lives in
      // another repo, so a silent drift to, say, 150 would quietly start
      // outranking every rule Nick wrote by hand.
      priority: 50,
    }),
    // Every filing, move, Undo and rule this menu writes, as `actor: 'you'`.
    // Fire and forget: the append never rejects, and the menu must not wait on it.
    record: (draft) => { void recordCompanionChanges(wfClient, [draft]).catch(() => {}); },
    // 1.62 (W6): a payback writes the row and the overrides the sync reads, so
    // it runs like a fix — refused while the companion's own sync runs.
    payback: (choice) => runCompanionFixExclusive(
      () => filePayback(choice, companionPaybackIo(wfClient, log), new Date()),
      (): PaybackOutcome => ({ kind: 'refused', message: FIX_SYNC_RUNNING }),
    ),
    // W10: "Make every <pattern> deposit a payback" — the transaction rule the
    // sync applies on import, and Wealthfolio's category rule for paybacks.
    paybackRules: (input) => makePaybackRules(input, companionPaybackRulesIo(wfClient, log)),
    paybackBreadth: (input) => companionPaybackBreadth(wfClient, input),
    // Exactly as the sync path publishes it, so the tile the addon renders cannot
    // disagree with itself depending on which host last wrote it. Wrapped so it
    // can never throw: the controller already swallows a failure here, and this
    // keeps the "never throws" property true at the boundary too — a stale tile
    // must never cost the user the flow they are in.
    republish: async () => {
      try {
        await publishUncategorizedStatusForDbPath(
          wealthfolioDbPath(),
          (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
          (dbPath, start, end) => getNativeUncategorizedSpending(dbPath, start, end),
          readLedger,
          new Date(),
          getNativePastFilings,
        );
      } catch (err) {
        log(`Categorize menu: republishing the uncategorized status failed: ${formatError(err)}`);
      }
    },
    log,
  };
}

/** The menu controller, holding the chat's live session in memory. ONE per
 *  process in production (`buildTelegramListenerDeps` builds it once and gives it
 *  to both `onCommand` and `onMenuCallback`): a second instance would have its
 *  own session map, so a `/categorize` sent through one and a tap routed to the
 *  other could never find each other. */
export function buildCategorizeController(wfClient: WealthfolioClient): CategorizeController {
  return createCategorizeController(buildCategorizeDeps(wfClient));
}

/** `/pool <amount> <date>` and the pool question's Save: one write, one reply. */
async function applyPoolSet(wfClient: WealthfolioClient, amountCents: number, endDate: string): Promise<string> {
  const deps = poolReportDeps(wfClient, wealthfolioDbPath() ?? '');
  const style = await readGlyphStyle(wfClient);
  const cfg = {
    amountCents,
    // Today, deliberately: the pool is set when the disbursement is in hand,
    // and spending before today belongs to the OLD pool.
    startDate: new Date().toISOString().slice(0, 10),
    endDate,
  };
  await wfClient.setAddonSecret('simplefin-sync', SEMESTER_POOL_SECRET_KEY, JSON.stringify(cfg));
  const status = await readPoolStatus(deps, new Date()).catch(() => null);
  const line = status ? formatPoolLine(status, style) : null;
  return line ? `Pool set.\n${line}` : 'Pool set.';
}

/** `/pool off` and the clear question: empty string, not a delete — the
 *  secrets API has no delete, and parsePoolConfig reads '' as "no pool". */
async function applyPoolClear(wfClient: WealthfolioClient): Promise<string> {
  await wfClient.setAddonSecret('simplefin-sync', SEMESTER_POOL_SECRET_KEY, '');
  return 'Pool cleared — reports go back to budgets only.';
}

/** `/left`, `/afford` and the afford question read the same snapshot the
 *  daily digest is built from, so they can never disagree about "this week". */
async function readBudgetSnapshotWithStyle(wfClient: WealthfolioClient) {
  return {
    ...readBudgetSnapshot(wealthfolioDbPath(), new Date()),
    style: await readGlyphStyle(wfClient),
  };
}

/** One subscription write for the question flows, reported as an outcome so
 *  each flow can answer with the matching sentence. */
async function writeSubscriptionPrefs(
  wfClient: WealthfolioClient,
  edit: SubscriptionEdit,
): Promise<'ok' | 'unreadable' | 'invalid' | 'unreachable'> {
  const { get, set } = subscriptionSecrets(wfClient);
  try {
    await editSubscriptionPrefs(get, set, edit, new Date());
    return 'ok';
  } catch (err) {
    if (isUnreadablePrefsError(err)) return 'unreadable';
    if (err instanceof SubscriptionPrefsInvalidError) return 'invalid';
    log(`Subscription write failed: ${formatError(err)}`);
    return 'unreachable';
  }
}

const SUBSCRIPTION_INVALID_REPLY = "Couldn't save that — nothing was changed.";

/** The sentence for a write that did not go through. */
function subscriptionWriteFailure(outcome: 'unreadable' | 'invalid' | 'unreachable'): string {
  return outcome === 'unreadable' ? SUBSCRIPTIONS_UNREADABLE_REPLY
    : outcome === 'invalid' ? SUBSCRIPTION_INVALID_REPLY
    : SUBSCRIPTIONS_UNREACHABLE_REPLY;
}

/**
 * `/why` (1.61): one transaction's story. Stateless — every tap re-reads — so
 * any number of instances answer alike, and the categorize screen's 🔎 Why?
 * can build its own.
 */
export function buildWhyMenu(wfClient: WealthfolioClient): WhyMenu {
  const readers = () => companionStoryReaders(wfClient, wealthfolioDbPath());
  return createWhyMenu({
    search: (query, now) => companionTxSearch(readers(), query, now),
    story: (activityId, now) => companionTxStory(readers(), activityId, now),
    read: (now) => readCompanionChangeLog(wfClient, now),
    // R2: "Remove for good…" on a story.
    // Refused while the companion's own sync runs; a sync waits for it.
    remove: (activityId, fingerprint, now) => runCompanionFixExclusive(
      () => removeForGood(activityId, fingerprint, companionRemoveIo(wfClient, log), now),
      () => ({ ok: false, message: FIX_SYNC_RUNNING }),
    ),
    now: () => new Date(),
    log,
  });
}

/**
 * `/audit` (2c): why a balance or the month differs from Wealthfolio, and what
 * its Health page flags. Stateless — every tap re-reads — so the listener and
 * `/status`'s 🔎 buttons can share one instance or build their own.
 */
export function buildAuditMenu(wfClient: WealthfolioClient): AuditMenu {
  return createAuditMenu({
    ...auditMenuDeps(companionAuditReaders(wfClient, wealthfolioDbPath()), log),
    // R2: Link on the Health list, through the sync's own linker.
    // Refused while the companion's own sync runs; a sync waits for it.
    link: (pairs) => runCompanionFixExclusive(
      () => linkPairs(pairs, companionLinkIo(wfClient, log)),
      (): LinkRun => ({ total: pairs.length, linked: 0, changed: 0, failed: 0, done: [], lost: [], maybeLost: [], message: FIX_SYNC_RUNNING }),
    ),
  });
}

/**
 * `/budgets` (project 4): default monthly budgets suggested from the last 3
 * full months, for categories with none, applied over REST. Stateless — every
 * tap re-reads, and Apply re-reads the budget once more right before writing.
 */
export function buildBudgetsMenu(wfClient: WealthfolioClient): BudgetsMenu {
  return createBudgetsMenu(budgetsMenuDeps(companionBudgetReaders(wfClient, wealthfolioDbPath()), log));
}

/**
 * The bot's question flows, registered on ONE session holder. Like the
 * categorize controller, one instance must serve `onCommand`, `onText` and
 * `onMenuCallback`, or a question asked through one could never be answered
 * through another.
 */
export function buildAskSessions(
  wfClient: WealthfolioClient,
  controller: CategorizeController,
  why: WhyMenu = buildWhyMenu(wfClient),
): AskSessions {
  const asks = createAskSessions({
    log,
    firstQuestionNote: async () => {
      try {
        const tg = parseSecretJson<any>(await wfClient.getAddonSecret('simplefin-sync', 'telegram_config'), 'telegram_config');
        // Group chat ids are negative. Telegram's privacy mode delivers only
        // replies to the bot there, so a typed answer needs to be a reply.
        return Number(tg?.chatId) < 0 ? 'In a group, reply to this message to answer.' : null;
      } catch {
        return null;
      }
    },
  });
  asks.register('pool-set', async () => ({
    flow: buildPoolSetFlow(new Date()),
    onDone: async (a, send) => { await send(await applyPoolSet(wfClient, a.amount as number, a.until as string)); },
  }));
  asks.register('pool-clear', async () => ({
    flow: buildPoolClearFlow(),
    onDone: async (_a, send) => { await send(await applyPoolClear(wfClient)); },
  }));
  asks.register('newrule', async (_arg, send) => {
    const dbPath = categorizeDbPath();
    if (dbPath === null) {
      await send(NEWRULE_NO_DATABASE_REPLY);
      return null;
    }
    let categories;
    try {
      categories = withoutSyncBookkeeping(getNativeSpendingCategories(dbPath));
    } catch (err) {
      log(`Ask flow newrule: reading spending categories failed: ${formatError(err)}`);
      await send(NEWRULE_NO_DATABASE_REPLY);
      return null;
    }
    const today = new Date();
    const tomorrow = toDateString(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1));
    const quarterAgo = toDateString(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 90));
    // Quick picks are a convenience: an unreadable history costs the buttons,
    // never the question.
    let recent: ReturnType<typeof getNativeCategorizedSpending> = [];
    try {
      recent = getNativeCategorizedSpending(dbPath, quarterAgo, tomorrow);
    } catch (err) {
      log(`Ask flow newrule: reading recent filings failed: ${formatError(err)}`);
    }
    // The SAME one-year window transfer learning's preview counts over: a
    // rule is permanent, so the question is what it catches in general.
    const yearAgo = toDateString(new Date(today.getFullYear() - 1, today.getMonth(), today.getDate()));
    return {
      flow: buildNewRuleFlow({
        categories,
        mostUsed: mostUsedCategories(recent, categories),
        countMatches: (pattern) => countRulePatternMatches(dbPath, pattern, yearAgo, tomorrow).total,
      }),
      // Never writes a rule itself: the existing preview discloses what the
      // rule would file before anything is saved.
      onDone: (a, send) => controller.openRulePreview(a.pattern as string, a.category as string, send),
    };
  });
  // Bare /why (1.61): one question, then the results as a new message.
  asks.register('why', async () => ({
    flow: buildWhyFlow(),
    onDone: (a, send) => why.reply(a.query as string, send),
  }));
  asks.register('afford', async () => {
    const snapshot = await readBudgetSnapshotWithStyle(wfClient);
    return {
      flow: buildAffordFlow(snapshot.categories),
      onDone: async (a, send) => {
        // Re-read at Save: the questions may have taken minutes.
        const { categories, period, style } = await readBudgetSnapshotWithStyle(wfClient);
        await send(formatAffordReply(categories, period, style, (a.amount as number) / 100, a.query as string));
      },
    };
  });
  asks.register('sub-add', async (_arg, send) => {
    // Checked before the five questions, not after them: a document that
    // cannot be written must not cost the answers.
    const loaded = await loadSubscriptionPrefs(subscriptionSecrets(wfClient).get).catch(() => null);
    if (!loaded) {
      await send(SUBSCRIPTIONS_UNREACHABLE_REPLY);
      return null;
    }
    if (loaded.unreadable) {
      await send(SUBSCRIPTIONS_UNREADABLE_REPLY);
      return null;
    }
    return {
      flow: buildSubAddFlow(new Date()),
      onDone: async (a, reply) => {
        const entry: ManualSubscription = {
          id: newManualId(), name: a.name as string, cents: a.amount as number,
          cadence: a.cadence as Cadence, nextDate: a.nextDate as string,
        };
        const remind = (a.remind ?? null) as RemindDays | null;
        const outcome = await writeSubscriptionPrefs(wfClient, (p) => setRemind(addManual(p, entry), manualKey(entry.id), remind));
        if (outcome !== 'ok') {
          await reply(subscriptionWriteFailure(outcome));
          return;
        }
        await reply(
          `✍️ Added ${escapeMarkdown(entry.name)} — ${rosterMoney(entry.cents)} ${entry.cadence === 'yearly' ? 'a year' : 'a month'}, next charge ${shortDate(entry.nextDate)}.`,
          { inline_keyboard: [[SUBSCRIPTIONS_BUTTON]] },
        );
      },
    };
  });
  asks.register('sub-rename', async (arg, send) => {
    let read: RosterRead;
    try {
      read = await readRosterFor(wfClient, new Date());
    } catch (err) {
      log(`Ask flow sub-rename: reading failed: ${formatError(err)}`);
      await send(SUBSCRIPTIONS_UNREACHABLE_REPLY);
      return null;
    }
    if (read.unreadable) {
      await send(SUBSCRIPTIONS_UNREADABLE_REPLY);
      return null;
    }
    const entry = findRosterEntry(read.roster, arg ?? '');
    if (!entry) {
      await send(SUBSCRIPTIONS_RENAME_GONE_REPLY);
      return null;
    }
    return {
      flow: buildSubRenameFlow(entry.displayName),
      onDone: async (a, reply) => {
        const name = a.name as string;
        const outcome = await writeSubscriptionPrefs(wfClient, (p) => renameKey(p, entry.key, name));
        if (outcome !== 'ok') {
          await reply(subscriptionWriteFailure(outcome));
          return;
        }
        await reply(
          `✏️ Renamed ${escapeMarkdown(entry.displayName)} to ${escapeMarkdown(name)}.`,
          { inline_keyboard: [[undoRenameButton(entry.handle)], [SUBSCRIPTIONS_BUTTON]] },
        );
      },
    };
  });
  return asks;
}

/**
 * The bot's command handler: the listener's `onCommand` dependency.
 *
 * Every reply is produced by a formatter in shared/telegram-commands.ts, and
 * every value handed to one is RAW — those formatters own their own
 * `escapeMarkdown` calls, so pre-escaping here would double-escape and show the
 * user backslashes.
 *
 * Nothing is caught: the listener wraps this call, logs whatever escapes, and
 * apologises in the chat. A local catch per command would only duplicate that
 * and risk swallowing something the log needs.
 *
 * `controller` is a parameter so that the ONE instance
 * `buildTelegramListenerDeps` builds can serve both this handler and
 * `onMenuCallback` — a menu opened here and a tap routed there have to find the
 * same in-memory session. It defaults to a fresh one purely for callers that only
 * ever send commands (the tests that never tap a button).
 */
export function buildTelegramCommandHandler(
  wfClient: WealthfolioClient,
  controller: CategorizeController = buildCategorizeController(wfClient),
  asks: AskSessions = buildAskSessions(wfClient, controller),
  why: WhyMenu = buildWhyMenu(wfClient),
  audit: AuditMenu = buildAuditMenu(wfClient),
  budgets: BudgetsMenu = buildBudgetsMenu(wfClient),
): (cmd: ParsedCommand, reply: (text: string, keyboard?: InlineKeyboard) => Promise<void>) => Promise<void> {
  const budgetSnapshot = () => readBudgetSnapshotWithStyle(wfClient);

  return async (cmd, reply) => {
    switch (cmd.command) {
      // '/charts' is the advertised name; '/reports' survives as a silent
      // alias because it shipped first and muscle memory is cheap to honor.
      case 'charts':
      case 'reports': {
        // ONE command for the whole mobile surface: a tap-through chart menu,
        // led by the mini-app dashboard when its t.me link is configured
        // (env MINIAPP_LINK, minted once via BotFather /newapp).
        const link = process.env.MINIAPP_LINK;
        const rows: InlineKeyboard['inline_keyboard'] = [];
        if (link) rows.push([{ text: '📊 Open full dashboard', url: link } as never]);
        for (let i = 0; i < RENDERABLE_REPORT_IDS.length; i += 2) {
          rows.push(RENDERABLE_REPORT_IDS.slice(i, i + 2).map((id) => ({
            text: reportImageTitle(id),
            callback_data: `mrep:${id}`,
          })));
        }
        await reply('Your reports — tap one for a chart' + (link ? ', or open the full dashboard.' : '.'), { inline_keyboard: rows });
        return;
      }

      case 'report': {
        // `honorDailyReportSwitch: false` — the 8am schedule's off switch is not
        // an answer to "give me a report now". See composeDailyDigestMessage.
        // A preview, so the ledger audit's "first seen" memory is left alone:
        // asking for a report at 7am must not use up a "say once" finding
        // before the 8am report carries it.
        const digest = await composeDailyDigest(wfClient, {
          honorDailyReportSwitch: false,
          recordLedgerChecks: false,
          // The freshness footer below says when the data is from; "✅ synced
          // 3h ago" above it said the same thing a line earlier.
          healthFooter: 'failures-only',
        });
        if (digest === null) {
          await reply(REPORT_UNAVAILABLE_REPLY);
          return;
        }
        // The footer reads `last_sync_at` — the timestamp the sync itself
        // stamps — not `sync_health`, so it describes how fresh the DATA behind
        // the digest is rather than when a run last reported success.
        const lastSync = await readLastSyncAt(wfClient);
        const footer = lastSync.read
          ? formatReportFooter(lastSync.iso, new Date())
          : REPORT_FOOTER_UNREADABLE_SYNC;
        await reply(`${digest.text}\n\n${footer}`, digest.keyboard);
        return;
      }

      case 'left': {
        const { categories, period, style } = await budgetSnapshot();
        // `/left groceries 20` is `/afford 20 groceries`, asked where people
        // already look (1.57). Empty args mean the bare listing.
        const { query, amount } = parseLeftArgs(cmd.args, categories);
        await reply(amount !== undefined && query
          ? formatAffordReply(categories, period, style, amount, query)
          : formatLeftReply(categories, period, style, query));
        return;
      }

      case 'afford': {
        if (cmd.args.trim() === '') {
          await asks.start('afford', reply);
          return;
        }
        const parsed = parseAffordArgs(cmd.args);
        if (!parsed) {
          await reply(AFFORD_USAGE_REPLY);
          return;
        }
        const { categories, period, style } = await budgetSnapshot();
        await reply(formatAffordReply(categories, period, style, parsed.amount, parsed.query));
        return;
      }

      case 'pool': {
        const parsed = parsePoolArgs(cmd.args, new Date());
        if (parsed === null) {
          await reply(POOL_USAGE_REPLY);
          return;
        }
        if (parsed.kind === 'clear') {
          await reply(await applyPoolClear(wfClient));
          return;
        }
        if (parsed.kind === 'set') {
          await reply(await applyPoolSet(wfClient, parsed.amountCents, parsed.endDate));
          return;
        }
        const deps = poolReportDeps(wfClient, wealthfolioDbPath() ?? '');
        const style = await readGlyphStyle(wfClient);
        const status = await readPoolStatus(deps, new Date()).catch(() => null);
        const section = status ? formatPoolSection(status, style).trim() : '';
        // Bare /pool asks (1.60): the buttons start the questions; the
        // one-line forms above still work for anyone who knows them.
        if (section !== '') {
          await reply(section, { inline_keyboard: [[
            { text: '✏️ Set a new pool', callback_data: askStartData('pool-set') },
            { text: 'Clear pool', callback_data: askStartData('pool-clear') },
          ]] });
        } else {
          await reply(`No pool set.\n${POOL_USAGE_REPLY}`, { inline_keyboard: [[
            { text: '✏️ Set a pool', callback_data: askStartData('pool-set') },
          ]] });
        }
        return;
      }

      case 'subscriptions': {
        // Caught here, unlike most commands: "Couldn't reach Wealthfolio" is
        // the answer the design promises, not the listener's generic apology.
        let read: RosterRead;
        try {
          read = await readRosterFor(wfClient, new Date());
        } catch (err) {
          log(`/subscriptions: reading failed: ${formatError(err)}`);
          await reply(SUBSCRIPTIONS_UNREACHABLE_REPLY);
          return;
        }
        const screen = renderSubscriptionList(read, 0);
        await reply(screen.text, screen.keyboard);
        return;
      }

      case 'changes': {
        // Caught here, like /subscriptions: "Couldn't reach Wealthfolio" is the
        // answer, not the listener's generic apology.
        const now = new Date();
        let read: ChangeLogRead;
        try {
          read = await readCompanionChangeLog(wfClient, now);
        } catch (err) {
          log(`/changes: reading failed: ${formatError(err)}`);
          await reply(CHANGES_UNREACHABLE_REPLY);
          return;
        }
        const screen = renderChangesCommand(read, cmd.args, now);
        await reply(screen.text, screen.keyboard);
        return;
      }

      case 'why': {
        // Bare /why asks (1.61), like /newrule; words or an amount search.
        if (cmd.args.trim() === '') {
          await asks.start('why', reply);
          return;
        }
        await why.reply(cmd.args, reply);
        return;
      }

      case 'forecast': {
        // Project 5: the published forecast; "Couldn't reach Wealthfolio"
        // when not even that can be read. No buttons.
        let read: CashForecastRead;
        try {
          read = await readCashForecast(wfClient);
        } catch (err) {
          log(`/forecast: reading failed: ${formatError(err)}`);
          await reply(FORECAST_UNREACHABLE_REPLY);
          return;
        }
        await reply(formatForecastReply(read, new Date(), await readGlyphStyle(wfClient)));
        return;
      }

      case 'audit':
        // 2c: checked live; "Couldn't reach Wealthfolio" is the answer when it can't be.
        await audit.reply(reply);
        return;

      case 'budgets':
        // Project 4: the suggestions, or why there are none to show.
        await budgets.reply(reply);
        return;

      case 'status': {
        const input = await readStatusReplyInput(wfClient);
        const text = formatStatusReply(input, new Date());
        // 2c: a 🔎 under each account that is off opens why, as a new message.
        // None off, none sent: the reply keeps its one-argument shape.
        const keyboard = auditStatusKeyboard(input.accounts);
        await (keyboard ? reply(text, keyboard) : reply(text));
        return;
      }

      case 'dismissed': {
        const { readLedger } = dismissalLedgerAccess(wfClient);
        const ledger = await readLedger().catch(() => ({} as DismissalLedger));
        const now = Date.now();
        const rows = getNativeUncategorizedSpending(
          wealthfolioDbPath(),
          toDateString(new Date(now - DISMISSAL_MAX_AGE_DAYS * 86400_000)),
          toDateString(new Date(now + 86400_000)),
        )
          .filter((r) => r.activityId in ledger)
          // Most recently dismissed first: that is the one most likely to have
          // been a slip.
          .sort((a, b) => Date.parse(ledger[b.activityId]) - Date.parse(ledger[a.activityId]))
          .map((r) => ({
            activityId: r.activityId, description: descriptionFromComment(r.notes) || r.notes,
            amountCents: r.amountCents, date: r.date, accountName: r.accountName,
          }));
        const out = formatDismissedReply(rows);
        await reply(out.text, out.keyboard);
        return;
      }

      case 'categorize':
        // `reply` carries the keyboard now (Task 3's optional second argument),
        // so the menu arrives as a tappable message rather than a list of things
        // the user would have to answer in words. Everything the controller can
        // anticipate — no database, an unreadable ledger — it renders as text
        // through this same callback.
        await controller.open((text, keyboard) => reply(text, keyboard));
        return;

      case 'recategorize':
        // No database guard HERE, unlike `/newrule` below: this command reads
        // nothing itself. The controller's `dbPath` dep is `categorizeDbPath`,
        // which returns `null` for a missing mount, and the menu answers that
        // with its own recategorize-worded sentence ("…can't look up your
        // transactions") before it reads a single row. A second guard here would
        // need a second copy of that sentence, and two copies of one user-visible
        // string are how the two come to disagree.
        //
        // `args || undefined` for the same reason `/left` uses it: an empty
        // argument means the whole list, not a search for "".
        await controller.openRecategorize(cmd.args || undefined, (text, keyboard) => reply(text, keyboard));
        return;

      case 'newrule': {
        // Bare /newrule asks (1.60). The flow's own start checks the database
        // and says the same sentence the one-liner does when it is missing.
        if (cmd.args.trim() === '') {
          await asks.start('newrule', reply);
          return;
        }
        const parsed = parseNewRuleArgs(cmd.args);
        if (!parsed) {
          await reply(NEWRULE_USAGE_REPLY);
          return;
        }
        // Checked BEFORE the read, not after: `getNativeSpendingCategories`
        // answers `[]` for a path that is not there, and `[]` resolves every
        // query to a confident "no category starts with …".
        const dbPath = categorizeDbPath();
        if (dbPath === null) {
          await reply(NEWRULE_NO_DATABASE_REPLY);
          return;
        }
        // Guarded, and with the SAME sentence as a missing database: a locked or
        // corrupt file is another way of not being able to look the categories
        // up, and it must not surface as the listener's generic "Something went
        // wrong running that command" — which names neither the cause nor
        // anything the reader could do about it.
        let categories;
        try {
          categories = withoutSyncBookkeeping(getNativeSpendingCategories(dbPath));
        } catch (err) {
          log(`Categorize menu: reading spending categories for /newrule failed: ${formatError(err)}`);
          await reply(NEWRULE_NO_DATABASE_REPLY);
          return;
        }
        // The SAME resolver `/left` and `/afford` use, over the whole tree —
        // parents AND children, since "restaurants" is a child and is exactly
        // the kind of thing a rule targets. Two categories sharing a name (the
        // presets ship several `Other`s) come back AMBIGUOUS rather than as
        // whichever one the tree lists first, and the reply names each one's
        // parent so the reader can type one back qualified.
        //
        // The whole category side first, then `<category> in <account>` (M1):
        // a category named "Dine In Out" is never "Dine" in an account "Out".
        const target = resolveNewRuleCategory(parsed, (q) => resolveCategoryQuery(categories, q));
        // With THIS command's pointer, not `/left`'s: the tree resolved here
        // includes children, which `/left` never lists, so its default "…/left
        // lists them all" would send a reader who mistyped a subcategory to a
        // list that cannot contain it.
        const miss = formatCategoryQueryMiss(target.result, target.query, NEWRULE_CATEGORY_LIST_HINT);
        if (miss !== null) {
          await reply(miss);
          return;
        }
        const category = (target.result as { kind: 'one'; category: { id: string } }).category;
        // `… in <account>` (3, L5): the preview opens for that account only.
        // Archived accounts are not offered.
        let account: RuleAccount | undefined;
        const accountQuery = target.accountQuery;
        if (accountQuery) {
          let accounts: RuleAccount[];
          try {
            accounts = (await wfClient.getAccounts())
              .filter((a) => a.isArchived !== true)
              .map((a) => ({ id: a.id, name: String((a as { name?: unknown }).name ?? '') }))
              .filter((a) => a.name !== '');
          } catch (err) {
            log(`/newrule: reading accounts failed: ${formatError(err)}`);
            await reply(NEWRULE_ACCOUNTS_UNREADABLE);
            return;
          }
          const found = resolveAccountQuery(accounts, accountQuery);
          if (found.kind !== 'one') {
            await reply(formatAccountQueryMiss(found, accountQuery, accounts));
            return;
          }
          account = found.account;
        }
        // Never creates the rule outright: a rule files every uncategorized
        // match now AND on every future import, so the confirmation screen is
        // where that gets disclosed before anything is written.
        await controller.openRulePreview(parsed.pattern, category.id, (text, keyboard) => reply(text, keyboard), account);
        return;
      }

      case 'sync': {
        // MANUAL, unlike the cron tick (1.64, C6): no one-hour wall, so a `/sync`
        // typed twenty minutes after a scheduled run is not refused. The SimpleFin
        // budget applies: inside five minutes of the last download it is only a
        // re-check, and with the day's 20 used it is refused in one line. Still
        // forced, so it re-pulls the 30-day window as before.
        const { started, summary } = startTelegramSync();

        await reply(started ? SYNC_STARTED_REPLY : SYNC_ALREADY_RUNNING_REPLY);

        // NOT awaited, in either branch. A sync takes tens of seconds, and this
        // function runs inside the listener's poll loop — awaiting it would stop
        // the bot answering anything else for the whole run, including the
        // `/status` a user naturally sends next. Firing the follow-up is exactly
        // what `onCommand`'s contract blesses: the injected `reply` never
        // rejects (the listener wraps it), and `summary` cannot reject either,
        // so nothing here can become an unhandled rejection. The `.catch` is
        // belt-and-braces only because that guarantee lives in another module —
        // it logs rather than swallows, and cannot itself throw.
        void summary
          .then((text) => reply(text))
          .catch((err) => log(`Telegram /sync summary could not be delivered: ${formatError(err)}`));
        return;
      }

      case 'help':
      default:
        // An unknown command gets the same menu, with a line naming what was not
        // understood — a typo is the likeliest reason anyone lands here.
        await reply(formatHelpReply(cmd.command === 'help' ? undefined : cmd.command));
    }
  };
}

/** How long a Wealthfolio session is reused before `ensureSession` refreshes it.
 *  The listener wakes roughly every 50 seconds, so a login per wake would be
 *  ~1,700 pointless authentications a day; a wf_session JWT, meanwhile, does not
 *  outlive a process that runs for weeks. Half an hour sits between the two. */
const LISTENER_SESSION_MAX_AGE_MS = 30 * 60 * 1000;

/** When each client last tried to sign in again for Home Assistant's reads and
 *  writes, when one last worked, and the one in progress, which concurrent
 *  refused reads share. */
const haSignedInAt = new WeakMap<WealthfolioClient, number>();
const haSignInWorkedAt = new WeakMap<WealthfolioClient, number>();
const haSigningIn = new WeakMap<WealthfolioClient, Promise<unknown>>();
/** A request refused this soon after a sign-in that worked was most likely sent
 *  before it: retried as it is, without signing in again. */
const HA_FRESH_SIGN_IN_MS = 60 * 1000;

/**
 * Home Assistant's secret reads and writes on `client`: one refused for an
 * expired session is retried once, after signing in again (at most once per 15
 * minutes per client, see `haMaySignIn`; concurrent refusals share one sign-in),
 * or straight away when a sign-in worked in the last minute (it was most likely
 * sent before that sign-in).
 */
export function haIoFor(client: WealthfolioClient) {
  return haSecretIo(client, () => {
    const running = haSigningIn.get(client);
    if (running) return running;
    if (Date.now() - (haSignInWorkedAt.get(client) ?? 0) < HA_FRESH_SIGN_IN_MS) return Promise.resolve();
    if (!haMaySignIn(haSignedInAt.get(client) ?? 0)) return Promise.reject(new Error('signed in again too recently'));
    haSignedInAt.set(client, Date.now());
    const signIn = signInWealthfolio(client)
      .then((how) => { haSignInWorkedAt.set(client, Date.now()); return how; })
      .finally(() => haSigningIn.delete(client));
    haSigningIn.set(client, signIn);
    return signIn;
  });
}

/**
 * Signs `client` in: the API key when set, else the password. With neither,
 * nothing: a Wealthfolio server without authentication needs no sign-in.
 * Resolves which one it used.
 */
export async function signInWealthfolio(client: WealthfolioClient): Promise<'key' | 'password' | 'none'> {
  const key = process.env.WEALTHFOLIO_API_KEY;
  if (key) {
    (client as unknown as { token: string }).token = key;
    return 'key';
  }
  const password = resolvePassword();
  if (!password) return 'none';
  await client.login(password);
  return 'password';
}

/**
 * A Wealthfolio session for a long-lived caller of `client`: `ensure` signs in
 * when the last sign-in is older than `maxAgeMs`, and `expire` makes the next
 * `ensure` sign in again (after a read that failed). Rejects with `noPassword`
 * when there is neither credential.
 */
export function wealthfolioSession(client: WealthfolioClient, maxAgeMs: number, noPassword: string) {
  let establishedAt = 0;
  return {
    async ensure(): Promise<void> {
      if (Date.now() - establishedAt < maxAgeMs) return;
      if (await signInWealthfolio(client) === 'none') throw new Error(noPassword);
      establishedAt = Date.now();
    },
    expire(): void {
      establishedAt = 0;
    },
  };
}

/** The receipt reader, shared by the listener (photos, taps) and the schedule (drain, after-sync filing). */
let sharedReceiptHost: ReturnType<typeof createReceiptHost> | null = null;

/** The Telegram bot's token and chat, or null when Telegram is off. */
async function readTelegramTarget(wfClient: WealthfolioClient): Promise<{ botToken: string; chatId: string } | null> {
  const tg = parseSecretJson<any>(await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null), 'telegram_config');
  return tg?.botToken && tg?.chatId && tg.enabled !== false ? { botToken: String(tg.botToken), chatId: String(tg.chatId) } : null;
}

/** The receipt reader over the companion's client, database and bot (companion/src/receipt-host.ts). */
export function buildReceiptHost(wfClient: WealthfolioClient): ReturnType<typeof createReceiptHost> {
  return createReceiptHost({
    io: {
      get: (key) => wfClient.getAddonSecret('simplefin-sync', key),
      set: (key, value) => wfClient.setAddonSecret('simplefin-sync', key, value),
    },
    fetchImpl: fetch,
    downloadPhoto: async (fileId) => {
      const tg = await readTelegramTarget(wfClient);
      if (!tg) throw new Error('Telegram is not set up');
      const signal = AbortSignal.timeout(60_000);
      const meta = await fetch(`https://api.telegram.org/bot${tg.botToken}/getFile?file_id=${encodeURIComponent(fileId)}`, { signal }).then((r) => r.json()) as any;
      if (!meta?.ok || typeof meta.result?.file_path !== 'string') throw new Error(`Telegram getFile failed: ${meta?.description ?? 'no file path'}`);
      const res = await fetch(`https://api.telegram.org/file/bot${tg.botToken}/${meta.result.file_path}`, { signal });
      if (!res.ok) throw new Error(`downloading the photo failed: HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    send: async (text, keyboard) => {
      const tg = await readTelegramTarget(wfClient);
      if (!tg) return;
      const result = await sendTelegramMessage(tg.botToken, tg.chatId, text, undefined, keyboard).catch((err) => ({ ok: false, description: formatError(err) }));
      if (!result.ok) log(`Receipt reader: a message was not delivered: ${result.description}`);
    },
    // The sync's own bookkeeping category is left out, as in the other categorizers: Spending excludes it.
    categories: () => withoutSyncBookkeeping(getNativeSpendingCategories(wealthfolioDbPath())).map((c) => ({ id: c.id, name: c.name, parentId: c.parentId })),
    spendRows: (from, to) => getNativeSpendRows(wealthfolioDbPath(), from, to),
    spendingAccountIds: () => getNativeSpendingSettings(wealthfolioDbPath()).spendingAccountIds,
    cashAccounts: async () => (await wfClient.getAccounts())
      .filter((a) => a.accountType === 'CASH' && !a.isArchived && a.isActive !== false)
      .map((a) => ({ id: a.id, name: a.name ?? a.id, currency: a.currency || 'USD' })),
    feedAccountIds: async () => Object.values((await new RestSyncStore(wfClient).getAccountMapping()) ?? {}),
    wf: {
      replaceSplits: (id, lines) => wfClient.replaceActivitySplits(id, lines),
      clearSplits: (id) => wfClient.clearActivitySplits(id),
      spendingCategoryOf: async (id) => (await wfClient.getActivityAssignments(id)).find((a) => a.taxonomyId === 'spending_categories')?.categoryId ?? null,
      assign: (id, categoryId) => wfClient.assignActivityCategory(id, 'spending_categories', categoryId),
      // One request per row: each new id then belongs to exactly the row that asked for it.
      create: async (writes) => {
        const ids: string[] = [];
        for (const write of writes) {
          const res = await wfClient.saveMany({ creates: [write] });
          const id = res.created[0]?.id;
          if (res.errors.length || typeof id !== 'string') {
            if (ids.length) await wfClient.saveMany({ deleteIds: ids }).catch(() => {});
            throw new Error(String(res.errors[0]?.message ?? 'create refused'));
          }
          ids.push(id);
        }
        return ids;
      },
      remove: async (ids) => {
        const res = await wfClient.saveMany({ deleteIds: ids });
        if (res.errors.length) throw new Error(String(res.errors[0]?.message ?? 'delete refused'));
      },
    },
    log,
    now: () => new Date(),
    randomId: () => Math.random().toString(36).slice(2, 10).padEnd(8, '0'),
  });
}

/**
 * Everything `startTelegramListener` needs, built around one `wfClient`.
 *
 * A function rather than an object literal inside the startup block for one
 * reason: the startup block never runs under vitest, and the auth handling below
 * is the part most likely to fail silently in production, so it has to be
 * reachable from a test.
 *
 * The session handling is the substance here. The cron callbacks re-login on
 * every tick because the JWT does not outlive a long-running process; the
 * listener has no ticks — it starts once and reads secrets forever — so it
 * refreshes its own session, and distinguishes THREE outcomes that a naive
 * implementation collapses into one silent idle:
 *
 *  - the config secret is absent or Telegram is off → `null`, the listener's
 *    "idle, re-check in 60s" state, logged once as unconfigured;
 *  - the config secret cannot be READ → throw, so the listener's backoff path
 *    logs it in words that name the cause, and the session is discarded so the
 *    next cycle re-authenticates instead of waiting out the 30-minute window.
 *    Returning `null` here was the trap: the listener would log "no Telegram
 *    configuration yet" ONCE and then idle forever on a 401 — a bot that looks
 *    perfectly healthy and answers nothing, which is exactly what the session
 *    refresh exists to prevent;
 *  - there is nothing to log in WITH → throw, and never mark the session
 *    established, so it is retried. `validateStartupEnv` already proved one of
 *    the three credentials was configured, so this state means
 *    `WEALTHFOLIO_PASSWORD_FILE` is unreadable right now — and `resolvePassword`
 *    re-reads that file on every call, so it can become readable later.
 */
export function buildTelegramListenerDeps(wfClient: WealthfolioClient): TelegramListenerDeps {
  const session = wealthfolioSession(
    wfClient,
    LISTENER_SESSION_MAX_AGE_MS,
    'no Wealthfolio password available (WEALTHFOLIO_PASSWORD / WEALTHFOLIO_PASSWORD_FILE unreadable) '
      + '— the Telegram bot cannot read its own configuration until it can authenticate',
  );

  /** ONE controller for both entry points below: it holds the chat's menu
   *  session in memory, so a `/categorize` answered through `onCommand` and the
   *  tap that arrives through `onMenuCallback` must reach the same instance or
   *  every button would answer "that menu expired". */
  const categorize = buildCategorizeController(wfClient);

  /** `/why`: stateless, but one instance serves commands, answers and taps. */
  const why = buildWhyMenu(wfClient);
  /** `/audit` (2c) and `/status`'s 🔎 buttons: stateless too. */
  const audit = buildAuditMenu(wfClient);
  /** `/budgets` (project 4): stateless too. */
  const budgets = buildBudgetsMenu(wfClient);
  /** ONE question slot for commands, plain answers and taps alike. */
  const asks = buildAskSessions(wfClient, categorize, why);
  const runCommand = buildTelegramCommandHandler(wfClient, categorize, asks, why, audit, budgets);
  /** The receipt reader: photos arrive through `onPhoto`, its buttons through `onMenuCallback`. */
  const receipts = sharedReceiptHost ??= buildReceiptHost(wfClient);

  /** The Amazon label picker. Shares the `cz:` callback prefix, so
   *  `onMenuCallback` below asks it first and only then falls through to the
   *  transaction menu. One instance, because its sessions map a tapped button
   *  back to the label the notice was about. */
  const transferLearning: TransferLearning = sharedTransferLearning = createTransferLearning({
    // Its own store over the listener's long-lived client: `RestSyncStore` is a
    // thin wrapper over addon secrets, and the one inside `runCompanionSync` is
    // scoped to a single run.
    countMatches: async (pattern: string) => {
      const dbPath = wealthfolioDbPath();
      // A year back: a rule is permanent, so the question is what it catches in
      // general, not what one month happens to contain.
      const end = new Date();
      const start = new Date(end.getFullYear() - 1, end.getMonth(), end.getDate());
      return countRulePatternMatches(dbPath, pattern, toDateString(start), toDateString(new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1)));
    },
    readRules: () => new RestSyncStore(wfClient).getMappingRules(),
    writeRules: (rules) => new RestSyncStore(wfClient).setMappingRules(rules),
    log,
    // Fire and forget: the append never rejects, and the reply must not wait on it.
    record: (draft) => { void recordCompanionChanges(wfClient, [draft]).catch(() => {}); },
  });

  const amazonLabels: AmazonLabelMenu = sharedAmazonLabelMenu = createAmazonLabelMenu({
    // No `.catch` and no `parseSecretJson`: a missing secret already reads null, and a failed or unreadable read
    // must reject. The menu writes back what this returns plus one override, so "unset" would drop the password.
    readConfig: async () => parseAmazonConfigForWrite(
      await wfClient.getAddonSecret('simplefin-sync', AMAZON_CONFIG_SECRET_KEY),
    ),
    writeConfig: (next) => wfClient.setAddonSecret(
      'simplefin-sync', AMAZON_CONFIG_SECRET_KEY, JSON.stringify(next),
    ),
    readLabels: () => wfClient.getAddonSecret('simplefin-sync', AMAZON_LABELS_SECRET_KEY)
      .then((raw) => parseSecretJson<any>(raw, AMAZON_LABELS_SECRET_KEY) ?? {})
      .catch(() => ({})),
    writeLabels: (map) => wfClient.setAddonSecret(
      'simplefin-sync', AMAZON_LABELS_SECRET_KEY, JSON.stringify(map),
    ),
    mainCategories: async () => {
      const dbPath = wealthfolioDbPath();
      const now = new Date();
      const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      return getNativeCategoryCatalog(dbPath, ym)
        .filter((c) => c.parent === null)
        .map((c) => c.name)
        .sort((a, b) => a.localeCompare(b));
    },
    log,
  });

  /** The Amazon items menu (#96): the notice's Change buttons. Built with the listener so the sync's notice and the
   *  taps share one instance. */
  const amazonItems: AmazonItemsMenu = sharedAmazonItemsMenu = createAmazonItemsMenu({
    categories: async () => withoutSyncBookkeeping(getNativeSpendingCategories(wealthfolioDbPath()))
      .map((c) => ({ id: c.id, name: c.name, parentId: c.parentId })),
    wf: amazonItemsWriter(wfClient),
    currentFiling: (activityId) => liveItemFiling(wfClient, activityId),
    remember: async (filing) => {
      const list = parseAmazonItemFilings(await wfClient.getAddonSecret('simplefin-sync', AMAZON_ITEM_FILINGS_SECRET_KEY));
      await wfClient.setAddonSecret('simplefin-sync', AMAZON_ITEM_FILINGS_SECRET_KEY, JSON.stringify(withAmazonItemFiling(list, filing)));
    },
    // Fire and forget: the append never rejects, and the reply must not wait on it.
    record: (draft) => { void recordCompanionChanges(wfClient, [draft]).catch(() => {}); },
    log,
  });

  // The morning report's "Show what to fix" button. Stateless — every tap
  // re-judges the findings — so it needs no session and survives restarts.
  const findings: FindingsMenu = createFindingsMenu({
    current: async (now) => {
      const deps = findingsDeps(wfClient);
      const { health, healthUnreadable } = await readSyncHealth(deps);
      // Never records "first seen": a tap is a look, not the scheduled report.
      return gatherFindings(deps, now, { recordLedgerChecks: false, health, healthUnreadable });
    },
    snooze: (key, now) => updateSnoozes(findingsDeps(wfClient), now, (current) => withSnooze(current, key, now)),
    unsnoozeAll: (now) => updateSnoozes(findingsDeps(wfClient), now, () => ({})),
    // 1.65 C: the override the change log's Undo writes, through the one re-reading writer.
    markNotTransfer: (fix, now) => markNotTransferExclusive(wfClient, fix, now),
    makeTransfer: (fix, ui) => transferLearning.openForCandidate({
      description: fix.description,
      amountCents: Math.round(fix.amount * 100),
      activityType: fix.activityType,
      accountName: '',
    }, ui),
    pickCategory: (activityId, chatId, ui) => categorize.openForActivity(activityId, chatId, ui.send),
    now: () => new Date(),
    log,
  });

  // `/subscriptions` and the report buttons into it. Stateless like the
  // findings menu: every tap re-reads, so it survives restarts.
  const subscriptions: SubscriptionsMenu = createSubscriptionsMenu({
    read: (now) => readRosterFor(wfClient, now),
    edit: (edit, now) => {
      const { get, set } = subscriptionSecrets(wfClient);
      return editSubscriptionPrefs(get, set, edit, now);
    },
    now: () => new Date(),
    log,
  });

  // `/changes`. Stateless: every tap re-reads the log, so it survives restarts.
  // Undo and Redo run here (R2) through the shared runner; Sync now is /sync.
  const changes: ChangesMenu = createChangesMenu({
    read: (now) => readCompanionChangeLog(wfClient, now),
    undo: (entry, entries, op, variant) => {
      const run = () => runChangeUndo(entry, entries, op, companionUndoIo(wfClient, wealthfolioDbPath(), undefined, log), variant);
      // A removal's Undo/Redo writes the row and the skip list the sync reads,
      // a payback's the row and the overrides: refused while the companion's
      // own sync runs, and a sync waits for it.
      return entry.kind === 'transaction-removed' || entry.kind === 'payback-filed'
        ? runCompanionFixExclusive(run, (): UndoOutcome => ({ ok: false, message: FIX_SYNC_RUNNING }))
        : run();
    },
    ruleFiledCount: async (entry) => companionRuleFiledCount(wealthfolioDbPath(), entry),
    syncNow: () => startTelegramSync(),
    now: () => new Date(),
    log,
  });

  const ensureSession = () => session.ensure();

  return {
    fetchImpl: fetch,
    // The companion's own SYNCHRONOUS logger, and never wrapped in an `async`
    // function: the listener's `safeLog` guards a THROWN error, and a rejected
    // promise from an async logger would sail straight past that guard —
    // void-return bivariance lets one through the type unnoticed.
    log,
    // Re-read every idle cycle, so configuring or disabling Telegram in the
    // addon takes effect within a minute instead of at the next restart.
    readConfig: async () => {
      await ensureSession();
      let raw: string | null;
      try {
        raw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_config');
      } catch (err) {
        // Discarded, not kept: an expired token is the likeliest cause, and the
        // next cycle must be allowed to re-authenticate immediately.
        session.expire();
        throw new Error(
          `could not read telegram_config from Wealthfolio — a session or connectivity problem, `
          + `not a missing configuration: ${formatError(err)}`,
        );
      }
      const tg = parseSecretJson<any>(raw, 'telegram_config');
      // `enabled === false` idles the listener for the same reason it silences
      // every other Telegram path in this file: the user turned the bot off.
      if (!tg?.botToken || !tg?.chatId || tg.enabled === false) return null;
      return {
        botToken: String(tg.botToken),
        chatId: String(tg.chatId),
        // Nothing writes this today; it is read so that a config which later
        // carries the bot's @name makes `/cmd@SomeOtherBot` fall through
        // instead of being answered. Undefined means "answer any @suffix".
        botName: tg.botName ? String(tg.botName) : undefined,
      };
    },
    readOffset: async () => {
      const raw = await wfClient.getAddonSecret('simplefin-sync', 'telegram_update_offset');
      const n = Number(raw);
      return raw != null && raw !== '' && Number.isFinite(n) ? n : null;
    },
    writeOffset: async (n) => {
      await wfClient.setAddonSecret('simplefin-sync', 'telegram_update_offset', String(n));
    },
    applyDismissal: (activityId) => applyTelegramDismissal(wfClient, activityId),
    // The /reports image path: cube from the published secret (no DB read),
    // SVG from the shared renderer, PNG via resvg — dynamically imported so
    // environments without the binary degrade to a notice, not a crash.
    renderReportImage: async (reportId: string) => {
      const cube = parseReportCube(
        await wfClient.getAddonSecret('simplefin-sync', REPORT_CUBE_SECRET_KEY).catch(() => null),
      );
      if (!cube) return null;
      const view = sliceCubeMonths(cube, reportId === 'pool-burndown' ? 'pool' : 12);
      const svg = renderReportSvg(view, reportId, { width: 900, height: 520 });
      if (!svg) return null;
      try {
        const { Resvg } = await import('@resvg/resvg-js');
        // loadSystemFonts + an explicit default: the image ships ttf-dejavu
        // precisely so text renders — resvg drops text silently otherwise.
        const png: Uint8Array = new Resvg(svg, {
          font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' },
        }).render().asPng();
        // The caption carries the latest numbers — a photo has no hover.
        return { png, title: reportImageCaption(view, reportId) };
      } catch (err) {
        log(`Report image rasterizer unavailable: ${formatError(err)}`);
        return null;
      }
    },
    recordMiniappUser: async (userId: number) => {
      const raw = await wfClient.getAddonSecret('simplefin-sync', 'miniapp_users').catch(() => null);
      let ids: number[] = [];
      try {
        const v = JSON.parse(raw ?? '[]');
        if (Array.isArray(v)) ids = v.filter((n) => typeof n === 'number');
      } catch { /* rebuilt fresh */ }
      if (!ids.includes(userId)) {
        await wfClient.setAddonSecret('simplefin-sync', 'miniapp_users', JSON.stringify([...ids, userId]));
      }
    },
    undoDismissal: (activityId) => undoTelegramDismissal(wfClient, activityId),
    // A command while a question is open drops the question first and says
    // so in one line — the command itself then runs exactly as it would have.
    onCommand: async (cmd, reply) => {
      // `/cancel` is a quiet alias for dropping the open question; it never
      // reaches /help's "Unknown command".
      if (cmd.command === 'cancel') {
        await reply(asks.cancelForCommand() ? CANCELLED : NOT_WAITING);
        return;
      }
      if (asks.cancelForCommand()) await reply(CANCELLED_EARLIER);
      await runCommand(cmd, reply);
    },
    onText: (text, reply, ctx) => asks.onText(text, reply, ctx),
    onPhoto: (photo, reply) => receipts.onPhoto(photo, reply),
    // Every `cz:` tap, including the import notice's `Categorize these` (which
    // the controller special-cases into a FRESH message — the notice is not the
    // menu). Written as a lambda rather than `categorize.onCallback` so the
    // controller keeps its own `this`, and so `messageId` — which the listener
    // lifts off an untrusted payload and can therefore be `undefined` under its
    // `number` type — is passed straight through and never branched on here.
    //
    // The notice's OTHER button is answered here rather than in the controller
    // for one reason: the scope it opens (`lastImportTxIds`) is this module's
    // state, and the controller names no import at all. It gets the same
    // treatment `cz:open` gets inside the controller — matched BEFORE any session
    // lookup, because this button outlives every menu render and every restart
    // and must never answer "that menu expired", and rendered with `ui.send`
    // because editing would draw the menu over the notice and destroy the only
    // record in the chat of what just imported.
    onMenuCallback: async (cb, ui) => {
      // `cz:rc:` is the receipt reader's, before anything that would read it as an expired menu.
      if (receipts.handles(cb.data)) {
        await receipts.onCallback(cb, ui);
        return;
      }
      // First: `cz:ak:` is the question engine's, and the transaction menu
      // below would read it as an expired menu.
      if (asks.handles(cb.data)) {
        await asks.onCallback(cb, ui);
        return;
      }
      // Before the transaction menu: both ride the `cz:` prefix, and the
      // transaction menu treats anything it does not recognise as an expired
      // session — which would silently swallow every Amazon tap.
      if (amazonLabels.handles(cb.data)) {
        await amazonLabels.onCallback(cb, ui);
        return;
      }
      // `cz:ai:` (#96) likewise.
      if (amazonItems.handles(cb.data)) {
        await amazonItems.onCallback(cb, ui);
        return;
      }
      if (transferLearning.handles(cb.data)) {
        await transferLearning.onCallback(cb, ui);
        return;
      }
      if (findings.handles(cb.data)) {
        await findings.onCallback(cb, ui);
        return;
      }
      // `cz:sb:` before the transaction menu, which reads any `cz:` data it
      // does not know as an expired session.
      if (subscriptions.handles(cb.data)) {
        await subscriptions.onCallback(cb, ui);
        return;
      }
      // `cz:cl:` likewise, before the transaction menu's fallthrough.
      if (changes.handles(cb.data)) {
        await changes.onCallback(cb, ui);
        return;
      }
      // `cz:wy:` (1.61) likewise.
      if (why.handles(cb.data)) {
        await why.onCallback(cb, ui);
        return;
      }
      // `cz:au:` (2c) likewise: /audit and /status's 🔎 buttons.
      if (audit.handles(cb.data)) {
        await audit.onCallback(cb, ui);
        return;
      }
      // `cz:bg:` (project 4) likewise: /budgets.
      if (budgets.handles(cb.data)) {
        await budgets.onCallback(cb, ui);
        return;
      }
      if (cb.data !== RECATEGORIZE_ENTRY_CALLBACK) {
        await categorize.onCallback(cb, ui);
        return;
      }
      try {
        // `ui.send` verbatim, not a wrapper: the menu calls it with ONE argument
        // when there is no keyboard, and that arity is observable.
        await categorize.openRecategorizeForTxIds(lastImportTxIds, ui.send);
      } catch (err) {
        // The menu returns its anticipated failures as text, so reaching here
        // means something unforeseen threw. The listener's own catch deliberately
        // sends nothing, so without the `answer` below the tapped button would
        // spin until Telegram gave up on it.
        log(`Categorize menu: opening the recategorize list from the import notice failed: ${formatError(err)}`);
      }
      // No toast: the new message IS the feedback, and a toast on top of it would
      // be a second notification for one tap.
      await ui.answer();
    },
    // A plain `setTimeout` promise, which cannot reject. The listener hardened
    // itself against a rejecting `sleep` precisely so nobody makes this one
    // abortable to shorten `stop()`; see `pause` in telegram-listener.ts.
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as any).cause ? ` (${(err as any).cause?.message ?? (err as any).cause})` : '';
    return `${err.message}${cause}`;
  }
  return String(err);
}

// Guard ensures this block does not execute during vitest runs.
if (!process.env.VITEST) {
  const schedule = process.env.SYNC_SCHEDULE ?? '0 */6 * * *';
  const dailySchedule = process.env.DAILY_REPORT_SCHEDULE ?? '0 8 * * *';
  // SUNDAY EVENING, not Saturday morning. Both reports define a week as
  // Monday–Sunday (`mondayOnOrBefore`), so a Saturday send summarised a week
  // with two days still to run: the check-in would land, and the next two
  // daily digests would go on showing leftover for the same week — reported
  // live as "the weekly arrived, then the daily said $5 left in the week".
  // 20:00 Sunday is the last useful moment inside that week: the figures are
  // effectively final, and it lands while there is still time to act on them
  // before Monday.
  const weeklySchedule = process.env.WEEKLY_REPORT_SCHEDULE ?? '0 20 * * 0'; // Sunday 8pm
  const monthlySchedule = process.env.MONTHLY_REPORT_SCHEDULE ?? '0 9 1 * *'; // 1st of the month, 9am

  try {
    validateStartupEnv();
  } catch (err) {
    console.error(`[simplefin-sync] Startup error: ${(err as Error).message}`);
    process.exit(1);
  }
  for (const warning of startupWarnings()) log(`WARNING: ${warning}`);

  const apiUrl = process.env.WEALTHFOLIO_API_URL ?? '';
  const wfClient = createWealthfolioClient(apiUrl);

  // Version FIRST in the banner: "which build is running?" is the first
  // question any live diagnosis asks, and until 1.7.0 the only answer was
  // grepping compiled JavaScript inside the container.
  if (!existsSync(wealthfolioDbPath())) {
    // Loud, not fatal: a bind-mount can appear moments after the container
    // starts, and refusing to boot would turn that race into a crash loop. But
    // every report built against a missing file describes a perfectly
    // healthy-looking empty month, so the one thing this must never be is
    // quiet.
    log(`ERROR: Wealthfolio database not found at ${wealthfolioDbPath()} — reports will be empty until it appears. Check the volume mount and WEALTHFOLIO_DB_PATH.`);
  }
  log(`Starting companion v${SIMPLEFIN_SYNC_VERSION} — sync schedule: ${schedule}, daily report schedule: ${dailySchedule}, weekly report schedule: ${weeklySchedule}, monthly report schedule: ${monthlySchedule}`);
  const profileId = profileIdFromEnv(process.env);
  if (profileId) log(`Syncing Wealthfolio profile ${profileId}; its database file is checked against Wealthfolio before use.`);
  // Only the running daemon checks for updates; see updateCheckDeps.
  updateCheckDeps.armed = true;

  // The Telegram mini app's dashboard, served only when a port is configured
  // — zero new surface otherwise. Auth is Telegram's own initData signature
  // plus the /reports allowlist; see reports-server.ts.
  const miniappPort = Number(process.env.MINIAPP_PORT);
  if (Number.isFinite(miniappPort) && miniappPort > 0) {
    const { createServer } = await import('node:http');
    const serverDeps = {
      botToken: async () => {
        const tg = parseSecretJson<{ botToken?: string }>(
          await wfClient.getAddonSecret('simplefin-sync', 'telegram_config').catch(() => null),
          'telegram_config',
        );
        return tg?.botToken ?? null;
      },
      allowedUserIds: async () => {
        const raw = await wfClient.getAddonSecret('simplefin-sync', 'miniapp_users').catch(() => null);
        let ids: number[] = [];
        try {
          const v = JSON.parse(raw ?? '[]');
          if (Array.isArray(v)) ids = v.filter((n) => typeof n === 'number');
        } catch { /* env additions below */ }
        for (const part of (process.env.MINIAPP_USER_IDS ?? '').split(',')) {
          const n = Number(part.trim());
          if (Number.isFinite(n) && n !== 0 && !ids.includes(n)) ids.push(n);
        }
        return ids;
      },
      readCube: async () => parseReportCube(
        await wfClient.getAddonSecret('simplefin-sync', REPORT_CUBE_SECRET_KEY).catch(() => null),
      ),
      readLayout: async () => parseBudgetLayout(
        await wfClient.getAddonSecret('simplefin-sync', 'budget_layout').catch(() => null),
      ),
      writeLayout: async (next: import('../../shared/budget-layout.js').BudgetLayout) => {
        await wfClient.setAddonSecret('simplefin-sync', 'budget_layout', JSON.stringify(next));
      },
      readCustomReports: async () => parseCustomReports(
        await wfClient.getAddonSecret('simplefin-sync', 'custom_reports').catch(() => null),
      ),
      // The document the card and the bot edit. A failed read renders the page
      // with nothing hidden rather than no page.
      readSubscriptionPrefs: async () =>
        (await loadSubscriptionPrefs(subscriptionSecrets(wfClient).get).catch(() => null))?.prefs ?? emptySubscriptionPrefs(),
    };
    createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 65_536) req.destroy();
      });
      req.on('end', () => {
        void handleReportsRequest(serverDeps, {
          method: req.method ?? 'GET',
          path: (req.url ?? '/').split('?')[0],
          body,
        }).then((out) => {
          res.writeHead(out.status, { 'Content-Type': out.contentType });
          res.end(out.body);
        }).catch((err) => {
          log(`Mini app request failed: ${formatError(err)}`);
          res.writeHead(500);
          res.end('error');
        });
      });
    }).listen(miniappPort, () => log(`Mini app dashboard listening on :${miniappPort}`));
  }

  // The status page (#51), served only when STATUS_PORT is set. Read-only and
  // unauthenticated by design: it serializes the in-memory run record and
  // nothing else; see status-server.ts.
  const statusConfig = statusServerConfig();
  if (statusConfig && 'warning' in statusConfig) {
    log(`WARNING: ${statusConfig.warning}`);
  } else if (statusConfig) {
    startStatusServer({ ...statusConfig, version: SIMPLEFIN_SYNC_VERSION, read: () => syncStatus.snapshot(), log });
  }

  cron.schedule(schedule, () => {
    // Exclusive: `/sync` (Task 6) can fire in between two schedule ticks, and
    // the two must share one lock rather than run two syncs against the same
    // SimpleFin session and database at once.
    // After it, a confirmed receipt whose card charge just arrived is filed.
    runCompanionSyncExclusive().result
      .then(() => sharedReceiptHost?.retryWaiting())
      .catch((err) => log(`Sync error: ${formatError(err)}`));
  });

  // The receipt reader's queue: a photo sent while the reading computer was
  // asleep is read within 5 minutes of it waking. Never rejects.
  cron.schedule('*/5 * * * *', () => {
    void sharedReceiptHost?.tick();
  });

  // Home Assistant: alerts the add-on queued (it cannot reach Home Assistant
  // itself) go out within minutes instead of at the next sync. This client is
  // not the sync's: `haIoFor` signs it in when a read or write is refused for
  // an expired or never-started session, at most once per 15 minutes. It never
  // logs for an install without Home Assistant.
  cron.schedule('*/5 * * * *', () => {
    if (!haDrainDue()) return;
    drainHomeAssistant(haIoFor(wfClient))
      .then((n) => { if (n > 0) log(`Home Assistant: sent ${n} alert(s).`); })
      .catch((err) => { if (haKnownSetUp()) log(`Home Assistant delivery failed, will retry: ${formatError(err)}`); });
  });

  cron.schedule(dailySchedule, () => {
    log('Triggering scheduled daily spending check (per-category weekly envelope)...');
    const loginPromise = signInWealthfolio(wfClient);
    loginPromise
      .then(() => sendDailyTelegramReport(wfClient))
      .catch((err) => log(`Daily report error: ${formatError(err)}`));
  });

  cron.schedule(weeklySchedule, () => {
    log('Triggering scheduled weekly budget summary report...');
    const loginPromise = signInWealthfolio(wfClient);
    loginPromise
      .then(() => sendWeeklyTelegramReport(wfClient))
      .catch((err) => log(`Weekly report error: ${formatError(err)}`));
  });

  cron.schedule(monthlySchedule, () => {
    log('Triggering scheduled monthly wrap-up report (previous month)...');
    const loginPromise = signInWealthfolio(wfClient);
    // The `.catch` is the whole point of the chain: a rejection escaping a cron
    // callback is an unhandled rejection, which takes the daemon down and stops
    // syncing entirely over a failed report.
    loginPromise
      .then(() => sendMonthlyTelegramReport(wfClient))
      .catch((err) => log(`Monthly report error: ${formatError(err)}`));
  });

  /**
   * The bot's slash commands, and now the ONLY consumer of this token's
   * `getUpdates` stream, dismiss buttons included. Telegram serves that
   * stream to exactly ONE reader, so the once-per-sync poll this replaces had to
   * go in the same commit: two readers means 409s and a bot that appears to
   * ignore every command, none means dismiss buttons stop working.
   *
   * Deliberately never stopped. `stop()` waits out the in-flight long poll — up
   * to ~60 seconds — so hanging a SIGTERM handler on it would either delay
   * every container restart by a minute or, with a timeout, be a promise nobody
   * finishes waiting for. The process exiting drops the connection, which is all
   * the shutdown this loop needs.
   */
  startTelegramListener(buildTelegramListenerDeps(wfClient));

  // Run initial sync on startup — through the same guard as the cron tick and
  // `/sync`, so a command arriving while this is still running joins it instead
  // of starting a second sync against the same SimpleFin session and database.
  // The `.catch` is not optional: an unhandled rejection here takes the daemon
  // down and stops syncing entirely.
  runCompanionSyncExclusive().result
    .then(() => sharedReceiptHost?.retryWaiting())
    .catch((err) => log(`Initial sync error: ${formatError(err)}`));
}
