/**
 * Vocabulary for `fill_from_document`: which form concept a label, field
 * name, autocomplete token or data key refers to, plus the value tables
 * (countries, US states, Canadian provinces) used to match select options.
 *
 * Everything here is pure and deterministic. The concept table follows the
 * HTML autocomplete field names (WHATWG "autofill detail tokens") so an
 * `autocomplete` attribute maps directly; label synonyms cover forms that do
 * not declare one. Country names come from ICU (Intl.DisplayNames) rather
 * than a hand-maintained list, so they stay current with the runtime.
 */

export type Concept =
  | 'given-name'
  | 'additional-name'
  | 'family-name'
  | 'name'
  | 'honorific-prefix'
  | 'username'
  | 'email'
  | 'tel'
  | 'tel-country-code'
  | 'tel-area-code'
  | 'tel-local'
  | 'tel-extension'
  | 'tel-type'
  | 'fax'
  | 'organization'
  | 'organization-title'
  | 'street-address'
  | 'address-line1'
  | 'address-line2'
  | 'address-line3'
  | 'address-level2'
  | 'address-level1'
  | 'postal-code'
  | 'country'
  | 'bday'
  | 'bday-day'
  | 'bday-month'
  | 'bday-year'
  | 'sex'
  | 'url'
  | 'linkedin'
  | 'github'
  | 'nationality'
  | 'language'
  | 'message'
  | 'invoice-number'
  | 'invoice-date'
  | 'due-date'
  | 'amount'
  | 'currency'
  | 'tax-id'
  | 'po-number'
  | 'vendor'

interface ConceptSpec {
  /** HTML autocomplete detail tokens that name this concept. */
  autocomplete?: readonly string[]
  /** Normalized phrases (see normalizeLabel) that name this concept. */
  phrases: readonly string[]
}

