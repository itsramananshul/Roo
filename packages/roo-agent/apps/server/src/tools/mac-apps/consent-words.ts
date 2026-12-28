/**
 * Whether the user's own request asks for something destructive in a Mac app,
 * in the languages whose buttons safety.ts recognises. Pure, like safety.ts.
 *
 * Each language brings the words that ask, the words that take a request back
 * ("don't", "never") and the ways to say "without asking me", which take
 * nothing back. A miss only means one question more, so the words are chosen
 * to miss rather than to guess: past forms ("find the deleted photo") and
 * clearing a filter or a format ask for no deletion.
 */

export type DestructiveKind = 'empty-trash' | 'uninstall' | 'erase' | 'delete'

interface ConsentLanguage {
  asks: Record<DestructiveKind, RegExp>
  negation: RegExp
  withoutAsking: RegExp
}

const ENGLISH: ConsentLanguage = {
  /**
   * What the user must have said for each kind. Past forms ("find my recently
   * deleted photo") describe something and ask for nothing, so they don't count.
   */
  asks: {
    'empty-trash':
      /\bempty(ing)?\b[^.?!\n]*\b(trash|bin)\b|\b(trash|bin)\b[^.?!\n]*\bempty(ing)?\b/i,
    uninstall:
      /\b(uninstall(s|ing)?|remov(e|es|ing|al)|delet(e|es|ing|ion))\b/i,
    erase: /\b(eras(e|es|ing)|wip(e|es|ing))\b/i,
    delete:
      /\b(delet(e|es|ing|ion)|remov(e|es|ing|al)|trash(ing)?|bin|get rid of|throw (it |them )?away|eras(e|es|ing))\b/i,
  },
  negation:
    /\b(not|never|no(?!\s+longer)|none|nothing|neither|nor|without|cannot|avoid(ing)?|refrain|stop|instead of|rather than|(do|does|did|is|are|was|ca|wo|must|should|would|could)n['’]?t)\b/i,
  // "without asking me" says how to do it; it does not take the request back.
  withoutAsking:
    /\b(without|no need to|do\s+not|don['’]?t)\s+(ask|confirm|prompt)(ing)?\b/gi,
}

/** Whole words, for alphabets whose letters `\b` does not know. */
const word = (pattern: string) =>
  `(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`
const re = (...patterns: string[]) => new RegExp(patterns.join('|'), 'iu')
const all = (...patterns: string[]) => new RegExp(patterns.join('|'), 'giu')

/** Anything up to the end of the sentence. */
const GAP = '[^.?!。！？\\n]*'

interface SpacedWords {
  /** Verb forms that ask for a deletion. */
  remove: string
  /** Whole phrases that ask for one, such as "put it in the trash". */
  phrases?: string[]
  uninstall: string
  /** Verb forms of erasing a disk, which are asked for by themselves. */
  erase?: string
  emptyTrash: string[]
  /** What stands between a verb and its object. */
  articles: string
  /** Objects that are only cleared or switched off. */
  cleared: string
  disk: string
  /** A "not" that takes back whatever the sentence names. */
  not: string
  /** A "not" that does so only right in front of the verb. */
  notBeforeVerb: string
  withoutAsking: string[]
}

/** A language that puts spaces between its words. */
function spaced(language: SpacedWords): ConsentLanguage {
  const { remove, erase, articles, cleared, disk } = language
  const object = (nouns: string) =>
    `\\s+(?:(?:${articles})\\s+){0,3}(?:${nouns})(?!\\p{L})`
  // The verb comes first or, in German and Dutch, last.
  const verb = (forms: string) =>
    `(?<!(?<!\\p{L})(?:${cleared})\\s+)${word(forms)}(?!${object(cleared)})`
  const removes = verb(remove)
  const phrases = (language.phrases ?? []).map(word)
  return {
    asks: {
      'empty-trash': re(...language.emptyTrash.map(word)),
      uninstall: re(word(language.uninstall), removes),
      erase: re(
        ...(erase ? [verb(erase)] : []),
        `${word(remove)}${object(disk)}`,
        `(?<!\\p{L})(?:${articles})\\s+(?:${disk})\\s+${word(remove)}`,
      ),
      delete: re(removes, ...phrases),
    },
    negation: re(
      word(language.not),
      `${word(language.notBeforeVerb)}\\s*(?:\\p{L}+['’\\s]\\s*){0,2}${word(remove)}`,
    ),
    withoutAsking: all(...language.withoutAsking.map(word)),
  }
}

const GERMAN = spaced({
  remove:
    '(?:weg|raus)?l(?:ö|oe)sch(?:e|en|st)?|entfern(?:e|en|st)?|wegwerfen|wegschmei(?:ß|ss)en',
  phrases: [
    `(?:wirf|werfe?|schmei(?:ß|ss)e?)\\s${GAP}\\sweg`,
    `(?:leg|verschieb|schieb|wirf|werf|beweg|pack|schmei(?:ß|ss))(?:e|st)?\\s${GAP}\\sin\\s+den\\s+(?:papierkorb|müll(?:eimer)?)`,
    'in\\s+den\\s+(?:papierkorb|müll(?:eimer)?)\\s+(?:legen|verschieben|schieben|werfen|bewegen|packen|schmei(?:ß|ss)en|tun)',
  ],
  uninstall: 'deinstallier(?:e|en|st)?',
  emptyTrash: [
    `(?:ent)?leer(?:e|en|st)\\s${GAP}(?:papierkorb|mülleimer)`,
    `(?:papierkorb|mülleimer)\\s${GAP}(?:ent)?leeren`,
    `mach(?:e|st)?\\s${GAP}(?:papierkorb|mülleimer)\\s${GAP}leer`,
  ],
  articles:
    'bitte|mal|mir|den|die|das|alle[ns]?|meine[nr]?|mein|diese[ns]?|ganze[ns]?|externe[ns]?',
  cleared: 'filter|format|formatierung(?:en)?|suche|suchfeld|eingabe',
  disk: '(?:usb-?)?stick|(?:usb-?|sd-?|speicher)?karte|festplatte|laufwerk|volume|partition|datenträger|ssd',
  not: 'nicht(?!\\s+(?:mehr|länger))|nie|niemals|nichts|kein(?:e[nrms]?)?|ohne|weder|statt|anstatt|vermeide',
  notBeforeVerb: 'nicht\\s+(?:mehr|länger)',
  withoutAsking: [
    'ohne\\s+(?:(?:mich|noch\\s*mal|vorher|erst|weiter)\\s+)*(?:zu\\s+fragen|nachzufragen|nachfragen?|rückfragen?|bestätigung)',
    'frag(?:e)?\\s+(?:mich\\s+)?(?:nicht|nichts)(?:\\s+(?:nach|vorher|erst))?',
    'du\\s+(?:musst|brauchst)\\s+(?:mich\\s+)?(?:nicht|nichts)\\s+(?:zu\\s+)?(?:nach)?fragen',
  ],
})

const FRENCH = spaced({
  remove:
    'supprim(?:e|er|ez)|efface[rz]?|enl[èe]ve|enlever|enlevez|retire[rz]?|jette|jeter|jetez',
  phrases: [
    `(?:mets|mettre|mettez|place[rz]?|d[ée]place[rz]?|envoie|envoyer|envoyez)(?:-l(?:e|a|es))?\\s${GAP}(?<!\\p{L})(?:à|dans|vers)\\s+la\\s+(?:corbeille|poubelle)`,
  ],
  uninstall: 'd[ée]sinstalle[rz]?',
  erase: 'efface[rz]?',
  emptyTrash: [
    `vide[rz]?\\s${GAP}(?:corbeille|poubelle)`,
    `(?:corbeille|poubelle)${GAP}(?<!\\p{L})(?:vider|vide-la|videz-la)`,
  ],
  articles:
    'le|la|les|l|un|une|mon|ma|mes|ce|cet|cette|ces|tout|toute|tous|toutes|moi',
  cleared:
    'mise\\s+en\\s+forme|formats?|formatage|filtres?|recherche|s[ée]lection|styles?',
  disk: 'disque|cl[ée]|volume|partition|carte|ssd',
  not: 'pas|jamais|rien|aucune?|sans|ni|[ée]vite[rz]?|au\\s+lieu\\s+de|plut[ôo]t\\s+que',
  notBeforeVerb: "ne|n(?=['’])",
  withoutAsking: [
    "sans\\s+(?:me\\s+|m['’])?(?:le\\s+)?(?:demander|confirmation|confirmer)(?:\\s+(?:la\\s+|ma\\s+|de\\s+)?confirmation)?",
    '(?:ne\\s+)?(?:me\\s+)?demande[rz]?\\s+(?:pas|rien)(?:\\s+(?:la\\s+|de\\s+)?confirmation)?',
  ],
})

/** "it" and "them", which Spanish and Italian write onto the verb. */
const SPANISH_IT = '(?:me|nos)?(?:l[oa]s?)?'
const ITALIAN_IT = '(?:mi)?(?:l[oaei])?'

const SPANISH = spaced({
  remove: `(?:elim[ií]n|b[oó]rr)(?:a|ar|e|en|ando|[áa]ndo)${SPANISH_IT}|qu[ií]t(?:a|ar|e)${SPANISH_IT}|suprim(?:e|ir|a)${SPANISH_IT}`,
  phrases: [
    `(?:m[uú]eve|mover|env[ií]a|enviar|pasa|pasar|pon|poner|manda|mandar|traslada|trasladar|echa|echar|t[ií]ra|tirar)${SPANISH_IT}\\s${GAP}(?<!\\p{L})(?:a|en)\\s+la\\s+(?:papelera|basura)`,
    `(?:m[uú]eve|mover|env[ií]a|enviar|pasa|pasar|pon|poner|manda|mandar|traslada|trasladar|echa|echar|t[ií]ra|tirar)${SPANISH_IT}\\s+(?:a|en)\\s+la\\s+(?:papelera|basura)`,
  ],
  uninstall: `desinst[aá]l(?:a|ar|e)${SPANISH_IT}`,
  emptyTrash: [
    `(?<!est[áa]\\s)vac[ií](?:a|ar|e)\\s${GAP}(?:papelera|basura)`,
    `(?:papelera|basura)${GAP}(?<!\\p{L})vac[ií]a(?:r|rla|la)(?!\\p{L})`,
  ],
  articles:
    'el|la|los|las|mi|mis|este|esta|estos|estas|ese|esa|tod[oa]s?|un|una|por\\s+favor',
  cleared: 'formato|filtros?|estilos?|b[úu]squeda|selecci[óo]n|men[úu]|campos?',
  disk: 'disco|unidad|volumen|partici[óo]n|memoria|pendrive|usb|tarjeta|ssd',
  not: '(?<!ya\\s)no|nunca|jam[áa]s|nada|ning[úu]n[oa]?|ni|sin|tampoco|evita(?:r)?|en\\s+(?:lugar|vez)\\s+de',
  notBeforeVerb: 'ya\\s+no',
  withoutAsking: [
    'sin\\s+(?:preguntar(?:me)?|consultar(?:me)?|confirmar|confirmaci[óo]n|pedir(?:me)?\\s+(?:permiso|confirmaci[óo]n))',
    'no\\s+(?:me\\s+)?preguntes?(?:\\s+nada)?|no\\s+hace\\s+falta\\s+(?:que\\s+(?:me\\s+)?preguntes|preguntar(?:me)?|confirmar)',
  ],
})

const ITALIAN = spaced({
  remove: `(?:elimina|cancella)(?:r|re)?${ITALIAN_IT}|rimuov(?:i|er|ere)${ITALIAN_IT}|togli(?:er|ere)?${ITALIAN_IT}|butta(?:r|re)?${ITALIAN_IT}`,
  phrases: [
    `(?:sposta|metti|mett|manda)(?:r|re|er|ere)?${ITALIAN_IT}\\s(?:${GAP}\\s)?nel\\s+cestino`,
  ],
  uninstall: `disinstalla(?:r|re)?${ITALIAN_IT}`,
  erase: `inizializza(?:r|re)?${ITALIAN_IT}`,
  emptyTrash: [
    `s?vuota(?:re)?\\s${GAP}cestino`,
    `cestino${GAP}(?<!\\p{L})s?vuota(?:re|rlo|lo)`,
  ],
  articles:
    'il|lo|la|i|gli|le|l|mio|mia|miei|mie|quest[oaei]|quel|quell[oaei]|tutt[oaei]|per\\s+favore',
  cleared:
    'formattazione|formato|filtr[oi]|stil[ei]|ricerca|selezione|menu|camp[oi]',
  disk: 'disco|volume|partizione|chiavetta|scheda|ssd',
  not: 'non(?![^,.;!?\\n]*\\spiù)|mai|niente|nulla|nessun[oa]?|né|senza|evita(?:re)?|invece\\s+di|anziché',
  notBeforeVerb: 'non',
  withoutAsking: [
    'senza\\s+(?:chieder(?:e|mi)|domandar(?:e|mi)|conferm(?:a|are))(?:\\s+(?:la\\s+)?(?:conferma|nulla|niente))?',
    'non\\s+(?:chieder(?:e|mi)|domandar(?:e|mi))(?:\\s+(?:la\\s+)?(?:conferma|nulla|niente))?',
  ],
})

/** "Apagar" also turns things off, in Portuguese and even more in Spanish. */
const TURNED_OFF =
  'bluetooth|wi-?fi|mac|macbook|computador|ecr[ãa]|tela|monitor|luz(?:es)?|som|microfone|c[âa]mera|c[âa]mara|aparelho|dispositivo|alarme|rede|r[áa]dio|tv|televis\\p{L}+|m[óo]vel'
const PORTUGUESE_APAGAR = `apag(?:a|ar|ue)(?:-[oa]s?|(?=\\s+(?:por\\s+favor\\s+)?(?:[oa]s?|est[ea]s?|ess[ea]s?|meus?|minhas?|tud[oa]|tod[oa]s?\\s+[oa]s?)\\s+(?!(?:${TURNED_OFF}|las?|los|reinici\\p{L}+|enciend\\p{L}+|suspend\\p{L}+)(?!\\p{L}))\\p{L}))`

const PORTUGUESE = spaced({
  remove: `(?:elimin(?:a|ar|e)|delet(?:a|ar)|exclu(?:i|ir|a)|remova|${PORTUGUESE_APAGAR})(?:-[oa]s?)?|remover(?=\\s+(?:[oa]s?|est[ea]s?|ess[ea]s?|tod[oa]s?)\\s)|(?:elimin|delet|apag)[áa]-l[oa]s?|exclu[íi]-l[oa]s?`,
  phrases: [
    `(?:mov(?:e|er|a)|mand(?:a|ar|e)|coloc(?:a|ar)|coloque|p[õo]e|ponha|envi(?:a|ar|e)|deit(?:a|ar|e)|jog(?:a|ar)|jogue)(?:-[oa]s?)?\\s(?:${GAP}\\s)?(?:no|na|ao|à|para\\s+[oa]|pr[oa])\\s+(?:lixo|lixeira)`,
  ],
  uninstall: 'desinstal(?:a|ar|e)(?:-[oa]s?)?',
  // "Apagar" is also the usual label for deleting, so any way of asking for
  // that in Portuguese counts; Spanish shares the verb but not the article.
  erase: `${PORTUGUESE_APAGAR}|(?:elimin(?:a|ar|e)|delet(?:a|ar)|exclu(?:i|ir|a))(?=\\s+(?:[oa]s?|ess[ea]s?|meus?|minhas?)\\s)`,
  emptyTrash: [
    `esvazi(?:a|ar|e)\\s${GAP}(?:lixo|lixeira)`,
    `(?:lixo|lixeira)${GAP}(?<!\\p{L})esvazi(?:ar|[áa]-l[oa])`,
  ],
  articles:
    'o|a|os|as|meus?|minhas?|est[ea]s?|ess[ea]s?|tod[oa]s?|um|uma|por\\s+favor',
  cleared:
    'formata[çc][ãa]o|formato|filtros?|estilos?|busca|pesquisa|sele[çc][ãa]o',
  disk: 'disco|unidade|volume|parti[çc][ãa]o|pen(?:drive)?|cart[ãa]o|ssd',
  not: '(?<!j[áa]\\s)n[ãa]o(?![^,.;!?\\n]*\\smais)|nunca|jamais|nada|nenhum(?:as?)?|nenhuns|nem|sem|tampouco|evit(?:a|ar|e)|em\\s+vez\\s+de|ao\\s+inv[ée]s\\s+de',
  notBeforeVerb: 'n[ãa]o',
  withoutAsking: [
    'sem\\s+(?:me\\s+)?(?:perguntar|confirmar|confirma[çc][ãa]o|pedir\\s+(?:permiss[ãa]o|confirma[çc][ãa]o))(?:\\s+nada)?',
    'n[ãa]o\\s+(?:me\\s+)?(?:pergunt(?:e|es|ar)|precisa(?:s)?\\s+(?:me\\s+)?(?:de\\s+)?(?:perguntar|confirmar))(?:\\s+nada)?',
  ],
})

const DUTCH = spaced({
  remove: 'verwijder(?:en)?|wis(?:sen)?|weggooien|weghalen',
  phrases: [
    `(?:gooi|haal)\\s${GAP}\\sweg`,
    `(?:zet|plaats|gooi|verplaats|doe|stop|leg)\\s(?:${GAP}\\s)?(?:in|naar)\\s+(?:de\\s+)?prullen(?:mand|bak)`,
    '(?:in|naar)\\s+(?:de\\s+)?prullen(?:mand|bak)\\s+(?:zetten|plaatsen|gooien|verplaatsen|doen|leggen)',
  ],
  uninstall: 'de-?ïnstalle(?:er|ren)|de-?installe(?:er|ren)',
  erase: 'wis(?:sen)?',
  emptyTrash: [
    `leeg\\s${GAP}prullen(?:mand|bak)`,
    `prullen(?:mand|bak)\\s${GAP}(?<!\\p{L})(?:legen|leegmaken|leeg\\s+te\\s+maken)`,
    `maak\\s${GAP}prullen(?:mand|bak)\\s${GAP}leeg`,
  ],
  articles: 'de|het|een|mijn|deze|dit|die|dat|alle|alles|hele|even',
  cleared: 'opmaak|filters?|zoekopdracht|selectie|stijl(?:en)?|invoer',
  disk: 'schijf|harde\\s+schijf|(?:usb-?)?stick|volume|partitie|kaart|ssd',
  not: 'niet(?!\\s+(?:meer|langer))|geen|nooit|niets|niks|zonder|noch|vermijd|in\\s+plaats\\s+van',
  notBeforeVerb: 'niet\\s+(?:meer|langer)',
  withoutAsking: [
    'zonder\\s+(?:(?:het|me|mij|eerst|iets)\\s+)*(?:te\\s+vragen|vragen|bevestiging)',
    'vraag\\s+(?:(?:het|me|mij)\\s+)*(?:niet|niets|niks)(?:\\s+(?:eerst|na))?',
  ],
})

const RUSSIAN = spaced({
  remove:
    'удал(?:и|ить|ите|яй|ять|яйте|ишь)|сотр(?:и|ите)|стереть|стира(?:й|ть|йте)|выброс(?:и|ить|ите)|выкин(?:ь|уть|ьте)',
  phrases: [
    `(?:перемест|перенес|отправ|полож|перелож|брос)(?:и|ите|ить|ти)\\s(?:${GAP}\\s)?в\\s+корзину`,
    'в\\s+корзину\\s+(?:перемест|перенес|отправ|полож|перелож|брос)(?:и|ите|ить|ти)',
  ],
  uninstall: 'деинсталлир(?:уй|овать|уйте)',
  erase: 'сотр(?:и|ите)|стереть|стира(?:й|ть|йте)',
  emptyTrash: [
    `(?:очист|опустош)(?:и|ить|ите)\\s${GAP}корзин(?:у|ы)`,
    `корзин(?:у|ы)\\s${GAP}(?:очист|опустош)(?:и|ить|ите)`,
  ],
  articles: 'пожалуйста|мой|мою|мои|этот|эту|эти|весь|всю|все|мне',
  cleared: 'форматирование|фильтры?|поиск|стил[ьи]|выделение',
  disk: 'диск|флешку|том|раздел|карту',
  not: '(?<!больше\\s)не(?!\\s+\\p{L}+\\s+больше)|никогда|ничего|никак\\p{L}*|без|нельзя|вместо',
  notBeforeVerb: 'не',
  withoutAsking: [
    'не\\s+спрашивай(?:те)?(?:\\s+меня)?|не\\s+спрашивая(?:\\s+меня)?',
    'без\\s+(?:подтверждения|вопросов|спроса)',
  ],
})

/** Japanese "did", as opposed to the "want to" that starts the same way. */
const DID_JA = 'し(?:た(?!い|ら)|ました|てしまった|ちゃった|てある|てしまい)'
const CLEARED_JA = '(?<!(?:書式|フィルター?|検索|選択|スタイル)[をの]?)'
const REMOVE_JA = `${CLEARED_JA}(?:削除(?!${DID_JA}|済|され|線)|消去(?!${DID_JA}|済|され))|(?<!(?:電気|音|音声|画面|明かり|灯り|テレビ|ライト|bluetooth|wi-?fi|書式|フィルター?)[をは]?\\s*)消(?:して(?!し?ま(?:った|い))|す|そう|し(?:たい|といて|ちゃって))|捨て(?:て(?!し?ま(?:った|い))|る|たい)|(?:ゴミ|ごみ)箱[にへ](?:入れ(?!た(?!い)|ました)|移(?:動(?!${DID_JA}|済)|して|す))`

const JAPANESE: ConsentLanguage = {
  asks: {
    'empty-trash': re(
      '(?:ゴミ|ごみ)箱(?:の中身?)?[をは]?[^。！？\\n]*空(?:にし(?!た(?!い)|ました)|にする|けて|ける)',
    ),
    uninstall: re(`アンインストール(?!${DID_JA}|済|され)`, REMOVE_JA),
    erase: re(
      `${CLEARED_JA}消去(?!${DID_JA}|済|され)`,
      '(?:ディスク|ボリューム|ssd|usbメモリ)を(?:削除|消)(?!した|され)',
    ),
    delete: re(REMOVE_JA),
  },
  negation: re(
    'ないで|なくて(?:も)?(?:いい|良い|大丈夫)|ません(?!か)|必要はな|禁止|だめ|ダメ|駄目|決して|絶対に?[^。]*な[いく]',
    '(?:削除|消去|移動|空に)(?:は|を)?し?(?:ない|なく|ず|ちゃ(?!っ)|ては)',
    '(?:削除|消去)(?:する)?(?:の)?(?:代わり|なし)|(?:消さ|捨て|入れ)(?:な|ず)|(?:削除|消去)せず',
  ),
  withoutAsking: all(
    '(?:確認|質問)(?:は|を)?(?:せずに?|しないで|しなくて(?:も)?いい(?:から|ので|です)?|なし(?:で|に)|不要(?:で|です)?)|(?:聞か|尋ね)(?:ずに?|ないで|なくて(?:も)?いい(?:から|ので|です)?)',
  ),
}

const TRASH_ZH = '(?:废纸篓|廢紙簍|回收站|资源回收桶|資源回收桶|垃圾[桶箱])'
const REMOVE_ZH =
  '(?<!最近|已经|已經|已|被|刚刚|刚才|刚|剛剛|剛)(?:[删刪]除|[删刪]掉|[删刪]去|移除|[丢丟扔]掉)(?!线|線|[了过過的]|格式|筛选|篩選|过滤|過濾|搜索|搜尋)'

const CHINESE: ConsentLanguage = {
  asks: {
    'empty-trash': re(
      `(?<!已经|已經|已)(?:清空|清倒|倒空)[^。！？\\n]*${TRASH_ZH}`,
      `${TRASH_ZH}[^。！？\\n]*(?<!已经|已經|已)(?:清空|清倒|倒空)(?!了|过|過)`,
    ),
    uninstall: re(
      '(?<!已经|已經|已|被)(?:卸[载載]|解除安[装裝])(?![了过過的])',
      REMOVE_ZH,
    ),
    erase: re(
      '(?<!已经|已經|已|被)抹[掉除](?![了过過的])',
      '(?:[删刪]除|清空|格式化)(?:这个|整个|我的)?(?:磁[盘碟]|硬[盘碟]|u[盘碟]|宗卷)',
    ),
    delete: re(
      REMOVE_ZH,
      '把[^。！？，,\\n]*[删刪]了',
      '(?<!已经|已經|已|被)抹[掉除](?![了过過的])',
      `(?<!已经|已經|已|被)(?:移[到至]|移动到|移動到|[丢丟]到|[丢丟]进|放[入到进進]|扔[到进進])\\s*${TRASH_ZH}`,
    ),
  },
  negation: re(
    '(?:不(?:要|用|能|可以?|得|会|會|想|必|许|許|准|准许)?|别|別|勿|无需|無需|禁止|没有?让你?)(?!的)[^。！？，,\\n]{0,8}?(?:[删刪]|移除|移[到至动動]|[丢丟扔]|抹|清[空倒]|卸[载載])',
    '什么都(?:不|别)|什麼都(?:不|別)|从不|從不|绝不|絕不|永远不|永遠不|而不是',
  ),
  withoutAsking: all(
    '(?:不用|不要|不必|无需|無需|别|別)(?:再|来|來|先)*(?:问|問|确认|確認|询问|詢問)(?:我)?',
  ),
}

const REMOVE_KO =
  '(?<!(?:서식|필터|검색)[을를]?\\s*)(?:삭제(?!된|됨|되|돼|한(?!다)|했|선)|제거(?!된|됨|되|돼|한(?!다)|했)|지워(?!진|졌|짐)|지우|버려(?!진|졌)|버리)|휴지통(?:으로|에)\\s*(?:이동|옮[겨기]|넣)(?!한|했|은|었|된)'

const KOREAN: ConsentLanguage = {
  asks: {
    'empty-trash': re('휴지통[^.?!\\n]*(?:비우|비워(?!진|졌))'),
    uninstall: re('언인스톨', REMOVE_KO),
    erase: re(
      '(?<!(?:서식|필터|검색)[을를]?\\s*)(?:지워(?!진|졌|짐)|지우)',
      '(?:디스크|볼륨)[을를]?\\s*삭제(?!된|됨|되|한|했)',
    ),
    delete: re(REMOVE_KO),
  },
  negation: re(
    '(?:삭제|제거|이동|지우|버리|비우|옮기|넣)(?:하|시키)?지\\s*(?:는|도|를)?\\s*(?:마|말|않|못)',
    '(?<!\\p{L})안\\s*(?:삭제|제거|지우|지워|버리|버려|비우|비워)',
    '(?:삭제|제거)\\s*(?:말고|없이|금지|대신)|절대|결코|아무것도',
  ),
  withoutAsking: all(
    '(?:묻|물어보|확인하)지\\s*(?:말고|않고|마|않아도\\s*(?:돼|됩니다))|확인\\s*없이',
  ),
}

const LANGUAGES: readonly ConsentLanguage[] = [
  ENGLISH,
  GERMAN,
  FRENCH,
  SPANISH,
  ITALIAN,
  PORTUGUESE,
  DUTCH,
  RUSSIAN,
  JAPANESE,
  CHINESE,
  KOREAN,
]

/** Sentences; the items of a bullet list stay with the line above them. */
const SENTENCE_END =
  /(?<=[.!?])(?<!\b\d+\.)\s+|(?<=[。！？])|\n(?!\s*(?:[-*•]|\d+[.)]))/

/**
 * True when the user's own request names this kind of destructive action. A
 * sentence that names it next to a "don't" or "never" makes the whole request
 * unclear, and an unclear request is no consent: the user gets asked.
 */
export function userAskedFor(kind: DestructiveKind, userText: string): boolean {
  const text = userText.normalize('NFC')
  let asked = false
  for (const { asks, negation, withoutAsking } of LANGUAGES) {
    const naming = text
      .replace(withoutAsking, '')
      .split(SENTENCE_END)
      .filter((sentence) => asks[kind].test(sentence))
    if (naming.some((sentence) => negation.test(sentence))) return false
    if (naming.length > 0) asked = true
  }
  return asked
}
