import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actingFor, currentActor } from '@roo/browser-core/core/actor'
import ExcelJS from 'exceljs'
import { parseHTML } from 'linkedom'
import { getToolOutputDir } from '../tool-output-dir'
import { document_xlsx } from './document-xlsx'
import { createFakeBrowser } from './fake-browser.test-support'
import {
  conceptFromText,
  normalizeLabel,
  resolveCountry,
  resolveRegion,
} from './fill-concepts'
import { type FormReadResult, readFormInPage } from './fill-form-page'
import { fill_from_document } from './fill-from-document'
import {
  buildFillPlan,
  compareReadBack,
  type Fact,
  type FormField,
  factsFromCsvRow,
  factsFromData,
  factsFromText,
  type PlanEntry,
  splitPersonName,
} from './fill-plan'
import {
  adaptTextValue,
  dateFormatHint,
  matchOption,
  parseAddress,
  parseDate,
} from './fill-values'
import { executeTool } from './framework'

const FORM = `<!doctype html><html><body>
<form id="apply">
  <h2>Application</h2>
  <label for="fn">First name *</label><input id="fn" name="firstName" required>
  <label for="ln">Last name</label><input id="ln" name="lastName" autocomplete="family-name">
  <label>Email <input type="email" name="email"></label>
  <label for="tel">Phone</label><input id="tel" type="tel" name="phone" pattern="[0-9]{10,15}">
  <label for="street">Street address</label><input id="street" name="street">
  <label for="city">City</label><input id="city" name="city">
  <label for="zip">ZIP / Postal code</label><input id="zip" name="zip">
  <label for="country">Country</label>
  <select id="country" name="country">
    <option value="">Select a country</option>
    <option value="US">United States</option>
    <option value="GB">United Kingdom</option>
    <option value="DE">Germany</option>
  </select>
  <label for="dob">Date of birth</label><input id="dob" type="date" name="dob">
  <fieldset><legend>Gender</legend>
    <label><input type="radio" name="gender" value="f"> Female</label>
    <label><input type="radio" name="gender" value="m"> Male</label>
    <label><input type="radio" name="gender" value="x"> Prefer not to say</label>
  </fieldset>
  <label><input type="checkbox" name="newsletter"> Subscribe to newsletter</label>
  <label><input type="checkbox" name="terms" required> I agree to the terms</label>
  <label for="pw">Password</label><input id="pw" type="password" name="password">
  <label for="cc">Card number</label><input id="cc" name="cardnumber" autocomplete="cc-number">
  <label id="sizeLabel">T-shirt size</label>
  <button type="button" role="combobox" aria-labelledby="sizeLabel" aria-controls="sizes" aria-haspopup="listbox">Choose…</button>
  <ul id="sizes" role="listbox"><li role="option" data-value="s">Small</li><li role="option" data-value="m">Medium</li></ul>
  <div style="display:none"><label for="ref">Referral code</label><input id="ref" name="referral"></div>
  <button type="submit">Submit</button>
</form>
</body></html>`

const CV = `Ada Lovelace
Email: ada@example.com
Phone: +44 20 7946 0958
Address: 12 St James's Square, London SW1Y 4JH, United Kingdom
Date of birth: 10 December 1815
Gender: Female
Newsletter: yes
T-shirt size: Medium
Password: hunter2
Card number: 4111 1111 1111 1111
`

const INVOICE_FORM = `<html><body><form>
  <label for="no">Invoice number</label><input id="no" name="invoice_no">
  <label for="date">Invoice date</label><input id="date" name="invoice_date" placeholder="DD/MM/YYYY">
  <label for="amount">Amount</label><input id="amount" type="number" name="amount">
  <label for="currency">Currency</label>
  <select id="currency"><option value="EUR">Euro</option><option value="USD">US Dollar</option></select>
  <label for="vendor">Vendor name</label><input id="vendor" name="vendor">
</form></body></html>`

const INVOICE = `ACME Supplies Ltd
INVOICE
Invoice No: INV-2041
Invoice Date: 03/04/2026
Due Date: 2026-05-03
Currency: EUR
Bill To:
Globex Corporation
742 Evergreen Terrace, Springfield
Subtotal: €1,000.00
VAT (20%): €200.00
Total: €1,200.00
`

function readFixture(html: string): FormReadResult & { elements: Element[] } {
  const { document, window } = parseHTML(html)
  // As in a browser: a radio without a value attribute has the value "on".
  for (const radio of document.querySelectorAll('input[type="radio"]')) {
    if (!radio.hasAttribute('value'))
      Object.defineProperty(radio, 'value', { value: 'on' })
  }
  const run = new Function(
    'document',
    'window',
    `return (${readFormInPage.toString()})({ maxFields: 300 })`,
  ) as (
    document: unknown,
    window: unknown,
  ) => FormReadResult & { elements: Element[] }
  return run(document, window)
}

function fieldsOf(html: string): FormField[] {
  return readFixture(html).fields.map(
    ({ element: _e, optionElements: _o, ...field }, index) => ({
      ...field,
      id: `f${index + 1}`,
    }),
  )
}

function entry(entries: PlanEntry[], label: string): PlanEntry {
  const found = entries.find((item) => item.label === label)
  if (!found)
    throw new Error(
      `no plan entry "${label}" in ${entries.map((item) => item.label).join(', ')}`,
    )
  return found
}

describe('fill vocabulary', () => {
  it('normalizes labels across case styles', () => {
    expect(normalizeLabel('billing-zipCode*')).toBe('billing zip code')
    expect(normalizeLabel('Invoice #')).toBe('invoice number')
    expect(normalizeLabel('Prénom')).toBe('prenom')
  })

  it('does not put the personal website into social or video link boxes', () => {
    const fields = fieldsOf(`<html><body>
      <label>Twitter <input type="url" name="tw"></label>
      <label>Instagram <input type="url" name="ig"></label>
      <label>Facebook <input type="url" name="fb"></label>
      <label>Twitter URL <input></label>
      <label>Facebook profile URL <input></label>
      <label>Video URL <input></label>
      <label>Website <input type="url"></label>
    </body></html>`)
    const plan = buildFillPlan(
      fields,
      factsFromData({ website: 'https://ada.dev' }),
    )
    expect(plan.entries.map((item) => item.value)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'https://ada.dev',
    ])
  })

  it('takes website and web address as a website, not a street address', () => {
    expect(conceptFromText('Website address')?.concept).toBe('url')
    expect(conceptFromText('Web address')?.concept).toBe('url')
    expect(conceptFromText('IP address')).toBeUndefined()
    const fields = fieldsOf(
      '<html><body><label>Website address <input></label><label>Web address <input></label><label>IP address <input></label></body></html>',
    )
    const plan = buildFillPlan(
      fields,
      factsFromData({
        website: 'https://ada.dev',
        address: '12 Main St',
      }),
    )
    expect(plan.entries.map((item) => item.value)).toEqual([
      'https://ada.dev',
      'https://ada.dev',
      undefined,
    ])
  })

  it('prefers the most specific concept and ignores generic words inside long labels', () => {
    expect(conceptFromText('Last name')?.concept).toBe('family-name')
    expect(conceptFromText('Email address')?.concept).toBe('email')
    expect(conceptFromText('Company name')?.concept).toBe('organization')
    expect(conceptFromText('postal_code')?.concept).toBe('postal-code')
    expect(conceptFromText('Postcode')?.concept).toBe('postal-code')
    expect(conceptFromText('givenName')?.concept).toBe('given-name')
    expect(conceptFromText('How did you hear about us?')).toBeUndefined()
  })

  it('resolves countries and regions in several spellings', () => {
    expect(resolveCountry('United Kingdom')).toBe('GB')
    expect(resolveCountry('UK')).toBe('GB')
    expect(resolveCountry('Deutschland')).toBe('DE')
    expect(resolveCountry('usa')).toBe('US')
    expect(resolveRegion('California')).toBe('CA')
    expect(resolveRegion('on')).toBe('ON')
  })
})

