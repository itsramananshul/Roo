/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Reads bytes as Windows-1252 when the text is clearly Western European.
 * Many old encodings share the same bytes, so every character beyond ASCII has
 * to stand where German, French, Spanish, Portuguese, Italian, Dutch, English
 * or a Nordic language puts it. A single one that does not is enough to say
 * no: a visible gap is better than a wrong letter that looks right.
 *
 * Signs and lone letters prove nothing: "10 ½" is "10 Ω" in an old Mac file.
 * They count only in a text that also has a clear letter in a normal word, or
 * an apostrophe as in "don’t". Other apostrophes, dashes and dots need such
 * proof as well, or a pair of quotes.
 */

const LOWER = 'a-zß-öø-ÿ'
const UPPER = 'A-ZÀ-ÖØ-Þ'
const LETTER = `${LOWER}${UPPER}Œœ`
const CONSONANT = 'bcdfghjklmnpqrstvwxzBCDFGHJKLMNPQRSTVWXZ'
const START = `(?<![${LETTER}])`
const END = `(?![${LETTER}])`
/** What may follow an apostrophe as in "l’été". */
const VOWEL = 'aeiouyhAEIOUYHàâè-ëîïôûœÁÉÊáíòóúù'
const CONTRACTION = `(?<=[A-Za-z@%\\]\\d}])_(?=(?:s|t|d|m|ll|re|ve|am|all|ing|e[tr]|S|T|D|M|LL|RE|VE)${END})`
const ELISION = `(?<=${START}(?:[LlDdJjNnMmTtSsCc]|[A-Za-z]*[qQ][uU]|[Aa]ujourd|[A-Za-z]*(?:ll|LL|[Uu]n)|[Qq]uest|[Tt]utt|[Nn]ient|[Mm]ezz|[Oo]))_(?=[${VOWEL}][${LETTER}]{2}|[uU]n|IA|[aA]${END}|[a-zà]{2}${END}|[Yyàéè]${END}|e-|\\d|[%$"{(\\[“«<*])`
const CAPITAL_INSIDE = `(?<=[${UPPER}])_(?=[${UPPER}])`

/**
 * Characters, the places where they are clearly right, and places where they
 * are only possible: those need a clear place elsewhere in the text. "_" is
 * the character itself. Characters without a rule do not occur.
 */
