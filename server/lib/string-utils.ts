import levenshtein from 'fast-levenshtein';

/**
 * Example: "crème brulée => "creme brulee"
 */
export const removeDiacritics = (str: string) => {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
};

/** Null characters and halves of surrogate pairs can't be stored in the JSON columns of PostgreSQL */
export const toStorableText = (str: string): string => str.replace(/\0/g, '').toWellFormed();

/**
 * Converts common number substitutions to their letter equivalent, concretely converting
 * 1773 speak to English.
 */
const convertCommonNumberSubstitutions = (str: string) => {
  return str
    .replace(/[@4]/g, 'a')
    .replace(/3/g, 'e')
    .replace(/1/g, 'i')
    .replace(/0/g, 'o')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/8/g, 'b')
    .replace(/9/g, 'g');
};

/**
 * Normalizes a user-provided slug the way it's stored: dots removed, trimmed, lowercased and spaces turned
 * into hyphens. Used by the `Collective.slug` setter, so checking the result of this function against
 * the database checks the slug that would be saved. Dots are removed before trimming so that the result
 * is stable (`normalizeSlug(normalizeSlug(x)) === normalizeSlug(x)`), e.g. for `".\tfoo\t."`.
 */
export const normalizeSlug = (slug: string): string => slug.replace(/\./g, '').trim().toLowerCase().replace(/ /g, '-');

export const containsProtectedBrandName = (str: string): boolean => {
  if (!str) {
    return false;
  }

  const sanitizedStr = [
    (str: string) => str.toLowerCase(),
    removeDiacritics, // é => e, ç => c...etc
    convertCommonNumberSubstitutions, // 0 => o, 1 => i...etc
    (str: string) => str.replace(/[^a-z0-9]/g, ''), // Remove special characters that haven't been replaced by the previous processors
  ].reduce((acc, processor) => processor(acc), str);

  const protectedBrandNames = ['opencollective', 'ofitech', 'ofico'];
  return protectedBrandNames.some(brand => {
    // If the brand is included in the name (e.g. "Super OpenCollective Foundation") return directly
    if (sanitizedStr.includes(brand)) {
      return true;
    }

    // Otherwise, compute the distance between the sanitized name and the brand. Short brands only tolerate one edit,
    // otherwise common short names are rejected (e.g. "Nico" is 2 edits away from "ofico", "Oxytech" from "ofitech").
    const maxDistance = brand.length >= 10 ? 2 : 1;
    const distance = levenshtein.get(sanitizedStr, brand);
    return distance <= maxDistance;
  });
};
