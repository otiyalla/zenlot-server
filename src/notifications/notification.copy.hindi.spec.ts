import {
  buildBehavioralReportContent,
  buildCoachingReadyContent,
  buildDrawdownAlertContent,
  buildGovernanceAlertContent,
  buildJournalReminderContent,
  buildTradeClosedContent,
  formatSignedAmount,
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
});