const RULES: [characters: string, clear: string[], possible?: string[]][] = [
  // Lower-case letters. Polish, Czech, Hungarian, Romanian, Croatian and
  // Turkish files use many of these bytes for other letters.
  [
    'é',
    [
      `(?<=(?!e)[${LETTER}])_`,
      `${START}_(?=[${LETTER}])(?!j|lt)`,
      `(?<=[^\\s.:!?][ \\xa0])_${END}`,
    ],
    ['_'],
  ],
  ['ö', ['(?<=[A-Za-zäö])_', `${START}_(?=[^cmntaeiou]|ns|ms)`], [`${START}_`]],
  ['ü', ['(?<=[A-Za-z])_', `${START}_(?=b|pp)`]],
  [
    'ä',
    [
      `(?<=[${CONSONANT}yYöäÄ]|[qQ]u|o(?=ää)|[eE](?=.(?:[nmlstä]|${END}))|[iI](?=.(?:[nmlsä]|${END})))(?<!z)_(?![aoe])(?<!r_(?=i(?![nst])))`,
      `${START}_(?=[${CONSONANT}ä])`,
      '(?<=ep)_',
      '(?<=z)_(?=[hr])',
    ],
    [`(?<=[A-Za-z])_(?!es${END})`],
  ],
  [
    'á',
    [
      `(?<=[${CONSONANT}ñíá]|[cgqCGQ]u|(?<!e)i)_`,
      '(?<=u)_(?=r)',
      '(?<=o)_(?=s)',
      `${START}_(?=[bcdfglnprsvu]|m[bp]|tom)`,
    ],
    ['(?<=[a-z])_'],
  ],
  ['í', ['(?<=[A-Za-zñçü])_', `${START}_(?=[a-z])`]],
  ['ó', ['(?<=[A-Za-zñçóí])_', `${START}_(?=[a-zó])`, '(?<=\\d )_(?= \\d)']],
  ['ú', ['(?<=[A-Za-zñç])_', `${START}_(?=[a-z])`]],
  [
    'ß',
    ['(?<=[aeiouäöü])_(?![ua])', '(?<=[ea]i|ie|[aeo]u|[äöü])_'],
    ['(?<=[a-z])_(?=a)'],
  ],
  ['â', ['(?<=[A-Za-zé])_(?=[a-z])', `${START}_(?=ge|mbi|me|pre|cre|tre|n)`]],
  ['î', ['(?<=[A-Za-z])_(?=[a-z])', `${START}_(?=l)`]],
  ['ô', ['(?<=[A-Za-z])_', `${START}_(?=t|n)`]],
  ['ë', ['(?<=[A-Za-z])_']],
  [
    'ç',
    [
      '(?<=[aeiourlnpcAEIOUPéãí])_(?=[aouàãóõúáô])',
      `${START}_a`,
      `(?<=[nu])_${END}`,
    ],
  ],
  [
    'à',
    [`${START}_s?${END}`, `(?<=[A-Za-zç])_${END}`, `${START}_[ulr]`],
    ['(?<=[a-z])_'],
  ],
  [
    'è',
    [
      `(?<=[${CONSONANT}é])_(?![aeiouyk]|n[^e]|rt)(?=[a-z])`,
      `(?<=ff|${START}[tThH]|gn|p|d)_${END}`,
      `(?<=i)_(?=[bcdfglmnrtvz][ec]|[rgm]|vr|cl|s${END})`,
      '(?<=o)_(?=[tm])',
      '(?<=[ay])_(?=dr)',
      `${START}_${END}`,
      `(?<=[ciCI]o|[Qq]u|[Pp]i)_${END}`,
    ],
  ],
  [
    'ê',
    [
      `(?<=[b-hjl-np-yA-Z])_(?=[mvln]|t(?!l)|ch|s${END}|qu|-l)`,
      '(?<=[iu])_(?=nc)',
      '(?<=o)_(?=l)',
      `${START}_(?=tre|tes${END}|t${END}|nfase|x)`,
      `(?<=${START}(?:[vlVLdD]|[Pp]?[Oo]?rqu|qu|Qu|cr|[Vv]oc|[Bb]eb|merc))_${END}`,
    ],
    ['(?<=[a-z])_(?=[a-z])'],
  ],
  ['ì', [`(?<=${START}(?:[SsLl]|[Cc]os|qu|[A-Za-z]+d)|[Tt]ass)_${END}`]],
  [
    'ï',
    ['(?<=[aouegé])_(?=[bcdfgklmnqrstvz])', '(?<=a)_(?=e)', '(?<=i)_(?=[nsm])'],
  ],
  ['ñ', ['(?<=[aeiouAEIOUóáéíúü])_(?=[aeiouóáéíú])', `${START}_(?=[aeiou])`]],
  [
    'ò',
    [`(?<=[iurl])_${END}`, '(?<=[b-df-hk-np-tvx-zA-Z])_(?=[b-df-hj-np-tv-xz])'],
    ['(?<=[a-z])_'],
  ],
  ['õ', [`(?<=[a-zç])_(?=e[sm]?${END})`], ['(?<=[a-zç])_(?=e)']],
  [
    'ã',
    [
      '(?<=[A-Za-zç])_(?=o)',
      `(?<=m)_(?=es?${END})`,
      `(?<=nh|ecr|irm|ç)_(?=s?${END})`,
    ],
    [`(?<=[a-zç])_(?=e|i|s?${END})`],
  ],
  [
    'ø',
    [
      `(?<=[${CONSONANT}uUe])_(?=[bdfgjklmnprstvyæ])`,
      `${START}_(?=[bdfgjklnrsvy])`,
      `(?<=[djkmrstnDJKMRSTN])_${END}`,
    ],
    ['(?<=[a-z])_', `${START}_`],
  ],
  [
    'æ',
    [
      `(?<=[${CONSONANT}e])_(?=[bcdefgkljmnprstv])`,
      '(?<=p)_(?=i)',
      `${START}_(?=[bdgklnrstv])`,
      `(?<=[Kk]n|[TtKk]r|${START}[Ff])_${END}`,
    ],
    ['(?<=[a-z])_(?=[a-z])'],
  ],
  [
    'å',
    [`(?<=[${CONSONANT}e])_`, `${START}_(?!nc)[a-z]`, `${START}_${END}`],
    ['_'],
  ],
  ['ù', [`(?<=${START}[oO]|[PpGg]i|virt|vent|trib|men|rag|[Gg]es|ss)_${END}`]],
  ['û', ['(?<=[osdmrlbqfcSDMBFG]|je)_(?=[trmlnc])', `(?<=${START}d)_${END}`]],
  ['œ', ['(?<=[bcfhmnsvFSBCMNV])_(?=u)', `${START}_(?=[ui])`]],

  // Capitals. At the end of a word, old Mac files have quotes and dots there.
  [
    'Ä',
    [`${START}_(?=[a-zäA-Z])`, CAPITAL_INSIDE],
    [`(?<=[${UPPER}])_${END}`, `${START}_${END}`],
  ],
  [
    'Ö',
    [`${START}_(?=[^cmntaeiou\\W]|ns|ms)`, CAPITAL_INSIDE],
    [`(?<=[${UPPER}])_${END}`, `${START}_${END}`],
  ],
  [
    'Ü',
    [`${START}_(?=[bB])`, CAPITAL_INSIDE],
    [`(?<=[${UPPER}])_${END}`, `${START}_${END}`],
  ],
  [
    'É',
    [
      `${START}_(?=[A-Za-z])`,
      CAPITAL_INSIDE,
      '(?<=^|[.?!:"“”\\n(\\t] ?)_(?= [a-z])',
      '(?<=[A-Z])_(?=\\xa0)',
    ],
    [`(?<=[${UPPER}])_${END}`, `${START}_${END}`],
  ],
  [
    'ÁÍÓ',
    [`${START}_(?=[A-Za-z])`, CAPITAL_INSIDE],
    [`(?<=[${UPPER}])_${END}`, `${START}_${END}`],
  ],
  [
    'Ú',
    [`${START}_(?=[A-Za-z])`, '(?<=[B-DF-HJ-NP-TV-Z])_(?=[A-Z])'],
    [`(?<=[${UPPER}])_${END}`, `${START}_${END}`],
  ],
  ['Ô', [`${START}_(?=[A-Za-z])`, CAPITAL_INSIDE]],
  [
    'ÅØ',
    [
      `${START}_(?=[${CONSONANT}y])`,
      CAPITAL_INSIDE,
      `(?<=[PSRGNBDFHLMTØ])_${END}`,
    ],
    [`_${END}`],
  ],
  [
    'Æ',
    [
      `${START}_(?=[${CONSONANT}])`,
      CAPITAL_INSIDE,
      `(?<=[PSRGNBDFHLMTØ])_${END}`,
    ],
  ],
  ['Ç', [`${START}_[aA]`, `(?<=[${UPPER}])_(?=[AOUÃÕÀÓ])`]],
  ['Â', [`${START}_(?=ge|me|n)`, `(?<=[${UPPER}])_(?=[A-Z])`]],
  ['Î', [`${START}_(?=l)`, `(?<=[${UPPER}])_(?=[A-Z])`]],
  [
    'Ê',
    [`${START}(?<![\\d@%])_(?=tre|tes)`, `(?<=[${UPPER}])_(?=[TMCN](?!T[EA]))`],
  ],
  ['À', [`${START}_s?${END}(?! *$)`, `(?<=[${UPPER}])_${END}`]],
  ['È', [`${START}_(?=[ \\xa0][a-z])`, `(?<=[${UPPER}])_(?=[A-Z])(?!N[^E])`]],
  ['Ñ', ['(?<=[AEIOU])_(?=[AEIOUÓÍ])']],
  ['Ã', ['(?<=[A-ZÇ])_(?=O)']],
  ['Õ', [`(?<=[A-ZÇ])_(?=ES?${END})`]],
  ['Ï', ['(?<=[AEO])_(?=[A-Z])']],
  ['Ë', ['(?<=[A-Z])_(?=[A-Z])']],
  ['ÌÙ', [`(?<=[A-Z])_${END}`]],
  ['Œ', [`${START}_(?=[uiUI])`, '(?<=[BCFNSV])_(?=U)']],

  // Signs. The no-break space is "á" in DOS files, the dots are "à".
  [
    '\xa0',
    [
      `${START}_(?=[^ a-z])`,
      '(?<=[\\d%@])_',
      '(?<=[a-zéèà])_(?=[!?:;%»\\d€…·–—A-Z])',
    ],
    ['_'],
  ],
  [
    '…',
    [
      `(?<=[^\\sitlrgdm]|[^${LETTER}\\s]|[cps]t|[a-z]{2}[lm]|[^g\\W]i)_${END}`,
      '(?<=\\s)_(?=[)\\]"]?\\s*(?:\\n|$))',
    ],
    [`_${END}`],
  ],
  [
    '’',
    [
      CONTRACTION,
      ELISION,
      '(?<=[Oo])_(?=clock)',
      `(?<=${START}(?:[Dd]ov|[Cc]o[ms]))_(?=[èÈ]|er)`,
      `(?<=${START}[PpMm]o)_${END}`,
      `(?<=${START}O)_(?=[A-Z])`,
      `${START}_(?=(?:[st]|em|til|cause|twas|tis|n)${END})`,
      `(?<=[A-Za-z]{3}s)_${END}`,
      `(?<=‘[^]{1,200}?)_${END}`,
      `${START}_(?=\\d\\d)`,
    ],
  ],
  [
    '‘',
    [`${START}_(?=\\S[^]{0,200}?’)`, `(?<=‚[^]{1,200}?)_${END}`],
    [CONTRACTION, '(?<=ll)_', `${START}_(?=\\S)`],
  ],
  ['‚', [`${START}_(?=\\S[^]{0,200}?‘)`]],
  [
    '“',
    [`${START}(?<!\\d)_(?=\\S[^]{0,300}?[”“])`, `(?<=„[^]{1,300}?)_${END}`],
    [`(?<=“[^]{1,300}?)_${END}`, `${START}_(?=\\S)`],
  ],
  [
    '”',
    [
      `(?<=[“„”][^]{0,300}?\\S)_${END}`,
      `${START}(?<!\\d)_(?=\\S[^]{0,300}?”${END})`,
    ],
    [`(?<=\\S)_${END}`],
  ],
  ['„', [`${START}(?<!\\d)_(?=\\S[^]{0,300}?[“”])`], [`${START}_(?=\\S)`]],
  ['«', [`${START}(?<!\\d)_(?=[^]{1,300}?»)`, `(?<=»[^]{1,300}?)_${END}`]],
  [
    '»',
    [`(?<=«[^»]{1,300}?)_${END}`, `${START}_(?=[^]{1,300}?«)`],
    [`${START}_${END}`],
  ],
  ['–', [`_${END}`]],
  ['§', [`${START}_(?=[ \\xa0§]*\\d)`]],
  ['©•—', [`${START}_${END}`]],
  ['®™', [`(?<=[A-Za-z\\d)])_${END}`]],
  [
    '·',
    [`(?<=[^\\s.:][ \\xa0])_${END}`, '(?<=[lL])_(?=[lL])'],
    [`${START}_${END}`],
  ],
  [
    '€',
    [`(?<=\\d[ \\xa0]?)_${END}`, `${START}_(?=[ \\xa0]?\\d)`],
    [`${START}_${END}`],
  ],
  ['£¥', [`(?<=\\d[ \\xa0]?)_${END}`, `${START}_(?=\\d)`]],
  [
    '°',
    [
      '(?<=\\d[ \\xa0]?)_(?![a-z])',
      '(?<=[nN])_(?=[ \\xa0]?\\d)',
      `_(?= ?[NSEWOCFVIZÖØ]${END})`,
    ],
  ],
  ['²³', [`(?<=${START}[kcdm]?m)_(?![${LETTER}\\d])`]],
  ['¼½¾', [`(?<=[\\d ]|^|\\n)_${END}`]],
  ['ªº', [`(?<=[\\d@]\\.?|[nNM]\\.?)_${END}`]],
  [
    '¿',
    [`${START}(?<!\\d)_(?=[A-Za-zÁÉÍÓÚ][^]{1,300}?\\?)`],
    [`${START}_(?=[A-ZÁÉÍÓÚ])`],
  ],
  [
    '¡',
    [`${START}(?<!\\d)_(?=[A-Za-zÁÉÍÓÚ][^]{1,300}?!)`],
    [`${START}_(?=[A-ZÁÉÍÓÚ])`],
  ],
  ['‰', ['(?<=\\d[ \\xa0]?)_']],
  ['×', [`(?<=[\\d@}f][ \\xa0]?)_${END}`, '_(?=[\\d%])']],
  // The invisible hyphen inside a word.
  ['\xad', ['(?<=[a-z]{2}|[äöüåøæ])_(?=[a-z])']],
]