export const CONCEPTS: Readonly<Record<Concept, ConceptSpec>> = {
  'given-name': {
    autocomplete: ['given-name'],
    phrases: [
      'first name',
      'firstname',
      'given name',
      'givenname',
      'forename',
      'fname',
      'first',
      'vorname',
      'prenom',
    ],
  },
  'additional-name': {
    autocomplete: ['additional-name'],
    phrases: ['middle name', 'middlename', 'middle initial', 'middle'],
  },
  'family-name': {
    autocomplete: ['family-name'],
    phrases: [
      'last name',
      'lastname',
      'surname',
      'family name',
      'familyname',
      'lname',
      'last',
      'nachname',
      'nom de famille',
    ],
  },
  name: {
    autocomplete: ['name'],
    phrases: [
      'name',
      'full name',
      'fullname',
      'your name',
      'applicant name',
      'contact name',
      'candidate name',
      'legal name',
      'customer name',
      'bill to',
      'billed to',
    ],
  },
  'honorific-prefix': {
    autocomplete: ['honorific-prefix'],
    phrases: ['salutation', 'honorific', 'prefix', 'anrede'],
  },
  username: {
    autocomplete: ['username'],
    phrases: ['username', 'user name', 'user id', 'userid', 'login', 'handle'],
  },
  email: {
    autocomplete: ['email'],
    phrases: [
      'email',
      'e mail',
      'email address',
      'e mail address',
      'mail',
      'your email',
      'work email',
      'contact email',
    ],
  },
  tel: {
    autocomplete: ['tel', 'tel-national'],
    phrases: [
      'phone',
      'phone number',
      'telephone',
      'telephone number',
      'tel',
      'mobile',
      'mobile number',
      'mobile phone',
      'cell',
      'cell phone',
      'contact number',
      'phone no',
      'telefon',
    ],
  },
  'tel-country-code': {
    autocomplete: ['tel-country-code'],
    phrases: [
      'phone country code',
      'telephone country code',
      'mobile country code',
      'country calling code',
      'country dial code',
      'country dialling code',
      'calling code',
      'dial code',
      'dialing code',
      'dialling code',
      'phone code',
      'phone prefix',
    ],
  },
  'tel-area-code': {
    autocomplete: ['tel-area-code'],
    phrases: ['area code', 'phone area code', 'telephone area code'],
  },
  'tel-local': {
    autocomplete: ['tel-local', 'tel-local-prefix', 'tel-local-suffix'],
    phrases: [],
  },
  'tel-extension': {
    autocomplete: ['tel-extension'],
    phrases: [
      'extension',
      'ext',
      'extension number',
      'phone extension',
      'phone ext',
      'phone number extension',
      'phone number ext',
      'telephone extension',
      'telephone ext',
      'tel ext',
    ],
  },
  'tel-type': {
    phrases: [
      'phone type',
      'phone number type',
      'telephone type',
      'type of phone',
      'phone device type',
    ],
  },
  fax: {
    autocomplete: ['fax'],
    phrases: [
      'fax',
      'fax number',
      'fax no',
      'fax phone number',
      'telefax',
      'facsimile',
    ],
  },
  organization: {
    autocomplete: ['organization'],
    phrases: [
      'company',
      'company name',
      'organization',
      'organisation',
      'organization name',
      'organisation name',
      'employer',
      'business name',
      'business',
      'firm',
      'current company',
      'firma',
    ],
  },
  'organization-title': {
    autocomplete: ['organization-title'],
    phrases: [
      'job title',
      'jobtitle',
      'position',
      'role',
      'occupation',
      'designation',
      'current title',
      'current role',
      'current position',
    ],
  },
  'street-address': {
    autocomplete: ['street-address'],
    phrases: [
      'address',
      'street address',
      'street',
      'mailing address',
      'postal address',
      'home address',
      'billing address',
      'shipping address',
      'adresse',
      'strasse',
    ],
  },
  'address-line1': {
    autocomplete: ['address-line1'],
    phrases: [
      'address line 1',
      'address 1',
      'address1',
      'addr1',
      'street line 1',
      'address line1',
    ],
  },
  'address-line2': {
    autocomplete: ['address-line2'],
    phrases: [
      'address line 2',
      'address 2',
      'address2',
      'addr2',
      'apartment',
      'apt',
      'suite',
      'unit',
      'apt suite',
      'apartment suite unit',
      'address line2',
      'street line 2',
    ],
  },
  'address-line3': {
    autocomplete: ['address-line3'],
    phrases: [
      'address line 3',
      'address 3',
      'address3',
      'addr3',
      'address line3',
      'street line 3',
    ],
  },
  'address-level2': {
    autocomplete: ['address-level2'],
    phrases: [
      'city',
      'town',
      'city town',
      'city name',
      'locality',
      'suburb',
      'ort',
      'stadt',
      'ville',
    ],
  },
  'address-level1': {
    autocomplete: ['address-level1'],
    phrases: [
      'state',
      'province',
      'region',
      'county',
      'state province',
      'state name',
      'state province region',
      'prefecture',
      'state region',
      'bundesland',
    ],
  },
  'postal-code': {
    autocomplete: ['postal-code'],
    phrases: [
      'zip',
      'zip code',
      'zipcode',
      'postcode',
      'post code',
      'postal code',
      'postalcode',
      'postal',
      'pin code',
      'pincode',
      'plz',
      'postleitzahl',
      'code postal',
      'zip postal code',
    ],
  },
  country: {
    autocomplete: ['country', 'country-name'],
    phrases: [
      'country',
      'country region',
      'country name',
      'country of residence',
      'land',
      'pays',
    ],
  },
  bday: {
    autocomplete: ['bday'],
    phrases: [
      'date of birth',
      'birth date',
      'birthdate',
      'birthday',
      'dob',
      'born',
      'geburtsdatum',
    ],
  },
  'bday-day': {
    autocomplete: ['bday-day'],
    phrases: ['birth day', 'day of birth', 'dob day'],
  },
  'bday-month': {
    autocomplete: ['bday-month'],
    phrases: ['birth month', 'month of birth', 'dob month'],
  },
  'bday-year': {
    autocomplete: ['bday-year'],
    phrases: ['birth year', 'year of birth', 'dob year'],
  },
  sex: {
    autocomplete: ['sex'],
    phrases: ['gender', 'sex', 'geschlecht'],
  },
  url: {
    autocomplete: ['url'],
    phrases: [
      'website',
      'web site',
      'url',
      'homepage',
      'home page',
      'portfolio',
      'personal website',
      'portfolio url',
      'website url',
      'website address',
      'web site address',
      'web address',
    ],
  },
  linkedin: {
    phrases: ['linkedin', 'linkedin url', 'linkedin profile', 'linked in'],
  },
  github: {
    phrases: ['github', 'github url', 'github profile', 'git hub'],
  },
  nationality: {
    phrases: ['nationality', 'citizenship'],
  },
  language: {
    autocomplete: ['language'],
    phrases: ['language', 'preferred language', 'languages'],
  },
  message: {
    phrases: [
      'message',
      'comments',
      'comment',
      'cover letter',
      'summary',
      'about',
      'about you',
      'additional information',
      'notes',
      'description',
      'bio',
    ],
  },
  'invoice-number': {
    phrases: [
      'invoice number',
      'invoice no',
      'invoice id',
      'invoice',
      'invoice ref',
      'invoice reference',
      'bill number',
      'rechnungsnummer',
    ],
  },
  'invoice-date': {
    phrases: [
      'invoice date',
      'issue date',
      'date of issue',
      'issued',
      'bill date',
    ],
  },
  'due-date': {
    phrases: ['due date', 'payment due', 'due', 'pay by'],
  },
  amount: {
    autocomplete: ['transaction-amount'],
    phrases: [
      'amount',
      'total',
      'total amount',
      'amount due',
      'invoice amount',
      'invoice total',
      'grand total',
      'balance due',
      'sum',
    ],
  },
  currency: {
    autocomplete: ['transaction-currency'],
    phrases: ['currency', 'currency code'],
  },
  'tax-id': {
    phrases: [
      'vat',
      'vat number',
      'vat id',
      'tax id',
      'tax number',
      'tin',
      'ein',
      'gst number',
      'abn',
      'ust id',
    ],
  },
  'po-number': {
    phrases: ['po number', 'purchase order', 'po', 'order number', 'po no'],
  },
  vendor: {
    phrases: [
      'vendor',
      'supplier',
      'seller',
      'vendor name',
      'supplier name',
      'payee',
    ],
  },
}

