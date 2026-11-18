/**
 * Validate the default VAT rates a migrated Shopware database holds against the rates the
 * responsible tax authorities publish. `tax_rule` is the only baseline; the workflow dumps it from
 * a freshly migrated database and passes it in with `--current`.
 *
 * Standard-rate findings are authoritative. Reduced-rate findings are review candidates — see
 * parseTedbRates.
 *
 * Exit codes: 0 the rates match, 1 a difference was found, 2 a source was unreachable, malformed or
 * frozen and nothing was compared.
 *
 * Usage: node check-vat-rates.ts --current <path-to-db-dump.json> [--date YYYY-MM-DD]
 */

import { appendFileSync, readFileSync } from 'node:fs';

// ── The published sources ────────────────────────────────────────────────────────────────────────

const TEDB_ENDPOINT = 'https://ec.europa.eu/taxation_customs/tedb/ws/';

/** Without this header TEDB answers with a bare HTTP 404 instead of a SOAP fault. */
const TEDB_SOAP_ACTION = 'urn:ec.europa.eu:taxud:tedb:services:v1:VatRetrievalService/RetrieveVatRates';

const TEDB_SERVICE_NS = 'urn:ec.europa.eu:taxud:tedb:services:v1:IVatRetrievalService';

/**
 * The request root sits in the service namespace but every one of its children sits in the types
 * namespace. Mixing them fails validation with "TEDB-ERR-2 - Request is not valid".
 */
const TEDB_TYPES_NS = 'urn:ec.europa.eu:taxud:tedb:services:v1:IVatRetrievalService:types';

/** TEDB reports Greece under its vehicle-registration code; Shopware uses the ISO 3166-1 code. */
const ISO_OVERRIDES: Record<string, string> = { EL: 'GR' };

/**
 * TEDB's coverage in TEDB's own codes, not the list of countries to check — that comes from the
 * database dump, so a country added to Shopware cannot fall outside the check.
 */
export const TEDB_MEMBER_STATES = [
    'AT',
    'BE',
    'BG',
    'CY',
    'CZ',
    'DE',
    'DK',
    'EE',
    'EL',
    'ES',
    'FI',
    'FR',
    'HR',
    'HU',
    'IE',
    'IT',
    'LT',
    'LU',
    'LV',
    'MT',
    'NL',
    'PL',
    'PT',
    'RO',
    'SE',
    'SI',
    'SK',
];

/**
 * TEDB still answers for "UK", but every field of that record is frozen at 2020-01-01 — correct
 * today only because the UK has not moved its standard rate since 2011.
 */
const GOVUK_ENDPOINT = 'https://www.gov.uk/api/content/vat-rates';

const UK_ISO = 'GB';

const TEDB_COVERAGE = new Set(TEDB_MEMBER_STATES.map((code) => ISO_OVERRIDES[code] ?? code));

const TEDB_CODES: Record<string, string> = Object.fromEntries(
    Object.entries(ISO_OVERRIDES).map(([tedbCode, iso]) => [iso, tedbCode]),
);

export function tedbRequestCodes(isoCodes: string[]): string[] {
    return isoCodes.filter((iso) => TEDB_COVERAGE.has(iso)).map((iso) => TEDB_CODES[iso] ?? iso);
}

/**
 * Shipping a rate no authority publishes is a legitimate state, so this is reported rather than
 * failed on — but reported it must be, or a newly added ISO code goes unchecked for good.
 */
export function unvalidatedCountries(isoCodes: string[]): string[] {
    return isoCodes.filter((iso) => !TEDB_COVERAGE.has(iso) && iso !== UK_ISO).sort();
}

/**
 * A fully migrated database holds entire-country rules for the EU27 plus the UK. A shorter dump
 * means the migration did not complete, which must never read as "no drift" — the countries to
 * check come from this dump, so a truncated one would otherwise shrink the whole run in silence.
 */
const MIN_EXPECTED_COUNTRIES = 28;

/** The tax classes Migration1589359936AddTaxCountryRules bound the rates to. */
export const STANDARD_TAX_CLASS = 'Standard rate';
const REDUCED_TAX_CLASSES = ['Reduced rate', 'Reduced rate 2'];

// ── What a source has to look like to be believed ────────────────────────────────────────────────

