import { describe, expect, it } from 'bun:test'
import JSZip from 'jszip'
import { extractDocument } from '../documents/extract'
import { buildFillPlan, type FormField, factsFromText } from './fill-plan'

/** Rows written with "|" between the cells. */
const table = (rows: readonly string[]) =>
  rows.map((row) => row.replace(/ ?\| ?/g, '\t')).join('\n')

/** Label and value of every fact. */
function facts(...rows: string[]): Record<string, string> {
  return Object.fromEntries(
    factsFromText(table(rows)).map(({ key, value }) => [key, value]),
  )
}

/** What a form with a text field for each of `labels` is filled in with. */
const filledIn = (labels: readonly string[], ...rows: string[]) =>
  filledFrom(labels, table(rows))

function filledFrom(
  labels: readonly string[],
  text: string,
): Record<string, string | undefined> {
  const fields = labels.map(
    (label, index): FormField => ({
      id: `f${index + 1}`,
      kind: 'text',
      inputType: 'text',
      label,
      name: '',
      htmlId: '',
      placeholder: '',
      autocomplete: '',
      required: false,
      visible: true,
      disabled: false,
      readOnly: false,
      value: '',
      section: '',
      frame: 'main',
    }),
  )
  const { entries } = buildFillPlan(fields, factsFromText(text))
  return Object.fromEntries(
    entries
      .filter((entry) => entry.action === 'fill')
      .map((entry) => [entry.label, entry.value]),
  )
}

/** The text of a Word file and of a web page with one table of `rows`. */
async function filesWith(rows: readonly string[]): Promise<string[]> {
  const cells = table(rows)
    .split('\n')
    .map((row) => row.split('\t'))
  const word = cells.map(
    (row) =>
      `<w:tr>${row.map((cell) => `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`,
  )
  const page = cells.map(
    (row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`,
  )
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    `<w:document><w:body><w:tbl>${word.join('')}</w:tbl></w:body></w:document>`,
  )
  const files = [
    {
      name: 'form.docx',
      bytes: await zip.generateAsync({ type: 'uint8array' }),
    },
    {
      name: 'form.html',
      bytes: new TextEncoder().encode(
        `<html><body><table>${page.join('')}</table></body></html>`,
      ),
    },
  ]
  return Promise.all(
    files.map(async (file) => (await extractDocument(file)).text),
  )
}

describe('facts from table rows', () => {
  it('reads one label and value in a row', () => {
    expect(facts('First name | Ada', 'Shoe size | 7')).toEqual({
      'First name': 'Ada',
      'Shoe size': '7',
    })
    expect(facts('Total | | | €1,200.00')).toEqual({ Total: '€1,200.00' })
    expect(facts('Address | 12 High St', 'London')).toEqual({
      Address: '12 High St, London',
    })
  })

  it('reads several labels and values in a row', () => {
    const name = { 'First name': 'Ada', 'Last name': 'Lovelace' }
    expect(facts('First name: | Ada | Last name: | Lovelace')).toEqual(name)
    expect(facts('First name | Ada | Last name | Lovelace')).toEqual(name)
    expect(facts('First name: Ada | Last name: Lovelace')).toEqual(name)
    expect(facts('First name: | Ada | | Last name: | | Lovelace')).toEqual(name)
    expect(facts('First name | : | Ada | Last name | : | Lovelace')).toEqual(
      name,
    )
    expect(facts('City: | London | Postcode: | NW1 6XE')).toEqual({
      City: 'London',
      Postcode: 'NW1 6XE',
    })
    expect(facts('Address: | 12 High St | London')).toEqual({
      Address: '12 High St, London',
    })
    expect(facts('Preferred contact: | Email | City: | London')).toEqual({
      'Preferred contact': 'Email',
      City: 'London',
    })
  })

  it('reads the row under a heading, but not one of several', () => {
    const heading = 'First name | Last name | Email'
    expect(facts(heading, 'Ada | Lovelace | ada@example.com')).toEqual({
      'First name': 'Ada',
      'Last name': 'Lovelace',
      Email: 'ada@example.com',
    })
    expect(facts('Name | Department', 'Ada | Engineering')).toEqual({
      Name: 'Ada',
      Department: 'Engineering',
    })
    expect(
      facts('Name | Department', 'Ada | Engineering', 'Grace | Navy'),
    ).toEqual({})
    expect(facts(heading, ' | | ')).toEqual({})
  })

  it('takes nothing from a row that does not say what is what', () => {
    expect(facts('First name | Ada | Grace')).toEqual({})
    expect(facts('First name: | | Last name:')).toEqual({})
    expect(facts('Product | Price', 'Service | 5', 'Paper | 7')).toEqual({
      Service: '5',
      Paper: '7',
    })
    expect(facts(' | Q1 | Q2', 'Sales | 1 | 2')).toEqual({})
  })

  it('keeps the phone of an emergency contact with that person', () => {
    expect(
      facts('Emergency contact: | Grace Hopper | Phone: | 555 010 2030'),
    ).toEqual({
      'Emergency contact': 'Grace Hopper',
      'Emergency contact Phone': '555 010 2030',
    })
  })
})

