import {
  patternMetric,
  resolveLanguage,
  stopPlacementViolationMessage,
  violationMessage,
} from './i18n';

describe('resolveLanguage', () => {
  it('normalizes supported languages and falls back to en', () => {
    expect(resolveLanguage('fr')).toBe('fr');
    expect(resolveLanguage('FR')).toBe('fr');
    expect(resolveLanguage('en')).toBe('en');
    expect(resolveLanguage('es')).toBe('es');
    expect(resolveLanguage('ES')).toBe('es');
    expect(resolveLanguage('de')).toBe('en');
    expect(resolveLanguage(null)).toBe('en');
    expect(resolveLanguage(undefined)).toBe('en');
  });

  it('resolves regional tags by their primary subtag, like emails and pushes', () => {
    expect(resolveLanguage('hi')).toBe('hi');
    expect(resolveLanguage('hi-IN')).toBe('hi');
    expect(resolveLanguage('hi_IN')).toBe('hi');
    expect(resolveLanguage('HI-in')).toBe('hi');
    expect(resolveLanguage('en-US')).toBe('en');
    expect(resolveLanguage('fr-CA')).toBe('fr');
    expect(resolveLanguage('fr_FR')).toBe('fr');
    expect(resolveLanguage('es-419')).toBe('es');
    expect(resolveLanguage('es_MX')).toBe('es');
    // Lookalike three-letter codes and unsupported languages still fall back.
    expect(resolveLanguage('hin')).toBe('en');
    expect(resolveLanguage('est')).toBe('en');
    expect(resolveLanguage('de-DE')).toBe('en');
    expect(resolveLanguage('')).toBe('en');
  });
});

describe('violationMessage', () => {
  it('resolves EN, FR, and ES for each static rule', () => {
    expect(violationMessage('patternRequired', 'en')).toContain('pattern');
    expect(violationMessage('patternRequired', 'fr')).toContain('schéma');
    expect(violationMessage('patternRequired', 'es')).toContain('patrón');
    expect(violationMessage('momentumAlignment', 'en')).toContain('momentum');
    expect(violationMessage('momentumAlignment', 'fr')).toContain('momentum');
    expect(violationMessage('momentumAlignment', 'es')).toContain('momentum');
    expect(violationMessage('priceZoneRequired', 'fr')).toContain(
      'niveau de prix',
    );
    expect(violationMessage('priceZoneRequired', 'es')).toContain(
      'nivel de precio',
    );
    expect(violationMessage('timeConfluenceRequired', 'fr')).toContain(
      'confluence',
    );
    expect(violationMessage('timeConfluenceRequired', 'es')).toContain(
      'confluencia',
    );
  });
});

describe('stopPlacementViolationMessage', () => {
  it('interpolates planned + declared in EN, FR, and ES', () => {
    const en = stopPlacementViolationMessage(
      'swing_extreme',
      'arbitrary',
      'en',
    );
    expect(en).toContain('swing_extreme');
    expect(en).toContain('arbitrary');
    const fr = stopPlacementViolationMessage('fixed_pips', 'arbitrary', 'fr');
    expect(fr).toContain('spécifie');
    expect(fr).toContain('fixed_pips');
    const es = stopPlacementViolationMessage('fixed_pips', 'arbitrary', 'es');
    expect(es).toContain('especifica');
    expect(es).toContain('fixed_pips');
  });
});

describe('patternMetric', () => {
  it('builds EN strings for each pattern type', () => {
    expect(patternMetric('early_exit', { pct: 50 }, 'en')).toContain('50%');
    expect(
      patternMetric('revenge_trading', { overall: 90, after: 60 }, 'en'),
    ).toContain('90');
    expect(patternMetric('lucky_streak', { streak: 4 }, 'en')).toContain('4');
    expect(patternMetric('inconsistent_sizing', { pct: 33 }, 'en')).toContain(
      '33%',
    );
    expect(
      patternMetric('overtrading', { exceededDays: 2, activeDays: 5 }, 'en'),
    ).toContain('2');
    expect(patternMetric('stop_widening', { count: 3 }, 'en')).toContain('3');
    expect(
      patternMetric('rule_breaking_streak', { streak: 3 }, 'en'),
    ).toContain('3');
    expect(patternMetric('chasing_entries', { pct: 60 }, 'en')).toContain(
      '60%',
    );
    expect(patternMetric('weak_setup_bias', { pct: 70 }, 'en')).toContain(
      '70%',
    );
  });

  it('builds FR strings and falls back to EN for unknown types', () => {
    expect(patternMetric('early_exit', { pct: 50 }, 'fr')).toContain(
      "l'objectif",
    );
    expect(patternMetric('lucky_streak', { streak: 4 }, 'fr')).toContain(
      'consécutifs',
    );
    // Unknown type → returns the type key itself.
    expect(patternMetric('nonexistent', {}, 'en')).toBe('nonexistent');
  });

  it('builds ES strings for each pattern type', () => {
    expect(patternMetric('early_exit', { pct: 50 }, 'es')).toContain(
      'objetivo',
    );
    expect(patternMetric('lucky_streak', { streak: 4 }, 'es')).toContain(
      'consecutivas',
    );
  });
});

describe('Hindi (SCRUM-90)', () => {
  const DEVANAGARI = /[\u0900-\u097F]/;

  it('resolves hi as a supported language', () => {
    expect(resolveLanguage('hi')).toBe('hi');
    expect(resolveLanguage('HI')).toBe('hi');
  });

  it.each([
    'momentumAlignment',
    'patternRequired',
    'priceZoneRequired',
    'timeConfluenceRequired',
  ] as const)('has a Hindi message for %s', (rule) => {
    expect(violationMessage(rule, 'hi')).toMatch(DEVANAGARI);
  });

  it('interpolates the stop-placement message', () => {
    const message = stopPlacementViolationMessage(
      'swing_extreme',
      'fixed_pips',
      'hi',
    );
    expect(message).toContain('swing_extreme');
    expect(message).toContain('fixed_pips');
    expect(message).toMatch(DEVANAGARI);
  });

  it.each([
    'early_exit',
    'revenge_trading',
    'lucky_streak',
    'inconsistent_sizing',
    'overtrading',
    'stop_widening',
    'rule_breaking_streak',
    'chasing_entries',
    'weak_setup_bias',
  ])('has a Hindi metric for %s', (type) => {
    const metric = patternMetric(
      type,
      {
        pct: 42,
        overall: 80,
        after: 55,
        streak: 3,
        exceededDays: 2,
        activeDays: 9,
        count: 4,
      },
      'hi',
    );
    expect(metric).toMatch(DEVANAGARI);
    expect(metric).not.toContain('undefined');
  });
});
