import {
  buildBehavioralReportContent,
  buildCoachingReadyContent,
  buildDrawdownAlertContent,
  buildGovernanceAlertContent,
  buildJournalReminderContent,
  buildTradeClosedContent,
  formatSignedAmount,
  PUSH_CONTENT_MAX_BYTES,
  serializedPushBytes,
  truncateUtf8,
} from './notification.copy';

// SCRUM-90: every push has Hindi copy. Before this, a 'hi' locale fell back to
// English at resolve time; with Hindi supported it must find its own entry, or
// the copy lookup would return undefined.
const DEVANAGARI = /[\u0900-\u097F]/;

describe('Hindi notification copy', () => {
  const data = { category: 'x' };

  it('localizes the trade-closed push with Indian grouping', () => {
    const c = buildTradeClosedContent(
      {
        symbol: 'usdinr',
        pnl: 123456.5,
        accountCurrency: 'INR',
        closedReason: 'reached_tp',
      },
      'hi',
      data,
    );
    expect(c.title).toBe('USDINR आपके टारगेट तक पहुँचा');
    expect(c.body).toContain('+₹1,23,456.50');
  });

  it.each([
    [
      'coaching',
      () => buildCoachingReadyContent('EURUSD', undefined, 'hi', data),
    ],
    ['drawdown', () => buildDrawdownAlertContent('weekly', 'hi', data)],
    ['governance', () => buildGovernanceAlertContent('EURUSD', 'hi', data)],
    ['journal', () => buildJournalReminderContent('hi-IN', data)],
    [
      'behavioral',
      () => buildBehavioralReportContent('revenge_trading', 'hi', data),
    ],
  ])('localizes the %s push', (_name, build) => {
    const c = build();
    expect(c.title).toMatch(DEVANAGARI);
    expect(c.body).toMatch(DEVANAGARI);
    expect(`${c.title} ${c.body}`).not.toContain('undefined');
  });

  it('names the drawdown period and the behavioral pattern in Hindi', () => {
    expect(buildDrawdownAlertContent('weekly', 'hi', data).title).toContain(
      'वीकली',
    );
    expect(
      buildBehavioralReportContent('overtrading', 'hi', data).body,
    ).toContain('ओवरट्रेडिंग');
  });

  it('formats amounts with Western digits', () => {
    expect(formatSignedAmount(-1234567, 'INR', 'hi')).toBe('-₹12,34,567.00');
  });

  // A Devanagari character is 3 bytes in UTF-8, so a character cap alone let a
  // long Hindi coaching reply push the payload past the ~4KB push limit.
  it('caps the Hindi coaching payload by bytes, not characters', () => {
    const coaching = 'स्टॉप लॉस '.repeat(400);
    const c = buildCoachingReadyContent('EURUSD', coaching, 'hi', data);
    expect(Buffer.byteLength(c.data.coaching, 'utf8')).toBeLessThanOrEqual(
      2500,
    );
    expect(c.data.coaching.endsWith('…')).toBe(true);
  });

  it('keeps ASCII coaching at about the same 2,500-character cap', () => {
    expect(truncateUtf8('a'.repeat(2500), 2500)).toBe('a'.repeat(2500));
    expect(truncateUtf8('a'.repeat(3000), 2500)).toHaveLength(2498);
  });

  it('never splits a character', () => {
    expect(truncateUtf8('😀😀😀', 9)).toBe('😀…');
  });
});

// JSON escaping and the title, body and metadata all count toward the push
// size, so the cap applies to the whole serialized payload, not just the raw
// coaching text.
describe('coaching push payload size', () => {
  const realData = {
    category: 'coaching_ready',
    route: '/trade/3f2b9c4e-8d1a-4b6f-9e2c-7a5d1f0b8c3e',
    tradeId: '3f2b9c4e-8d1a-4b6f-9e2c-7a5d1f0b8c3e',
    evaluationId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  };

  const build = (coaching: string, locale = 'hi') =>
    buildCoachingReadyContent('EURUSD', coaching, locale, realData);

  const expectWithinBudget = (c: ReturnType<typeof build>) =>
    expect(serializedPushBytes(c)).toBeLessThanOrEqual(PUSH_CONTENT_MAX_BYTES);

  it('keeps a normal Hindi reply whole when it fits', () => {
    const coaching = 'आपने स्टॉप लॉस पहले से तय किया, यह अच्छी बात है।';
    const c = build(coaching);
    expect(c.data.coaching).toBe(coaching);
    expectWithinBudget(c);
  });

  it('bounds a long Hindi reply', () => {
    const c = build('स्टॉप लॉस '.repeat(400));
    expectWithinBudget(c);
    expect(c.data.coaching.endsWith('…')).toBe(true);
  });

  it('bounds a reply full of characters that JSON escapes, then Hindi', () => {
    const coaching = '"\\\u0001'.repeat(300) + 'स्टॉप लॉस '.repeat(150);
    // Under the raw 2,500-byte cap, but over budget once escaped.
    expect(Buffer.byteLength(coaching.slice(0, 900), 'utf8')).toBeLessThan(
      2500,
    );
    const c = build(coaching);
    expectWithinBudget(c);
    expect(c.data.coaching.endsWith('…')).toBe(true);
  });

  it('bounds mixed scripts and emoji without splitting a character', () => {
    const c = build('Risk 😀 रिस्क 🚀 riesgo '.repeat(300));
    expectWithinBudget(c);
    expect(c.data.coaching).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('never changes the identifiers in data', () => {
    const c = build('"'.repeat(5000));
    expectWithinBudget(c);
    expect(c.data.route).toBe(realData.route);
    expect(c.data.tradeId).toBe(realData.tradeId);
    expect(c.data.evaluationId).toBe(realData.evaluationId);
    expect(c.data.category).toBe(realData.category);
  });

  it('bounds the full message for every language', () => {
    for (const locale of ['en', 'fr', 'es', 'hi']) {
      expectWithinBudget(build('"' + 'x\u0002'.repeat(2000), locale));
    }
  });
});