describe('a table with one line of goods', () => {
  const asked = ['Invoice number', 'Total amount', 'Amount', 'Quantity']
  const line = [
    'Description | Quantity | Unit price | Amount',
    'Consulting | 10 | €100.00 | €1,000.00',
  ]
  const invoice = {
    'Invoice number': 'INV-7',
    'Total amount': '€1,200.00',
    Amount: '€1,200.00',
  }

  it('leaves the total to the invoice', () => {
    const start = ['Invoice number: INV-7', '']
    const totals = ['Subtotal: €1,000.00', 'VAT 20%: €200.00']
    expect(
      filledIn(asked, ...start, ...line, '', ...totals, 'Total: €1,200.00'),
    ).toEqual(invoice)
    expect(
      filledIn(asked, ...start, ...line, '', 'Total due | €1,200.00'),
    ).toEqual(invoice)
    for (const heading of ['Description', 'Service', 'Trip', 'Date'])
      expect(
        filledIn(
          asked,
          ...start,
          `${heading} | Amount`,
          'Consulting | €1,000.00',
          '',
          'Total due: €1,200.00',
        ),
      ).toEqual(invoice)
  })

  it('reads the total in the same table', () => {
    for (const label of ['Total', 'Total due'])
      expect(
        filledIn(
          asked,
          ...line,
          'Subtotal | | | €1,000.00',
          `${label} | | | €1,200.00`,
        ),
      ).toEqual({ 'Total amount': '€1,200.00', Amount: '€1,200.00' })
    expect(
      filledIn(
        asked,
        'Description | Amount',
        'Flight | €80.00',
        'Total due | €90.00',
      ),
    ).toEqual({ 'Total amount': '€90.00', Amount: '€90.00' })
  })

  it('still reads the totals under their headings', () => {
    expect(
      filledIn(
        [...asked, 'VAT number'],
        'Invoice number | Net amount | VAT | Total amount',
        'INV-7 | €1,000.00 | €200.00 | €1,200.00',
      ),
    ).toEqual(invoice)
    expect(
      filledIn(['Name', 'Amount'], 'Name | Amount', 'Ada Lovelace | €50.00'),
    ).toEqual({ Name: 'Ada Lovelace', Amount: '€50.00' })
  })
})

describe('two phone numbers in a row', () => {
  it('never joins them', () => {
    const numbers = '020 7946 0958 | 020 7946 0999'
    for (const rows of [
      [' | Home | Mobile', `Phone | ${numbers}`],
      [`Phone (day / evening) | ${numbers}`],
      ['Phone | 020 7946 0958 | | 020 7946 0999'],
    ])
      expect(filledIn(['Phone'], ...rows)).toEqual({})
    expect(
      filledIn(['Phone'], ' | Applicant | Co-applicant', `Phone | ${numbers}`),
    ).toEqual({ Phone: '020 7946 0958' })
  })

  it('takes the number of a cell that says it is one', () => {
    expect(filledIn(['Phone'], 'Ada | Tel 020 7946 0958 | 24.12.2026')).toEqual(
      { Phone: '020 7946 0958' },
    )
    expect(
      filledIn(['Phone'], 'Tel | 020 7946 0958 | Fax | 020 7946 0999'),
    ).toEqual({ Phone: '020 7946 0958' })
    expect(filledIn(['Phone'], 'Phone | +44 | 20 7946 0958')).toEqual({
      Phone: '+44 20 7946 0958',
    })
  })
})

