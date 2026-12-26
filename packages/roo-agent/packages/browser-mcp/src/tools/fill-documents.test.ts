import { describe, expect, it } from 'bun:test'
import JSZip from 'jszip'
import { extractDocument } from '../documents/extract'
import { buildFillPlan, type FormField, factsFromText } from './fill-plan'

const list = (text: string) => text.split('|').map((item) => item.trim())

/** Half of them end like the word for a job. */
const SURNAMES = list(
  `Miller|Taylor|Walker|Baker|Keller|Newman|Becker|Fischer|Hunter|Carter|
  Turner|Cooper|Parker|Porter|Potter|Weaver|Fowler|Archer|Butler|Mayer|
  Schneider|Wagner|Hoffman|Zimmerman|Christian|Norman|Sherman|Coleman|Freeman|
  Bergman|Baptist|Taylor-Miller|Hopper|Kumarian|Petrosian|Raghavan|Khan|Singh|
  Sharma|Patel|Nair|Wang|Li|Zhang|Chen|García López|Fernández|de la Cruz|
  Dupont|Lefèvre|Moreau|van der Berg|von Braun|Schmidt|Müller|Weiß|O'Connor|
  McDonald|Smith|Jones|Lovelace|Nguyen|Okafor|Haddad|Al Farsi|Ivanov|Novak|
  Kowalski|Rossi|Yamamoto`,
)
const FIRST = list('Priya|Tom|Ana|Oliver|Wei|Jürgen|Sofía|Rahul|Christian')
const CITIES = list('Leeds|Manchester|Hanover|New York|San José|München|Pune')
const JOBS = list('Software Engineer|Project Manager|Teacher|Driver|Editor')
const PEOPLE = list(
  `Manager|Emergency contact|Spouse|Father's name|Landlord|GP|Referee|Midwife|
  Astronaut|Company contact|HR department|Head of department|Donor|
  Previous tenant|Notfallkontakt|Contacto de emergencia|Next of kin`,
)
/** Said about the applicant, though no list may have the label. */
const TOPICS = list(
  `Given names = Mia|Faith = Hindu|Blood group = O Positive|Belt = Black Belt|
  Place of issue = New York|Position applied for = Head Teacher|
  Reference number = AB12|Year group = Seven|Pets = Cat|Referral = Google|
  Mode of payment = Credit Card|Preferred first name = Mia|Geburtsort = Pune`,
).map((topic) => topic.split(' = '))

const THEIRS = { phone: '0161 555 0199', email: 'office@other.example' }

interface Own {
  given: string
  family: string
  phone: string
  email: string
  city: string
  job: string
}

/** Paragraphs, and tables of rows written with "|" between the cells. */
type Part = string | readonly string[]
type Layout = (own: Own, other: string, label: string) => readonly Part[]

const EXPECTED: Record<string, (own: Own) => string> = {
  'Full name': ({ given, family }) => `${given} ${family}`,
  Phone: ({ phone }) => phone,
  Email: ({ email }) => email,
  City: ({ city }) => city,
}
const ASKED = [
  ...Object.keys(EXPECTED),
  ...['First name', 'Last name', 'Date of birth', 'Address', 'Company'],
]