/** The only accented letters that stand side by side. */
const PAIRS = new Set(
  'ßä ßö ßü üß öß äß çã çõ çó éé éâ ÇÃ ÇÕ ÇÀ ÇÓ ää öä öö ñó ñí ñá ñé ñú üí éñ çà éè üé ÄÄ ÖÄ óó áá ÉÉ Ää çú çá çô éî ïé'.split(
    ' ',
  ),
)

const PUNCTUATION = '’‘“”„‚–—…•'
/** A pair of quotes proves that other quotes, dashes and dots are right. */
const QUOTED = new RegExp(
  `${START}(?:“[^“”]{1,300}”|„[^“”„]{1,300}“)${END}`,
  'y',
)
/**
 * An apostrophe proves signs too, but only where no "í" can stand: that is the
 * same byte in old Mac files, so "d’as" is "días" and "it’s" could be a word.
 */
const APOSTROPHE = new RegExp(
  `(?:(?<=[a-z]n)’t|(?<=${START}(?:[Yy]ou|[Ww]e|[Tt]hey))’(?:ll|re|ve)|(?<=${START}I)’(?:ll|ve|m))${END}`,
  'y',
)
const IS_LETTER = new RegExp(`[${LETTER}]`)
const LONGEST_HALF = 40
const NORMAL_WORD = new RegExp(`^[${LETTER}][${LOWER}œ]{2,}$`)

