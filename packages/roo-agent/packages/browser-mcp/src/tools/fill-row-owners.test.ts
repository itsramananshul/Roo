import { describe, expect, it } from 'bun:test'
import JSZip from 'jszip'
import { extractDocument } from '../documents/extract'
import { buildFillPlan, type FormField, factsFromText } from './fill-plan'

const list = (text: string) => text.split('|').map((item) => item.trim())

const PEOPLE = list(
  `Manager|Line manager|Hiring manager|Supervisor|Team leader|Boss|Colleague|
  HR contact|Recruiter|Interviewer|Assistant|Secretary|Mentor|Tutor|Coach|
  Teacher|Class teacher|Professor|Instructor|Guardian|Legal guardian|Parent|
  Parent or guardian|Mother|Father|Stepmother|Stepfather|Foster parent|
  Grandmother|Grandfather|Son|Daughter|Eldest son|Child|Child 1|Second child|
  Brother|Sister|Sibling|Cousin|Uncle|Aunt|Nephew|Niece|Relative|Family member|
  Other family member|Household member|Dependant|Next of kin|Closest relative|
  Spouse|Husband|Wife|Partner|Girlfriend|Boyfriend|Friend|Neighbour|Roommate|
  Flatmate|Landlord|Landlady|Letting agent|Previous landlord|Property manager|
  Emergency contact|Alternative contact|Contact person|Person to notify|
  Person responsible|Referee|Referee 1|Referee 2|Reference|Personal reference|
  Referred by|Introduced by|Accompanied by|Sponsor|Guarantor|Co-signer|
  Co-applicant|Joint applicant|Witness|Nominee|Beneficiary|Executor|Trustee|
  Power of attorney|Authorised person|Representative|Doctor|GP|Family doctor|
  Physician|Dentist|Specialist|Surgeon|Nurse|Midwife|Therapist|Psychologist|
  Counsellor|Social worker|Key worker|Case worker|Carer|Caregiver|Childminder|
  Nanny|Babysitter|Godparent|Lawyer|Solicitor|Accountant|Tax adviser|Notary|
  Insurance agent|Travel companion|Additional driver|Second driver|Tour guide|
  Host|Best man|Priest|Deceased|Astronaut|Owner of the vehicle|Your customer`,
)
const ORGANISATIONS = list(
  `Employer|Current employer|Previous employer|Last employer|School|
  Current school|Previous school|Last school attended|Primary school|
  University|College|Institution|Institute|Academy|Nursery|Kindergarten|
  Training provider|Awarding body|Hospital|Clinic|GP surgery|Medical practice|
  Pharmacy|Health centre|Care home|Bank|Building society|Insurance company|
  Insurance provider|Insurer|Agency|Recruitment agency|Travel agency|Hotel|
  Airline|Garage|Supplier|Church|Club|Charity|Place of work|Workplace|Embassy|
  Law firm`,
)

const THEIRS = {
  phone: '555 010 2030',
  email: 'bob@example.com',
  birthday: '1980-01-02',
}
const OWN = {
  'First name': 'Ada',
  'Last name': 'Lovelace',
  'Date of birth': '1990-05-06',
  Phone: '020 7946 0958',
  Email: 'countess@example.com',
}
const ASKED = [...Object.keys(OWN), 'City', 'Address', 'Company']

type Rows = ReadonlyArray<readonly string[]>
type Layout = (label: string, name: string, mark: string) => Rows

/** The phone, email and, of a person, birthday behind a label and a name. */
const LAYOUTS: Record<string, Layout> = {
  'one row': (label, name, mark) => [
    [
      ...[`${label}${mark}`, name, `Phone${mark}`, THEIRS.phone],
      ...[`Email${mark}`, THEIRS.email],
    ],
  ],
  'several rows': (label, name, mark) => [
    [`${label}${mark}`, name],
    [`Phone${mark}`, THEIRS.phone],
    [`Email${mark}`, THEIRS.email],
  ],
  'under headings': (label, name, mark) => [
    [`${label}${mark}`, `Phone${mark}`, `Email${mark}`],
    [name, THEIRS.phone, THEIRS.email],
  ],
}
const BIRTHDAYS: Record<string, Layout> = {
  'one row': (label, name, mark) => [
    [`${label}${mark}`, name, `Date of birth${mark}`, THEIRS.birthday],
  ],
  'several rows': (label, name, mark) => [
    [`${label}${mark}`, name],
    [`Date of birth${mark}`, THEIRS.birthday],
  ],
  'under headings': (label, name, mark) => [
    [`${label}${mark}`, `Date of birth${mark}`],
    [name, THEIRS.birthday],
  ],
}

