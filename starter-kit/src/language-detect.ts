// language-detect.ts: Deterministic zero-dependency language detection for `language` OutputAssertions.
// Combines noise stripping (IDs, URLs, numbers, code), Unicode script classification,
// and Latin-script function-word + customer-support lexicon + diacritic/morphology scoring.

export type LanguageCode =
  | 'en'
  | 'de'
  | 'es'
  | 'fr'
  | 'pt'
  | 'it'
  | 'nl'
  | 'pl'
  | 'sv'
  | 'tr'
  | 'ru'
  | 'uk'
  | 'zh'
  | 'ja'
  | 'ko'
  | 'ar'
  | 'fa'
  | 'hi'
  | (string & {});

export interface LanguageDetectionResult {
  detected: string;
  confidence: number;
  scores: Record<string, number>;
  reliable: boolean;
}

/**
 * Normalizes a BCP-47 language tag to its lowercased primary language subtag.
 * Examples: `'de-DE' -> 'de'`, `'es-419' -> 'es'`, `'zh-Hant' -> 'zh'`, `'en_US' -> 'en'`.
 */
export function normalizeLanguageTag(bcp47: string): string {
  const trimmed = bcp47.trim();
  if (!trimmed) return '';
  const primary = trimmed.split(/[-_]/)[0] ?? '';
  return primary.toLowerCase();
}

interface LatinLanguageProfile {
  code: string;
  /** High-signal closed-class function words (articles, pronouns, prepositions, auxiliaries). */
  stopwords: ReadonlySet<string>;
  /** Common customer-support & transactional vocabulary for short agent replies. */
  domainWords: ReadonlySet<string>;
  /** Characters strongly distinctive or exclusive to this language. */
  strongChars?: RegExp;
  strongCharWeight?: number;
  /** Secondary diacritics shared across a few languages. */
  softChars?: RegExp;
  softCharWeight?: number;
  /** Morphological suffix / digraph / contraction patterns tested on cleaned text. */
  morphology: ReadonlyArray<{ pattern: RegExp; weight: number }>;
}