/** A word that may end a file in an accent, as in "un café". */
const LAST_WORD = /(?<![\w%@$])[A-Z]?[a-z]{3,}$/

/** Letters whose bytes are ÷ ≤ ≥ ± · ° ³ and the like in older files. */
const SIGN_LETTERS = 'œûêáàñóòöúùøüßôõ'
const WORD_ONSET =
  '(?:[b-df-hj-np-tv-z]|[bcfgps]l|[bcdfgpt]r|s[cklmnptw]|[cpstw]h|[ps]?[kw][nr]|s[cpt][rl]|[st]hr|sch|[dt]w|s?qu)?[aeiouy]'
const UNIT = '(?:[kcm]?[mg]|k?[NWVAJ]|mol|min|Pa|lb|ft|in|[slhC])'
/** Places in a word where the letter may be a sign, as in "total÷count". */
const MAYBE_SIGN = new RegExp(
  [
    `(?<=${START}[A-Za-z]*[aeiouyAEIOUY][a-z]*)[${SIGN_LETTERS}](?=${WORD_ONSET})`,
    `(?<=${START}(?![Ff][üö]r|[Aa]ño|[Mm][áê]s|[Ss][ûø]r|[Ff]ør|[Tt]ôt|[NnHh]ær)[A-Za-z])[æ${SIGN_LETTERS}](?=[a-z]${END})`,
    `(?<=${START}${UNIT})[${SIGN_LETTERS}](?=${UNIT}${END})`,
    `(?<=${START}(?:sin|cos|tan|cot|sec|csc|arc[a-z]{3}))[${LOWER}]${END}`,
  ].join('|'),
  'y',
)
/** Beginnings and ends of words that no sign beside a word looks like. */
const WORD_START = new RegExp(
  [
    `é(?!da)[${LOWER}]{2}|êt(?:re|es)${END}|œuvr|œuf|îles?${END}`,
    `öff|öpp|över(?![is])|öst(?:er|lig)|önsk|über|übrig(?!h)|üblich|übung`,
    `änd|ähn|ält|även|ännu|ärz|äu[sß]|åpn|års?${END}|åter${END}|ålder|åbn`,
    `ændr|ældre|ønsk|økon|øvre|øverst|østlig`,
    `últ|únic[ao]s?${END}|útil(?:es)?${END}|árb|áreas?${END}|áng|ámbito|óptim|índic|íconos?${END}`,
    `Änd|Ähn|Ält|Äpf|Öff|Öst(?:er|lig)|Öpp|Över(?![is])|Über|Übung|Übrig(?!h)`,
    `Åbn|Åpn|Års?${END}|Åter${END}|Ønsk|Økon|Øvre|Øverst|Østlig`,
    'É(?:cran|cri[rt]|cole|cono|l[ée]m|lect|tat|gal|qui[pv]|v[ée]n|diti|dite[rz]|nerg|norm[eé])',
    `Árb|Áng|Ámbito|Áreas?${END}|Índic|Íconos?${END}|Óptim|Últ|Únic[ao]s?${END}|Œuvr`,
  ].join('|'),
  'y',
)
const WORD_END = new RegExp(
  [
    '(?<=[A-Za-z])[éèëêìßç]|(?<=j)[àö]',
    `(?<=[äö][a-z]{0,3}|${START}[Hh]yv)ä|(?<=${START}(?:[Oo]cks|[Oo]gs|[Ää]nd))å`,
    `(?<=[bcdns]i|${START}[Pp]as)ó|(?<=${START}(?:[Pp]u|[Pp]er|[Cc]i))ò`,
    `(?<=${START}[Mm]en)[üú]|(?<=${START}[Ee]st|[dt]r)á|(?<=ch|n|ç)ã`,
    `(?<=[a-z]{3}[lv]it|itt|ibert|[tdr]r|voil)à`,
  ].join('|'),
  'y',
)