/** Above this the payload was misread, not a member state being unusual; Hungary holds the EU maximum at 27%. */
const MAX_PLAUSIBLE_RATE = 30;

/**
 * TEDB reports the start of the validity period covering the query, not the queried date. A record
 * nobody maintains keeps answering HTTP 200 with an old start, which is how the frozen UK record
 * gives itself away.
 */
const MAX_PERIOD_AGE_IN_MONTHS = 24;

// ── Types ────────────────────────────────────────────────────────────────────────────────────────

export type CountryRates = {
    iso: string;
    standard: string;
    reduced: string[];
};

/** The standard rate always holds a single value; one shape for both kinds means one formatter. */
export type Finding = {
    iso: string;
    current: string[];
    published: string[];
};

export type FindingKind = 'standard' | 'reduced';

export type Diff = Record<FindingKind, Finding[]>;

/** A row of the `tax_rule` dump the workflow produces. */
export type CurrentRateRow = {
    iso: string;
    taxClass: string;
    taxRate: number | string;
};

/**
 * Anything that is not a verdict about the rates — unreachable endpoint, unparseable payload, frozen
 * record. Mapped to exit 2, so a broken source is never reported as a rate change.
 */
export class SourceError extends Error {}

// ── Rate values ──────────────────────────────────────────────────────────────────────────────────

/**
 * One canonical textual form, so the 19, "19" and "19.000" that the database, TEDB and GOV.UK
 * respectively hand over all compare equal. 19.0 -> "19", 9.50 -> "9.5".
 */
export function canonicalRate(value: number | string): string {
    const parsed = typeof value === 'number' ? value : Number(value);

    if (!Number.isFinite(parsed)) {
        throw new SourceError(`unreadable rate value "${String(value)}"`);
    }

    // Three decimals: what `tax_rule`.`tax_rate` stores, as a DOUBLE(10,3).
    return String(Number(parsed.toFixed(3)));
}

export function sortRates(rates: string[]): string[] {
    return [...new Set(rates)].sort((a, b) => Number(a) - Number(b));
}

function assertPlausible(rate: string, context: string): string {
    const value = Number(rate);

    if (value <= 0 || value > MAX_PLAUSIBLE_RATE) {
        throw new SourceError(`the VAT rate "${rate}" ${context} is outside the plausible range`);
    }

    return rate;
}

// ── TEDB ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * The `comment` field carries two unrelated things: a territorial qualifier ("VAT - Canary Islands -")
 * and an HTML legal citation marking the *national* rate ("<p>Art. 47 of the VAT Act.</p>", used by
 * BE, CZ, FR, IE, LU and LV). Only the former may be discarded — a plain "has a comment" test loses
 * Belgium's real 21%.
 */
const TERRITORIAL_COMMENT = /^VAT\s+-\s+.+?-\s*$/u;

const RESULT_BLOCK = /<vatRateResults\b[^>]*>([\s\S]*?)<\/vatRateResults>/g;
const SOAP_FAULT = /<(?:[\w.-]+:)?Fault\b[^>]*>[\s\S]*?<faultstring>([\s\S]*?)<\/faultstring>/i;

function decodeXmlEntities(text: string): string {
    return text
        .replace(/&lt;/gu, '<')
        .replace(/&gt;/gu, '>')
        .replace(/&quot;/gu, '"')
        .replace(/&apos;/gu, "'")
        .replace(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&amp;/gu, '&');
}

export function isTerritorialComment(comment: string): boolean {
    return TERRITORIAL_COMMENT.test(decodeXmlEntities(comment).trim());
}

export function buildTedbEnvelope(isoCodes: string[], date: string): string {
    const codes = isoCodes.map((iso) => `<t:isoCode>${iso}</t:isoCode>`).join('');

    // `from` plus `to` rather than `situationOn`, which the schema marks deprecated.
    return (
        '<?xml version="1.0" encoding="UTF-8"?>' +
        `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:svc="${TEDB_SERVICE_NS}" xmlns:t="${TEDB_TYPES_NS}">` +
        '<soapenv:Body><svc:retrieveVatRatesReqMsg>' +
        `<t:memberStates>${codes}</t:memberStates><t:from>${date}</t:from><t:to>${date}</t:to>` +
        '</svc:retrieveVatRatesReqMsg></soapenv:Body></soapenv:Envelope>'
    );
}