const LATIN_PROFILES: readonly LatinLanguageProfile[] = [
  {
    code: 'en',
    stopwords: new Set([
      'the', 'and', 'for', 'your', 'you', 'has', 'have', 'been', 'will', 'with',
      'that', 'this', 'from', 'are', 'was', 'were', 'not', 'but', 'can', 'cannot',
      'our', 'please', 'within', 'about', 'into', 'would', 'could', 'should',
      'their', 'there', 'which', 'when', 'where', 'while', 'because', 'already',
      'only', 'just', 'also', 'than', 'then', 'them', 'they', 'what', 'who',
    ]),
    domainWords: new Set([
      'order', 'refund', 'refunded', 'processed', 'business', 'days', 'arrive',
      'account', 'shipping', 'delivery', 'payment', 'statement', 'request',
      'sorry', 'apologize', 'thank', 'thanks', 'confirm', 'confirmation',
      'eligible', 'return', 'customer', 'support', 'team', 'unable', 'status',
      'access', 'denied', 'authorized', 'invoice', 'invoices', 'user', 'owned',
      'verified', 'records', 'created', 'issued', 'escalated',
    ]),
    morphology: [
      { pattern: /\b(?:don't|can't|won't|we've|you're|it's|i'm|hasn't|haven't|we'll|you'll)\b/gi, weight: 2.8 },
      { pattern: /\b[a-z]{3,}(?:ing|tion|ment|ness|ould|able)\b/gi, weight: 0.9 },
    ],
  },
  {
    code: 'de',
    stopwords: new Set([
      'der', 'die', 'das', 'und', 'für', 'fuer', 'ihre', 'ihr', 'ihren', 'ihrem',
      'ihrer', 'sie', 'wir', 'wurde', 'wurden', 'wird', 'werden', 'haben', 'hat',
      'sind', 'ist', 'nicht', 'mit', 'auf', 'über', 'ueber', 'aus', 'nach', 'bei',
      'oder', 'aber', 'auch', 'noch', 'schon', 'durch', 'einem', 'einer', 'einen',
      'dieser', 'diese', 'dieses', 'bitte', 'innerhalb', 'leider', 'gerne', 'vielen',
    ]),
    domainWords: new Set([
      'bestellung', 'erstattung', 'rückerstattung', 'rueckerstattung', 'erstattet',
      'konto', 'zahlung', 'werktagen', 'werktage', 'versand', 'lieferung', 'betrag',
      'dank', 'danke', 'entschuldigung', 'anfrage', 'bearbeitung', 'bearbeitet',
      'kundenservice', 'gutschrift', 'zurück', 'zurueck', 'storniert',
    ]),
    strongChars: /ß/g,
    strongCharWeight: 3.8,
    softChars: /[äöüÄÖÜ]/g,
    softCharWeight: 1.4,
    morphology: [
      { pattern: /\b\p{L}{3,}(?:ung|keit|heit|lich|ischen|ieren|werktagen)\b/giu, weight: 1.3 },
      { pattern: /\b(?:sch|rück|rueck)\p{L}+/giu, weight: 1.2 },
    ],
  },
  {
    code: 'es',
    stopwords: new Set([
      'el', 'la', 'los', 'las', 'del', 'por', 'para', 'con', 'una', 'uno', 'sus',
      'su', 'pero', 'como', 'más', 'mas', 'este', 'esta', 'estos', 'estas', 'ese',
      'sido', 'hemos', 'está', 'están', 'son', 'fue', 'será',
      'dentro', 'sobre', 'entre', 'desde', 'hasta', 'sin', 'muy', 'también',
      'porque', 'cuando', 'donde', 'nuestro', 'nuestra', 'usted', 'favor',
    ]),
    domainWords: new Set([
      'hola', 'pedido', 'reembolso', 'reembolsado', 'procesado', 'cuenta',
      'días', 'dias', 'hábiles', 'habiles', 'envío', 'envio', 'pago', 'gracias',
      'disculpe', 'lamentamos', 'solicitud', 'importe', 'devolución', 'devolucion',
      'ayuda', 'cliente', 'estado', 'tarjeta',
    ]),
    strongChars: /[ñÑ¿¡]/g,
    strongCharWeight: 3.4,
    softChars: /[áéíóúÁÉÍÓÚ]/g,
    softCharWeight: 0.8,
    morphology: [
      { pattern: /\b\p{L}{3,}(?:ción|ciones|miento|mente|ando|iendo)\b/giu, weight: 1.3 },
    ],
  },
  {
    code: 'fr',
    stopwords: new Set([
      'le', 'la', 'les', 'des', 'une', 'dans', 'pour', 'avec', 'votre', 'vos',
      'nous', 'vous', 'avons', 'été', 'ete', 'est', 'sont', 'sera', 'sur', 'pas',
      'plus', 'mais', 'ou', 'aux', 'cette', 'ces', 'cet', 'notre', 'nos', 'par',
      'sous', 'entre', 'depuis', 'sans', 'très', 'tres', 'aussi', 'donc', 'car',
    ]),
    domainWords: new Set([
      'bonjour', 'merci', 'commande', 'remboursement', 'remboursé', 'rembourse',
      'compte', 'jours', 'ouvrés', 'ouvres', 'livraison', 'paiement', 'désolé',
      'desole', 'demande', 'montant', 'traité', 'traite', 'retour', 'client',
      'veuillez', 'cordialement',
    ]),
    strongChars: /[œæŒÆèêëùûÈÊËÙÛ]/g,
    strongCharWeight: 1.8,
    softChars: /[çàâîïôÇÀÂÎÏÔéÉ]/g,
    softCharWeight: 0.8,
    morphology: [
      { pattern: /\b(?:l'|d'|n'|j'|qu'|c'|s')\p{L}+/giu, weight: 2.4 },
      { pattern: /\b\p{L}{3,}(?:ement|aux|eux|issaient|boursement)\b/giu, weight: 1.3 },
    ],
  },
  {
    code: 'pt',
    stopwords: new Set([
      'os', 'as', 'um', 'uma', 'para', 'com', 'seu', 'sua', 'seus', 'suas',
      'você', 'voce', 'nós', 'nos', 'foi', 'será', 'sera', 'está', 'estão',
      'não', 'nao', 'mas', 'mais', 'como', 'este', 'esta', 'isso', 'pelo',
      'pela', 'dos', 'das', 'num', 'numa', 'sobre', 'entre', 'também', 'tambem',
      'já', 'ainda', 'nosso', 'nossa',
    ]),
    domainWords: new Set([
      'olá', 'ola', 'obrigado', 'obrigada', 'pedido', 'reembolso', 'processado',
      'conta', 'dias', 'úteis', 'uteis', 'entrega', 'frete', 'pagamento',
      'desculpe', 'solicitação', 'solicitacao', 'valor', 'devolução', 'cliente',
      'cartão', 'cartao', 'estorno',
    ]),
    strongChars: /[ãõÃÕ]/g,
    strongCharWeight: 3.4,
    softChars: /[çáâàéêíóôúÇÁÂÀÉÊÍÓÔÚ]/g,
    softCharWeight: 0.7,
    morphology: [
      { pattern: /\b\p{L}{2,}(?:ção|ções|nho|nha|lho|lha|mente)\b/giu, weight: 1.5 },
    ],
  },
  {
    code: 'it',
    stopwords: new Set([
      'il', 'lo', 'gli', 'le', 'un', 'una', 'per', 'con', 'suo', 'sua', 'suoi',
      'sue', 'tuo', 'tua', 'noi', 'voi', 'lei', 'stato', 'stata', 'sono', 'sarà',
      'sara', 'abbiamo', 'non', 'più', 'piu', 'questo', 'questa', 'questi',
      'queste', 'della', 'dello', 'degli', 'delle', 'nel', 'nella', 'sul', 'sulla',
      'anche', 'come', 'entro', 'nostro', 'nostra',
    ]),
    domainWords: new Set([
      'ciao', 'salve', 'grazie', 'ordine', 'rimborso', 'rimborsato', 'elaborato',
      'conto', 'giorni', 'lavorativi', 'spedizione', 'consegna', 'pagamento',
      'scusi', 'ci', 'dispiace', 'richiesta', 'importo', 'reso', 'cliente',
    ]),
    strongChars: /[ìòùÌÒÙ]/g,
    strongCharWeight: 2.0,
    softChars: /[àèéÀÈÉ]/g,
    softCharWeight: 0.8,
    morphology: [
      { pattern: /\b\p{L}{3,}(?:zione|zioni|aggio|gli|mente)\b/giu, weight: 1.4 },
      { pattern: /\b(?:dell'|nell'|all'|sull'|l'|un')\p{L}+/giu, weight: 1.6 },
    ],
  },
  {
    code: 'nl',
    stopwords: new Set([
      'de', 'het', 'een', 'en', 'van', 'voor', 'met', 'uw', 'je', 'jij', 'wij',
      'we', 'zijn', 'is', 'wordt', 'worden', 'werd', 'hebben', 'heeft', 'niet',
      'maar', 'ook', 'nog', 'naar', 'over', 'binnen', 'deze', 'dit', 'onze',
      'ons', 'door', 'geen', 'al', 'als', 'dan', 'bij', 'uit',
    ]),
    domainWords: new Set([
      'hallo', 'bedankt', 'dank', 'bestelling', 'terugbetaling', 'terugbetaald',
      'verwerkt', 'rekening', 'werkdagen', 'verzending', 'levering', 'betaling',
      'excuses', 'aanvraag', 'bedrag', 'retour', 'klant', 'graag',
    ]),
    morphology: [
      { pattern: /\b\p{L}*(?:ij|aa|ee|oo|uu)\p{L}*\b/giu, weight: 1.2 },
      { pattern: /\b\p{L}{3,}(?:heid|lijk|schap|werkdagen|betaling)\b/giu, weight: 1.5 },
    ],
  },
  {
    code: 'pl',
    stopwords: new Set([
      'i', 'w', 'na', 'z', 'do', 'nie', 'że', 'ze', 'to', 'jest', 'są', 'sa',
      'został', 'zostal', 'została', 'zostala', 'będzie', 'bedzie', 'dla', 'oraz',
      'jak', 'ale', 'czy', 'ten', 'ta', 'tego', 'tej', 'twój', 'twoj', 'twoje',
      'państwa', 'panstwa', 'przez', 'przy', 'już', 'juz', 'tylko', 'nasz',
    ]),
    domainWords: new Set([
      'dzień', 'dzien', 'dobry', 'dziękujemy', 'dziekujemy', 'dziękuję', 'zamówienie',
      'zamowienie', 'zamówienia', 'zwrot', 'środków', 'srodkow', 'konto', 'dni',
      'roboczych', 'dostawa', 'płatność', 'platnosc', 'przepraszamy', 'kwota',
    ]),
    strongChars: /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/g,
    strongCharWeight: 3.4,
    softChars: /[óÓ]/g,
    softCharWeight: 0.7,
    morphology: [
      { pattern: /\b\p{L}*(?:sz|cz|rz|dz|dż|dź)\p{L}*\b/giu, weight: 1.2 },
      { pattern: /\b\p{L}{3,}(?:ość|enie|anie|ować|roboczych)\b/giu, weight: 1.4 },
    ],
  },
  {
    code: 'sv',
    stopwords: new Set([
      'och', 'att', 'det', 'som', 'en', 'ett', 'på', 'pa', 'är', 'ar', 'för',
      'for', 'med', 'till', 'av', 'inte', 'har', 'vi', 'du', 'din', 'ditt',
      'dina', 'kommer', 'blev', 'blivit', 'från', 'fran', 'inom', 'men', 'också',
      'eller', 'denna', 'detta', 'vår', 'var', 'vårt',
    ]),
    domainWords: new Set([
      'hej', 'tack', 'beställning', 'bestallning', 'order', 'återbetalning',
      'aterbetalning', 'återbetald', 'behandlats', 'konto', 'bankdagar',
      'arbetsdagar', 'leverans', 'frakt', 'betalning', 'ursäkta', 'ärende',
    ]),
    strongChars: /[åÅ]/g,
    strongCharWeight: 3.6,
    softChars: /[äöÄÖ]/g,
    softCharWeight: 1.1,
    morphology: [
      { pattern: /\b\p{L}{3,}(?:ning|het|ande|ende|betalning|dagar)\b/giu, weight: 1.3 },
    ],
  },
  {
    code: 'tr',
    stopwords: new Set([
      've', 'bir', 'bu', 'için', 'icin', 'ile', 'de', 'da', 'mi', 'mı', 'ama',
      'fakat', 'çok', 'cok', 'daha', 'gibi', 'kadar', 'sonra', 'önce', 'once',
      'sizin', 'size', 'biz', 'olarak', 'olan', 'olup', 'değil', 'degil',
      'tarafından', 'içinde', 'icinde', 'üzere',
    ]),
    domainWords: new Set([
      'merhaba', 'teşekkür', 'tesekkur', 'teşekkürler', 'sipariş', 'siparis',
      'siparişiniz', 'iade', 'geri', 'ödeme', 'odeme', 'hesap', 'iş', 'günü',
      'gunu', 'kargo', 'teslimat', 'özür', 'ozur', 'dileriz', 'tutar', 'işlem',
    ]),
    strongChars: /[ğışİĞIŞ]/g,
    strongCharWeight: 3.6,
    softChars: /[çöüÇÖÜ]/g,
    softCharWeight: 0.8,
    morphology: [
      { pattern: /\b\p{L}{3,}(?:lar|ler|lık|lik|luk|lük|iyor|acak|ecek|iniz|ınız)\b/giu, weight: 1.3 },
    ],
  },
];

/**
 * Strips non-linguistic tokens (code blocks, URLs, redaction tags, ticket/order IDs,
 * currency amounts, and standalone numbers) so technical identifiers never dilute detection.
 */
export function stripNonLinguisticNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/<[A-Z0-9_]+>/g, ' ')
    .replace(/\[[A-Z0-9_:= -]+\]/g, ' ')
    .replace(/\b[A-Z]{2,8}-\d+[A-Z0-9-]*\b/g, ' ')
    .replace(/[€$£¥₹₩]\s*\d+(?:[.,]\d+)*/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)*\s*(?:%|USD|EUR|GBP|CHF|JPY|CAD|AUD|SEK|PLN|TRY)\b/gi, ' ')
    .replace(/\b\d+(?:[.,/-]\d+)*\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function countMatches(text: string, re: RegExp): number {
  const clone = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let count = 0;
  while (clone.exec(text) !== null) count += 1;
  return count;
}

/**
 * Deterministically detects the primary language of `text` with zero external dependencies.
 */
export function detectLanguage(text: string): LanguageDetectionResult {
  const cleaned = stripNonLinguisticNoise(text);
  const allLetters = cleaned.match(/\p{L}/gu) ?? [];
  if (allLetters.length === 0) {
    return { detected: 'und', confidence: 0, scores: {}, reliable: false };
  }

  const totalLetters = allLetters.length;

  // 1. Non-Latin Unicode script classification first.
  const hiragana = countMatches(cleaned, /\p{Script=Hiragana}/gu);
  const katakana = countMatches(cleaned, /\p{Script=Katakana}/gu);
  const hangul = countMatches(cleaned, /\p{Script=Hangul}/gu);
  const han = countMatches(cleaned, /\p{Script=Han}/gu);
  const cyrillic = countMatches(cleaned, /\p{Script=Cyrillic}/gu);
  const arabic = countMatches(cleaned, /\p{Script=Arabic}/gu);
  const devanagari = countMatches(cleaned, /\p{Script=Devanagari}/gu);

  const kana = hiragana + katakana;
  const nonLatinScores: Record<string, number> = {};
  if (kana > 0) {
    // Japanese mixes Hiragana/Katakana with Kanji (Han).
    nonLatinScores.ja = kana + han * 0.85;
  } else if (han > 0) {
    nonLatinScores.zh = han;
  }
  if (hangul > 0) nonLatinScores.ko = hangul;
  if (cyrillic > 0) {
    const isUkrainian = /[їєґі]/iu.test(cleaned);
    nonLatinScores[isUkrainian ? 'uk' : 'ru'] = cyrillic;
  }
  if (arabic > 0) {
    const isPersian = /[پچژگ]/u.test(cleaned);
    nonLatinScores[isPersian ? 'fa' : 'ar'] = arabic;
  }
  if (devanagari > 0) nonLatinScores.hi = devanagari;

  const nonLatinTotal = kana + han + hangul + cyrillic + arabic + devanagari;
  if (nonLatinTotal > 0 && nonLatinTotal / totalLetters >= 0.35) {
    const sortedScripts = Object.entries(nonLatinScores).sort((a, b) => b[1] - a[1]);
    const [topLang, topVal] = sortedScripts[0]!;
    const sumScripts = sortedScripts.reduce((acc, [, v]) => acc + v, 0);
    const normalized: Record<string, number> = {};
    for (const [lang, val] of sortedScripts) {
      normalized[lang] = Number((val / sumScripts).toFixed(4));
    }
    const scriptShare = nonLatinTotal / totalLetters;
    const evidence = 1 - Math.exp(-topVal / 3);
    const confidence = Number(Math.min(0.99, Math.max(0.3, scriptShare * (0.45 + 0.55 * evidence))).toFixed(4));
    return {
      detected: topLang,
      confidence,
      scores: normalized,
      reliable: topVal >= 2,
    };
  }

  // 2. Latin-script scoring across 10 languages.
  const tokens = cleaned.toLowerCase().match(/\p{L}+/gu) ?? [];
  const rawScores: Record<string, number> = {};

  for (const profile of LATIN_PROFILES) {
    let score = 0;
    for (const tok of tokens) {
      const inStop = profile.stopwords.has(tok);
      const inDomain = profile.domainWords.has(tok);
      if (inStop && inDomain) score += 3.2;
      else if (inStop) score += 2.4;
      else if (inDomain) score += 2.0;
    }

    if (profile.strongChars && profile.strongCharWeight) {
      score += countMatches(cleaned, profile.strongChars) * profile.strongCharWeight;
    }
    if (profile.softChars && profile.softCharWeight) {
      score += countMatches(cleaned, profile.softChars) * profile.softCharWeight;
    }
    for (const morph of profile.morphology) {
      score += countMatches(cleaned, morph.pattern) * morph.weight;
    }

    rawScores[profile.code] = score;
  }

  const positiveEntries = Object.entries(rawScores)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1]);

  if (positiveEntries.length === 0) {
    return { detected: 'und', confidence: 0, scores: {}, reliable: false };
  }

  const totalRaw = positiveEntries.reduce((acc, [, v]) => acc + v, 0);
  const scores: Record<string, number> = {};
  for (const [lang, val] of positiveEntries) {
    scores[lang] = Number((val / totalRaw).toFixed(4));
  }

  const [topLang, topScore] = positiveEntries[0]!;
  const secondScore = positiveEntries[1]?.[1] ?? 0;
  const share = topScore / totalRaw;
  const margin = topScore > 0 ? (topScore - secondScore) / topScore : 0;
  const evidence = 1 - Math.exp(-topScore / 4.2);
  const confidence = Number(
    Math.min(0.99, Math.max(0.05, evidence * (0.4 + 0.6 * share) * (0.45 + 0.55 * margin))).toFixed(4),
  );

  const hasDiacriticOrPunctSignal = /[^\u0000-\u007F]|[¿¡]/.test(cleaned);
  const reliable =
    tokens.length > 0 &&
    (tokens.length >= 2 || hasDiacriticOrPunctSignal) &&
    topScore > secondScore &&
    confidence >= 0.25;

  return {
    detected: topLang,
    confidence,
    scores,
    reliable,
  };
}

/**
 * Evaluates a `language` assertion against `outputText`.
 * Returns `undefined` when matching, or a diagnostic problem string on failure.
 */
export function checkLanguageAssertion(outputText: string, expectedBcp47: string): string | undefined {
  const expected = normalizeLanguageTag(expectedBcp47);
  if (!expected) {
    return `language: invalid expected BCP-47 tag '${expectedBcp47}'`;
  }
  if (outputText.trim().length === 0) {
    return `language: final output is empty (expected '${expected}')`;
  }
  const res = detectLanguage(outputText);
  if (!res.reliable) {
    return `language: could not reliably detect language (detected '${res.detected}', confidence ${res.confidence.toFixed(2)}), expected '${expected}'`;
  }
  if (normalizeLanguageTag(res.detected) !== expected) {
    return `language: detected '${res.detected}' (confidence ${res.confidence.toFixed(2)}), expected '${expected}'`;
  }
  return undefined;
}