describe('a row about somebody else', () => {
  const own = ['First name | Ada', 'Last name | Lovelace', '']
  const asked = [
    'First name',
    'Last name',
    'Date of birth',
    'Phone',
    'Email',
    'Company',
    'City',
  ]
  const ada = { 'First name': 'Ada', 'Last name': 'Lovelace' }

  it('keeps every detail with the person the row names', () => {
    for (const rows of [
      ['Name of child | Date of birth', 'Bob | 2019-01-02'],
      ['Date of birth | Name of child', '2019-01-02 | Bob'],
      [
        'Spouse name | Date of birth | Phone',
        'Bob Smith | 1810-01-02 | 555 010 2030',
      ],
      [
        "Mother's name | Phone | Email",
        'Mary Smith | 555 010 2030 | mary@example.com',
      ],
      [
        'Mother’s name | Phone | Email',
        'Mary Smith | 555 010 2030 | mary@example.com',
      ],
      [
        "Child's first name | Child's last name | Date of birth",
        'Bob | Smith | 2019-01-02',
      ],
      ['Manager name | Company | Phone', 'Bob Smith | Acme | 555 010 2030'],
      ['Spouse | Phone', 'Bob Smith | 555 010 2030'],
      [
        'Emergency contact name | Phone | Email',
        'Bob Smith | 555 010 2030 | bob@example.com',
      ],
      ['Name | Relationship | Phone', 'Bob Smith | Brother | 555 010 2030'],
      ['School | City | Email', 'Oxford | Oxford | office@example.com'],
      ['Name of school | City', 'Oxford | Oxford'],
    ])
      expect(filledIn(asked, ...own, ...rows)).toEqual(ada)
  })

  it('does so with labels and values side by side', async () => {
    for (const row of [
      'Spouse name: | Bob Smith | Date of birth: | 1810-01-02',
      'Spouse name: Bob | Phone: 555 010 2030',
      'Name of child: | Bob | Date of birth: | 2019-01-02',
      'Child 1 name: | Bob | Date of birth: | 2019-01-02',
      'Eldest son: | Bob | Date of birth: | 2019-01-02',
      "Mother's name: | Mary Smith | Phone: | 555 010 2030 | Email: | mary@example.com",
      'Partner full name: | Bob | Phone: | 555 010 2030 | Email: | bob@example.com',
      'Manager name: | Bob Smith | Phone: | 555 010 2030',
      "Doctor's name: | Bob Smith | Phone: | 555 010 2030",
      'Contact person: | Bob Smith | Email: | bob@example.com',
      'Travel companion name: | Bob Smith | Phone: | 555 010 2030',
      'Name: | Bob Smith | Relationship: | Brother | Phone: | 555 010 2030',
      'School: | Oxford | City: | Oxford | Email: | office@example.com',
      'Name of the person to call in case of an emergency: | Bob | Phone: | 555 010 2030',
    ])
      for (const text of await filesWith(['First name: | Ada', row, own[1]]))
        expect(filledFrom(asked, text)).toEqual(ada)
  })

  it('reads the person at the start of a row before the names', () => {
    for (const row of [
      'Spouse | First name: | Bob | Last name: | Smith | Phone: | 555 010 2030',
      'Spouse | First name: Bob',
      'Emergency contact: | | Name: | Bob Smith | Phone: | 555 010 2030',
      'Child: | 1 | First name: | Bob | Date of birth: | 2019-01-02',
    ])
      expect(filledIn(asked, row, ...own)).toEqual(ada)
    expect(
      filledIn(
        asked,
        ...own,
        'Child | First name | Last name | Date of birth',
        '1 | Bob | Smith | 2019-01-02',
      ),
    ).toEqual(ada)
  })

  it('takes the own detail from a later row', async () => {
    const rows = [
      'Name of child: | Bob | Date of birth: | 2019-01-02',
      'First name: | Ada | Last name: | Lovelace',
      'Date of birth: | 1990-05-06',
    ]
    for (const text of await filesWith(rows))
      expect(filledFrom(asked, text)).toEqual({
        ...ada,
        'Date of birth': '1990-05-06',
      })
  })

  it('knows somebody else by a word it has never seen', async () => {
    const details = '555 010 2030 | bob@example.com'
    for (const rows of [
      [
        'Family member | Date of birth | Phone',
        'Bob | 2019-01-02 | 555 010 2030',
      ],
      ['Contact person | Phone | Email', `Bob Smith | ${details}`],
      ['Travel companion | Phone | Email', `Bob Smith | ${details}`],
      ['Travel companion name | Phone | Email', `Bob Smith | ${details}`],
      ['Additional driver | Date of birth', 'Bob Smith | 1980-01-02'],
      ['Household member | Date of birth', 'Bob | 1980-01-02'],
      ['Astronaut | Date of birth | Phone', 'Bob | 1980-01-02 | 555 010 2030'],
      [
        'Institution | Qualification | City',
        'Oxford University | BSc | Oxford',
      ],
      ['Clinic | City | Email', 'Health Centre | Leeds | office@example.com'],
      ['Supplier | City | Phone', 'Paper Shop | Leeds | 555 010 2030'],
    ])
      for (const text of await filesWith(rows))
        expect(filledFrom(asked, `${text}\n\n${table(own)}`)).toEqual(ada)
    expect(
      filledIn(
        ['Travel companion phone', 'Phone'],
        'Travel companion | Phone | Email',
        `Bob Smith | ${details}`,
      ),
    ).toEqual({ 'Travel companion phone': '555 010 2030' })
  })

  it('leaves the address and phone of an employer with the employer', () => {
    const job = { Company: 'Acme Ltd', 'Job title': 'Engineer' }
    for (const rows of [
      [
        'Employer | Address | City | Phone | Job title',
        'Acme Ltd | 1 Factory Road | Leeds | 555 010 2030 | Engineer',
      ],
      [
        'Employer: | Acme Ltd | City: | Leeds | Phone: | 555 010 2030 | Job title: | Engineer',
      ],
      [
        'Company | Job title | Manager name | Phone',
        'Acme Ltd | Engineer | Bob Smith | 555 010 2030',
      ],
    ])
      expect(
        filledIn([...asked, 'Address', 'Job title'], ...rows, '', ...own),
      ).toEqual({ ...ada, ...job })
  })

  it('still reads the rows of the writer', () => {
    const born = { 'Date of birth': '1990-05-06' }
    const name = { 'First name': 'Ada', 'Last name': 'Lovelace' }
    for (const label of [
      'Name',
      'Applicant name',
      'Name of applicant',
      'Patient name',
      'Your full name',
      'Full name (as in passport)',
    ]) {
      expect(
        filledIn(
          asked,
          `${label} | Date of birth`,
          'Ada Lovelace | 1990-05-06',
        ),
      ).toEqual({ ...name, ...born })
      expect(
        filledIn(
          asked,
          `${label}: | Ada Lovelace | Date of birth: | 1990-05-06`,
        ),
      ).toEqual({ ...name, ...born })
    }
    expect(
      filledIn(
        asked,
        'Company | Contact name | Email | Phone',
        'Acme | Ada Lovelace | ada@example.com | 555 010 2030',
      ),
    ).toEqual({
      ...name,
      Company: 'Acme',
      Email: 'ada@example.com',
      Phone: '555 010 2030',
    })
    expect(filledIn(asked, 'Company: | Acme | Phone: | 555 010 2030')).toEqual({
      Company: 'Acme',
      Phone: '555 010 2030',
    })
    for (const row of [
      'Marital status: | Married | City: | London',
      'Preferred contact: | Email | City: | London',
      'Number of children: | 2 | City: | London',
      'Mother tongue: | French | City: | London',
      'City: | London | Spouse name: | Bob',
      'Spouse name: | | City: | London',
      'Spouse name: | Bob | Applicant name: | Ada Lovelace | City: | London',
    ])
      expect(filledIn(asked, ...own, row)).toEqual({ ...ada, City: 'London' })
    expect(
      filledIn(
        asked,
        'Marital status | Date of birth | City',
        'Married | 1990-05-06 | London',
      ),
    ).toEqual({ ...born, City: 'London' })
  })

  it('fills in the fields that ask for that person', () => {
    expect(
      filledIn(
        ['Spouse name', 'Spouse date of birth', "Mother's phone"],
        'Spouse name | Date of birth',
        'Bob Smith | 1810-01-02',
        '',
        "Mother's name | Phone",
        'Mary Smith | 555 010 2030',
      ),
    ).toEqual({
      'Spouse name': 'Bob Smith',
      'Spouse date of birth': '1810-01-02',
      "Mother's phone": '555 010 2030',
    })
    expect(
      filledIn(
        ['Referee 1 phone', 'Referee 2 phone'],
        'Referee 2 name | Phone',
        'Grace Hopper | 555 010 2030',
      ),
    ).toEqual({ 'Referee 2 phone': '555 010 2030' })
    expect(
      filledIn(
        ['Spouse date of birth', "Mother's phone"],
        'Spouse name: | Bob Smith | Date of birth: | 1810-01-02',
        "Mother's name: | Mary Smith | Phone: | 555 010 2030",
      ),
    ).toEqual({
      'Spouse date of birth': '1810-01-02',
      "Mother's phone": '555 010 2030',
    })
  })

  it('keeps the own details in front of another person', () => {
    expect(
      filledIn(
        asked,
        'First name | Last name | Email | Emergency contact | Phone',
        'Ada | Lovelace | ada@example.com | Bob Smith | 555 010 2030',
      ),
    ).toEqual({ ...ada, Email: 'ada@example.com' })
    expect(
      filledIn(
        asked,
        'First name | Last name | School | Email',
        'Ada | Lovelace | Oxford | ada@example.com',
      ),
    ).toEqual({ ...ada, Email: 'ada@example.com' })
    expect(
      filledIn(
        asked,
        'First name | Last name | Manager | Email',
        'Ada | Lovelace | Bob Smith | ada@example.com',
      ),
    ).toEqual({ ...ada, Email: 'ada@example.com' })
    expect(
      filledIn(
        ['Phone', 'Email'],
        'Number of children | Phone | Email',
        '2 | 555 010 2030 | ada@example.com',
      ),
    ).toEqual({ Phone: '555 010 2030', Email: 'ada@example.com' })
    expect(
      filledIn(
        ['Invoice number', 'Total amount'],
        'Account manager | Invoice number | Total amount',
        'Bob Smith | INV-7 | €1,200.00',
      ),
    ).toEqual({ 'Invoice number': 'INV-7', 'Total amount': '€1,200.00' })
  })
})