describe('value normalization', () => {
  it('parses written dates and flags ambiguous numeric ones', () => {
    expect(parseDate('10 December 1815')).toMatchObject({
      year: 1815,
      month: 12,
      day: 10,
      ambiguous: false,
    })
    expect(parseDate('March 12, 1990')).toMatchObject({
      year: 1990,
      month: 3,
      day: 12,
    })
    expect(parseDate('1990-03-12')).toMatchObject({
      year: 1990,
      month: 3,
      day: 12,
    })
    expect(parseDate('25/12/1990')).toMatchObject({
      month: 12,
      day: 25,
      ambiguous: false,
    })
    expect(parseDate('03/04/2026')?.ambiguous).toBe(true)
    expect(parseDate('03/04/2026', 'mdy')).toMatchObject({
      month: 3,
      day: 4,
      ambiguous: false,
    })
    expect(parseDate('03.04.2026')).toMatchObject({
      month: 4,
      day: 3,
      ambiguous: false,
    })
    expect(parseDate('31/02/2020')).toBeUndefined()
    expect(parseDate('12-Mar-1990')).toMatchObject({
      year: 1990,
      month: 3,
      day: 12,
      ambiguous: false,
    })
    expect(parseDate('Monday, 12 March 1990')).toMatchObject({
      year: 1990,
      month: 3,
      day: 12,
      ambiguous: false,
    })
  })

  it('reads a month-name date with dashes or a weekday before it', () => {
    const date = {
      kind: 'text' as const,
      label: 'Date of birth',
      placeholder: '',
      inputType: 'date',
    }
    expect(adaptTextValue('12-Mar-1990', 'bday', date)).toEqual({
      value: '1990-03-12',
      confidence: 1,
    })
    const text = {
      kind: 'text' as const,
      label: 'Date of birth',
      placeholder: 'DD/MM/YYYY',
      inputType: 'text',
    }
    expect(adaptTextValue('12-Mar-1990', 'bday', text)).toEqual({
      value: '12/03/1990',
      confidence: 1,
    })
    expect(adaptTextValue('Monday, 12 March 1990', undefined, text)).toEqual({
      value: '12/03/1990',
      confidence: 1,
    })
  })

  it('reads a list of date options in the order dateOrder says', () => {
    const options = [
      { value: '', label: 'Pick a day' },
      { value: '03/04/2026', label: '03/04/2026' },
      { value: '04/03/2026', label: '04/03/2026' },
    ]
    expect(
      matchOption('2026-04-03', options, undefined, 'mdy')?.option.value,
    ).toBe('04/03/2026')
    expect(
      matchOption('2026-04-03', options, undefined, 'dmy')?.option.value,
    ).toBe('03/04/2026')
    expect(matchOption('2026-04-03', options, undefined)).toBeUndefined()
  })

  it('formats dates for the control', () => {
    const shape = {
      kind: 'text' as const,
      label: 'Date',
      placeholder: '',
      inputType: 'date',
    }
    expect(adaptTextValue('10 December 1815', 'bday', shape)).toEqual({
      value: '1815-12-10',
      confidence: 1,
    })
    expect(dateFormatHint('DD/MM/YYYY')).toBe('dd/mm/yyyy')
    expect(dateFormatHint('mm-dd-yy')).toBe('mm-dd-yy')
    expect(dateFormatHint('TT.MM.JJJJ')).toBe('dd.mm.yyyy')
    expect(dateFormatHint('JJ/MM/AAAA')).toBe('dd/mm/yyyy')
    expect(dateFormatHint('MM / DD / YYYY')).toBe('mm/dd/yyyy')
    expect(dateFormatHint('DD-MMM-YYYY')).toBe('dd-mmm-yyyy')
    expect(dateFormatHint('MMDDYYYY')).toBe('mmddyyyy')
    expect(
      adaptTextValue('1990-03-12', 'bday', {
        ...shape,
        inputType: 'text',
        placeholder: 'MM/DD/YYYY',
      }).value,
    ).toBe('03/12/1990')
    const text = {
      ...shape,
      inputType: 'text' as const,
      label: 'Date of birth',
    }
    expect(
      adaptTextValue('12 March 1990', 'bday', {
        ...text,
        placeholder: 'TT.MM.JJJJ',
      }).value,
    ).toBe('12.03.1990')
    expect(
      adaptTextValue('12 March 1990', 'bday', {
        ...text,
        placeholder: 'DD-MMM-YYYY',
      }).value,
    ).toBe('12-Mar-1990')
    expect(
      adaptTextValue('12 March 1990', 'bday', {
        ...text,
        placeholder: 'MMDDYYYY',
      }).value,
    ).toBe('03121990')
  })

  it('follows the layout of a date text box whatever its label', () => {
    const field = {
      kind: 'text' as const,
      label: 'Start date',
      placeholder: 'DD/MM/YYYY',
      inputType: 'text',
    }
    expect(adaptTextValue('2020-03-12', undefined, field)).toEqual({
      value: '12/03/2020',
      confidence: 1,
    })
    const plan = buildFillPlan(
      fieldsOf(
        '<html><body><label>Start date <input placeholder="DD/MM/YYYY"></label></body></html>',
      ),
      factsFromData({ 'start date': '2020-03-12' }),
    )
    expect(plan.entries[0]).toMatchObject({
      action: 'fill',
      value: '12/03/2020',
    })
  })

  it('formats date text boxes to satisfy their pattern and maxlength', () => {
    const field = {
      kind: 'text' as const,
      label: 'Date of birth',
      placeholder: '',
      inputType: 'text',
      pattern: '\\d{2}/\\d{2}/\\d{4}',
      maxLength: 10,
    }
    const adapted = adaptTextValue('12 March 1990', 'bday', field)
    expect(adapted.value).toBe('12/03/1990')
    expect(adapted.value).toHaveLength(10)
    expect(adapted.confidence).toBeGreaterThan(0.5)
  })

  it('fills time and week inputs with the forms the browser keeps', () => {
    const time = {
      kind: 'text' as const,
      label: 'Start time',
      placeholder: '',
      inputType: 'time',
    }
    expect(adaptTextValue('3:30 PM', undefined, time)).toEqual({
      value: '15:30',
      confidence: 1,
    })
    expect(adaptTextValue('09:00', undefined, time)).toEqual({
      value: '09:00',
      confidence: 1,
    })
    const week = {
      kind: 'text' as const,
      label: 'Start week',
      placeholder: '',
      inputType: 'week',
    }
    expect(adaptTextValue('12 March 1990', undefined, week)).toEqual({
      value: '1990-W11',
      confidence: 1,
    })
    expect(adaptTextValue('2026-W09', undefined, week)).toEqual({
      value: '2026-W09',
      confidence: 1,
    })
  })

  it('fills month inputs from a month name or an ISO month', () => {
    const month = {
      kind: 'text' as const,
      label: 'Start month',
      placeholder: '',
      inputType: 'month',
    }
    expect(adaptTextValue('March 2026', undefined, month)).toEqual({
      value: '2026-03',
      confidence: 1,
    })
    expect(adaptTextValue('2026-03', undefined, month)).toEqual({
      value: '2026-03',
      confidence: 1,
    })
    const plan = buildFillPlan(
      fieldsOf(
        '<html><body><label>Start month <input type="month"></label></body></html>',
      ),
      factsFromData({ 'Start month': 'March 2026' }),
    )
    expect(plan.entries[0]).toMatchObject({
      action: 'fill',
      value: '2026-03',
    })
    const iso = buildFillPlan(
      fieldsOf(
        '<html><body><label>Start month <input type="month"></label></body></html>',
      ),
      factsFromData({ 'Start month': '2026-03' }),
    )
    expect(iso.entries[0]).toMatchObject({ action: 'fill', value: '2026-03' })
  })

  it('reformats phones to satisfy a pattern instead of truncating', () => {
    const shape = {
      kind: 'text' as const,
      label: 'Phone',
      placeholder: '',
      inputType: 'tel',
      pattern: '[0-9]{10,15}',
    }
    expect(adaptTextValue('+44 20 7946 0958', 'tel', shape)).toMatchObject({
      value: '442079460958',
      confidence: 0.9,
    })
  })

  it('matches options by value, label, country/state alias and yes/no, never a placeholder', () => {
    const countries = [
      { value: '', label: 'Select a country' },
      { value: 'US', label: 'United States' },
      { value: 'GB', label: 'United Kingdom' },
    ]
    expect(matchOption('UK', countries, 'country')?.option.value).toBe('GB')
    expect(
      matchOption('united kingdom', countries, 'country')?.confidence,
    ).toBe(1)
    expect(
      matchOption('Select a country', countries, 'country'),
    ).toBeUndefined()
    const states = [
      { value: 'CA', label: 'California' },
      { value: 'NY', label: 'New York' },
    ]
    expect(
      matchOption('New York', states, 'address-level1')?.option.value,
    ).toBe('NY')
    expect(matchOption('ca', states, 'address-level1')?.option.value).toBe('CA')
    const yesNo = [
      { value: '1', label: 'Yes' },
      { value: '0', label: 'No' },
    ]
    expect(matchOption('true', yesNo, undefined)?.option.value).toBe('1')
  })

  it('splits one-line addresses', () => {
    expect(
      parseAddress("12 St James's Square, London SW1Y 4JH, United Kingdom"),
    ).toEqual({
      line1: "12 St James's Square",
      city: 'London',
      postalCode: 'SW1Y 4JH',
      country: 'United Kingdom',
    })
    expect(
      parseAddress('1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA'),
    ).toMatchObject({
      line1: '1600 Amphitheatre Pkwy',
      city: 'Mountain View',
      region: 'CA',
      postalCode: '94043',
      country: 'USA',
    })
  })

  it('keeps Japanese, Brazilian and Portuguese postcodes whole', () => {
    expect(parseAddress('1-1 Chiyoda, Tokyo 100-0001, Japan')).toEqual({
      line1: '1-1 Chiyoda',
      city: 'Tokyo',
      postalCode: '100-0001',
      country: 'Japan',
    })
    expect(
      parseAddress('Av. Paulista 1000, São Paulo 01310-100, Brazil'),
    ).toMatchObject({
      line1: 'Av. Paulista 1000',
      city: 'São Paulo',
      postalCode: '01310-100',
      country: 'Brazil',
    })
    expect(
      parseAddress('Rua Augusta 24, 1000-001 Lisboa, Portugal'),
    ).toMatchObject({
      line1: 'Rua Augusta 24',
      city: 'Lisboa',
      postalCode: '1000-001',
      country: 'Portugal',
    })
  })

  it('does not take a suite number for a postcode', () => {
    expect(parseAddress('500 Main St, Suite 1200, Boston, MA')).toEqual({
      line1: '500 Main St',
      line2: 'Suite 1200',
      city: 'Boston',
      region: 'MA',
    })
  })

  it('does not take a US state for a foreign country', () => {
    expect(parseAddress('12 Oak St, Denver, CO')).toEqual({
      line1: '12 Oak St',
      city: 'Denver',
      region: 'CO',
    })
    for (const [address, region] of [
      ['123 Main St, San Francisco, CA', 'CA'],
      ['PO Box 12, Wilmington, DE', 'DE'],
      ['1 Peachtree St, Apt 4, Atlanta, Georgia', 'Georgia'],
      ['4500 Oak Ave, Indianapolis 46201, IN', 'IN'],
    ]) {
      const parsed = parseAddress(address)
      expect([parsed.region, parsed.country]).toEqual([region, undefined])
    }
    expect(parseAddress('Atlanta, Georgia').country).toBeUndefined()
    for (const [address, country] of [
      ['Unter den Linden 5, 10117 Berlin, DE', 'DE'],
      ['Hauptstr. 5a, Berlin, DE', 'DE'],
      ['Damrak 1, 1012 LG Amsterdam, NL', 'NL'],
      ['12 MG Road, Bangalore 560001, IN', 'IN'],
      ['12 Rue de Rivoli, Paris, FR', 'FR'],
    ]) {
      const parsed = parseAddress(address)
      expect([parsed.country, parsed.region]).toEqual([country, undefined])
    }
  })

  it('stops an address at the next heading, sentence or complete line', () => {
    const facts = factsFromText(
      'Jane Doe\nAddress: 12 High Street, London\nSenior Engineer with 10 years of work\nAcme 2015 to 2020\n',
    )
    expect(facts.find((fact) => fact.key === 'Address')?.value).toBe(
      '12 High Street, London',
    )
    const splitFields = fieldsOf(
      '<html><body><label>Address <input></label><label>City <input></label><label>Postcode <input></label></body></html>',
    )
    expect(
      buildFillPlan(splitFields, facts).entries.map((item) => item.value),
    ).toEqual(['12 High Street', 'London', undefined])
    const single = fieldsOf(
      '<html><body><label>Address <textarea></textarea></label></body></html>',
    )
    const plan = buildFillPlan(
      single,
      factsFromText(
        'Address: 12 High Street, London NW1 6XE\nEXPERIENCE\nAcme Ltd, Software Engineer\n',
      ),
    )
    expect(plan.entries[0].value).toBe('12 High Street, London NW1 6XE')
  })

  it('keeps Canada apart from California', () => {
    const toronto = { line1: '100 King St W', city: 'Toronto', region: 'ON' }
    expect(parseAddress('100 King St W, Toronto, ON, CA')).toEqual({
      ...toronto,
      country: 'CA',
    })
    for (const address of [
      '100 King St W, Toronto, ON M5X 1A9, CA',
      '100 King St W, Toronto ON M5X 1A9, CA',
      '100 King St W, Toronto, ON, M5X 1A9, CA',
    ]) {
      expect(parseAddress(address)).toEqual({
        ...toronto,
        postalCode: 'M5X 1A9',
        country: 'CA',
      })
    }
    expect(parseAddress('100 King St W, Toronto ON, CA').country).toBe('CA')
    for (const [address, city, region] of [
      ['12 Oak St, Nevada, MO', 'Nevada', 'MO'],
      ['12 Oak St, Ontario, CA', 'Ontario', 'CA'],
      ['12 Oak St, LA, CA', 'LA', 'CA'],
    ]) {
      expect(parseAddress(address)).toEqual({
        line1: '12 Oak St',
        city,
        region,
      })
    }
  })

  it('fills a Canadian address that ends in the country code', () => {
    const fields = fieldsOf(
      '<html><body><label>Street <input></label><label>City <input></label><label>State <input></label><label>Country <input></label></body></html>',
    )
    const plan = buildFillPlan(
      fields,
      factsFromText('Address: 100 King St W, Toronto, ON, CA\n'),
    )
    expect(plan.entries.map((item) => item.value)).toEqual([
      '100 King St W',
      'Toronto',
      'ON',
      'CA',
    ])
  })

  it('leaves the country alone for "Denver, CO" on a form', () => {
    const fields = fieldsOf(
      '<html><body><label>State <input></label><label>Country <select><option value="">Choose</option><option value="US">United States</option><option value="CO">Colombia</option></select></label></body></html>',
    )
    const plan = buildFillPlan(
      fields,
      factsFromText('John Smith\nAddress: 12 Oak St, Denver, CO\n'),
    )
    expect(plan.entries.map((item) => item.value)).toEqual(['CO', undefined])
  })
})