interface Rule {
  isLetter: boolean
  isPunctuation: boolean
  clear: RegExp
  possible?: RegExp
}

/** The rules by byte. */
const RULE_OF: (Rule | undefined)[] = new Array(256)
const CHARACTERS = new TextDecoder('windows-1252').decode(
  Uint8Array.from({ length: 256 }, (_, byte) => byte),
)
for (const [characters, clear, possible] of RULES) {
  for (const character of characters) {
    const isLetter = /\p{L}/u.test(character) && !'ªº'.includes(character)
    const isLower = isLetter && character !== character.toUpperCase()
    const compile = (places: string[]) => {
      const place = `(?:${places.join('|')})`.replaceAll('_', character)
      // A small letter among capitals is another encoding's capital.
      return new RegExp(isLower ? `(?<![A-Z]{2})${place}(?![A-Z])` : place, 'y')
    }
    RULE_OF[CHARACTERS.indexOf(character)] = {
      isLetter,
      isPunctuation: PUNCTUATION.includes(character),
      clear: compile(clear),
      possible: possible && compile(possible),
    }
  }
}

/** The text, or null when these bytes are not clearly Windows-1252. */
export function decodeWesternText(bytes: Uint8Array): string | null {
  const text = new TextDecoder('windows-1252').decode(bytes)
  const wordStart = bytes.byteOffset & ~3
  const words = new Uint32Array(
    bytes.buffer,
    wordStart,
    (bytes.byteOffset + bytes.length - wordStart) >> 2,
  )
  const cutAt = cutCharacterStart(bytes, text)
  const isClearlyUsed = new Uint8Array(256)
  const isDoubtful = new Uint8Array(256)
  let hasQuote = false
  let hasWord = false
  let needsWord = false
  let previousLetter = -2

  for (
    let i = nextSpecial(bytes, words, 0);
    i !== -1;
    i = nextSpecial(bytes, words, i + 1)
  ) {
    const byte = bytes[i]
    const rule = RULE_OF[byte]
    if (!rule) return null
    const isClear = fitsAt(rule.clear, text, i)
    if (!isClear && !(rule.possible && fitsAt(rule.possible, text, i))) {
      return null
    }
    if (rule.isLetter) {
      if (previousLetter === i - 1 && !PAIRS.has(text.slice(i - 1, i + 1))) {
        return null
      }
      previousLetter = i
    }
    if (rule.isPunctuation) {
      if (i >= cutAt || hasWord) continue
      hasQuote ||= fitsAt(QUOTED, text, i)
      hasWord = fitsAt(APOSTROPHE, text, i)
      continue
    }
    needsWord = true
    if (!rule.isLetter || i >= cutAt) continue
    const uses = isClear ? isClearlyUsed : isDoubtful
    uses[byte] = 1
    hasWord ||= isClear && isInNormalWord(text, i)
  }

  const hasProof = hasWord || (hasQuote && !needsWord)
  return hasProof && isEachBacked(isDoubtful, isClearlyUsed) ? text : null
}

