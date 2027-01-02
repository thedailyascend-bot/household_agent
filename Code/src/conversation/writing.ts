// Common Tamil words written in English letters ("plumber venum", "fan odala"): such a message can be read in either script.
const TANGLISH = /\b(venum|venam|vendum|veenum|enaku|enakku|iruku|irukku|irukka|irukkaa|panna|pannanum|pannunga|panradhu|panrathu|odala|odalai|illa|illai|inniki|innaiku|naalaiki|naalaikku|evlo|evvalavu|kaasu|panam|veedu|veetla|vaadagai|vaadagaiku|sollunga|solunga|romba|konjam|unga|enga|epdi|eppadi|vaanganum|vaanga|kudunga|theriyuma|kadai|thanni|seri|vanakkam|nandri)\b/i;
export const detectTanglish = (text: string): boolean => TANGLISH.test(text);