/**
 * Short or generic phrases that only count as a whole label. Inside longer
 * labels they mislead ("How did you hear about us" is not an "about" field,
 * "Last updated" is not a family name).
 */
const EXACT_ONLY = new Set([
  'about',
  'first',
  'last',
  'middle',
  'due',
  'po',
  'land',
  'tin',
  'mail',
  'handle',
  'summary',
  'notes',
  'description',
  'unit',
  'role',
  'position',
  'business',
  'firm',
  'born',
  'sum',
  'issued',
  'prefix',
  'cell',
  'login',
  'bio',
  'invoice',
  'abn',
  'ein',
  'extension',
  'ext',
  'url',
])

export const isExactOnly = (phrase: string) => EXACT_ONLY.has(phrase)

/** Autocomplete tokens that mark a credential or payment field: never filled. */
const SENSITIVE_AUTOCOMPLETE =
  /^(?:current-password|new-password|one-time-code|cc-[a-z-]+|webauthn)$/

/** Labels of fields that must never be filled from a document. */
const SENSITIVE_LABEL =
  /\b(?:password|passwort|passcode|passphrase|card number|card no|credit card|debit card|cc number|ccnum|cvv|cvc|cvv2|csc|security code|card verification|expiry|expiration|exp date|exp month|exp year|card holder|cardholder|name on card|one time code|otp|verification code|captcha)\b/

/** Where Latin letters or digits meet another script: "Email|アドレス", "3|日". */
const SCRIPT_CHANGE =
  /(?<=[\p{Script=Latin}\p{N}])(?=(?!\p{Script=Latin})\p{L})|(?<=(?!\p{Script=Latin})[\p{L}\p{M}])(?=[\p{Script=Latin}\p{N}])/gu

/**
 * Lowercases, splits camelCase / snake_case / kebab-case, and strips
 * punctuation so "billing-zipCode*" and "Billing ZIP code" compare equal.
 * Letters of every script stay.
 */