function element(xml: string, name: string): string | null {
    const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'u').exec(xml);

    return match ? match[1] : null;
}

/**
 * Scoped to the `<rate>` element, never to the whole entry: an entry whose `<rate>` carries no
 * `<value>` still carries `<cnCodes><code><value>0004</value></code></cnCodes>`, and a search across
 * the entry reads that goods code as a 4% rate — low enough to pass both plausibility guards.
 */
function rateChild(block: string, name: string): string | null {
    const rate = element(block, 'rate');
    const value = rate === null ? null : element(rate, name);

    return value === null ? null : value.trim();
}

/** `situationOn` arrives with a trailing UTC offset, e.g. "2026-07-01+02:00". */
function periodStart(block: string): Date {
    const raw = (element(block, 'situationOn') ?? '').trim().slice(0, 10);
    const parsed = new Date(`${raw}T00:00:00Z`);

    if (!/^\d{4}-\d{2}-\d{2}$/u.test(raw) || Number.isNaN(parsed.getTime())) {
        throw new SourceError(`unreadable situationOn value "${raw}"`);
    }

    return parsed;
}

function assertFresh(newestPeriod: Date | null, queriedOn: Date): void {
    if (newestPeriod === null) {
        throw new SourceError(`no TEDB rate period had started on ${isoDate(queriedOn)}`);
    }

    const oldestAcceptable = new Date(queriedOn.getTime());
    oldestAcceptable.setUTCMonth(oldestAcceptable.getUTCMonth() - MAX_PERIOD_AGE_IN_MONTHS);

    if (newestPeriod < oldestAcceptable) {
        throw new SourceError(
            `TEDB looks frozen: its newest rate period starts ${isoDate(newestPeriod)}, ` +
                `which is more than ${MAX_PERIOD_AGE_IN_MONTHS} months before ${isoDate(queriedOn)}`,
        );
    }
}

/**
 * TEDB answers ~40 entries per country, nearly all scoped to a CN code, a CPA code, a product
 * category or a single territory; taking the first `DEFAULT` entry reports Spain at 7% (Canary
 * Islands) instead of 21%. These rules were validated against all 27 member states.
 *
 * Standard rate: `DEFAULT`, no category, no goods codes, non-territorial comment, and exactly one
 * distinct value must remain.
 *
 * Reduced rates: `REDUCED_RATE` entries carrying a CN or CPA code — a national reduced rate always
 * does and a territorial one never does, which excludes AT 19% (Jungholz), EL 17% (Aegean) and PT
 * 16%/22% (Azores, Madeira) — plus non-territorial `SUPER_REDUCED_RATE` entries, which must NOT
 * require codes, since Spain's 4% sits on a category alone. Shopware ships ES 4% and LU 3% as
 * ordinary reduced rates, so super-reduced is folded in.
 *
 * `PARKING_RATE` is excluded by type, which does not make the list authoritative: BE 12%, EL 13%
 * and PT 13% are each reported both as a parking rate and as a genuine reduced rate against goods
 * codes, and LU 14% is only the intermediate rate yet is reported the same way. Nothing in TEDB's
 * fields separates those, so a reduced-rate difference is a candidate to adjudicate, never a
 * correction to apply.
 */