/** Files with these parts: Word, and pages with and without line breaks. */
async function filesOf(parts: readonly Part[]) {
  const word = parts.map((part) => {
    const text = (line: string) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`
    if (typeof part === 'string') return text(part)
    const row = (cells: string) =>
      `<w:tr>${cells
        .split('|')
        .map(
          (cell) => `<w:tc>${cell.trim().split('/').map(text).join('')}</w:tc>`,
        )
        .join('')}</w:tr>`
    return `<w:tbl>${part.map(row).join('')}</w:tbl>`
  })
  const page = parts.flatMap((part) => {
    if (typeof part === 'string') return `<p>${part}</p>`
    const rows = part.flatMap((row) => [
      '<tr>',
      ...row
        .split('|')
        .map((cell) => `<td>${cell.trim().replaceAll('/', '<br>')}</td>`),
      '</tr>',
    ])
    return ['<table>', ...rows, '</table>']
  })
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    `<w:document><w:body>${word.join('')}</w:body></w:document>`,
  )
  const html = (between: string) => ({
    name: 'form.html',
    bytes: new TextEncoder().encode(`<body>${page.join(between)}</body>`),
  })
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  return [{ name: 'form.docx', bytes }, html(''), html('\n  ')]
}

const FIELDS = ASKED.map(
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

/** The documents that leave one of `asked` empty or fill in anything wrong. */
async function mistakes(
  layout: Layout,
  asked: readonly string[],
  labels: readonly string[] = [''],
  isRead = (_name: string) => true,
): Promise<string[]> {
  const found: string[] = []
  const pick = (items: readonly string[], at: number) =>
    items[at % items.length]
  for (const [at, family] of SURNAMES.entries()) {
    const own: Own = {
      given: pick(FIRST, at),
      family,
      phone: '020 7946 0958',
      email: 'me@own.example',
      city: pick(CITIES, at),
      job: pick(JOBS, at),
    }
    const other = `${pick(FIRST, at + 4)} ${pick(SURNAMES, at * 7 + 3)}`
    if (!isRead(`${own.given} ${family}`)) continue
    const parts = layout(own, other, pick(labels, at))
    for (const file of await filesOf(parts)) {
      const { text } = await extractDocument(file)
      const { entries } = buildFillPlan(FIELDS, factsFromText(text))
      const filled = Object.fromEntries(
        entries
          .filter((entry) => entry.action === 'fill')
          .map((entry) => [entry.label, entry.value]),
      )
      const isRight = asked.every(
        (label) => filled[label] === EXPECTED[label](own),
      )
      const isTheirs = Object.values(filled).some((value) =>
        [THEIRS.phone, THEIRS.email, other, '1961-02-03'].includes(value ?? ''),
      )
      if (!isRight || isTheirs)
        found.push(`${JSON.stringify(text)} ${JSON.stringify(filled)}`)
    }
  }
  return found
}

const { phone: P, email: E } = THEIRS
const name = ({ given, family }: Own) => `${given} ${family}`
const EXPERIENCE = [
  'Experience',
  ['2019 - 2023 | Software Engineer, Northwind Ltd', '2015 - 2019 | Clerk'],
]

const FORMS: Record<string, Layout> = {
  'rows below': (own, other, label) => [
    [
      `Full name | ${name(own)}`,
      `City | ${own.city}`,
      ...[`${label} | ${other}`, `Phone | ${P}`, `Email | ${E}`],
    ],
  ],
  'empty cells': (own, other, label) => [
    [
      `Full name: | ${name(own)}`,
      'Phone: | ',
      'Email: | ',
      `City: | ${own.city}`,
    ],
    [`${label}: | ${other} | Phone: | | Email: | ${E}`],
  ],
  'behind an own detail': (own, other, label) => [
    [
      `Full name | ${name(own)}`,
      `City | ${own.city} | ${label} | ${other}`,
      `Phone | ${P}`,
    ],
  ],
  'a title above': (own, other, label) => [
    [
      `Full name | ${name(own)}`,
      `City | ${own.city}`,
      ...[`${label} | `, `Name | ${other}`, `Phone | ${P}`, `Email | ${E}`],
    ],
  ],
  'headings above': (own, other, label) => [
    [`Full name | ${name(own)}`, `City | ${own.city}`],
    [`${label} | Phone | Email`, `${other} | | ${E}`],
  ],
  'lines of one cell': (own, other, label) => [
    [
      `Full name | ${name(own)}`,
      `City | ${own.city}`,
      `${label} | ${other}/${P}/${E}`,
    ],
  ],
}

const SEVERAL: Record<string, [Layout, string[]]> = {
  'columns, the own cells empty': [
    (own, other) => [
      [
        ' | Applicant | Spouse',
        `Name | ${name(own)} | ${other}`,
        ...[`Phone | | ${P}`, `Email | | ${E}`, 'Date of birth | | 1961-02-03'],
        `City | ${own.city} | `,
      ],
    ],
    ['Full name', 'City'],
  ],
  'columns, their cells empty': [
    (own, other) => [
      [
        ' | Antragsteller | Ehegatte',
        `Name | ${name(own)} | ${other}`,
        `Phone | ${own.phone} | `,
        `Email | ${own.email} | ${E}`,
      ],
    ],
    ['Full name', 'Phone', 'Email'],
  ],
  'columns of a word nobody knows': [
    (own, other) => [
      [
        ' | Applicant | Plus one',
        `Name | ${name(own)} | ${other}`,
        `Phone | | ${P}`,
      ],
    ],
    ['Full name'],
  ],
  halves: [
    (own, other) => [
      [
        'Applicant | | Spouse | ',
        `Name | ${name(own)} | Name | ${other}`,
        `City | ${own.city} | Phone | ${P}`,
        `Email | | Email | ${E}`,
      ],
    ],
    ['Full name', 'City'],
  ],
  'an earlier employer': [
    (own, other) => [
      [`Full name: | ${name(own)}`, `City: | ${own.city}`],
      'Previous Employment',
      [
        `Company: | Northwind | Phone: | ${P}`,
        `Address: | 99 Dock Road | Supervisor: | ${other}`,
      ],
    ],
    ['Full name', 'City'],
  ],
  'a list with one person': [
    (own, other) => [
      [`Full name | ${name(own)}`, `City | ${own.city}`],
      ['Name | Role | Phone | Email', `${other} | Head teacher | ${P} | ${E}`],
    ],
    ['Full name', 'City'],
  ],
  'the letterhead of an office': [
    (own) => [
      ['Dockside Ltd | 99 Dock Road', `Tel ${P} | ${E}`],
      'Application form',
      [`Full name | ${name(own)}`, 'Phone | ', `City | ${own.city}`],
    ],
    ['Full name', 'City'],
  ],
}

const CVS: Record<string, [Layout, string[]]> = {
  'one row': [
    (own) => [[`${name(own)} | ${own.phone} | ${own.email}`], ...EXPERIENCE],
    ['Full name', 'Email'],
  ],
  'a job title next to the email': [
    (own) => [name(own), [`${own.job} | ${own.email}`], ...EXPERIENCE],
    ['Full name', 'Email'],
  ],
  'a job title next to the name': [
    (own) => [
      [`${name(own)} | ${own.job}`, `${own.phone} | ${own.email}`],
      ...EXPERIENCE,
    ],
    ['Full name', 'Email'],
  ],
  'lines of two cells': [
    (own) => [
      [`${name(own)}/${own.job} | ${own.phone}/${own.email}`],
      ...EXPERIENCE,
    ],
    ['Full name', 'Email'],
  ],
  'an empty contact': [
    (own) => [
      [
        `Full name: | ${name(own)}`,
        ...['Nationality: | ', 'Emergency contact: | ', `City: | ${own.city}`],
        ...[`Phone: | ${own.phone}`, `Email: | ${own.email}`],
      ],
    ],
    ['Full name', 'City', 'Phone', 'Email'],
  ],
}

describe('documents of many people', () => {
  for (const [layout, parts] of Object.entries(FORMS))
    it(`never takes the details of somebody else: ${layout}`, async () => {
      expect(await mistakes(parts, ['Full name', 'City'], PEOPLE)).toEqual([])
    })

  for (const [layout, [parts, asked]] of Object.entries(SEVERAL))
    it(`reads tables about two people: ${layout}`, async () => {
      expect(await mistakes(parts, asked)).toEqual([])
    })

  for (const [layout, [parts, asked]] of Object.entries(CVS))
    it(`reads the writer's own details: ${layout}`, async () => {
      // Without a label only a name like "Ada Lovelace" is read as one.
      const isPlain = (text: string) => /^(?:[A-Z][A-Za-z'-]+ ?)+$/.test(text)
      expect(await mistakes(parts, asked, [''], isPlain)).toEqual([])
    })

  it('takes no details of an office and no heading for a name', async () => {
    const tables = [
      [`Office phone | ${THEIRS.phone}`, `Office email | ${THEIRS.email}`],
      [`Office phone: | ${THEIRS.phone} | Office email: | ${THEIRS.email}`],
      ['Name | Relationship | Phone', `Tom Baker | Brother | ${THEIRS.phone}`],
    ]
    for (const table of tables)
      expect(
        await mistakes(
          (own) => [
            [`First name | ${own.given}`, `Last name | ${own.family}`],
            table,
          ],
          ['Full name'],
        ),
      ).toEqual([])
  })

  it('goes on with the writer behind any other answer', async () => {
    for (const [label, value] of TOPICS)
      expect(
        await mistakes(
          (own) => [
            [
              ...[`Full name | ${name(own)}`, `${label} | ${value}`],
              ...[`Phone | ${own.phone}`, `Email | ${own.email}`],
            ],
          ],
          ['Full name', 'Phone', 'Email'],
        ),
      ).toEqual([])
  })
})