describe('facts', () => {
  it('reads a CV: name line, labelled lines and contact patterns', () => {
    const facts = factsFromText(CV)
    const byKey = Object.fromEntries(
      facts.map((fact) => [fact.key, fact.value]),
    )
    expect(byKey.name).toBe('Ada Lovelace')
    expect(byKey.Email).toBe('ada@example.com')
    expect(byKey.Address).toBe(
      "12 St James's Square, London SW1Y 4JH, United Kingdom",
    )
  })

  it('splits full names: initials dropped, particles kept, comma form', () => {
    expect(splitPersonName('Jane Q. Doe')).toEqual({
      given: 'Jane',
      family: 'Doe',
    })
    expect(splitPersonName('Mary Ann Smith')).toEqual({
      given: 'Mary Ann',
      family: 'Smith',
    })
    expect(splitPersonName('Ludwig van Beethoven')).toEqual({
      given: 'Ludwig',
      family: 'van Beethoven',
    })
    expect(splitPersonName('de la Cruz, Maria')).toEqual({
      given: 'Maria',
      family: 'de la Cruz',
    })
    expect(splitPersonName('Cher')).toBeUndefined()
  })

  it('flattens JSON and reads one CSV row', () => {
    expect(
      factsFromData({
        name: 'Ada',
        address: { city: 'London' },
        tags: ['a', 'b'],
      }),
    ).toEqual([
      { key: 'name', value: 'Ada', confidence: 1, origin: 'data' },
      { key: 'address.city', value: 'London', confidence: 1, origin: 'data' },
      { key: 'tags', value: 'a, b', confidence: 1, origin: 'data' },
    ])
    const facts = factsFromCsvRow(
      'first name,zip\r\nAda,"NW1, 6XE"\r\nGrace,10001\r\n',
      2,
    )
    expect(facts.map((fact) => [fact.key, fact.value])).toEqual([
      ['first name', 'Grace'],
      ['zip', '10001'],
    ])
    expect(() => factsFromCsvRow('a\n1\n', 3)).toThrow('row 3 does not exist')
  })
})