export function parseTedbRates(xml: string, queriedOn: Date): Map<string, CountryRates> {
    const fault = SOAP_FAULT.exec(xml);
    if (fault) {
        throw new SourceError(`TEDB returned a SOAP fault: ${decodeXmlEntities(fault[1]).trim()}`);
    }

    const blocks = [...xml.matchAll(RESULT_BLOCK)].map((match) => match[0]);
    if (blocks.length === 0) {
        throw new SourceError('the TEDB response contains no vatRateResults');
    }

    const collected = new Map<string, { standard: string[]; reduced: string[] }>();
    let newestPeriod: Date | null = null;

    for (const block of blocks) {
        const member = (element(block, 'memberState') ?? '').trim().toUpperCase();
        if (member === '') {
            continue;
        }

        // A period that has not started yet must not count towards freshness either, or one
        // announced rate change would hide a frozen record.
        const period = periodStart(block);
        if (period.getTime() <= queriedOn.getTime() && (newestPeriod === null || period > newestPeriod)) {
            newestPeriod = period;
        }

        // NOT_APPLICABLE, OUT_OF_SCOPE and EXEMPTED entries carry no value.
        const rawValue = rateChild(block, 'value');
        if (rawValue === null || rawValue === '') {
            continue;
        }

        const iso = ISO_OVERRIDES[member] ?? member;
        const type = rateChild(block, 'type');
        const comment = element(block, 'comment');
        const territorial = comment !== null && isTerritorialComment(comment);
        const hasGoodsCodes = /<(?:cnCodes|cpaCodes)[\s>]/u.test(block);
        const hasCategory = /<category[\s>]/u.test(block);
        const value = canonicalRate(rawValue);

        let country = collected.get(iso);
        if (!country) {
            country = { standard: [], reduced: [] };
            collected.set(iso, country);
        }

        if (type === 'DEFAULT' && !territorial && !hasCategory && !hasGoodsCodes) {
            country.standard.push(value);
        } else if (type === 'REDUCED_RATE' && !territorial && hasGoodsCodes) {
            country.reduced.push(value);
        } else if (type === 'SUPER_REDUCED_RATE' && !territorial) {
            country.reduced.push(value);
        }
    }

    assertFresh(newestPeriod, queriedOn);

    const rates = new Map<string, CountryRates>();

    for (const [iso, country] of collected) {
        const distinct = sortRates(country.standard);

        if (distinct.length === 0) {
            throw new SourceError(`TEDB reported no standard VAT rate for "${iso}"`);
        }

        if (distinct.length > 1) {
            throw new SourceError(
                `TEDB reported more than one national standard VAT rate for "${iso}": ${distinct.join(', ')}`,
            );
        }

        const standard = assertPlausible(distinct[0], `TEDB reports as the standard rate of "${iso}"`);

        rates.set(iso, {
            iso,
            standard,
            reduced: sortRates(country.reduced).filter((rate) => Number(rate) < Number(standard)),
        });
    }

    return rates;
}

// ── GOV.UK ───────────────────────────────────────────────────────────────────────────────────────

function readRate(text: string, pattern: RegExp, what: string): string {
    const match = pattern.exec(text);

    if (!match) {
        throw new SourceError(`${what} could not be read from the GOV.UK page`);
    }

    return assertPlausible(canonicalRate(match[1]), `the GOV.UK page reports as ${what}`);
}

/**
 * The answer box and the one-line summary are both hand-maintained, so the standard rate is read
 * from each and the two must agree. The reduced rate is anchored on its table label, which keeps
 * the page's historical note about the 2011 increase from 17.5% out of the result.
 */
export function parseGovUkRates(payload: string): CountryRates {
    let decoded: unknown;

    try {
        decoded = JSON.parse(payload);
    } catch {
        throw new SourceError('the GOV.UK response is not valid JSON');
    }

    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
        throw new SourceError('the GOV.UK response is not a JSON object');
    }

    const record = decoded as { description?: unknown; details?: { body?: unknown } };
    const body = record.details?.body;
    const summary = record.description;

    if (typeof body !== 'string' || typeof summary !== 'string') {
        throw new SourceError('the GOV.UK response carries no rate description');
    }

    const standard = readRate(
        body,
        /standard\s+VAT\s+rate\s+is\s*(?:<[^>]+>\s*)*(\d+(?:\.\d+)?)\s*%/iu,
        'the standard rate',
    );
    const confirmation = readRate(summary, /standard\s+(\d+(?:\.\d+)?)\s*%/iu, 'the standard rate summary');

    if (standard !== confirmation) {
        throw new SourceError(`the GOV.UK page reports the standard rate as both ${standard}% and ${confirmation}%`);
    }

    const reduced = readRate(body, /Reduced\s+rate[\s\S]*?(\d+(?:\.\d+)?)\s*%/iu, 'the reduced rate');

    return { iso: UK_ISO, standard, reduced: [reduced] };
}

// ── The migrated database ────────────────────────────────────────────────────────────────────────

