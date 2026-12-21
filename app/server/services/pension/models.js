/**
 * Provider-agnostic shapes returned by every pension provider client.
 *
 * Ported from israeli-pension-scrapers (https://github.com/RebliNk17/israeli-pension-scrapers,
 * Apache-2.0, commit 037bbc6) with camelCase field names. Dates are 'YYYY-MM-DD' strings,
 * amounts are numbers in ILS unless `currency` says otherwise, and unknown values are null.
 */

const PRODUCT_TYPES = Object.freeze({
  PENSION: 'pension', // קרן פנסיה
  HISHTALMUT: 'hishtalmut', // קרן השתלמות
  GEMEL: 'gemel', // קופת גמל לתגמולים / קצבה
  GEMEL_INVESTMENT: 'gemel_investment', // קופת גמל להשקעה
  FINANCIAL_SAVINGS: 'financial_savings', // פוליסת חיסכון
  PIZUIM: 'pizuim', // קופת פיצויים
  CHILD_SAVINGS: 'child_savings', // חיסכון לכל ילד
  LIFE_SAVINGS: 'life_savings', // ביטוח מנהלים / חיים עם חיסכון
  UNKNOWN: 'unknown',
});

const PENSION_TYPES = Object.freeze({ MAKIFA: 'makifa', MASHLIMA: 'mashlima', VATIKA: 'vatika', OTHER: 'other' });
const POLICY_STATUSES = Object.freeze({ ACTIVE: 'active', INACTIVE: 'inactive', EXPIRED: 'expired' });
const EMPLOYMENT_STATUSES = Object.freeze({ EMPLOYEE: 'employee', SELF_EMPLOYED: 'self_employed', OTHER: 'other' });

/**
 * @typedef {Object} ManagementFees
 * @property {number|null} fromDepositPct      דמי ניהול מהפקדה (%)
 * @property {number|null} fromSavingsPct      דמי ניהול מצבירה (%)
 * @property {number|null} investmentExpensePct
 * @property {string|null} discountValidFrom
 * @property {string|null} discountValidUntil
 *
 * @typedef {Object} InvestmentTrack
 * @property {string} name
 * @property {string|null} code
 * @property {number|null} allocationPct
 * @property {number|null} balance
 * @property {string} currency
 * @property {number|null} yieldYtdPct
 * @property {string|null} yieldAsOfDate
 * @property {number|null} feeDepositPct
 * @property {number|null} feeSavingsPct
 * @property {number|null} investmentExpensePct
 *
 * @typedef {Object} DepositTransaction
 * @property {string} identifier
 * @property {string} date               deposit / value date
 * @property {number} totalAmount
 * @property {string} currency
 * @property {string|null} salaryMonth   'YYYY-MM'
 * @property {string|null} employerName
 * @property {string|null} paymentMethod
 * @property {number|null} employeeAmount     תגמולי עובד
 * @property {number|null} employerAmount     תגמולי מעסיק
 * @property {number|null} compensationAmount פיצויים
 * @property {number|null} disabilityAmount
 * @property {number|null} insuredSalary
 * @property {string} description
 *
 * @typedef {Object} BalancePoint
 * @property {string} date
 * @property {number} balance
 * @property {string} currency
 *
 * @typedef {Object} YearlyMovementSummary
 * @property {string} year
 * @property {string|null} asOfDate
 * @property {number|null} openingBalance
 * @property {number|null} deposits
 * @property {number|null} gains
 * @property {number|null} managementFees
 * @property {number|null} insuranceCosts
 * @property {number|null} closingBalance
 * @property {{title: string, subtitle: string|null, amount: number|null}[]} items
 *
 * @typedef {Object} FundPolicy
 * @property {string} policyId          normalized stable id (parenthesized suffix stripped)
 * @property {string} rawPolicyId
 * @property {string} productType       one of PRODUCT_TYPES
 * @property {string} name
 * @property {string} manufacturer
 * @property {number} balance
 * @property {string} currency
 * @property {string|null} internalAccountId
 * @property {string|null} pensionType   one of PENSION_TYPES
 * @property {string} status             one of POLICY_STATUSES
 * @property {string|null} employmentStatus
 * @property {string|null} employerName
 * @property {string|null} agentName
 * @property {number|null} liquidBalance
 * @property {string|null} balanceDate
 * @property {string|null} dataAsOfDate
 * @property {string|null} establishmentDate
 * @property {string|null} startDate
 * @property {string|null} liquidityDate
 * @property {boolean} isIndependent
 * @property {boolean|null} isSection14
 * @property {ManagementFees} fees
 * @property {InvestmentTrack[]} tracks
 * @property {DepositTransaction[]} deposits
 * @property {YearlyMovementSummary[]} yearlyMovements
 * @property {{title: string, description: string|null, insuredAmount: number|null, monthlyCost: number|null}[]} insuranceCovers
 * @property {BalancePoint[]} balanceHistory
 *
 * @typedef {Object} PortfolioSummary
 * @property {number} totalBalance
 * @property {number|null} liquidBalance
 * @property {string} currency
 * @property {BalancePoint[]} balanceHistory
 *
 * @typedef {Object} PortfolioResult
 * @property {string|null} longTermToken  the token to store for the next sync (providers may rotate it)
 * @property {PortfolioSummary|null} portfolioSummary
 * @property {FundPolicy[]} funds
 */

/**
 * Provider client contract. Every provider module exports `createProvider(deps)`
 * returning an object with these methods (deps: { fetch, timeoutMs, now, random }).
 *
 *  - startVerification({ idNumber, phoneNumber }) -> { state }
 *      Asks the provider to text a one-time code. `state` is a plain JSON object holding
 *      whatever the provider needs to finish (e.g. oob/mfa tokens, session headers).
 *  - confirmVerification({ idNumber, phoneNumber, state, code }) -> { longTermToken }
 *      Exchanges the code for an opaque long-term token (string). Wrong code ->
 *      PensionProviderError('invalid_otp').
 *  - fetchPortfolio({ idNumber, phoneNumber, longTermToken }) -> PortfolioResult
 *      Non-interactive: logs in with the token and returns all funds. A rejected token ->
 *      PensionProviderError('token_expired'). Never asks for a code.
 */

function emptyFees() {
  return {
    fromDepositPct: null,
    fromSavingsPct: null,
    investmentExpensePct: null,
    discountValidFrom: null,
    discountValidUntil: null,
  };
}

function createFundPolicy(fields) {
  return {
    policyId: '',
    rawPolicyId: '',
    productType: PRODUCT_TYPES.UNKNOWN,
    name: '',
    manufacturer: '',
    balance: 0,
    currency: 'ILS',
    internalAccountId: null,
    pensionType: null,
    status: POLICY_STATUSES.ACTIVE,
    employmentStatus: null,
    employerName: null,
    agentName: null,
    liquidBalance: null,
    balanceDate: null,
    dataAsOfDate: null,
    establishmentDate: null,
    startDate: null,
    liquidityDate: null,
    isIndependent: false,
    isSection14: null,
    fees: emptyFees(),
    tracks: [],
    deposits: [],
    yearlyMovements: [],
    insuranceCovers: [],
    balanceHistory: [],
    ...fields,
  };
}

module.exports = {
  PRODUCT_TYPES,
  PENSION_TYPES,
  POLICY_STATUSES,
  EMPLOYMENT_STATUSES,
  emptyFees,
  createFundPolicy,
};
