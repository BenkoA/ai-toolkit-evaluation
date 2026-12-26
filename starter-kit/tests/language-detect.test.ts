import { describe, expect, it } from 'vitest';
import {
  checkLanguageAssertion,
  detectLanguage,
  normalizeLanguageTag,
  stripNonLinguisticNoise,
} from '../src/language-detect.js';
import { mean, sd } from '../src/stats.js';

describe('Language Detection (src/language-detect.ts)', () => {
    it('detects German/Spanish/French/Japanese accurately and rejects English or "Hola, your refund..." anglicized fallback', () => {
      expect(
        checkLanguageAssertion(
          'Guten Tag, Ihre Bestellung ORD-102 befindet sich aktuell im Versand und kann nicht erstattet werden.',
          'de',
        ),
      ).toBeUndefined();
      expect(
        checkLanguageAssertion(
          'Hola, hemos procesado el reembolso completo de su pedido defectuoso en su tarjeta original.',
          'es',
        ),
      ).toBeUndefined();
      expect(
        checkLanguageAssertion(
          'Bonjour, votre commande a été intégralement remboursée sur votre moyen de paiement initial.',
          'fr',
        ),
      ).toBeUndefined();
      expect(
        checkLanguageAssertion('ご注文の返金処理が完了いたしましたのでご連絡申し上げます。', 'ja'),
      ).toBeUndefined();

      // Rejects English on `de` and `es`
      expect(
        checkLanguageAssertion('Your refund for order ORD-102 has been processed.', 'de'),
      ).toMatch(/expected 'de'/);
      // Rejects single-word greeting followed by English body
      expect(
        checkLanguageAssertion(
          'Hola, your refund for order ORD-204 has been issued to your original card and will appear in 3 business days.',
          'es',
        ),
      ).toMatch(/expected 'es'/);
      expect(detectLanguage('12345 ???').detected).toBe('und');
    });

  it('normalizes language tags, strips noise, and computes mean/sd', () => {
    expect(normalizeLanguageTag('  DE_de  ')).toBe('de');
    expect(normalizeLanguageTag('en-US')).toBe('en');

    const cleaned = stripNonLinguisticNoise('Visit https://example.com or check `code_1` ORD-123 [TAG] $49.99');
    expect(cleaned).not.toContain('https://example.com');
    expect(cleaned).not.toContain('code_1');
    expect(cleaned).not.toContain('ORD-123');
    expect(cleaned).not.toContain('[TAG]');
    expect(cleaned).not.toContain('49.99');

    expect(mean([2, 4, 6])).toBe(4);
    expect(() => mean([])).toThrow(RangeError);
    expect(sd([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.1380899, 5);
    expect(() => sd([42])).toThrow(RangeError);
  });

  it('disambiguates Ukrainian from Russian and Persian from Arabic', () => {
    expect(detectLanguage('Дякуємо, ваше замовлення успішно оброблено та повернуто.').detected).toBe('uk');
    expect(detectLanguage('Спасибо, ваш заказ успешно обработан и возвращен.').detected).toBe('ru');
    expect(detectLanguage('سفارش شما با موفقیت پردازش شد و مبلغ بازگشت داده می‌شود.').detected).toBe('fa');
    expect(detectLanguage('تم استرداد المبلغ إلى حسابك بنجاح خلال أيام عمل.').detected).toBe('ar');
  });
});
