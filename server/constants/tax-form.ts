import EXPENSE_STATUS from './expense-status';
import EXPENSE_TYPE from './expense-type';

export const US_TAX_FORM_THRESHOLD_PRE_2026 = 600e2; // $600

/**
 * Default US tax form (1099-NEC/1099-MISC) reporting thresholds, in cents, keyed by the calendar year
 * the payments were made in. Years before the first entry use `US_TAX_FORM_THRESHOLD_PRE_2026`; years
 * after the last entry carry the latest known value forward.
 *
 * Since 2027 the threshold is indexed for inflation and published yearly by the IRS in a revenue
 * procedure (Rev. Proc. 2026-35, section 3.52 for 2027). Add the new figure here when it is published.
 */
const US_TAX_FORM_THRESHOLDS_BY_YEAR: Readonly<Record<number, number>> = {
  2026: 2000e2, // $2,000
  2027: 2100e2, // $2,100
};

const THRESHOLD_YEARS = Object.keys(US_TAX_FORM_THRESHOLDS_BY_YEAR)
  .map(Number)
  .sort((a, b) => a - b);

/**
 * Returns the default US tax form threshold (in cents) for payments made in `year`.
 * Hosts with a custom `TAX_FORM_THRESHOLDS` policy don't use this.
 */
export const getDefaultUSTaxFormThreshold = (year: number): number => {
  let threshold = US_TAX_FORM_THRESHOLD_PRE_2026;
  for (const thresholdYear of THRESHOLD_YEARS) {
    if (year >= thresholdYear) {
      threshold = US_TAX_FORM_THRESHOLDS_BY_YEAR[thresholdYear];
    }
  }
  return threshold;
};

export const US_TAX_FORM_THRESHOLD_FOR_PAYPAL = 100000e2; // $100,000
export const US_TAX_FORM_VALIDITY_IN_YEARS = 3;
export const TAX_FORM_IGNORED_EXPENSE_TYPES = [
  EXPENSE_TYPE.RECEIPT,
  EXPENSE_TYPE.CHARGE,
  EXPENSE_TYPE.SETTLEMENT,
  EXPENSE_TYPE.PLATFORM_BILLING,
] as const;
export const TAX_FORM_IGNORED_EXPENSE_STATUSES = [
  EXPENSE_STATUS.ERROR,
  EXPENSE_STATUS.REJECTED,
  EXPENSE_STATUS.DRAFT,
  EXPENSE_STATUS.UNVERIFIED,
  EXPENSE_STATUS.SPAM,
  EXPENSE_STATUS.INVITE_DECLINED,
] as const;