describe('form reader (in-page, serialized)', () => {
  it('reads labels, types, options, groups, required flags and visibility', () => {
    const read = readFixture(FORM)
    const fields = read.fields
    const labels = fields.map((field) => field.label)
    expect(labels).toEqual([
      'First name',
      'Last name',
      'Email',
      'Phone',
      'Street address',
      'City',
      'ZIP / Postal code',
      'Country',
      'Date of birth',
      'Gender',
      'Subscribe to newsletter',
      'I agree to the terms',
      'Password',
      'Card number',
      'T-shirt size',
      'Referral code',
    ])
    const gender = fields[9]
    expect(gender.kind).toBe('radio')
    expect(gender.options?.map((option) => option.label)).toEqual([
      'Female',
      'Male',
      'Prefer not to say',
    ])
    expect(gender.optionElements).toHaveLength(3)
    expect(fields[0].required).toBe(true)
    expect(fields[11].required).toBe(true)
    expect(fields[12].sensitive).toBe('password')
    expect(fields[13].sensitive).toBe('card')
    expect(fields[14]).toMatchObject({
      kind: 'custom-select',
      value: 'Choose…',
    })
    expect(fields[14].options?.map((option) => option.label)).toEqual([
      'Small',
      'Medium',
    ])
    expect(fields[15].visible).toBe(false)
    expect(read.elements.length).toBeGreaterThanOrEqual(fields.length)
  })

  it('leaves hidden spam-trap fields out of the visible fields', () => {
    const read = readFixture(`<html><body><form>
      <label>Email <input name="email"></label>
      <div style="position:absolute;left:-9999px" aria-hidden="true">
        <label>Website <input name="website" tabindex="-1"></label>
      </div>
      <div style="opacity:0;height:0;overflow:hidden">
        <label>Phone <input name="phone" tabindex="-1"></label>
      </div>
    </form></body></html>`)
    expect(read.fields.map((field) => [field.name, field.visible])).toEqual([
      ['email', true],
      ['website', false],
      ['phone', false],
    ])
  })
})