/**
 * A country with no standard-rate row is skipped rather than reported as a zero rate:
 * Migration1589359936AddTaxCountryRules bails out entirely on a shop whose taxes had been touched,
 * so a missing row is a legitimate state.
 */
export function parseCurrentRates(rows: CurrentRateRow[]): Map<string, CountryRates> {
    const standard = new Map<string, string>();
    const reduced = new Map<string, string[]>();

    for (const row of rows) {
        const iso = row.iso.trim().toUpperCase();
        const rate = canonicalRate(row.taxRate);

        if (row.taxClass === STANDARD_TAX_CLASS) {
            standard.set(iso, rate);
        } else if (REDUCED_TAX_CLASSES.includes(row.taxClass)) {
            reduced.set(iso, [...(reduced.get(iso) ?? []), rate]);
        }
    }

    const rates = new Map<string, CountryRates>();

    for (const [iso, rate] of standard) {
        rates.set(iso, { iso, standard: rate, reduced: sortRates(reduced.get(iso) ?? []) });
    }

    return rates;
}

// ── Comparing ────────────────────────────────────────────────────────────────────────────────────

export function diffRates(current: Map<string, CountryRates>, published: Map<string, CountryRates>): Diff {
    const diff: Diff = { standard: [], reduced: [] };

    for (const iso of [...published.keys()].sort()) {
        const theirs = published.get(iso);
        const ours = current.get(iso);

        // A country the shop does not have a rate for is not drift — see parseCurrentRates.
        if (!theirs || !ours) {
            continue;
        }

        if (ours.standard !== theirs.standard) {
            diff.standard.push({ iso, current: [ours.standard], published: [theirs.standard] });
        }

        if (ours.reduced.join(',') !== theirs.reduced.join(',')) {
            diff.reduced.push({ iso, current: ours.reduced, published: theirs.reduced });
        }
    }

    return diff;
}

/**
 * A stable digest of a finding set, so the workflow comments on its tracking issue only when the
 * finding changed instead of once a month forever.
 */
export function fingerprint(findings: Finding[]): string {
    return findings
        .map((finding) => `${finding.iso}:${finding.current.join('/')}>${finding.published.join('/')}`)
        .sort()
        .join(' ');
}

// ── Reporting ────────────────────────────────────────────────────────────────────────────────────
// Which issue the findings above become. The `actions/github-script` step imports from here, so
// that the Octokit calls are all that is left inline in the workflow.

type FindingReport = {
    kind: FindingKind;
    marker: string;
    title: string;
    heading: string;
    publishedColumn: string;
    /** Whether a finding is a correction to apply or a candidate to adjudicate — see parseTedbRates. */
    authoritative: boolean;
    /**
     * Step output names, which the workflow forwards to the reporting step as their upper-case
     * environment variables. Changing one means changing vat-rate-check.yml too.
     */
    findingsOutput: string;
    fingerprintOutput: string;
    /** Prose above and below the fenced findings in the issue body. */
    intro: string[];
    explanation: string[];
    changeNote: string;
};

export const FINDING_REPORTS: Record<FindingKind, FindingReport> = {
    standard: {
        kind: 'standard',
        marker: '<!-- eu-vat-standard-rate-drift -->',
        title: 'Default standard VAT rates no longer match the published rates',
        heading: 'Standard rate drift',
        publishedColumn: 'Published',
        authoritative: true,
        findingsOutput: 'standard_drift',
        fingerprintOutput: 'standard_fingerprint',
        intro: [
            'The standard VAT rates in a freshly migrated database differ from the rates the European',
            'Commission (TEDB) and GOV.UK publish:',
        ],
        explanation: [
            'These are authoritative — a country has exactly one national standard rate, and all 27',
            'member states resolve unambiguously. Correct them with a new migration;',
            '`Migration1794852779UpdateDefaultTaxRules` is the worked example, including the',
            'guards that leave a merchant-configured rate alone.',
        ],
        changeNote: 'The standard rate drift changed',
    },
    reduced: {
        kind: 'reduced',
        marker: '<!-- eu-vat-reduced-rate-review -->',
        title: 'Default reduced VAT rates need review',
        heading: 'Reduced rate differences (need review)',
        publishedColumn: 'TEDB reports',
        authoritative: false,
        findingsOutput: 'reduced_candidates',
        fingerprintOutput: 'reduced_fingerprint',
        intro: ['The reduced VAT rates in a freshly migrated database differ from what TEDB reports:'],
        explanation: [
            "**These are candidates, not verdicts.** TEDB cannot tell us which of a country's published",
            "rates belong in Shopware's two reduced slots: Belgium's 12%, Greece's 13% and Portugal's",
            '13% are each reported both as a parking rate and as a genuine reduced rate, while',
            "Luxembourg's 14% is reported the same way and is only the intermediate rate Shopware has",
            'never shipped. Every line needs a tax-domain judgement before it becomes a migration.',
            '',
            'Some countries also now levy three reduced rates — Austria added 4.9% on foodstuffs in July',
            '2026 — where `Migration1589359936AddTaxCountryRules` provides two slots bound to fixed tax',
            'classes, so correcting those needs a third tax class.',
        ],
        changeNote: 'The reduced rate differences changed',
    },
};

