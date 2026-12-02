import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AMAZON_ITEMS_SINCE, AMAZON_SUBCATEGORIES_SINCE, companionFilesAmazonItems, companionFilesAmazonSubcategories,
  addonUnderstandsDividends, companionReadsOpenAiReceipts, companionReadsReceipts, companionUnderstandsDividends, RECEIPTS_SINCE,
  companionSendsToHomeAssistant, companionUnderstandsIgnoreRules, companionUnderstandsLoanBalances, companionUnderstandsRelinks,
  DIVIDEND_SECURITIES_SINCE, HOME_ASSISTANT_SINCE, OPENAI_RECEIPTS_SINCE,
  IGNORE_RULES_SINCE, LOAN_BALANCES_SINCE, RELINKS_SINCE, SIMPLEFIN_SYNC_VERSION,
} from './version.js';

describe('SIMPLEFIN_SYNC_VERSION', () => {
  /**
   * The whole point of this constant is that ONE number describes a build. A
   * companion running unidentifiable code cost a diagnostic detour on
   * 2026-08-06: `companion/package.json` has read `1.0.1` since the project
   * started, so "which build is deployed?" could only be answered by grepping
   * compiled JavaScript for a feature-specific string.
   *
   * These tests fail the moment a release bumps the manifest and forgets this
   * file, which is the only way the guarantee survives contact with a release
   * checklist.
   */
  const root = join(__dirname, '..');
  const readVersion = (file: string) =>
    JSON.parse(readFileSync(join(root, file), 'utf8')).version as string;

  it('matches manifest.json, which is what Wealthfolio installs', () => {
    expect(SIMPLEFIN_SYNC_VERSION).toBe(readVersion('manifest.json'));
  });

  it('matches package.json, which is what names the built zip', () => {
    expect(SIMPLEFIN_SYNC_VERSION).toBe(readVersion('package.json'));
  });

  it('is a plain semver triple, so it can be compared and displayed as-is', () => {
    expect(SIMPLEFIN_SYNC_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('isNewerVersion', () => {
  it('orders semver numerically, not lexically', async () => {
    const { isNewerVersion } = await import('./version.js');
    expect(isNewerVersion('1.34.0', '1.33.0')).toBe(true);
    expect(isNewerVersion('1.33.0', '1.34.0')).toBe(false);
    expect(isNewerVersion('1.34.0', '1.34.0')).toBe(false);
    // The lexical trap: '1.9.0' > '1.10.0' as strings.
    expect(isNewerVersion('1.10.0', '1.9.0')).toBe(true);
    expect(isNewerVersion('2.0.0', '1.99.0')).toBe(true);
  });

  it('rejects anything that is not a plain x.y.z', async () => {
    // The comparison feeds an "update available" line from an external API
    // response — a malformed tag must never manufacture an upgrade prompt.
    const { isNewerVersion } = await import('./version.js');
    expect(isNewerVersion('', '1.33.0')).toBe(false);
    expect(isNewerVersion('v1.34.0-rc1', '1.33.0')).toBe(false);
    expect(isNewerVersion('banana', '1.33.0')).toBe(false);
  });
});

describe('versionMismatchNotice', () => {
  it('stays quiet when the tab matches the companion, or no companion has run', async () => {
    const { versionMismatchNotice } = await import('./version.js');
    expect(versionMismatchNotice('1.57.0', '1.57.0', '1.57.0')).toBeNull();
    expect(versionMismatchNotice('1.57.0', null, null)).toBeNull();
  });

  it('tells a stale tab to reload when the new zip is already installed', async () => {
    // The case the morning report could never tell apart from "no tab open".
    const { versionMismatchNotice } = await import('./version.js');
    const notice = versionMismatchNotice('1.57.0', '1.58.0', '1.58.0');
    expect(notice?.tone).toBe('reload');
    expect(notice?.text).toMatch(/Reload/);
    expect(notice?.text).not.toContain('.zip');
  });

  it('names the zip when the installed addon is the old one', async () => {
    const { versionMismatchNotice } = await import('./version.js');
    const notice = versionMismatchNotice('1.57.0', '1.58.0', '1.57.0');
    expect(notice?.tone).toBe('upload');
    expect(notice?.text).toContain('simplefin-sync-1.58.0.zip');
  });

  it('offers both remedies when the installed version is unknown', async () => {
    const { versionMismatchNotice } = await import('./version.js');
    const notice = versionMismatchNotice('1.57.0', '1.58.0', null);
    expect(notice?.text).toMatch(/Reload/);
    expect(notice?.text).toContain('simplefin-sync-1.58.0.zip');
  });

  it('points at the companion image when this tab is the newer half', async () => {
    // The old footer said "rebuild the companion" whichever half was behind.
    const { versionMismatchNotice } = await import('./version.js');
    const notice = versionMismatchNotice('1.58.0', '1.57.0', '1.58.0');
    expect(notice?.tone).toBe('companion');
    expect(notice?.text).toMatch(/pull the new companion image/);
  });
});

describe('hostTakesCardTransferOut', () => {
  it('is true from Wealthfolio 3.10.0, and false for an older or unknown host', async () => {
    const { hostTakesCardTransferOut } = await import('./version.js');
    expect(hostTakesCardTransferOut('3.10.0')).toBe(true);
    expect(hostTakesCardTransferOut(' 3.10.1 ')).toBe(true);
    expect(hostTakesCardTransferOut('3.9.1')).toBe(false);
    expect(hostTakesCardTransferOut('3.10.0-beta.1')).toBe(false);
    expect(hostTakesCardTransferOut(null)).toBe(false);
  });
});

describe('the ignore rules gate', () => {
  it('opens at the release whose companion obeys them, and with no companion at all', () => {
    expect(companionUnderstandsIgnoreRules(IGNORE_RULES_SINCE)).toBe(true);
    expect(companionUnderstandsIgnoreRules(` ${IGNORE_RULES_SINCE} `)).toBe(true);
    expect(companionUnderstandsIgnoreRules('9.0.0')).toBe(true);
    expect(companionUnderstandsIgnoreRules('1.65.0')).toBe(false);
    expect(companionUnderstandsIgnoreRules('garbage')).toBe(false);
    expect(companionUnderstandsIgnoreRules(null)).toBe(true);
  });
});

describe('the loan balances gate', () => {
  it('opens at the release whose companion reads loan links, and with no companion at all', () => {
    expect(companionUnderstandsLoanBalances(LOAN_BALANCES_SINCE)).toBe(true);
    expect(companionUnderstandsLoanBalances('9.0.0')).toBe(true);
    expect(companionUnderstandsLoanBalances('1.67.1')).toBe(false);
    expect(companionUnderstandsLoanBalances('garbage')).toBe(false);
    expect(companionUnderstandsLoanBalances(null)).toBe(true);
  });
});

describe('the re-link gate', () => {
  it('opens at the release whose companion reads confirmed re-links, and with no companion at all', () => {
    expect(companionUnderstandsRelinks(RELINKS_SINCE)).toBe(true);
    expect(companionUnderstandsRelinks('9.0.0')).toBe(true);
    expect(companionUnderstandsRelinks('1.67.1')).toBe(false);
    expect(companionUnderstandsRelinks('garbage')).toBe(false);
    expect(companionUnderstandsRelinks(null)).toBe(true);
  });
});

describe('the dividend gate', () => {
  it('opens on each side only once the other writer books dividends too', () => {
    expect(companionUnderstandsDividends(DIVIDEND_SECURITIES_SINCE)).toBe(true);
    expect(companionUnderstandsDividends('1.68.0')).toBe(false);
    expect(companionUnderstandsDividends(null)).toBe(true);
    expect(addonUnderstandsDividends(DIVIDEND_SECURITIES_SINCE)).toBe(true);
    expect(addonUnderstandsDividends('1.68.0')).toBe(false);
    expect(addonUnderstandsDividends(null)).toBe(false);
  });
});

describe('the receipt reader gate', () => {
  it('opens at the release whose companion reads receipts, and never without a companion', () => {
    expect(companionReadsReceipts(RECEIPTS_SINCE)).toBe(true);
    expect(companionReadsReceipts('1.71.0')).toBe(false);
    expect(companionReadsReceipts(null)).toBe(false);
  });
});

describe('companionFilesAmazonSubcategories', () => {
  it('needs a companion of AMAZON_SUBCATEGORIES_SINCE or newer', () => {
    const [maj, min] = AMAZON_SUBCATEGORIES_SINCE.split('.').map(Number);
    expect(companionFilesAmazonSubcategories(AMAZON_SUBCATEGORIES_SINCE)).toBe(true);
    expect(companionFilesAmazonSubcategories(`${maj}.${min - 1}.9`)).toBe(false);
    expect(companionFilesAmazonSubcategories(null)).toBe(false);
  });
});

describe('the Home Assistant gate', () => {
  it('opens only with a companion that drains the outbox', () => {
    expect(companionSendsToHomeAssistant(HOME_ASSISTANT_SINCE)).toBe(true);
    expect(companionSendsToHomeAssistant('1.73.0')).toBe(false);
    expect(companionSendsToHomeAssistant(null)).toBe(false);
  });
});

describe('companionReadsOpenAiReceipts', () => {
  it('needs a companion of OPENAI_RECEIPTS_SINCE or newer', () => {
    const [maj, min] = OPENAI_RECEIPTS_SINCE.split('.').map(Number);
    expect(companionReadsOpenAiReceipts(OPENAI_RECEIPTS_SINCE)).toBe(true);
    expect(companionReadsOpenAiReceipts(`${maj}.${min - 1}.9`)).toBe(false);
    expect(companionReadsOpenAiReceipts(null)).toBe(false);
  });
});

describe('companionFilesAmazonItems (#96)', () => {
  it('needs a companion of 1.80.0 or newer', () => {
    expect(AMAZON_ITEMS_SINCE).toBe('1.80.0');
    expect(companionFilesAmazonItems('1.80.0')).toBe(true);
    expect(companionFilesAmazonItems(' 1.81.2 ')).toBe(true);
    expect(companionFilesAmazonItems('1.79.0')).toBe(false);
    expect(companionFilesAmazonItems(null)).toBe(false);
  });
});