export function normalizeLabel(raw: string): string {
  return raw
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\((?:required|optional)\)/g, ' ')
    .replace(/#/g, ' number ')
    .replace(/\bno\./g, 'no ')
    .replace(/[\uFE00-\uFE0F\u20E3]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .replace(SCRIPT_CHANGE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC')
}

export interface ConceptMatch {
  concept: Concept
  /** 0..1: how sure the text names this concept. */
  confidence: number
  /** What matched, for the plan's explanation. */
  via: string
}

/** Concept named by an autocomplete attribute ("shipping postal-code" -> postal-code). */
export function conceptFromAutocomplete(
  autocomplete: string,
): Concept | undefined {
  const tokens = autocomplete.toLowerCase().trim().split(/\s+/).reverse()
  // "work fax tel" is a fax number.
  if (tokens.includes('fax')) return 'fax'
  for (const token of tokens) {
    for (const [concept, spec] of Object.entries(CONCEPTS) as Array<
      [Concept, ConceptSpec]
    >) {
      if (spec.autocomplete?.includes(token)) return concept
    }
  }
  return undefined
}

interface TextConcept {
  concept: Concept
  exact: boolean
  phrase: string
}

/**
 * Best concept for one piece of text. An exact phrase beats containment, and
 * among equals the longer phrase wins, so "last name" outranks "name" and
 * "email address" outranks "address".
 */
function bestConcept(normalized: string): TextConcept | undefined {
  if (!normalized) return undefined
  const padded = ` ${normalized} `
  let best:
    | { concept: Concept; exact: boolean; phrase: string; score: number }
    | undefined
  for (const [concept, spec] of Object.entries(CONCEPTS) as Array<
    [Concept, ConceptSpec]
  >) {
    for (const phrase of spec.phrases) {
      const exact = normalized === phrase
      if (
        !exact &&
        (EXACT_ONLY.has(phrase) || !padded.includes(` ${phrase} `))
      ) {
        continue
      }
      const score = (exact ? 1000 : 0) + phrase.length
      if (!best || score > best.score) {
        best = { concept, exact, phrase, score }
      }
    }
  }
  return (
    best && { concept: best.concept, exact: best.exact, phrase: best.phrase }
  )
}

/** Details a company has of its own, next to its name. */
const COMPANY_DETAILS: ReadonlySet<Concept> = new Set([
  'url',
  'linkedin',
  'github',
  'email',
  'tel',
  'fax',
  'street-address',
  'address-line1',
  'address-line2',
  'address-line3',
  'address-level2',
  'address-level1',
  'postal-code',
  'country',
])
const COMPANY_WORD =
  /\b(?:compan(?:y|ys|ies)|organi[sz]ations?|employers?|firma)\b/g
/** "Company size" asks for neither the name nor any other known detail. */
const COMPANY_FACT =
  /\b(?:size|type|registration|number|id|code|description|industry|sector|logo|revenue|turnover|status|year|date|founded|employees|contact)\b/

/** Details next to a phone number that the number itself does not answer. */
const PHONE_PARTS: ReadonlySet<Concept> = new Set([
  'tel-country-code',
  'tel-area-code',
  'tel-local',
  'tel-extension',
  'tel-type',
  'fax',
])

export function isPhonePart(concept: Concept | undefined): boolean {
  return concept !== undefined && PHONE_PARTS.has(concept)
}

const PART = '(?:country code|area code|extension|ext|fax)\\b'
/** "(with area code)", "& ext.", "incl. area code", "area code and ...". */
const PART_BESIDE = new RegExp(
  [
    '\\([^)]*\\)',
    `(?:[/&+,]|\\b(?:and|or|with|without|plus|no|incl(?:ud(?:e|es|ing))?)\\b\\.?)\\s*(?:the |your |an? )?${PART}`,
    `\\b${PART}\\.?\\s*(?:[/&+,]|\\b(?:and|or)\\b)`,
  ].join('|'),
  'gi',
)

/** Whether a text names a phone number, also next to other details. */
export function mentionsPhone(text: string): boolean {
  const padded = ` ${normalizeLabel(text)} `
  return CONCEPTS.tel.phrases.some((phrase) => padded.includes(` ${phrase} `))
}

export function isCompanyDetail(concept: Concept): boolean {
  return COMPANY_DETAILS.has(concept)
}

/**
 * The concept a label, field name or data key asks for. "Company website"
 * asks for a website, not for the company's name (whose website it is, see
 * fill-subjects.ts).
 */
export function conceptFromText(text: string): TextConcept | undefined {
  if (concepts.has(text)) return concepts.get(text)
  const concept = readConcept(text)
  if (concepts.size > 5000) concepts.clear()
  concepts.set(text, concept)
  return concept
}

/** Every label of a table is looked at several times. */
const concepts = new Map<string, Readonly<TextConcept> | undefined>()

/** Technical addresses ("IP address", "MAC address") are not postal addresses. */
const NON_POSTAL_ADDRESS =
  /\b(?:ip|mac|network|server|proxy|host|device)\s+address\b/

/** Whether a label names a technical address rather than a street address. */
export function isNonPostalAddress(text: string): boolean {
  return NON_POSTAL_ADDRESS.test(normalizeLabel(text))
}

function readConcept(text: string): TextConcept | undefined {
  const normalized = normalizeLabel(text)
  const best = bestConcept(normalized)
  if (best?.concept === 'street-address' && NON_POSTAL_ADDRESS.test(normalized))
    return undefined
  // "Phone (with area code)" and "Phone/Fax" ask for the whole number.
  if (best && isPhonePart(best.concept)) {
    const main = bestConcept(normalizeLabel(text.replace(PART_BESIDE, ' ')))
    if (main && !isPhonePart(main.concept)) return { ...main, exact: false }
  }
  if (best?.concept !== 'organization' || best.phrase.endsWith('name'))
    return best
  const rest = normalized.replace(COMPANY_WORD, ' ').replace(/\s+/g, ' ').trim()
  const detail = bestConcept(rest)
  if (detail && COMPANY_DETAILS.has(detail.concept))
    return { ...detail, exact: false }
  return COMPANY_FACT.test(rest) ? undefined : best
}

export function isSensitiveAutocomplete(autocomplete: string): boolean {
  return autocomplete
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE.test(token))
}

export function isSensitiveLabel(text: string): boolean {
  return SENSITIVE_LABEL.test(normalizeLabel(text))
}

// ---------------------------------------------------------------------------
// Value tables

const COUNTRY_LOCALES = ['en', 'de', 'fr', 'es', 'it', 'pt', 'nl'] as const

/** Common spellings ICU does not produce (alpha-3 codes and colloquial names). */
const COUNTRY_ALIASES: Readonly<Record<string, string>> = {
  usa: 'US',
  'u s a': 'US',
  'u s': 'US',
  'united states of america': 'US',
  america: 'US',
  uk: 'GB',
  'u k': 'GB',
  'great britain': 'GB',
  britain: 'GB',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
  'northern ireland': 'GB',
  gbr: 'GB',
  uae: 'AE',
  'south korea': 'KR',
  'republic of korea': 'KR',
  'korea republic of': 'KR',
  'north korea': 'KP',
  russia: 'RU',
  'russian federation': 'RU',
  'czech republic': 'CZ',
  holland: 'NL',
  'the netherlands': 'NL',
  'ivory coast': 'CI',
  vietnam: 'VN',
  'viet nam': 'VN',
  iran: 'IR',
  'iran islamic republic of': 'IR',
  syria: 'SY',
  bolivia: 'BO',
  venezuela: 'VE',
  tanzania: 'TZ',
  moldova: 'MD',
  laos: 'LA',
  macedonia: 'MK',
  'hong kong sar': 'HK',
  'british indian ocean territory': 'IO',
  'virgin islands british': 'VG',
  'saint martin french part': 'MF',
  'sint maarten dutch part': 'SX',
  deu: 'DE',
  fra: 'FR',
  ind: 'IN',
  can: 'CA',
  aus: 'AU',
  esp: 'ES',
  ita: 'IT',
  nld: 'NL',
  che: 'CH',
  aut: 'AT',
  bel: 'BE',
  swe: 'SE',
  nor: 'NO',
  dnk: 'DK',
  fin: 'FI',
  irl: 'IE',
  prt: 'PT',
  pol: 'PL',
  jpn: 'JP',
  chn: 'CN',
  bra: 'BR',
  mex: 'MX',
  nzl: 'NZ',
  zaf: 'ZA',
  sgp: 'SG',
}

/**
 * ICU still names withdrawn ISO 3166-1 codes (DD "Germany", SU "Russia") and
 * groupings (EU, UN); they must never shadow the current country code.
 */
const NOT_COUNTRIES = new Set([
  'AN',
  'BU',
  'CS',
  'DD',
  'FX',
  'NT',
  'SU',
  'TP',
  'UK',
  'YD',
  'YU',
  'ZR',
  'EU',
  'EZ',
  'UN',
  'QO',
])

let countryIndex: Map<string, string> | undefined

/** Normalized country name or code -> ISO 3166-1 alpha-2, built once from ICU. */
function countries(): Map<string, string> {
  if (countryIndex) return countryIndex
  const index = new Map<string, string>()
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const displays = COUNTRY_LOCALES.flatMap((locale) => {
    try {
      return [new Intl.DisplayNames([locale], { type: 'region' })]
    } catch {
      return []
    }
  })
  for (const first of letters) {
    for (const second of letters) {
      const code = `${first}${second}`
      if (NOT_COUNTRIES.has(code)) continue
      let known = false
      for (const display of displays) {
        let name: string | undefined
        try {
          name = display.of(code)
        } catch {
          name = undefined
        }
        if (!name || name === code || /unknown/i.test(name)) continue
        known = true
        const key = normalizeLabel(name)
        if (key && !index.has(key)) index.set(key, code)
      }
      if (known) index.set(code.toLowerCase(), code)
    }
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
    index.set(alias, code)
  }
  countryIndex = index
  return index
}

/** ISO alpha-2 code for a country name/code in any of the indexed languages. */
export function resolveCountry(value: string): string | undefined {
  const key = normalizeLabel(value)
  if (!key) return undefined
  return countries().get(key)
}

/**
 * Nationalities whose word also starts the name of a territory: "American" is
 * not "American Samoa", "British" not "British Indian Ocean Territory".
 */
const TERRITORY_NATIONALITIES: Readonly<Record<string, string>> = {
  american: 'US',
  british: 'GB',
  french: 'FR',
  dutch: 'NL',
  indian: 'IN',
}

/** Whether a nationality may be mistaken for the start of a territory's name. */
export function mayNameTerritory(value: string): boolean {
  return Object.hasOwn(TERRITORY_NATIONALITIES, normalizeLabel(value))
}

/** resolveCountry() that also knows those nationalities. */
export function resolveNationality(value: string): string | undefined {
  return mayNameTerritory(value)
    ? TERRITORY_NATIONALITIES[normalizeLabel(value)]
    : resolveCountry(value)
}

/** US states, DC and Canadian provinces: postal abbreviation -> name. */
const REGIONS: Readonly<Record<string, string>> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
  AB: 'Alberta',
  BC: 'British Columbia',
  MB: 'Manitoba',
  NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia',
  NT: 'Northwest Territories',
  NU: 'Nunavut',
  ON: 'Ontario',
  PE: 'Prince Edward Island',
  QC: 'Quebec',
  SK: 'Saskatchewan',
  YT: 'Yukon',
}