export const SOURCE_FAILURE = {
    marker: '<!-- eu-vat-rate-source-failure -->',
    title: 'The VAT rate sources could not be read',
} as const;

export const ISSUE_LABELS = ['domain/checkout'];

const FOUND_BY = 'Found by `.github/workflows/vat-rate-check.yml`.';

/** A country Shopware ships no reduced rate for still needs a cell. */
const NO_RATE = '—';

export type TrackedIssue = {
    number: number;
    title: string;
    state: 'open' | 'closed';
    body?: string | null;
};

export type IssuePlan =
    | { action: 'create' }
    | { action: 'update'; issueNumber: number }
    | { action: 'comment'; issueNumber: number }
    | { action: 'skip'; issueNumber: number };

export type Report = {
    title: string;
    marker: string;
    fingerprint?: string;
    body: string;
    changed: string;
};

export function fingerprintComment(fingerprint: string): string {
    return `<!-- fingerprint: ${fingerprint} -->`;
}

/**
 * `fingerprint` is omitted for the source-failure issue: every failure is worth a comment, because
 * the rates stay unvalidated until someone looks.
 *
 * Closed issues are matched too. Closing a reduced-rate issue is how a reviewer records "not
 * shipping this", and since the finding itself does not go away, re-opening it every month would
 * overrule that judgement. A *changed* finding opens a fresh issue rather than reviving the closed
 * one, so the judgement stays on the record next to the finding it was made about.
 */
export function planIssueAction(
    issues: TrackedIssue[],
    options: { title: string; marker: string; fingerprint?: string },
): IssuePlan {
    const { title, marker, fingerprint } = options;
    const tracked = issues.filter(
        (issue) => issue.title === title && typeof issue.body === 'string' && issue.body.includes(marker),
    );

    if (fingerprint !== undefined) {
        const settled = tracked.find((issue) => (issue.body ?? '').includes(fingerprintComment(fingerprint)));

        if (settled) {
            return { action: 'skip', issueNumber: settled.number };
        }
    }

    const open = tracked.find((issue) => issue.state === 'open');

    if (!open) {
        return { action: 'create' };
    }

    return fingerprint === undefined
        ? { action: 'comment', issueNumber: open.number }
        : { action: 'update', issueNumber: open.number };
}

function renderRates(rates: string[]): string {
    return rates.join(', ') || NO_RATE;
}

/**
 * Tab-separated columns, and the empty string when there is nothing to report — a header-only block
 * would read as a finding to buildReports. The findings travel through a plain-text log, a step
 * output and a fenced block in an issue, none of which render a markdown table.
 */
export function formatFindings(report: FindingReport, findings: Finding[]): string {
    if (findings.length === 0) {
        return '';
    }

    return [
        ['Country', 'Current', report.publishedColumn],
        ...findings.map((finding) => [finding.iso, renderRates(finding.current), renderRates(finding.published)]),
    ]
        .map((cells) => cells.join('\t'))
        .join('\n');
}

export function buildFindingBody(report: FindingReport, findings: string, fingerprint: string): string {
    return [
        report.marker,
        fingerprintComment(fingerprint),
        '',
        ...report.intro,
        '',
        '```',
        findings,
        '```',
        '',
        ...report.explanation,
        '',
        FOUND_BY,
    ].join('\n');
}