/** Whether each doubtful letter also has a clear place in the text. */
function isEachBacked(isDoubtful: Uint8Array, isClear: Uint8Array): boolean {
  return isDoubtful.every((doubtful, byte) => !doubtful || isClear[byte] === 1)
}

/** Whether the letter there is a clear part of a word in small letters. */
function isInNormalWord(text: string, index: number): boolean {
  let start = index
  let end = index + 1
  const isLetter = (at: number) => IS_LETTER.test(text[at] ?? '')
  while (index - start <= LONGEST_HALF && isLetter(start - 1)) start--
  while (end - index <= LONGEST_HALF && isLetter(end)) end++
  if (isLetter(start - 1) || isLetter(end)) return false
  const word = text.slice(start, end)
  if (!NORMAL_WORD.test(word)) return false
  // "min≤x≤max" has the same sign twice.
  const letter = text[index]
  if (SIGN_LETTERS.includes(letter) && word.split(letter).length > 2) {
    return false
  }
  // Beside a quote it could be a longer word: "s’éovou" is Czech "síťovou".
  if (/[\d’‘“]/.test(`${text[start - 1]}${text[end]}`)) return false
  if (index === start) return fitsAt(WORD_START, text, index)
  if (index === end - 1) {
    return fitsAt(WORD_END, text, index) && !fitsAt(MAYBE_SIGN, text, index)
  }
  return !fitsAt(MAYBE_SIGN, text, index)
}