describe('fill plan', () => {
  it('maps a CV onto the form, skipping password and card fields', () => {
    const plan = buildFillPlan(fieldsOf(FORM), factsFromText(CV))
    const e = plan.entries
    expect(entry(e, 'First name')).toMatchObject({
      action: 'fill',
      value: 'Ada',
    })
    expect(entry(e, 'First name').confidence).toBeGreaterThanOrEqual(0.6)
    expect(entry(e, 'Last name')).toMatchObject({
      action: 'fill',
      value: 'Lovelace',
      concept: 'family-name',
    })
    expect(entry(e, 'Email')).toMatchObject({
      action: 'fill',
      value: 'ada@example.com',
    })
    expect(entry(e, 'Phone')).toMatchObject({
      action: 'fill',
      value: '442079460958',
    })
    expect(entry(e, 'Street address')).toMatchObject({
      action: 'fill',
      value: "12 St James's Square",
    })
    expect(entry(e, 'City')).toMatchObject({ action: 'fill', value: 'London' })
    expect(entry(e, 'ZIP / Postal code')).toMatchObject({
      action: 'fill',
      value: 'SW1Y 4JH',
    })
    expect(entry(e, 'Country')).toMatchObject({
      action: 'select',
      value: 'GB',
      display: 'United Kingdom',
    })
    expect(entry(e, 'Date of birth')).toMatchObject({
      action: 'fill',
      value: '1815-12-10',
    })
    expect(entry(e, 'Gender')).toMatchObject({
      action: 'select',
      value: 'f',
      display: 'Female',
    })
    expect(entry(e, 'Subscribe to newsletter')).toMatchObject({
      action: 'check',
    })
    expect(entry(e, 'I agree to the terms')).toMatchObject({
      action: 'skip',
      reason: 'no matching fact',
    })
    expect(entry(e, 'Password')).toMatchObject({
      action: 'skip',
      reason: 'password field: never filled',
    })
    expect(entry(e, 'Card number').action).toBe('skip')
    expect(entry(e, 'T-shirt size')).toMatchObject({
      action: 'select',
      value: 'm',
      display: 'Medium',
    })
    expect(e.some((item) => item.label === 'Referral code')).toBe(false)
    expect(plan.hiddenFields).toBe(1)
    expect(plan.missingRequired).toEqual(['f12 I agree to the terms'])
  })

  it('is deterministic: the same inputs give the same plan', () => {
    const one = buildFillPlan(fieldsOf(FORM), factsFromText(CV))
    const two = buildFillPlan(fieldsOf(FORM), factsFromText(CV))
    expect(one).toEqual(two)
  })

  it('maps an invoice, holding ambiguous dates below the default threshold until dateOrder is given', () => {
    const facts = factsFromText(INVOICE)
    const fields = fieldsOf(INVOICE_FORM)
    const plan = buildFillPlan(fields, facts)
    expect(entry(plan.entries, 'Invoice number')).toMatchObject({
      action: 'fill',
      value: 'INV-2041',
    })
    expect(entry(plan.entries, 'Invoice date').confidence).toBeLessThan(0.6)
    expect(entry(plan.entries, 'Amount')).toMatchObject({
      action: 'fill',
      value: '1200',
    })
    expect(entry(plan.entries, 'Currency')).toMatchObject({
      action: 'select',
      value: 'EUR',
    })
    expect(entry(plan.entries, 'Vendor name')).toMatchObject({
      action: 'fill',
      value: 'ACME Supplies Ltd',
    })
    const ordered = buildFillPlan(fields, facts, { dateOrder: 'mdy' })
    expect(entry(ordered.entries, 'Invoice date')).toMatchObject({
      value: '04/03/2026',
      confidence: 0.86,
    })
  })

  it('lets overrides win by field id or label', () => {
    const plan = buildFillPlan(fieldsOf(FORM), factsFromText(CV), {
      overrides: [
        { field: 'f6', value: 'Cambridge' },
        { field: 'Country', value: 'Germany' },
      ],
    })
    expect(entry(plan.entries, 'City')).toMatchObject({
      value: 'Cambridge',
      source: 'override',
      confidence: 1,
    })
    expect(entry(plan.entries, 'Country')).toMatchObject({ value: 'DE' })
  })
})