export function buildSourceFailureBody(runUrl: string): string {
    return [
        SOURCE_FAILURE.marker,
        '',
        'The monthly VAT rate check could not complete, so the default rates are currently',
        'unvalidated. Every stale source in this space answers HTTP 200, which is why a source',
        'failure is reported separately from a rate change instead of being retried away.',
        '',
        `See the run log for the reason: ${runUrl}`,
        '',
        FOUND_BY,
    ].join('\n');
}

/** Keyed by the step output names the workflow exports, so this takes `process.env` straight. */
export function buildReports(env: Record<string, string | undefined>, runUrl: string): Report[] {
    // Any status other than 1 means no verdict was formed, so the run itself is the finding.
    if (env.CHECK_STATUS !== '1') {
        return [
            {
                ...SOURCE_FAILURE,
                body: buildSourceFailureBody(runUrl),
                changed: `The check failed again: ${runUrl}`,
            },
        ];
    }

    return Object.values(FINDING_REPORTS).flatMap((report) => {
        const findings = env[report.findingsOutput.toUpperCase()];
        if (!findings) {
            return [];
        }

        const fingerprint = env[report.fingerprintOutput.toUpperCase()] ?? '';

        return [
            {
                title: report.title,
                marker: report.marker,
                fingerprint,
                body: buildFindingBody(report, findings, fingerprint),
                changed: `${report.changeNote}:\n\n\`\`\`\n${findings}\n\`\`\``,
            },
        ];
    });
}

/** The step summary is the one place that renders markdown, so it gets a real table. */
function renderStepSummary(diff: Diff): string {
    const lines: string[] = [];

    for (const report of Object.values(FINDING_REPORTS)) {
        const findings = diff[report.kind];
        if (findings.length === 0) {
            continue;
        }

        lines.push(`### ${report.heading}`, '', `| Country | Database | ${report.publishedColumn} |`, '| --- | --- | --- |');

        for (const finding of findings) {
            const published = renderRates(finding.published);

            lines.push(
                `| ${finding.iso} | ${renderRates(finding.current)} | ${report.authoritative ? `**${published}**` : published} |`,
            );
        }

        lines.push('');
    }

    return lines.join('\n');
}

// ── Running ──────────────────────────────────────────────────────────────────────────────────────

function isoDate(date: Date): string {
    return date.toISOString().slice(0, 10);
}

function log(message: string): void {
    process.stdout.write(`${message}\n`);
}

function appendToFileFrom(variable: string, content: string): void {
    const target = process.env[variable];

    if (target) {
        appendFileSync(target, content);
    }
}