const NEXT = 'Next document'

/** The texts of a Word file and of a web page with each of `tables`. */
async function textsOf(
  tables: readonly Rows[],
): Promise<Record<string, string[]>> {
  const word = tables.map(
    (rows) =>
      `<w:tbl>${rows.map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`,
  )
  const page = tables.map(
    (rows) =>
      `<table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table>`,
  )
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    `<w:document><w:body>${word.join(`<w:p><w:r><w:t>${NEXT}</w:t></w:r></w:p>`)}</w:body></w:document>`,
  )
  const files = {
    docx: await zip.generateAsync({ type: 'uint8array' }),
    html: new TextEncoder().encode(
      `<html><body>${page.join(`<p>${NEXT}</p>`)}</body></html>`,
    ),
  }
  const texts: Record<string, string[]> = {}
  for (const [type, bytes] of Object.entries(files)) {
    const { text } = await extractDocument({ name: `form.${type}`, bytes })
    texts[type] = text.split(NEXT).map((part) => part.trim())
    expect(texts[type]).toHaveLength(tables.length)
  }
  return texts
}

function planFrom(text: string, asked: readonly string[] = ASKED) {
  const fields = asked.map(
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
  return buildFillPlan(fields, factsFromText(text)).entries
}

function filledFrom(
  text: string,
  asked?: readonly string[],
): Record<string, string | undefined> {
  return Object.fromEntries(
    planFrom(text, asked)
      .filter((entry) => entry.action === 'fill')
      .map((entry) => [entry.label, entry.value]),
  )
}

/** Rows written with "|" between the cells. */
const rowsOf = (...rows: string[]): Rows =>
  rows.map((row) => row.split('|').map((cell) => cell.trim()))

async function expectFilled(rows: Rows, expected: Record<string, string>) {
  for (const [type, [text]] of Object.entries(await textsOf([rows])))
    expect({ type, rows, filled: filledFrom(text) }).toEqual({
      type,
      rows,
      filled: expected,
    })
}

const NAME = [
  ['First name', OWN['First name']],
  ['Last name', OWN['Last name']],
] as const
const ada = { 'First name': 'Ada', 'Last name': 'Lovelace' }

/** The labels whose phone, email or birthday reached a field of the writer. */
async function wronglyFilled(
  labels: readonly string[],
  layout: Layout,
  name: string,
  mark: string,
): Promise<string[]> {
  const tables = labels.map((label) => [
    ...NAME.map(([key, value]) => [`${key}${mark}`, value]),
    ...layout(label, name, mark),
  ])
  const theirs = Object.values(THEIRS)
  return Object.entries(await textsOf(tables)).flatMap(([type, texts]) =>
    texts.flatMap((text, index) => {
      const filled = filledFrom(text)
      expect(filled).toMatchObject(ada)
      return Object.values(filled).some((value) => theirs.includes(value ?? ''))
        ? [`${type}: ${labels[index]}`]
        : []
    }),
  )
}

describe('details next to somebody else', () => {
  const named = (labels: readonly string[]) =>
    labels.flatMap((label) =>
      /\b(?:by|of|to|your)\b/i.test(label) ? [label] : [label, `${label} name`],
    )
  for (const [marks, mark] of [
    ['with colons', ':'],
    ['without colons', ''],
  ])
    for (const [place, layout] of Object.entries(LAYOUTS)) {
      it(`leaves them with a person, ${place} ${marks}`, async () => {
        const people = named(PEOPLE)
        expect(await wronglyFilled(people, layout, 'Bob Smith', mark)).toEqual(
          [],
        )
      })
      it(`leaves the birthday with a person, ${place} ${marks}`, async () => {
        const birthdays = BIRTHDAYS[place]
        const check = (labels: readonly string[], name: string) =>
          wronglyFilled(labels, birthdays, name, mark)
        expect(await check(PEOPLE, 'Bob Smith')).toEqual([])
        // Behind a word that no list has, one name may be any answer.
        const known = PEOPLE.filter((label) => label !== 'Astronaut')
        expect(await check(known, 'Bob')).toEqual([])
      })
      it(`leaves them with an organisation, ${place} ${marks}`, async () => {
        const all = named(ORGANISATIONS)
        expect(await wronglyFilled(all, layout, 'Oxford', mark)).toEqual([])
      })
    }
})

describe('rows about somebody else', () => {
  it('knows a family member from the writer', async () => {
    for (const label of [
      'Family member name',
      'Name of family member',
      'Family member full name',
      'Family contact name',
      'Name of your customer',
      'Business owner name',
      'Name of owner of the property',
      'Patient visitor name',
    ]) {
      await expectFilled(
        [
          ...rowsOf(
            `${label}: | Bob Smith | Date of birth: | 1980-01-02 | Phone: | 555 010 2030`,
          ),
          ...rowsOf('First name: | Ada', 'Last name: | Lovelace'),
        ],
        ada,
      )
      await expectFilled(
        [
          ...rowsOf(
            `${label} | Date of birth | Phone`,
            'Bob Smith | 1980-01-02 | 555 010 2030',
          ),
          ...rowsOf('First name | Ada', 'Last name | Lovelace'),
          ...rowsOf('Date of birth | 1990-05-06', 'Phone | 020 7946 0958'),
        ],
        { ...ada, 'Date of birth': '1990-05-06', Phone: '020 7946 0958' },
      )
    }
  })

  it('takes no phone or email by its shape from a row it cannot read', async () => {
    for (const row of [
      'Manager | Bob Smith | Tel 555 010 2030 | bob@example.com',
      'Manager | Bob Smith | Phone | 555 010 2030 | bob@example.com',
      'Midwife | Bob Smith | Tel 555 010 2030 | bob@example.com',
      'School | Oxford | Tel 555 010 2030 | office@example.com',
      'Bob Smith | Manager | Tel 555 010 2030 | bob@example.com',
      'Social worker | bob@example.com',
    ])
      await expectFilled(
        [...rowsOf('First name | Ada', 'Last name | Lovelace'), ...rowsOf(row)],
        ada,
      )
  })

  it('reads whom a row is about before the first label', async () => {
    for (const title of ['Spouse', 'Line manager', 'Astronaut', 'School'])
      await expectFilled(
        rowsOf(
          'First name | Ada',
          'Last name | Lovelace',
          `${title} | Name | Bob Smith | Phone | 555 010 2030 | Email | bob@example.com`,
        ),
        ada,
      )
  })

  it('takes nobody out of a list of people', async () => {
    for (const heading of [
      'Manager | Phone | Email',
      'Name | Phone | Email',
      'Astronaut | Phone | Email',
    ])
      await expectFilled(
        [
          ...rowsOf('First name: | Ada', 'Last name: | Lovelace', ''),
          ...rowsOf(
            heading,
            'Bob Smith | 555 010 2030 | bob@example.com',
            'Carl Jones | 555 010 2031 | carl@example.com',
          ),
        ],
        ada,
      )
  })

  it('keeps the columns of two people apart', async () => {
    for (const heading of [' | Spouse | Applicant', ' | Father | Mother'])
      await expectFilled(
        rowsOf(
          heading,
          'Email | bob@example.com | countess@example.com',
          'Phone | 555 010 2030 | 020 7946 0958',
        ),
        heading.includes('Applicant')
          ? { Phone: OWN.Phone, Email: OWN.Email }
          : {},
      )
  })

  it('goes on in the rows below until the writer is named', async () => {
    const own = ['Phone | 020 7946 0958', 'Email | countess@example.com']
    const { Phone, Email } = OWN
    await expectFilled(
      rowsOf(
        'Spouse | Bob | Gender | Male',
        'Date of birth | 1980-01-02 | Phone | 555 010 2030',
        'First name | Ada',
        'Last name | Lovelace',
        ...own,
      ),
      { ...ada, Phone, Email },
    )
    await expectFilled(
      rowsOf('Child | 1', 'First name | Bob', 'Date of birth | 1980-01-02'),
      {},
    )
    // "Job title" is a detail of the writer again.
    await expectFilled(
      rowsOf(
        'First name | Ada',
        'Last name | Lovelace',
        'Employer | Acme Ltd',
        'Job title | Engineer',
        ...own,
      ),
      { ...ada, Company: 'Acme Ltd', Phone, Email },
    )
  })

  it('fills in the fields that ask for that person', async () => {
    const rows = rowsOf(
      'First name | Ada',
      'Last name | Lovelace',
      'Manager | Bob Smith | Phone | 555 010 2030 | Email | bob@example.com',
      'Social worker | Eve Jones',
      'Phone | 555 010 2031',
    )
    for (const [text] of Object.values(await textsOf([rows])))
      expect(
        filledFrom(text, [
          'Manager phone',
          'Manager email',
          'Social worker phone',
          'Phone',
          'Email',
        ]),
      ).toEqual({
        'Manager phone': '555 010 2030',
        'Manager email': 'bob@example.com',
        'Social worker phone': '555 010 2031',
      })
  })

  it('says why a field stays empty', () => {
    const [entry] = planFrom('Manager\tBob Smith\tPhone\t555 010 2030', [
      'Phone',
    ])
    expect(entry).toMatchObject({
      action: 'skip',
      reason:
        'no matching fact; "Manager Phone" seems to be about somebody else',
    })
  })

  it('knows the writer by name', async () => {
    const Email = 'ada.lovelace@example.com'
    const start = ['First name | Ada', 'Last name | Lovelace']
    await expectFilled(rowsOf(...start, `Employer | Acme | Email | ${Email}`), {
      ...ada,
      Company: 'Acme',
      Email,
    })
    await expectFilled(
      rowsOf(...start, 'Contact | Ada Lovelace | Phone | 020 7946 0958'),
      { ...ada, Phone: OWN.Phone },
    )
    // A relative has the family name too.
    await expectFilled(
      rowsOf(...start, 'Spouse | Bob Lovelace', 'Email | lovelace@example.com'),
      ada,
    )
  })
})

describe('the rows of the writer', () => {
  const { Phone, Email } = OWN

  it('fills in every own detail in every layout', async () => {
    const own = Object.entries(OWN)
    for (const mark of ['', ':']) {
      const cells = own.map(([key, value]) => [`${key}${mark}`, value])
      await expectFilled(cells, OWN)
      await expectFilled([cells.flat()], OWN)
      await expectFilled(
        [cells.slice(0, 2).flat(), cells.slice(2, 4).flat(), cells[4]],
        OWN,
      )
      // The details of others behind them change nothing.
      await expectFilled(
        [
          ...cells,
          ...rowsOf(
            'Manager | Bob Smith | Phone | 555 010 2030 | Email | bob@example.com',
            'Emergency contact | Bob Smith',
            'Phone | 555 010 2030',
          ),
        ],
        OWN,
      )
    }
    await expectFilled([Object.keys(OWN), Object.values(OWN)], OWN)
  })

  it('knows the words for the writer', async () => {
    for (const label of list(
      `Applicant|Applicant name|Main applicant|Lead passenger|Patient|
      Customer name|Account holder|Bank account holder|Policy holder name|
      Student name|Name of applicant|Member name|Contact name|Tenant`,
    ))
      for (const mark of ['', ':'])
        for (const layout of [LAYOUTS['one row'], LAYOUTS['several rows']]) {
          const rows = layout(label, 'Ada Lovelace', mark).map((row) =>
            row.map((cell) =>
              cell === THEIRS.phone
                ? Phone
                : cell === THEIRS.email
                  ? Email
                  : cell,
            ),
          )
          for (const [text] of Object.values(await textsOf([rows])))
            expect({ label, ...filledFrom(text) }).toMatchObject({
              label,
              Phone,
              Email,
            })
        }
  })

  it('takes a detail that names nobody for the writer', async () => {
    for (const [label, value] of list(
      `Degree=Computer Science|Hometown=New York|Favourite dish=Pancakes|
      Religion=Christian|Marital status=Married|Number of children=2|
      Mother tongue=French|Preferred contact=Post|Department=Sales|
      Skills=Mathematics|Purpose of visit=Holiday|Insurance number=AB123|
      Vehicle=Red Van|Session=Morning|Room type=Double Room|Hobby=Chess`,
    ).map((item) => item.split('=')))
      for (const rows of [
        rowsOf(`${label} | ${value} | Phone | ${Phone} | Email | ${Email}`),
        rowsOf(`${label}: | ${value} | Phone: | ${Phone} | Email: | ${Email}`),
        rowsOf(`${label} | ${value}`, `Phone | ${Phone}`, `Email | ${Email}`),
        rowsOf(`${label} | Phone | Email`, `${value} | ${Phone} | ${Email}`),
      ])
        await expectFilled(rows, { Phone, Email })
  })

  it('reads the top of a CV', async () => {
    const line = `London | Tel ${Phone} | ${Email}`
    await expectFilled(rowsOf(`Ada Lovelace | Project manager | ${line}`), {
      ...ada,
      Phone,
      Email,
    })
    const text = `Ada Lovelace\nProject manager | ${line}`
    expect(filledFrom(text.replaceAll(' | ', '\t'))).toEqual({
      ...ada,
      Phone,
      Email,
    })
  })
})