describe('fill_from_document tool', () => {
  let dir: string
  const previous = process.env.ROO_DIR
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'fill-from-document-'))
    process.env.ROO_DIR = dir
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })

  const site = { 'https://forms.test/apply': FORM }
  const hooks = {
    'https://forms.test/apply': (page: { document: Document }) => {
      const doc = page.document
      const trigger = doc.querySelector('[role="combobox"]') as Element
      for (const option of Array.from(
        doc.querySelectorAll('[role="option"]'),
      )) {
        option.addEventListener('click', () => {
          trigger.textContent = option.textContent
        })
      }
      doc.querySelector('form')?.addEventListener('submit', () => {
        doc.body.setAttribute('data-submitted', 'yes')
      })
    },
  }

  it('sends the agent to the user for a missing fact only outside Full access', async () => {
    const browser = createFakeBrowser(
      {
        'https://forms.test/short':
          '<html><body><label>Shoe size<input id="size" required></label></body></html>',
      },
      hooks,
    )
    const page = browser.open('https://forms.test/short')
    const textFor = async (fullAccess: boolean) => {
      const { content } = await executeTool(
        fill_from_document,
        { page, text: CV },
        { session: browser.session, fullAccess },
      )
      return content.map((c) => (c.type === 'text' ? c.text : '')).join('')
    }
    expect(await textFor(false)).toContain('Ask the user')
    const full = await textFor(true)
    expect(full).toContain('Required fields still empty')
    expect(full).not.toMatch(/ask the user/i)
    expect(full).toContain('report what you cannot find')
  })

  it('dry run returns the plan and changes nothing', async () => {
    const browser = createFakeBrowser(site, hooks)
    const page = browser.open('https://forms.test/apply')
    const result = await executeTool(
      fill_from_document,
      { page, text: CV },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as {
      dryRun: boolean
      plan: PlanEntry[]
      hiddenFields: number
    }
    expect(structured.dryRun).toBe(true)
    expect(
      structured.plan.find((item) => item.label === 'First name')?.value,
    ).toBe('Ada')
    const doc = browser.pages.get(page)?.document as Document
    expect((doc.querySelector('#fn') as HTMLInputElement).value).toBe('')
    const text =
      result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(text).toContain('dry run, nothing changed')
    expect(text).toContain('UNTRUSTED_PAGE_CONTENT')
  })

  it('counts what it sets in the page as done by the agent', async () => {
    const browser = createFakeBrowser(site, hooks)
    const page = browser.open('https://forms.test/apply')
    const doc = browser.pages.get(page)?.document as Document
    const changed = new Map<string, boolean>()
    doc.addEventListener('change', (event) => {
      const { id } = event.target as Element
      changed.set(id, currentActor()?.acting === true)
    })
    await actingFor({ id: 'agent', acting: false }, () =>
      executeTool(
        fill_from_document,
        { page, text: CV, dryRun: false },
        { session: browser.session },
      ),
    )
    expect([changed.get('dob'), changed.get('country')]).toEqual([true, true])
  })

  it('applies the plan, reads it back, never fills secrets and never submits', async () => {
    const browser = createFakeBrowser(site, hooks)
    const page = browser.open('https://forms.test/apply')
    const result = await executeTool(
      fill_from_document,
      { page, text: CV, dryRun: false },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as {
      mismatches: unknown[]
      failures: unknown[]
      readBack: Array<{ label: string; status: string }>
    }
    expect(structured.failures).toEqual([])
    expect(structured.mismatches).toEqual([])
    const doc = browser.pages.get(page)?.document as Document
    const value = (selector: string) =>
      (doc.querySelector(selector) as HTMLInputElement).value
    expect(value('#fn')).toBe('Ada')
    expect(value('#ln')).toBe('Lovelace')
    expect(value('#tel')).toBe('442079460958')
    expect(value('#zip')).toBe('SW1Y 4JH')
    expect(value('#dob')).toBe('1815-12-10')
    expect((doc.querySelector('#country') as HTMLSelectElement).value).toBe(
      'GB',
    )
    expect(
      (doc.querySelector('input[value="f"]') as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (doc.querySelector('input[name="newsletter"]') as HTMLInputElement)
        .checked,
    ).toBe(true)
    expect(
      Boolean(
        (doc.querySelector('input[name="terms"]') as HTMLInputElement).checked,
      ),
    ).toBe(false)
    expect(doc.querySelector('[role="combobox"]')?.textContent).toBe('Medium')
    expect(value('#pw')).toBe('')
    expect(value('#cc')).toBe('')
    expect(value('#ref')).toBe('')
    expect(doc.body.getAttribute('data-submitted')).toBeNull()
    expect(
      structured.readBack.find((item) => item.label === 'T-shirt size')?.status,
    ).toBe('ok')
  })

  it('selects every choice of a multiple list and keeps those already selected', async () => {
    const skills = `<form><label>Skills <select multiple name="skills">
      <option value="js">JavaScript</option><option value="py">Python</option><option value="go" selected>Go</option>
    </select></label></form>`
    const browser = createFakeBrowser(
      { 'https://forms.test/skills': skills },
      {
        'https://forms.test/skills': (page) => {
          const select = page.document.querySelector(
            'select',
          ) as HTMLSelectElement
          Object.defineProperty(select, 'multiple', { value: true })
          const options = Array.from(
            page.document.querySelectorAll('option'),
          ) as HTMLOptionElement[]
          const chosen = new Set(
            options.flatMap((option, index) =>
              option.hasAttribute('selected') ? [index] : [],
            ),
          )
          options.forEach((option, index) => {
            Object.defineProperty(option, 'selected', {
              get: () => chosen.has(index),
              set: (value: boolean) => {
                if (!value) chosen.delete(index)
                else {
                  if (!select.multiple) chosen.clear()
                  chosen.add(index)
                }
              },
            })
          })
        },
      },
    )
    const page = browser.open('https://forms.test/skills')
    const result = await executeTool(
      fill_from_document,
      {
        page,
        data: { skills: ['JavaScript', 'Python'] },
        dryRun: false,
      },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as {
      mismatches: unknown[]
      failures: unknown[]
    }
    expect(structured.mismatches).toEqual([])
    expect(structured.failures).toEqual([])
    const select = browser.pages
      .get(page)
      ?.document.querySelector('select') as HTMLSelectElement
    const selected = Array.from(select.options)
      .filter((option) => option.selected)
      .map((option) => option.textContent)
    expect(selected).toEqual(['JavaScript', 'Python', 'Go'])
  })

  it('fills fields that a checkbox reveals, or says they are still empty', async () => {
    const form = `<form>
      <label><input type="checkbox" name="other"> Ship to other address</label>
      <div id="d" hidden><label>Delivery city <input name="dc" required></label></div>
    </form>`
    const site = { 'https://forms.test/reveal': form }
    const hooks = {
      'https://forms.test/reveal': (page: { document: Document }) => {
        const box = page.document.querySelector(
          'input[name="other"]',
        ) as HTMLInputElement
        const d = page.document.querySelector('#d') as HTMLElement
        box.addEventListener('change', () => {
          if (box.checked) d.removeAttribute('hidden')
          else d.setAttribute('hidden', '')
        })
      },
    }
    const data = { 'ship to other address': 'yes', 'delivery city': 'Rome' }
    const first = createFakeBrowser(site, hooks)
    const firstPage = first.open('https://forms.test/reveal')
    const result = await executeTool(
      fill_from_document,
      { page: firstPage, data, dryRun: false },
      { session: first.session },
    )
    expect(result.isError).toBeFalsy()
    const doc = first.pages.get(firstPage)?.document as Document
    expect(
      (doc.querySelector('input[name="dc"]') as HTMLInputElement).value,
    ).toBe('Rome')
    const selectForm = `<form>
      <label><input type="checkbox" name="other"> Ship to other address</label>
      <div id="d" hidden><label>Delivery city
        <select name="dc" required><option value="">Pick</option><option>Rome</option></select>
      </label></div>
    </form>`
    const second = createFakeBrowser(
      { 'https://forms.test/reveal-select': selectForm },
      {
        'https://forms.test/reveal-select': (page: { document: Document }) => {
          const box = page.document.querySelector(
            'input[name="other"]',
          ) as HTMLInputElement
          const d = page.document.querySelector('#d') as HTMLElement
          box.addEventListener('change', () => {
            if (box.checked) d.removeAttribute('hidden')
            else d.setAttribute('hidden', '')
          })
        },
      },
    )
    const secondPage = second.open('https://forms.test/reveal-select')
    const skipped = await executeTool(
      fill_from_document,
      {
        page: secondPage,
        data: { 'ship to other address': 'yes', 'delivery city': 'Rom' },
        dryRun: false,
        minConfidence: 0.8,
      },
      { session: second.session },
    )
    const skippedText =
      skipped.content[0]?.type === 'text' ? skipped.content[0].text : ''
    expect(skippedText).toContain('Required fields still empty')
    expect(skippedText).toContain('Delivery city')
  })

  it('waits for a state list that loads after its country is chosen', async () => {
    for (const delay of [50, 300]) {
      const form = `<form>
        <label>Country <select name="country">
          <option value="">Select</option><option value="US">United States</option>
        </select></label>
        <label>State <select name="state">
          <option value="">Select country first</option>
        </select></label>
      </form>`
      const browser = createFakeBrowser(
        { 'https://forms.test/state': form },
        {
          'https://forms.test/state': (page: { document: Document }) => {
            const country = page.document.querySelector(
              'select[name="country"]',
            ) as HTMLSelectElement
            const state = page.document.querySelector(
              'select[name="state"]',
            ) as HTMLSelectElement
            country.addEventListener('change', () => {
              if (country.value !== 'US') return
              setTimeout(() => {
                state.innerHTML =
                  '<option value="">Select state</option><option value="CA">California</option>'
              }, delay)
            })
          },
        },
      )
      const page = browser.open('https://forms.test/state')
      const result = await executeTool(
        fill_from_document,
        {
          page,
          data: { country: 'United States', state: 'California' },
          dryRun: false,
        },
        { session: browser.session },
      )
      expect(result.isError).toBeFalsy()
      const state = browser.pages
        .get(page)
        ?.document.querySelector('select[name="state"]') as HTMLSelectElement
      const chosen = Array.from(state.options).find((option) => option.selected)
      expect(chosen?.value).toBe('CA')
    }
  })

  it('selects the country whose label matches when options share a value', async () => {
    const browser = createFakeBrowser({
      'https://forms.test/code': `<form>
        <label for="c">Country code</label>
        <select id="c" name="country">
          <option value="">Select</option>
          <option value="+1">United States (+1)</option>
          <option value="+1">Canada (+1)</option>
          <option value="+44">United Kingdom (+44)</option>
        </select>
      </form>`,
    })
    const page = browser.open('https://forms.test/code')
    const result = await executeTool(
      fill_from_document,
      { page, data: { country: 'Canada' }, dryRun: false },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const doc = browser.pages.get(page)?.document as Document
    const select = doc.querySelector('#c') as HTMLSelectElement
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Canada (+1)',
    )
    const structured = result.structuredContent as {
      mismatches: unknown[]
      readBack: Array<{ label: string; status: string }>
    }
    expect(structured.mismatches).toEqual([])
    expect(
      structured.readBack.find((item) => item.label === 'Country code'),
    ).toMatchObject({ status: 'ok' })
  })

  it('accepts a selected option whose label is empty when its value matches', async () => {
    const browser = createFakeBrowser({
      'https://forms.test/code': `<form>
        <label for="c">Country</label>
        <select id="c" name="country">
          <option value="">Choose</option>
          <option value="GB"></option>
        </select>
      </form>`,
    })
    const page = browser.open('https://forms.test/code')
    const result = await executeTool(
      fill_from_document,
      { page, data: { country: 'GB' }, dryRun: false },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as {
      mismatches: unknown[]
      readBack: Array<{ label: string; status: string }>
    }
    expect(structured.mismatches).toEqual([])
    expect(
      structured.readBack.find((item) => item.label === 'Country'),
    ).toMatchObject({ status: 'ok' })
  })

  it('never fills in a formula that has no result yet', async () => {
    const browser = createFakeBrowser(
      {
        'https://forms.test/order': `<form>
          <label for="n">Full name</label><input id="n">
          <label for="c">City</label><input id="c">
          <label for="t">Total amount</label><input id="t">
          <label for="q">Quantity</label><input id="q"></form>`,
      },
      {},
    )
    const page = browser.open('https://forms.test/order')
    const workbook = await executeTool(
      document_xlsx,
      {
        sheets: [
          {
            name: 'Order',
            header: ['First', 'Quantity', 'Full name', 'City', 'Total amount'],
            rows: [
              [
                'Ada',
                3,
                { formula: 'A2&" Lovelace"' },
                'London',
                { formula: 'B2*2' },
              ],
            ],
          },
        ],
      },
      { session: browser.session },
    )
    const { path } = workbook.structuredContent as { path: string }
    const result = await executeTool(
      fill_from_document,
      { page, path },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const { plan } = result.structuredContent as { plan: PlanEntry[] }
    expect(plan.map((item) => [item.label, item.value])).toEqual([
      ['Full name', undefined],
      ['City', 'London'],
      ['Total amount', undefined],
      ['Quantity', '3'],
    ])
  })

  it('fills in the amounts of a workbook as numbers, whatever their unit', async () => {
    const browser = createFakeBrowser(
      {
        'https://forms.test/trip': `<form>
          <label for="n">Full name</label><input id="n">
          <label for="t">Total amount</label><input id="t">
          <label for="b">Date of birth</label><input id="b" type="date">
          <label for="d">Distance</label><input id="d">
          <label for="w">Weight</label><input id="w"></form>`,
      },
      {},
    )
    const page = browser.open('https://forms.test/trip')
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Trip')
    const heading = ['Full name', 'Total amount', 'Date of birth', 'Distance']
    // Nobody has calculated what this heading says.
    sheet.addRow([...heading, { formula: '"Weight"' }])
    const born = new Date('1990-05-06T00:00:00Z')
    sheet.addRow(['Ada Lovelace', 1234.5, born, 42, 7])
    sheet.getCell('B2').numFmt = '#,##0.00 USD'
    sheet.getCell('D2').numFmt = '0 km'
    const path = join(await getToolOutputDir(), 'trip.xlsx')
    await workbook.xlsx.writeFile(path)
    const result = await executeTool(
      fill_from_document,
      { page, path },
      { session: browser.session },
    )
    expect(result.isError).toBeFalsy()
    const { plan } = result.structuredContent as { plan: PlanEntry[] }
    expect(plan.map((item) => [item.label, item.value])).toEqual([
      ['Full name', 'Ada Lovelace'],
      ['Total amount', '1234.5'],
      ['Date of birth', '1990-05-06'],
      ['Distance', '42'],
      ['Weight', undefined],
    ])
  })

  it('rejects calls without a source and unknown arguments', async () => {
    const browser = createFakeBrowser(site, hooks)
    const page = browser.open('https://forms.test/apply')
    const none = await executeTool(
      fill_from_document,
      { page },
      { session: browser.session },
    )
    expect(none.isError).toBe(true)
    const unknown = await executeTool(
      fill_from_document,
      { page, text: 'x', submit: true },
      { session: browser.session },
    )
    expect(unknown.isError).toBe(true)
  })
})

describe('radio buttons with the same name in two forms', () => {
  const TWO = `<html><body>
    <form><fieldset><legend>Plan</legend>
      <label><input type="radio" name="q" value="m">Monthly</label>
      <label><input type="radio" name="q" value="y">Yearly</label>
    </fieldset></form>
    <form><fieldset><legend>Gender</legend>
      <label><input type="radio" name="q" value="f">Female</label>
      <label><input type="radio" name="q" value="m">Male</label>
    </fieldset></form>
  </body></html>`

  it('are two different questions', () => {
    const fields = fieldsOf(TWO)
    expect(fields.map((item) => item.label)).toEqual(['Plan', 'Gender'])
    expect(fields[0].options?.map((option) => option.label)).toEqual([
      'Monthly',
      'Yearly',
    ])
    expect(fields[1].options?.map((option) => option.label)).toEqual([
      'Female',
      'Male',
    ])
    const plan = buildFillPlan(fields, factsFromData({ gender: 'Female' }))
    expect(plan.entries[1]).toMatchObject({
      label: 'Gender',
      action: 'select',
      value: 'f',
    })
  })
})

describe('radio buttons without a value attribute', () => {
  const GENDER = `<html><body><form><fieldset><legend>Gender</legend>
    <label><input type="radio" name="g">Male</label>
    <label><input type="radio" name="g">Female</label>
  </fieldset></form></body></html>`

  it('tells them apart by their label, not all by "on"', () => {
    const [gender] = fieldsOf(GENDER)
    expect(gender.options?.map((option) => option.value)).toEqual([
      'Male',
      'Female',
    ])
    const plan = buildFillPlan([gender], factsFromData({ gender: 'Female' }))
    expect(plan.entries[0]).toMatchObject({ action: 'select', value: 'Female' })
    // The first one ticked instead is no longer read back as right.
    const [back] = compareReadBack(plan.entries, [{ ...gender, value: 'Male' }])
    expect(back.status).toBe('mismatch')
  })
})

describe('boxes without a label of their own', () => {
  const labelsOf = (body: string) =>
    fieldsOf(`<html><body>${body}</body></html>`).map((field) => field.label)
  const valuesOf = (body: string, data: Record<string, string>) =>
    buildFillPlan(
      fieldsOf(`<html><body>${body}</body></html>`),
      factsFromData(data),
    ).entries.map((item) => item.value)

  it('do not take the heading over several boxes as their label', () => {
    const boxes =
      '<input placeholder="First name"><input placeholder="City"><input placeholder="Postcode">'
    const data = {
      'first name': 'Ada',
      city: 'London',
      address: '12 Main St',
      postcode: 'N1 1AA',
    }
    for (const form of [
      `<form><h2>Shipping address</h2>${boxes}</form>`,
      `<form><div><h2>Shipping address</h2></div><div>${boxes}</div></form>`,
      `<form><p>Shipping address</p>${boxes}</form>`,
    ])
      expect(valuesOf(form, data)).toEqual(['Ada', 'London', 'N1 1AA'])
  })

  it('do not take the label of the box before them', () => {
    const data = { 'first name': 'Ada', 'last name': 'Lovelace' }
    for (const form of [
      '<div><label for="f">First name</label><input id="f"></div><div><input placeholder="Last name"></div>',
      '<div><label>First name <input></label><input placeholder="Last name"></div>',
      '<div><span>First name</span><input><input placeholder="Last name"></div>',
    ])
      expect(valuesOf(form, data)).toEqual(['Ada', 'Lovelace'])
  })

  it('take a label that floats behind them', () => {
    expect(
      labelsOf(
        '<div><input><label>First name</label></div><div><input><label>Last name</label></div>',
      ),
    ).toEqual(['First name', 'Last name'])
    const [answer] = fieldsOf(
      '<html><body><div><input type="radio" name="a"><label>Yes</label><input type="radio" name="a"><label>No</label></div></body></html>',
    )
    expect(answer.options?.map((option) => option.label)).toEqual(['Yes', 'No'])
  })

  it('leave the heading of a question to its radio buttons', () => {
    expect(
      labelsOf(
        '<h3>Contact by</h3><div><label><input type="radio" name="q1" value="a">Phone</label></div><div><label><input type="radio" name="q1" value="b">Post</label></div><h3>Note</h3><input>',
      ),
    ).toEqual(['Contact by', 'Note'])
  })

  it('keep the text or heading that stands before them alone', () => {
    expect(
      labelsOf(
        '<div><label for="c">Country</label><div id="c"><input placeholder="Select"></div></div><div><div>Email</div><input placeholder="you@example.com"></div><div><div>City</div><div><input></div></div><h3>Your phone</h3><input><h3>Company</h3><input><h3>Address</h3><table><tr><td>Street</td><td><input></td><td>Postcode</td><td><input></td></tr></table>',
      ),
    ).toEqual([
      'Country',
      'Email',
      'City',
      'Your phone',
      'Company',
      'Street',
      'Postcode',
    ])
    expect(
      fieldsOf(
        '<html><body><div><span>Yes</span><input type="radio" name="a"><span>No</span><input type="radio" name="a"></div></body></html>',
      )[0].options?.map((option) => option.label),
    ).toEqual(['Yes', 'No'])
  })
})

describe('shipping and billing details', () => {
  const FORM = `<html><body><form>
    <fieldset><legend>Shipping address</legend>
      <label>Street <input></label><label>City <input></label></fieldset>
    <fieldset><legend>Billing address</legend>
      <label>Street <input></label><label>City <input></label></fieldset>
  </form></body></html>`
  const NAMED = `<html><body><form>
    <label>Shipping address <input></label><label>Shipping city <input></label>
    <label>Street <input autocomplete="billing street-address"></label>
    <label>City <input name="billing[city]"></label>
  </form></body></html>`
  const planned = (html: string, facts: Fact[]) =>
    buildFillPlan(fieldsOf(html), facts).entries.map((item) => item.value)

  it('go into their own part of the form', () => {
    const facts = factsFromData({
      billing: { street: '1 Bill St', city: 'Paris' },
      shipping: { street: '2 Ship St', city: 'Rome' },
    })
    const wanted = ['2 Ship St', 'Rome', '1 Bill St', 'Paris']
    expect(planned(FORM, facts)).toEqual(wanted)
    expect(planned(NAMED, facts)).toEqual(wanted)
    expect(planned(FORM, facts.toReversed())).toEqual(wanted)
  })

  it('leave the other address empty, or with the address that names no side', () => {
    const billing = { 'billing address': '1 Bill St', 'billing city': 'Paris' }
    const empty = [undefined, undefined, '1 Bill St', 'Paris']
    expect(planned(FORM, factsFromData(billing))).toEqual(empty)
    expect(planned(NAMED, factsFromData(billing))).toEqual(empty)
    expect(
      planned(
        FORM,
        factsFromData({ ...billing, street: '3 Home St', city: 'Oslo' }),
      ),
    ).toEqual(['3 Home St', 'Oslo', '1 Bill St', 'Paris'])
    // One address without a side serves both.
    expect(
      planned(FORM, factsFromData({ street: '3 Home St', city: 'Oslo' })),
    ).toEqual(['3 Home St', 'Oslo', '3 Home St', 'Oslo'])
  })

  it('still fill a form that asks for one address', () => {
    const form =
      '<html><body><label>Street <input></label><label>City <input></label><label>Country <input></label></body></html>'
    expect(
      planned(
        form,
        factsFromData({
          country: 'France',
          billing: { street: '1 Bill St', city: 'Paris' },
        }),
      ),
    ).toEqual(['1 Bill St', 'Paris', 'France'])
  })

  it('are read from the "Bill to" and "Ship to" blocks of a document', () => {
    const facts = factsFromText(
      'Bill to:\nAda Lovelace\n1 Bill St, 75001 Paris\n\nShip to:\n2 Ship St, 00184 Rome\n',
    )
    expect(planned(FORM, facts)).toEqual([
      '2 Ship St',
      'Rome',
      '1 Bill St',
      'Paris',
    ])
  })
})

describe('multiple choices and date layouts', () => {
  it('reports a missing choice in a multiple list', () => {
    const fields = fieldsOf(
      '<html><body><label>Skills <select multiple name="skills"><option value="js">JavaScript</option><option value="py">Python</option></select></label></body></html>',
    )
    const plan = buildFillPlan(
      fields,
      factsFromData({ skills: 'JavaScript, Rust' }),
    )
    expect(plan.entries[0]).toMatchObject({ action: 'skip' })
    expect(plan.entries[0]?.reason).toContain('Rust')
  })

  it('uses the field date layout hint for ambiguous options', () => {
    const [field] = fieldsOf(
      '<html><body><label>Appointment date <select name="date"><option value="">Pick a day</option><option value="03/04/2026">03/04/2026</option><option value="04/03/2026">04/03/2026</option></select></label></body></html>',
    )
    if (!field) throw new Error('no field')
    field.placeholder = 'DD/MM/YYYY'
    const plan = buildFillPlan(
      [field],
      factsFromData({ 'appointment date': '2026-04-03' }),
    )
    expect(plan.entries[0]).toMatchObject({
      action: 'select',
      value: '03/04/2026',
    })
  })
})