function setStepOutput(name: string, value: string): void {
    const delimiter = `__vat_${name}_${Date.now()}__`;

    appendToFileFrom('GITHUB_OUTPUT', `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

function writeStepSummary(markdown: string): void {
    appendToFileFrom('GITHUB_STEP_SUMMARY', `${markdown}\n`);
}

function argument(name: string): string | null {
    const index = process.argv.indexOf(`--${name}`);
    if (index !== -1 && index + 1 < process.argv.length) {
        return process.argv[index + 1];
    }

    const inline = process.argv.find((candidate) => candidate.startsWith(`--${name}=`));

    return inline ? inline.slice(name.length + 3) : null;
}

async function fetchText(url: string, init: RequestInit, source: string): Promise<string> {
    let response: Response;

    try {
        response = await fetch(url, init);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);

        throw new SourceError(`${source} is unreachable: ${message}`);
    }

    if (response.status !== 200) {
        throw new SourceError(`${source} answered with HTTP ${response.status}`);
    }

    return response.text();
}

async function fetchTedbRates(isoCodes: string[], date: string, queriedOn: Date): Promise<Map<string, CountryRates>> {
    const requested = tedbRequestCodes(isoCodes);
    if (requested.length === 0) {
        throw new SourceError('the database dump holds no country TEDB publishes a rate for');
    }

    const xml = await fetchText(
        TEDB_ENDPOINT,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'text/xml; charset=utf-8',
                SOAPAction: TEDB_SOAP_ACTION,
            },
            body: buildTedbEnvelope(requested, date),
        },
        'TEDB',
    );

    const rates = parseTedbRates(xml, queriedOn);

    // A requested member state silently dropped from the response would otherwise read as "no change".
    const missing = requested.map((code) => ISO_OVERRIDES[code] ?? code).filter((iso) => !rates.has(iso));
    if (missing.length > 0) {
        throw new SourceError(`TEDB reported no rates for ${missing.join(', ')}`);
    }

    return rates;
}

async function fetchGovUkRates(): Promise<CountryRates> {
    const payload = await fetchText(GOVUK_ENDPOINT, { headers: { Accept: 'application/json' } }, 'GOV.UK');

    return parseGovUkRates(payload);
}

async function fetchPublishedRates(isoCodes: string[], date: string, queriedOn: Date): Promise<Map<string, CountryRates>> {
    const rates = await fetchTedbRates(isoCodes, date, queriedOn);

    if (isoCodes.includes(UK_ISO)) {
        rates.set(UK_ISO, await fetchGovUkRates());
    }

    return rates;
}

function readCurrentDump(path: string): CurrentRateRow[] {
    let parsed: unknown;

    try {
        parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);

        throw new SourceError(`the database dump at "${path}" could not be read: ${message}`);
    }

    if (!Array.isArray(parsed)) {
        throw new SourceError(`the database dump at "${path}" is not a JSON array`);
    }

    return parsed as CurrentRateRow[];
}

function readCurrentRates(path: string): Map<string, CountryRates> {
    const rates = parseCurrentRates(readCurrentDump(path));

    if (rates.size < MIN_EXPECTED_COUNTRIES) {
        throw new SourceError(
            `the database dump holds standard rates for ${rates.size} countries, ` +
                `expected at least ${MIN_EXPECTED_COUNTRIES}`,
        );
    }

    return rates;
}

function readQueryDate(): string {
    const date = argument('date') ?? isoDate(new Date());

    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
        throw new SourceError(`--date must be a YYYY-MM-DD date, got "${date}"`);
    }

    return date;
}

async function main(): Promise<void> {
    const dumpPath = argument('current');
    if (!dumpPath) {
        throw new SourceError('--current <path to the tax_rule dump> is required');
    }

    const date = readQueryDate();
    const current = readCurrentRates(dumpPath);
    const countries = [...current.keys()];
    const published = await fetchPublishedRates(countries, date, new Date(`${date}T00:00:00Z`));
    const diff = diffRates(current, published);

    // Not a failure: Shopware may legitimately ship a rate for a country no authority publishes.
    const unvalidated = unvalidatedCountries(countries);
    const unvalidatedNote = unvalidated.length === 0 ? '' : `\n\nNo source publishes a rate for ${unvalidated.join(', ')}.`;

    const rendered = Object.values(FINDING_REPORTS).map((report) => ({
        report,
        findings: diff[report.kind],
        text: formatFindings(report, diff[report.kind]),
    }));

    log(`Compared ${published.size} of ${current.size} countries against the rates published for ${date}.`);

    if (unvalidated.length > 0) {
        log(`No source publishes a rate for ${unvalidated.join(', ')}, so those rates were not checked.`);
    }

    setStepOutput('country_count', String(current.size));
    for (const { report, findings, text } of rendered) {
        setStepOutput(report.findingsOutput, text);
        setStepOutput(report.fingerprintOutput, fingerprint(findings));
    }

    if (rendered.every(({ findings }) => findings.length === 0)) {
        log('Every default VAT rate matches the published rates.');
        writeStepSummary(`All ${published.size} checked countries match the rates published for ${date}.${unvalidatedNote}`);

        return;
    }

    for (const { report, text } of rendered) {
        if (text !== '') {
            log(`\n${report.heading}\n${text}`);
        }
    }

    writeStepSummary(`${renderStepSummary(diff)}${unvalidatedNote}`);

    log(
        `${diff.standard.length} standard rate(s) drifted, ` +
            `${diff.reduced.length} country/countries differ in their reduced rates.`,
    );
    process.exit(1);
}

// Guarded, so the exports above stay importable from a test.
if (import.meta.url === `file://${process.argv[1]}`) {
    main().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);

        // Never exit 1 here: automation must not mistake a broken source for a rate change.
        process.stderr.write(`::error::VAT rate check could not complete: ${message}\n`);
        process.exit(2);
    });
}