/** Canonical region key (the abbreviation) for a US state / CA province name or code. */
export function resolveRegion(value: string): string | undefined {
  const key = normalizeLabel(value)
  if (!key) return undefined
  const upper = key.toUpperCase()
  if (REGIONS[upper]) return upper
  for (const [code, name] of Object.entries(REGIONS)) {
    if (normalizeLabel(name) === key) return code
  }
  return undefined
}

const TRUE_WORDS = new Set([
  'yes',
  'y',
  'true',
  '1',
  'x',
  'on',
  'checked',
  'agree',
  'agreed',
  'accept',
  'accepted',
  'ja',
  'oui',
  'si',
])
const FALSE_WORDS = new Set([
  'no',
  'n',
  'false',
  '0',
  'off',
  'unchecked',
  'decline',
  'declined',
  'nein',
  'non',
])

/** true/false for yes/no-like text; undefined when the text is not boolean. */
export function parseBoolean(value: string): boolean | undefined {
  const key = normalizeLabel(value)
  if (TRUE_WORDS.has(key)) return true
  if (FALSE_WORDS.has(key)) return false
  return undefined
}

const SEX_ALIASES: Readonly<Record<string, string>> = {
  m: 'male',
  male: 'male',
  man: 'male',
  f: 'female',
  female: 'female',
  woman: 'female',
}

/** Canonical gender word for option matching; other values pass through. */
export function canonicalSex(value: string): string {
  const key = normalizeLabel(value)
  return SEX_ALIASES[key] ?? key
}