function fitsAt(place: RegExp, text: string, index: number): boolean {
  place.lastIndex = index
  return place.test(text)
}

/** The next byte beyond ASCII, or -1. Skips plain text four bytes at a time. */
function nextSpecial(
  bytes: Uint8Array,
  words: Uint32Array,
  from: number,
): number {
  const offset = bytes.byteOffset & 3
  for (let i = from; i < bytes.length; i++) {
    if (((i + offset) & 3) === 0) {
      let word = (i + offset) >> 2
      while (word < words.length && (words[word] & 0x80808080) === 0) word++
      i = Math.max(i, (word << 2) - offset)
      if (i >= bytes.length) return -1
    }
    if (bytes[i] >= 0x80) return i
  }
  return -1
}

/**
 * Where the text ends in what may be the first bytes of a UTF-8 character, as
 * in a file that was cut off; the length of the text if it does not.
 */
function cutCharacterStart(bytes: Uint8Array, text: string): number {
  const end = bytes.length
  const continues = (at: number) => (bytes[at] & 0xc0) === 0x80
  const starts = (at: number, from: number) =>
    bytes[at] >= from && bytes[at] <= 0xf4
  if (starts(end - 1, 0xc2)) {
    // UTF-8 for Vietnamese has "á" there, and "Ã" begins most accents.
    const isWord =
      !'áÃ'.includes(text[end - 1]) && LAST_WORD.test(text.slice(-40, -1))
    return isWord ? end : end - 1
  }
  if (starts(end - 2, 0xe0) && continues(end - 1)) return end - 2
  if (starts(end - 3, 0xf0) && continues(end - 2) && continues(end - 1)) {
    return end - 3
  }
  return end
}
